import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KASPA_STORAGE_MASS_FREE_SOMPI,
  buildKaspaAnchorTx,
  deriveKaspaAnchorKeypair,
  derivePerOfferKaspaSellerKeypair,
  kaspaAddressToScriptPublicKey,
} from '@hashwick/contracts/browser';
import {
  KASPA_ANCHOR_COMPUTE_MASS,
  KASPA_ANCHOR_FLOOR_FEE_SOMPI,
  KASPA_ANCHOR_FUNDING_BUFFER_SOMPI,
  buildAndBroadcastKaspaAnchor,
  planKaspaAnchorFunding,
  runKaspaAnchorFlow,
  waitForKaspaAnchorFunding,
  type KaspaAnchorCheckpoint,
  type KaspaAnchorFundingPlan,
  type KaspaFundingUtxo,
} from './kaspaAnchor';

const ROOT = '11'.repeat(32);
const CREATOR = 'creator-abc';
const LISTING = 'listing-xyz';
const ANCHOR = {
  creatorIdPrefixHex: '22'.repeat(20),
  listingSha256Hex: '33'.repeat(32),
};
const FEE_ADDRESS =
  'kaspatest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhqrxplya';

function mockJsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function fundingPlan(): KaspaAnchorFundingPlan {
  const key = deriveKaspaAnchorKeypair(ROOT, CREATOR, LISTING, 'testnet-10');
  return {
    key,
    anchorAddress: key.address,
    fundAmountSompi: 100_000,
    storefrontFeeSompi: 5_000,
    relayFeeSompi: 5_000,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Kaspa anchor key derivation', () => {
  it('is deterministic and domain-separated from per-offer claim keys', () => {
    const a = deriveKaspaAnchorKeypair(ROOT, CREATOR, LISTING, 'testnet-10');
    const b = deriveKaspaAnchorKeypair(ROOT, CREATOR, LISTING, 'testnet-10');
    expect(a).toEqual(b);
    expect(a.address).toMatch(/^kaspatest:/);

    const claim = derivePerOfferKaspaSellerKeypair(ROOT, LISTING, 'testnet-10');
    expect(a.privateKeyHex).not.toBe(claim.privateKeyHex);
    expect(a.address).not.toBe(claim.address);

    const otherListing = deriveKaspaAnchorKeypair(ROOT, CREATOR, `${LISTING}-2`, 'testnet-10');
    expect(otherListing.privateKeyHex).not.toBe(a.privateKeyHex);
  });
});

describe('planKaspaAnchorFunding', () => {
  it('never funds a fee-policy anchor below the relay fee floor when the feerate is low', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockJsonResponse({ feeSompi: 8_000, feerate: 1 }));

    const plan = await planKaspaAnchorFunding({
      rootSecretHex: ROOT,
      creatorId: CREATOR,
      listingId: LISTING,
      network: 'testnet-10',
      feeAddress: FEE_ADDRESS,
      storefrontFeeSompi: 5_000,
      anchor: ANCHOR,
    });

    // The node's fee requirement scales with the anchor's compute mass regardless of policy, so
    // fee-policy anchors estimate too; a low feerate or an estimate outage must still fund at
    // least the floor, which clears a 100 sompi/mass network minimum for the anchor's mass.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(plan.anchorAddress).toBe(plan.key.address);
    expect(plan.relayFeeSompi).toBe(Number(KASPA_ANCHOR_FLOOR_FEE_SOMPI));
    expect(plan.fundAmountSompi).toBe(
      5_000 + Number(KASPA_ANCHOR_FLOOR_FEE_SOMPI) + Number(KASPA_ANCHOR_FUNDING_BUFFER_SOMPI),
    );
  });

  it('funds feerate-based relay fee plus a storage-mass-free change when the storefront fee is zero', async () => {
    const FEERATE = 200;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockJsonResponse({ feeSompi: 8_000, feerate: FEERATE }),
    );

    const plan = await planKaspaAnchorFunding({
      rootSecretHex: ROOT,
      creatorId: CREATOR,
      listingId: LISTING,
      network: 'testnet-10',
      feeAddress: FEE_ADDRESS,
      storefrontFeeSompi: 0,
      anchor: ANCHOR,
    });

    // With no storefront fee output, the change output is the only output, so the buffer must be
    // storage-mass-free (2 KAS) instead of the small rounding buffer: a dust-sized change makes
    // wallets reject the funding transaction outright ("Storage mass exceeds maximum"). The
    // feerate-based estimate must clear the never-underpay floor to take effect.
    expect(plan.relayFeeSompi).toBe(Math.ceil(KASPA_ANCHOR_COMPUTE_MASS * FEERATE * 1.25));
    expect(plan.fundAmountSompi).toBe(
      Math.ceil(KASPA_ANCHOR_COMPUTE_MASS * FEERATE * 1.25) + Number(KASPA_STORAGE_MASS_FREE_SOMPI),
    );
    expect(plan.fundAmountSompi).toBeGreaterThanOrEqual(
      plan.relayFeeSompi + Number(KASPA_STORAGE_MASS_FREE_SOMPI),
    );
  });
});

describe('zero-fee Kaspa anchor transactions', () => {
  it('keeps a single change output at the derived address and commits the payload', () => {
    const key = deriveKaspaAnchorKeypair(ROOT, CREATOR, LISTING, 'testnet-10');
    const built = buildKaspaAnchorTx({
      utxos: [
        {
          outpoint: { transactionId: 'cc'.repeat(32), index: 0 },
          utxoEntry: {
            amount: 200_000,
            scriptPublicKey: `20${key.publicKeyHex}ac`,
          },
        },
      ],
      privateKeyHex: key.privateKeyHex,
      feeAddress: FEE_ADDRESS,
      storefrontFeeSompi: 0,
      anchor: ANCHOR,
      changeAddress: key.address,
      network: 'testnet-10',
      feeSompi: 5_000,
    });

    expect(built.transaction.payload).toBe(
      `48574b31${ANCHOR.creatorIdPrefixHex}${ANCHOR.listingSha256Hex}`,
    );
    expect(built.transaction.outputs).toHaveLength(1);
    expect(built.transaction.outputs[0].amount).toBe(195_000n);
    expect(built.transaction.outputs[0].scriptPublicKey.scriptPublicKey).toBe(
      kaspaAddressToScriptPublicKey(key.address).scriptHex,
    );
    expect(built.changeSompi).toBe(195_000n);
    expect(built.feeSompi).toBe(5_000n);
  });
});

describe('waitForKaspaAnchorFunding', () => {
  const funding: KaspaFundingUtxo = {
    txid: 'aa'.repeat(32),
    vout: 0,
    satoshis: 100_000,
  };

  it('returns the matching funding UTXO', async () => {
    const fetchUtxos = vi.fn(async () => [funding]);
    const found = await waitForKaspaAnchorFunding({
      address: fundingPlan().anchorAddress,
      minAmountSompi: 100_000,
      fundTxId: funding.txid,
      fetchUtxos,
      sleep: async () => {},
    });
    expect(found).toEqual(funding);
    expect(fetchUtxos).toHaveBeenCalledTimes(1);
  });

  it('times out deterministically without real sleeps', async () => {
    await expect(
      waitForKaspaAnchorFunding({
        address: fundingPlan().anchorAddress,
        minAmountSompi: 100_000,
        timeoutMs: 0,
        pollIntervalMs: 0,
        fetchUtxos: async () => [],
        sleep: async () => {},
      }),
    ).rejects.toThrow(/Timed out/);
  });
});

describe('buildAndBroadcastKaspaAnchor', () => {
  it('builds the bound HWK1 payload and retries the broadcast', async () => {
    const plan = fundingPlan();
    const broadcast = vi
      .fn<(transaction: Record<string, unknown>) => Promise<string>>()
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce('bb'.repeat(32));

    const result = await buildAndBroadcastKaspaAnchor({
      key: plan.key,
      network: 'testnet-10',
      feeAddress: FEE_ADDRESS,
      storefrontFeeSompi: plan.storefrontFeeSompi,
      anchor: ANCHOR,
      funding: {
        txid: 'cc'.repeat(32),
        vout: 0,
        satoshis: 200_000,
      },
      relayFeeSompi: plan.relayFeeSompi,
      broadcast,
    });

    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(result.txid).toBe('bb'.repeat(32));
    expect(result.transaction.payload).toBe(
      `48574b31${ANCHOR.creatorIdPrefixHex}${ANCHOR.listingSha256Hex}`,
    );
    expect(result.transaction.outputs[0].amount).toBe(5_000n);
  });
});

describe('runKaspaAnchorFlow', () => {
  function harness(overrides: Partial<Parameters<typeof runKaspaAnchorFlow>[0]> = {}) {
    const plan = fundingPlan();
    const checkpoints: KaspaAnchorCheckpoint[] = [];
    const phases: string[] = [];
    const sendFunding = vi.fn(async () => 'aa'.repeat(32));
    const broadcast = vi.fn(async () => 'bb'.repeat(32));
    let fetchCalls = 0;
    const fetchUtxos = vi.fn(async () => {
      fetchCalls += 1;
      // The first fetch is the fresh-flow reuse pre-check: the derived address starts empty.
      return fetchCalls === 1
        ? []
        : [{ txid: 'aa'.repeat(32), vout: 0, satoshis: 200_000 }];
    });

    const promise = runKaspaAnchorFlow({
      plan,
      anchor: ANCHOR,
      feeAddress: FEE_ADDRESS,
      network: 'testnet-10',
      sendFunding,
      fetchUtxos,
      broadcast,
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
      onProgress: (progress) => phases.push(progress.phase),
      ...overrides,
    });
    return { plan, promise, checkpoints, phases, sendFunding, broadcast, fetchUtxos };
  }

  it('funds, waits, builds, and sets the anchor while persisting checkpoints', async () => {
    const { promise, checkpoints, phases, sendFunding, broadcast } = harness();
    const result = await promise;

    expect(sendFunding).toHaveBeenCalledWith(fundingPlan().anchorAddress, 100_000);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(result.anchorTxId).toBe('bb'.repeat(32));
    expect(checkpoints[0].fundTxId).toBe('aa'.repeat(32));
    expect(checkpoints.at(-1)?.anchorTxId).toBe('bb'.repeat(32));
    expect(phases).toEqual(['funding', 'waiting', 'building', 'done']);
  });

  it('resumes from a persisted checkpoint without paying twice', async () => {
    const plan = fundingPlan();
    const existing: KaspaAnchorCheckpoint = {
      anchorAddress: plan.anchorAddress,
      fundAmountSompi: plan.fundAmountSompi,
      fundTxId: 'aa'.repeat(32),
      anchorTxId: 'bb'.repeat(32),
    };
    const sendFunding = vi.fn(async () => 'never'.repeat(12));
    const result = await runKaspaAnchorFlow({
      plan,
      anchor: ANCHOR,
      feeAddress: FEE_ADDRESS,
      network: 'testnet-10',
      existing,
      sendFunding,
      fetchUtxos: async () => [],
      broadcast: vi.fn(async () => 'bb'.repeat(32)),
    });
    expect(sendFunding).not.toHaveBeenCalled();
    expect(result).toEqual(existing);
  });

  it('propagates cancellation while waiting for funding', async () => {
    const plan = fundingPlan();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runKaspaAnchorFlow({
        plan,
        anchor: ANCHOR,
        feeAddress: FEE_ADDRESS,
        network: 'testnet-10',
        sendFunding: async () => 'aa'.repeat(32),
        fetchUtxos: async () => [],
        signal: controller.signal,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/cancelled/);
  });

  it('reuses an already-funded derived address without asking the wallet again', async () => {
    const plan = fundingPlan();
    const sendFunding = vi.fn(async () => 'aa'.repeat(32));
    const checkpoints: KaspaAnchorCheckpoint[] = [];

    const result = await runKaspaAnchorFlow({
      plan,
      anchor: ANCHOR,
      feeAddress: FEE_ADDRESS,
      network: 'testnet-10',
      sendFunding,
      fetchUtxos: async () => [{ txid: 'cc'.repeat(32), vout: 0, satoshis: 150_000 }],
      broadcast: vi.fn(async () => 'bb'.repeat(32)),
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
    });

    expect(sendFunding).not.toHaveBeenCalled();
    expect(result.anchorTxId).toBe('bb'.repeat(32));
    expect(result.fundTxId).toBe('cc'.repeat(32));
    expect(checkpoints[0]).toMatchObject({ fundingSent: true, fundTxId: 'cc'.repeat(32) });
  });

  it('tolerates a wallet that returns an unusable funding id', async () => {
    const plan = fundingPlan();
    const sendFunding = vi.fn(async () => 'sent-but-no-txid');
    const checkpoints: KaspaAnchorCheckpoint[] = [];
    let fetchCalls = 0;

    const result = await runKaspaAnchorFlow({
      plan,
      anchor: ANCHOR,
      feeAddress: FEE_ADDRESS,
      network: 'testnet-10',
      sendFunding,
      fetchUtxos: async () => {
        fetchCalls += 1;
        return fetchCalls === 1
          ? []
          : [{ txid: 'dd'.repeat(32), vout: 0, satoshis: 120_000 }];
      },
      broadcast: vi.fn(async () => 'bb'.repeat(32)),
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
    });

    // The unusable id must neither block the flow nor re-ask the wallet: the funding checkpoint
    // marks the payment as sent, and the UTXO poll (not the id) drives the anchor to completion.
    expect(sendFunding).toHaveBeenCalledTimes(1);
    expect(result.anchorTxId).toBe('bb'.repeat(32));
    expect(
      checkpoints.some((c) => c.fundingSent === true && c.fundTxId === undefined),
    ).toBe(true);
  });

  it('drops a stale insufficient funding checkpoint and re-asks at the current amount', async () => {
    const plan = fundingPlan();
    const stale: KaspaAnchorCheckpoint = {
      anchorAddress: plan.anchorAddress,
      // An earlier attempt planned with a much lower fee left a smaller approval on record.
      fundAmountSompi: 12_000,
      fundingSent: true,
      fundTxId: 'ee'.repeat(32),
    };
    let walletFunded = false;
    const sendFunding = vi.fn(async () => {
      walletFunded = true;
      return 'ff'.repeat(32);
    });

    const result = await runKaspaAnchorFlow({
      plan,
      anchor: ANCHOR,
      feeAddress: FEE_ADDRESS,
      network: 'testnet-10',
      existing: stale,
      sendFunding,
      fetchUtxos: async () =>
        walletFunded
          ? [{ txid: 'ff'.repeat(32), vout: 0, satoshis: 100_000 }]
          : [{ txid: 'ee'.repeat(32), vout: 0, satoshis: 8_000 }],
      broadcast: vi.fn(async () => 'bb'.repeat(32)),
    });

    // The stale recorded funding cannot cover the current plan's fee, so the wallet is re-asked
    // with the CURRENT fund amount and the stale outpoint is replaced by the fresh funding.
    expect(sendFunding).toHaveBeenCalledTimes(1);
    expect(sendFunding).toHaveBeenCalledWith(plan.anchorAddress, plan.fundAmountSompi);
    expect(result.anchorTxId).toBe('bb'.repeat(32));
    expect(result.fundTxId).toBe('ff'.repeat(32));
    expect(result.fundAmountSompi).toBe(plan.fundAmountSompi);
  });
});
