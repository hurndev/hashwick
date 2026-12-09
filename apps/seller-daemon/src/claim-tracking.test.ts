import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import type { KaspaRestClient } from '@hashwick/contracts';
import { OutboundSellerWorker } from './outbound-worker.js';
import { DaemonStore } from './store.js';

class TrackingMockProvider extends MockNetworkProvider {
  readonly sent: string[] = [];
  readonly confirmations = new Map<string, number>();

  async performRequest(method: string, ...params: unknown[]): Promise<unknown> {
    if (method === 'blockchain.transaction.get') {
      const txid = String(params[0] ?? '');
      return { confirmations: this.confirmations.get(txid) ?? 0 };
    }
    throw new Error(`unmocked provider method: ${method}`);
  }

  override async sendRawTransaction(txHex: string): Promise<string> {
    this.sent.push(txHex);
    return '00'.repeat(32);
  }
}

function createWorker(
  store: DaemonStore,
  opts: {
    provider?: TrackingMockProvider;
    kaspaClient?: KaspaRestClient;
    claimRebroadcastIntervalMs?: number;
    claimDeadlineMarginBlocks?: number;
    claimDeadlineMarginDaa?: number;
  } = {},
): OutboundSellerWorker {
  return new OutboundSellerWorker({
    indexerUrl: 'http://127.0.0.1:1',
    store,
    provider: opts.provider,
    kaspaClient: opts.kaspaClient,
    chain: opts.kaspaClient ? 'kaspa' : 'bch',
    creatorId: 'hwk1creator',
    creatorPublicKeyHex: '00',
    creatorSecretKeyHex: '00',
    sellerBchPrivateKeyHex: '11'.repeat(32),
    sellerBchPublicKeyHex: '22'.repeat(32),
    payoutAddress: 'bchtest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
    claimRebroadcastIntervalMs: opts.claimRebroadcastIntervalMs ?? 30_000,
    claimDeadlineMarginBlocks: opts.claimDeadlineMarginBlocks,
    claimDeadlineMarginDaa: opts.claimDeadlineMarginDaa,
  });
}

function seedClaim(
  store: DaemonStore,
  params: {
    offerId?: string;
    requestId?: string;
    claimTxId?: string;
    claimTxHex?: string;
    escrowTxId?: string;
    refundTimeoutBlocks?: number;
    reported?: boolean;
    fundingConfirmations?: number;
    fundingDaaScore?: number;
  } = {},
): { offerId: string; requestId: string; claimTxId: string; escrowTxId: string } {
  const offerId = params.offerId ?? 'offer-1';
  const requestId = params.requestId ?? 'req-1';
  const claimTxId = params.claimTxId ?? 'ab'.repeat(32);
  const escrowTxId = params.escrowTxId ?? 'cd'.repeat(32);
  store.createSession({
    offerId,
    listingId: 'listing-1',
    requestId,
    preimageTHex: 'ee'.repeat(32),
    hashLockHex: 'ff'.repeat(32),
    wrappedKeyHex: 'aa'.repeat(32),
    priceSats: 10_000,
    refundTimeoutBlocks: params.refundTimeoutBlocks ?? 100,
    sellerBchPrivKeyHex: '11'.repeat(32),
    sellerBchPubKeyHex: '22'.repeat(32),
    payoutAddress: 'bchtest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
  });
  store.markClaimed(offerId, claimTxId, params.claimTxHex ?? 'aa');
  store.updateClaimTracking(offerId, {
    escrowAddress: 'bchtest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
    escrowTxId,
    claimReported: params.reported ?? true,
    claimFundingConfirmations: params.fundingConfirmations ?? null,
    claimFundingDaaScore: params.fundingDaaScore ?? null,
  });
  return { offerId, requestId, claimTxId, escrowTxId };
}

function withTempStore(run: (store: DaemonStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'hashwick-claims-'));
  const store = new DaemonStore(join(dir, 'daemon.sqlite'));
  return run(store).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test('BCH claim is rebroadcast until confirmed, then stops', async () => {
  await withTempStore(async (store) => {
    const provider = new TrackingMockProvider();
    const claim = seedClaim(store);
    const worker = createWorker(store, { provider });
    await worker.resumeClaimTracking();

    const base = Date.now();
    await worker.tickClaimTracking(base);
    assert.equal(provider.sent.length, 0, 'must not rebroadcast before the interval');

    await worker.tickClaimTracking(base + 31_000);
    assert.equal(provider.sent.length, 1, 'rebroadcasts once the backoff elapses');

    provider.confirmations.set(claim.claimTxId, 1);
    await worker.tickClaimTracking(base + 62_000);
    assert.equal(provider.sent.length, 1, 'must stop rebroadcasting once mined');

    await worker.tickClaimTracking(base + 93_000);
    assert.equal(provider.sent.length, 1, 'confirmed claims stay stopped');
    assert.equal(store.listClaimSessions().length, 0, 'confirmed claim is not resumed later');
  });
});

test('BCH claim near the refund deadline warns and rebroadcasts immediately', async () => {
  await withTempStore(async (store) => {
    const provider = new TrackingMockProvider();
    const claim = seedClaim(store, { refundTimeoutBlocks: 100 });
    provider.confirmations.set(claim.escrowTxId, 95);
    const worker = createWorker(store, { provider, claimDeadlineMarginBlocks: 12 });
    await worker.resumeClaimTracking();

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const base = Date.now();
      await worker.tickClaimTracking(base + 1_000);
      assert.equal(provider.sent.length, 1, 'forces a broadcast inside the deadline margin');
      assert.ok(
        warnings.some((line) => line.includes('close to the refund deadline')),
        'emits a prominent deadline warning',
      );

      provider.confirmations.set(claim.escrowTxId, 100);
      await worker.tickClaimTracking(base + 2_000);
      assert.equal(provider.sent.length, 1, 'does not rebroadcast after the refund deadline');
    } finally {
      console.warn = originalWarn;
    }
  });
});

test('claim reporting is retried until it succeeds', async () => {
  await withTempStore(async (store) => {
    const provider = new TrackingMockProvider();
    const claim = seedClaim(store, { reported: false, refundTimeoutBlocks: 10_000 });
    const worker = createWorker(store, { provider });

    let claimPosts = 0;
    const request = {
      requestId: claim.requestId,
      listingId: 'listing-1',
      creatorId: 'hwk1creator',
      buyerKemPubkeyHex: '33'.repeat(32),
      hashLockHex: 'ff'.repeat(32),
      status: 'funded',
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(`/api/requests/${claim.requestId}`)) {
        return new Response(JSON.stringify({ request }), { status: 200 });
      }
      if (url.endsWith(`/api/requests/${claim.requestId}/claim`)) {
        claimPosts += 1;
        if (claimPosts === 1) {
          return new Response(JSON.stringify({ error: 'indexer unavailable' }), { status: 503 });
        }
        return new Response(JSON.stringify({ request: { ...request, status: 'claimed' } }), {
          status: 200,
        });
      }
      throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    }) as typeof fetch;

    try {
      await worker.resumeClaimTracking();
      const base = Date.now();
      await worker.tickClaimTracking(base + 31_000);
      assert.equal(claimPosts, 1, 'first report attempt happens');
      assert.equal(store.listClaimSessions().length, 1);

      await worker.tickClaimTracking(base + 100_000);
      assert.equal(claimPosts, 2, 'failed report is retried');
      const persisted = store.getSession(claim.offerId);
      assert.equal(persisted?.claimReported, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('Kaspa claim rebroadcasts until accepted, then stops', async () => {
  await withTempStore(async (store) => {
    let accepted = false;
    let broadcasts = 0;
    const kaspaClient = {
      async getTransactionAcceptance(ids: string[]) {
        return ids.map((transactionId) => ({ transactionId, accepted }));
      },
      async getBlockDagInfo() {
        return { virtualDaaScore: '1500' };
      },
      async submitTransaction() {
        broadcasts += 1;
        return { transactionId: 'ab'.repeat(32) };
      },
    } as unknown as KaspaRestClient;
    const claim = seedClaim(store, {
      claimTxHex: '{}',
      refundTimeoutBlocks: 1_200,
      fundingDaaScore: 1_000,
      reported: true,
    });
    const worker = createWorker(store, { kaspaClient, claimDeadlineMarginDaa: 100 });
    await worker.resumeClaimTracking();

    const base = Date.now();
    await worker.tickClaimTracking(base + 31_000);
    assert.equal(broadcasts, 1, 'rebroadcasts a pending Kaspa claim');

    accepted = true;
    await worker.tickClaimTracking(base + 62_000);
    assert.equal(broadcasts, 1, 'stops once the claim is accepted');
    assert.equal(store.listClaimSessions().length, 0);
    assert.ok(claim.claimTxId);
  });
});
