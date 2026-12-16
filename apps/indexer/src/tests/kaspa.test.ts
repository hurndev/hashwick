import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalCreatorProfileBytes,
  canonicalJson,
  canonicalListingBytes,
  encodeKaspaStorefrontFeePayload,
  pqCrypto,
  sha256Hex,
  type CreatorProfileBody,
  type IndexerInfo,
  type ListingArtifact,
  type ListingBody,
  type SignedListing,
} from '@hashwick/protocol';
import {
  buildKaspaAnchorTx,
  computeKaspaTxId,
  deriveKaspaEscrowAddress,
  encodeKaspaAnchorPayload,
  generateKaspaKeypair,
  KaspaRestClient,
  type KaspaTransaction,
} from '@hashwick/contracts';
import { startIndexerServer, type RunningIndexer } from '../index.js';

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface MockKaspaState {
  virtualDaaScore: number;
  utxos: Array<Record<string, unknown>>;
  transactions: Map<string, Record<string, unknown>>;
  fullTransactions: Array<Record<string, unknown>>;
  fullTransactionsError: string | null;
  accepted: Set<string>;
  broadcastTxId: string;
  priceUsd: number;
}

/** Deterministic Kaspa REST mock: routes only the endpoints the indexer actually calls. */
function createKaspaMock(): {
  state: MockKaspaState;
  client: KaspaRestClient;
} {
  const state: MockKaspaState = {
    virtualDaaScore: 100_000,
    utxos: [],
    transactions: new Map(),
    fullTransactions: [],
    fullTransactionsError: null,
    accepted: new Set(),
    broadcastTxId: 'cd'.repeat(32),
    priceUsd: 0.123,
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    const path = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'GET' && path === '/info/blockdag') {
      return jsonResponse({
        networkName: 'testnet-10',
        blockCount: '0',
        headerCount: '0',
        tipHashes: [],
        difficulty: 1,
        pastMedianTime: '0',
        virtualParentHashes: [],
        pruningPointHash: '00'.repeat(32),
        virtualDaaScore: String(state.virtualDaaScore),
        sink: '00'.repeat(32),
      });
    }
    if (method === 'GET' && /^\/addresses\/[^/]+\/utxos$/.test(path)) {
      return jsonResponse(state.utxos);
    }
    if (method === 'GET' && /^\/addresses\/[^/]+\/full-transactions$/.test(path)) {
      if (state.fullTransactionsError) {
        return jsonResponse({ error: state.fullTransactionsError }, 503);
      }
      return jsonResponse(state.fullTransactions);
    }
    if (method === 'POST' && path === '/transactions/acceptance') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { transactionIds?: string[] };
      return jsonResponse(
        (body.transactionIds ?? []).map((transactionId) => ({
          transactionId,
          accepted: state.accepted.has(transactionId),
        })),
      );
    }
    if (method === 'GET' && path.startsWith('/transactions/')) {
      const txId = decodeURIComponent(path.slice('/transactions/'.length));
      const tx = state.transactions.get(txId);
      return tx
        ? jsonResponse(tx)
        : jsonResponse({ error: 'transaction not found' }, 404);
    }
    if (method === 'POST' && path === '/transactions/mass') {
      return jsonResponse({ mass: 1000, storage_mass: 1000, compute_mass: 100 });
    }
    if (method === 'POST' && path === '/transactions') {
      return jsonResponse({ transactionId: state.broadcastTxId });
    }
    if (method === 'GET' && path === '/info/fee-estimate') {
      return jsonResponse({ priorityBucket: { feerate: 1, estimatedSeconds: 1 } });
    }
    if (method === 'GET' && path === '/info/price') {
      return jsonResponse({ price: state.priceUsd });
    }
    return jsonResponse({ error: `unmocked Kaspa REST path: ${method} ${path}` }, 500);
  };

  return {
    state,
    client: new KaspaRestClient({
      network: 'testnet-10',
      baseUrl: 'https://kaspa.test',
      fetchImpl,
    }),
  };
}

function listingBody(creatorId: string, overrides: Partial<ListingBody> = {}): ListingBody {
  return {
    version: 1,
    listingId: 'kaspa-listing',
    revision: 1,
    status: 'active',
    creatorId,
    creatorName: 'Kaspa Creator',
    verifiedDomain: null,
    title: 'Kaspa digital goods',
    subtitle: 'Kaspa support test',
    description: 'Sold alongside BCH with the same PQ envelope.',
    category: 'Software',
    formatSummary: 'ZIP',
    contents: ['bundle.zip'],
    priceSats: 2_500,
    fulfillment: {
      mode: 'manual',
      daemonEndpoint: null,
      typicalWaitLabel: '~1 hour',
      refundTimeoutBlocks: 400,
    },
    masterKeyCommitment: '11'.repeat(32),
    archive: {
      sha256: '22'.repeat(32),
      sizeBytes: 128,
      mimeType: 'application/octet-stream',
      mirrors: [],
    },
    cover: null,
    previews: [],
    publishedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function signListing(
  identity: Awaited<ReturnType<typeof pqCrypto.generateIdentity>>,
  body: ListingBody,
): Promise<SignedListing> {
  const { signature_hex } = await pqCrypto.sign(
    identity.public_key_hex,
    identity.secret_key_hex,
    canonicalListingBytes(body),
  );
  return {
    body,
    creatorPublicKeyHex: identity.public_key_hex,
    signatureHex: signature_hex,
  };
}

function profileBody(creatorId: string, tipAddress: string | null): CreatorProfileBody {
  return {
    version: 1,
    creatorId,
    revision: 1,
    creatorName: 'Kaspa Creator',
    verifiedDomain: null,
    nostrNpub: null,
    nostrAttestation: null,
    creatorLinks: [],
    tipAddress,
    updatedAt: new Date().toISOString(),
  };
}

async function signProfile(
  identity: Awaited<ReturnType<typeof pqCrypto.generateIdentity>>,
  body: CreatorProfileBody,
) {
  const { signature_hex } = await pqCrypto.sign(
    identity.public_key_hex,
    identity.secret_key_hex,
    canonicalCreatorProfileBytes(body),
  );
  return {
    body,
    creatorPublicKeyHex: identity.public_key_hex,
    signatureHex: signature_hex,
  };
}

async function postJson(
  indexer: RunningIndexer,
  path: string,
  body: unknown,
): Promise<Response> {
  return fetch(`${indexer.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('Kaspa chain mode: discovery, chain helpers, preimage cache, broadcast and fee estimate', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-'));
  const { state, client } = createKaspaMock();
  let indexer: RunningIndexer | null = null;
  try {
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      chain: 'kaspa',
      network: 'testnet-10',
      kaspaClient: client,
      name: 'Kaspa Storefront',
      policy: 'free',
      feeAddress: null,
      minFeeSats: 0,
      approvalRequired: false,
      adminToken: 'kaspa-admin',
      chainRatePerMinute: 1000,
      listingSubmitRatePerMinute: 1000,
      profileRatePerMinute: 1000,
      escrowClaimCacheTtlMs: 0,
    });
    const base = indexer.baseUrl;

    // 1. Discovery reports the Kaspa chain + testnet-10 network (no BCH default leak).
    const info = (await (await fetch(`${base}/api/indexer-info`)).json()) as IndexerInfo;
    assert.equal(info.chain, 'kaspa');
    assert.equal(info.network, 'testnet-10');

    // 2. Virtual DAA score surface.
    const status = (await (await fetch(`${base}/api/chain/status`)).json()) as {
      chain: string;
      network: string;
      blockHeight: number;
      virtualDaaScore: number;
    };
    assert.equal(status.chain, 'kaspa');
    assert.equal(status.network, 'testnet-10');
    assert.equal(status.blockHeight, state.virtualDaaScore);
    assert.equal(status.virtualDaaScore, state.virtualDaaScore);

    // 3. Escrow address derivation matches the canonical contracts helper.
    const buyerPubkeyHex = '11'.repeat(32);
    const sellerPubkeyHex = '22'.repeat(32);
    const hashLockHex = createHash('sha256').update('kaspa-preimage').digest('hex');
    const escrowRes = await postJson(indexer, '/api/chain/escrow-address', {
      buyerPubkeyHex,
      sellerPubkeyHex,
      hashLockHex,
      refundTimeoutBlocks: 400,
    });
    assert.equal(escrowRes.status, 200);
    const derived = (await escrowRes.json()) as {
      escrowAddress: string;
      buyerPubkeyHex: string;
      redeemScriptHex: string;
      scriptPublicKeyHex: string;
    };
    const expected = deriveKaspaEscrowAddress({
      buyerPubkeyHex,
      sellerPubkeyHex,
      hashLockHex,
      refundTimeoutDaaScores: 400,
      network: 'testnet-10',
    });
    assert.equal(derived.escrowAddress, expected.escrowAddress);
    assert.match(derived.escrowAddress, /^kaspatest:/);
    assert.equal(derived.redeemScriptHex, expected.redeemScriptHex);
    assert.equal(derived.scriptPublicKeyHex, expected.scriptPublicKeyHex);
    assert.equal(derived.buyerPubkeyHex, buyerPubkeyHex);

    // 4. UTXO listing maps Kaspa REST outpoints, sompi and DAA scores.
    const fundTxId = 'ab'.repeat(32);
    const scriptPublicKeyHex = 'aa20' + '33'.repeat(32) + '87';
    state.utxos = [
      {
        address: derived.escrowAddress,
        outpoint: { transactionId: fundTxId, index: 0 },
        utxoEntry: {
          amount: '500000000',
          scriptPublicKey: { version: 0, scriptPublicKey: scriptPublicKeyHex },
          blockDaaScore: '99500',
        },
      },
    ];
    const utxos = (await (
      await fetch(`${base}/api/chain/utxos?address=${encodeURIComponent(derived.escrowAddress)}`)
    ).json()) as { utxos: Array<Record<string, number | string>> };
    assert.equal(utxos.utxos.length, 1);
    assert.equal(utxos.utxos[0].txid, fundTxId);
    assert.equal(utxos.utxos[0].vout, 0);
    assert.equal(utxos.utxos[0].satoshis, 500_000_000);
    assert.equal(utxos.utxos[0].blockDaaScore, 99_500);
    assert.equal(utxos.utxos[0].scriptPublicKeyHex, scriptPublicKeyHex);

    // 5. DAA-score confirmations & refund maturity.
    const escrowStatus = (await (
      await postJson(indexer, '/api/chain/escrow-status', {
        escrowAddress: derived.escrowAddress,
        fundTxId,
        refundTimeoutBlocks: 400,
      })
    ).json()) as {
      confirmations: number;
      blocksRemaining: number;
      canRefund: boolean;
      spent: boolean;
      virtualDaaScore: number;
    };
    assert.equal(escrowStatus.virtualDaaScore, 100_000);
    assert.equal(escrowStatus.confirmations, 500);
    assert.equal(escrowStatus.blocksRemaining, 0);
    assert.equal(escrowStatus.canRefund, true);
    assert.equal(escrowStatus.spent, false);

    const notMature = (await (
      await postJson(indexer, '/api/chain/escrow-status', {
        escrowAddress: derived.escrowAddress,
        fundTxId,
        refundTimeoutBlocks: 600,
      })
    ).json()) as { blocksRemaining: number; canRefund: boolean };
    assert.equal(notMature.blocksRemaining, 100);
    assert.equal(notMature.canRefund, false);

    // A spent escrow UTXO is detected via acceptance lookup even when absent from /utxos.
    state.utxos = [];
    state.accepted.add(fundTxId);
    const spent = (await (
      await postJson(indexer, '/api/chain/escrow-status', {
        escrowAddress: derived.escrowAddress,
        fundTxId,
        refundTimeoutBlocks: 400,
      })
    ).json()) as { spent: boolean; canRefund: boolean };
    assert.equal(spent.spent, true);
    assert.equal(spent.canRefund, false);

    // 5b. On-chain claim detection (pending, confirmed, refund, provider failure).
    const detectedPreimage = 'ab'.repeat(32);
    const detectedHashLock = createHash('sha256')
      .update(Buffer.from(detectedPreimage, 'hex'))
      .digest('hex');
    const detectedClaimTxId = 'ef'.repeat(32);
    state.fullTransactions = [
      {
        transaction_id: detectedClaimTxId,
        inputs: [
          {
            previous_outpoint_hash: fundTxId,
            index: 0,
            signature_script: `20${detectedPreimage}`,
          },
        ],
        is_accepted: false,
        accepting_block_hash: null,
      },
    ];
    const mempoolClaim = (await (
      await postJson(indexer, '/api/chain/escrow-status', {
        escrowAddress: derived.escrowAddress,
        fundTxId,
        refundTimeoutBlocks: 400,
        hashLockHex: detectedHashLock,
      })
    ).json()) as {
      claimPending: boolean;
      claimTxId: string | null;
      preimageHex: string | null;
      canRefund: boolean;
    };
    assert.equal(mempoolClaim.claimPending, true);
    assert.equal(mempoolClaim.claimTxId, detectedClaimTxId);
    assert.equal(mempoolClaim.preimageHex, detectedPreimage);
    assert.equal(mempoolClaim.canRefund, false);

    state.fullTransactions[0].is_accepted = true;
    const confirmedClaim = (await (
      await postJson(indexer, '/api/chain/escrow-status', {
        escrowAddress: derived.escrowAddress,
        fundTxId,
        refundTimeoutBlocks: 400,
        hashLockHex: detectedHashLock,
      })
    ).json()) as {
      claimPending: boolean;
      claimTxId: string | null;
      preimageHex: string | null;
      canRefund: boolean;
    };
    assert.equal(confirmedClaim.claimPending, false);
    assert.equal(confirmedClaim.claimTxId, detectedClaimTxId);
    assert.equal(confirmedClaim.preimageHex, detectedPreimage);
    assert.equal(confirmedClaim.canRefund, false);

    state.fullTransactions = [
      {
        transaction_id: '12'.repeat(32),
        inputs: [
          { previous_outpoint_hash: fundTxId, index: 0, signature_script: '' },
        ],
        is_accepted: true,
      },
    ];
    const refundSpend = (await (
      await postJson(indexer, '/api/chain/escrow-status', {
        escrowAddress: derived.escrowAddress,
        fundTxId,
        refundTimeoutBlocks: 400,
        hashLockHex: detectedHashLock,
      })
    ).json()) as {
      claimPending: boolean;
      claimTxId: string | null;
      spent: boolean;
      canRefund: boolean;
    };
    assert.equal(refundSpend.claimPending, false);
    assert.equal(refundSpend.claimTxId, null);
    assert.equal(refundSpend.spent, true);
    assert.equal(refundSpend.canRefund, false);

    state.fullTransactionsError = 'kaspa rest unavailable';
    const degraded = await postJson(indexer, '/api/chain/escrow-status', {
      escrowAddress: derived.escrowAddress,
      fundTxId,
      refundTimeoutBlocks: 400,
      hashLockHex: detectedHashLock,
    });
    assert.equal(degraded.status, 200);
    const degradedJson = (await degraded.json()) as {
      claimPending: boolean;
      claimTxId: string | null;
    };
    assert.equal(degradedJson.claimPending, false);
    assert.equal(degradedJson.claimTxId, null);
    state.fullTransactionsError = null;

    // 6. Preimage extraction from a REST tx, then from the permanent SQLite cache after pruning.
    const claimPreimage = 'ab'.repeat(32);
    const claimHashLock = createHash('sha256').update(Buffer.from(claimPreimage, 'hex')).digest('hex');
    const claimTxId = 'ef'.repeat(32);
    state.transactions.set(claimTxId, {
      transaction_id: claimTxId,
      inputs: [{ signature_script: `20${claimPreimage}` }],
    });
    const fromTx = await postJson(indexer, '/api/chain/extract-preimage', {
      claimTxId,
      hashLockHex: claimHashLock,
    });
    assert.equal(fromTx.status, 200);
    assert.equal(((await fromTx.json()) as { preimageTHex: string }).preimageTHex, claimPreimage);

    // Kaspa nodes prune old txs: simulate the tx disappearing and rely on the cache.
    state.transactions.delete(claimTxId);
    const fromCache = await postJson(indexer, '/api/chain/extract-preimage', {
      claimTxId,
      hashLockHex: claimHashLock,
    });
    assert.equal(fromCache.status, 200);
    assert.equal(
      ((await fromCache.json()) as { preimageTHex: string }).preimageTHex,
      claimPreimage,
    );

    const fromJson = await postJson(indexer, '/api/chain/extract-preimage', {
      claimTxJson: { inputs: [{ signature_script: `20${claimPreimage}` }] },
      hashLockHex: claimHashLock,
    });
    assert.equal(fromJson.status, 200);
    assert.equal(((await fromJson.json()) as { preimageTHex: string }).preimageTHex, claimPreimage);

    const fromHex = await postJson(indexer, '/api/chain/extract-preimage', {
      claimTxHex: `20${claimPreimage}`,
      hashLockHex: claimHashLock,
    });
    assert.equal(fromHex.status, 200);
    assert.equal(((await fromHex.json()) as { preimageTHex: string }).preimageTHex, claimPreimage);

    // 7. Broadcast accepts a Kaspa transaction object and JSON-stringified wire payloads.
    const kaspaTx: KaspaTransaction = {
      version: 0,
      inputs: [
        {
          previousOutpoint: { transactionId: fundTxId, index: 0 },
          signatureScript: '',
          sequence: 0,
          sigOpCount: 1,
        },
      ],
      outputs: [
        {
          amount: 1000,
          scriptPublicKey: { version: 0, scriptPublicKey: `20${'44'.repeat(32)}ac` },
        },
      ],
      lockTime: 0,
    };
    const broadcast = await postJson(indexer, '/api/chain/broadcast', { transaction: kaspaTx });
    assert.equal(broadcast.status, 200);
    assert.equal(
      ((await broadcast.json()) as { txid: string }).txid,
      state.broadcastTxId,
    );
    const broadcastWire = await postJson(indexer, '/api/chain/broadcast', {
      rawTxHex: JSON.stringify({ transaction: kaspaTx }),
    });
    assert.equal(broadcastWire.status, 200);

    // 8. Fee estimation: tx mass x feerate with the 5,000 sompi floor, or bare feerate.
    const estimate = (await (
      await postJson(indexer, '/api/chain/fee-estimate', { transaction: kaspaTx })
    ).json()) as { feeSompi: number; mass: number; feerate: number };
    assert.equal(estimate.mass, 1000);
    assert.equal(estimate.feerate, 1);
    assert.equal(estimate.feeSompi, 5000);
    const rateOnly = (await (
      await postJson(indexer, '/api/chain/fee-estimate', {})
    ).json()) as { feerate: number };
    assert.equal(rateOnly.feerate, 1);

    // 9. Creator profiles accept network-correct Kaspa tip addresses only.
    const creator = await pqCrypto.generateIdentity();
    const tipAddress = generateKaspaKeypair('testnet-10').address;
    const goodProfile = await signProfile(creator, profileBody(creator.creator_id, tipAddress));
    const profileRes = await postJson(
      indexer,
      `/api/creators/${encodeURIComponent(creator.creator_id)}/profile`,
      goodProfile,
    );
    assert.equal(profileRes.status, 200);

    const badAddress = await signProfile(
      creator,
      profileBody(creator.creator_id, 'not-a-kaspa-address'),
    );
    const badRes = await postJson(
      indexer,
      `/api/creators/${encodeURIComponent(creator.creator_id)}/profile`,
      badAddress,
    );
    assert.equal(badRes.status, 400);

    const wrongNetwork = await signProfile(
      creator,
      profileBody(creator.creator_id, generateKaspaKeypair('mainnet').address),
    );
    const wrongRes = await postJson(
      indexer,
      `/api/creators/${encodeURIComponent(creator.creator_id)}/profile`,
      wrongNetwork,
    );
    assert.equal(wrongRes.status, 400);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Kaspa fee policy: on-chain anchor verification, sompi fee output and anchor reuse guard', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-fee-'));
  const { state, client } = createKaspaMock();
  let indexer: RunningIndexer | null = null;
  try {
    const feeAddress = generateKaspaKeypair('testnet-10').address;
    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer.sqlite'),
      blobDir: join(workDir, 'blobs'),
      chain: 'kaspa',
      network: 'testnet-10',
      kaspaClient: client,
      name: 'Kaspa Fee Storefront',
      policy: 'fee',
      feeAddress,
      minFeeSats: 2_500,
      approvalRequired: false,
      adminToken: 'kaspa-admin',
      listingSubmitRatePerMinute: 1000,
    });

    const creator = await pqCrypto.generateIdentity();
    // A bound anchor commits to the exact listing, so sign the paid listing before mocking its tx.
    const paid = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-fee-paid' }),
    );
    const anchorTxId = 'aa'.repeat(32);
    const paidPayloadHex = Buffer.from(
      encodeKaspaAnchorPayload({
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(paid)),
      }),
    ).toString('hex');
    const underpaidTxId = 'bb'.repeat(32);
    state.transactions.set(anchorTxId, {
      transaction_id: anchorTxId,
      payload: paidPayloadHex,
      inputs: [],
      outputs: [
        { amount: 5_000, script_public_key_address: feeAddress },
        { amount: 1_000, script_public_key_address: feeAddress },
      ],
    });
    state.transactions.set(underpaidTxId, {
      transaction_id: underpaidTxId,
      outputs: [{ amount: 100, script_public_key_address: feeAddress }],
    });

    // Fee listings must reference a real 64-hex Kaspa txid.
    const missingAnchor = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-fee-missing' }),
    );
    const missingRes = await postJson(indexer, '/api/listings', {
      signedListing: missingAnchor,
    });
    assert.equal(missingRes.status, 400);

    // A txid that the node does not know is rejected.
    const bogus = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-fee-bogus' }),
    );
    const bogusRes = await postJson(indexer, '/api/listings', {
      signedListing: bogus,
      anchorTxId: 'cc'.repeat(32),
    });
    assert.equal(bogusRes.status, 400);

    // Underpaid fee tx is rejected with 402.
    const underpaid = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-fee-underpaid' }),
    );
    const underpaidRes = await postJson(indexer, '/api/listings', {
      signedListing: underpaid,
      anchorTxId: underpaidTxId,
    });
    assert.equal(underpaidRes.status, 402);

    // Correct fee output (summed across matching outputs) and a bound payload are accepted.
    const paidRes = await postJson(indexer, '/api/listings', {
      signedListing: paid,
      anchorTxId,
    });
    assert.equal(paidRes.status, 201);
    const paidSaved = (await paidRes.json()) as {
      listing: { anchorTxId: string; feePaidSats: number };
    };
    assert.equal(paidSaved.listing.anchorTxId, anchorTxId);
    assert.equal(paidSaved.listing.feePaidSats, 6_000);

    // The same on-chain anchor cannot be reused by a different listing.
    const reused = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-fee-reused' }),
    );
    const reusedRes = await postJson(indexer, '/api/listings', {
      signedListing: reused,
      anchorTxId,
    });
    assert.equal(reusedRes.status, 409);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

/** Minimal valid random-sampled listing body (artifacts only need stable ids for validation). */
function sampledListingBody(
  creatorId: string,
  overrides: Partial<ListingBody> = {},
): ListingBody {
  const artifacts: ListingArtifact[] = [
    {
      id: 'slice-001',
      label: 'Slice 1',
      filename: 'slice-001.bin',
      keySaltHex: '11'.repeat(32),
      plaintextSha256: '22'.repeat(32),
      plaintextSizeBytes: 100,
      source: {
        sha256: '33'.repeat(32),
        sizeBytes: 100,
        mimeType: 'application/octet-stream',
        mirrors: [],
      },
    },
    {
      id: 'slice-002',
      label: 'Slice 2',
      filename: 'slice-002.bin',
      keySaltHex: '44'.repeat(32),
      plaintextSha256: '55'.repeat(32),
      plaintextSizeBytes: 100,
      source: {
        sha256: '66'.repeat(32),
        sizeBytes: 100,
        mimeType: 'application/octet-stream',
        mirrors: [],
      },
    },
  ];
  return listingBody(creatorId, {
    listingId: 'kaspa-sampled',
    title: 'Sampled Kaspa listing',
    artifacts,
    randomSampling: {
      version: 1,
      containerFormat: 'bundle',
      originalFilename: 'bundle.zip',
      originalMimeType: 'application/zip',
      sliceArtifactIds: artifacts.map((artifact) => artifact.id),
      sampleCount: 1,
    },
    ...overrides,
  });
}

/** Convert a locally-built anchor tx into the REST transaction shape the mock serves. */
function restAnchorTx(transaction: KaspaTransaction, feeAddress: string): Record<string, unknown> {
  return {
    transaction_id: computeKaspaTxId(transaction),
    payload: transaction.payload ?? '',
    is_accepted: false,
    outputs: transaction.outputs.map((output, index) => ({
      amount: Number(output.amount),
      script_public_key: output.scriptPublicKey.scriptPublicKey,
      ...(index === 0 ? { script_public_key_address: feeAddress } : {}),
    })),
  };
}

test('Kaspa fee listings require a payload-bound anchor', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-bound-'));
  const { state, client } = createKaspaMock();
  let indexer: RunningIndexer | null = null;
  try {
    const feeAddress = generateKaspaKeypair('testnet-10').address;
    const start = () =>
      startIndexerServer({
        dbPath: join(workDir, 'indexer.sqlite'),
        blobDir: join(workDir, 'blobs'),
        chain: 'kaspa',
        network: 'testnet-10',
        kaspaClient: client,
        name: 'Kaspa Bound Storefront',
        policy: 'fee',
        feeAddress,
        minFeeSats: 2_500,
        approvalRequired: false,
        adminToken: 'kaspa-admin',
        listingSubmitRatePerMinute: 1000,
      });

    indexer = await start();
    const creator = await pqCrypto.generateIdentity();

    const info = (await (
      await fetch(`${indexer.baseUrl}/api/indexer-info`)
    ).json()) as IndexerInfo;
    assert.equal(info.kaspaAnchorBinding, true);

    // Unbound fee anchor + randomSampling on create -> explicit payload-binding rejection.
    const unboundTxId = 'aa'.repeat(32);
    state.transactions.set(unboundTxId, {
      transaction_id: unboundTxId,
      payload: '',
      outputs: [{ amount: 2_500, script_public_key_address: feeAddress }],
    });
    const unboundSampled = await signListing(
      creator,
      sampledListingBody(creator.creator_id, { listingId: 'kaspa-sampled-unbound' }),
    );
    const unboundRes = await postJson(indexer, '/api/listings', {
      signedListing: unboundSampled,
      anchorTxId: unboundTxId,
    });
    assert.equal(unboundRes.status, 400);
    const unboundJson = (await unboundRes.json()) as { code?: string };
    assert.equal(unboundJson.code, 'ANCHOR_NOT_BOUND');

    // Non-sampled fee creates are gated too: a bare fee payment cannot bind content.
    const plainTxId = 'bb'.repeat(32);
    state.transactions.set(plainTxId, {
      transaction_id: plainTxId,
      payload: '',
      outputs: [{ amount: 2_500, script_public_key_address: feeAddress }],
    });
    const plain = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-plain-unbound' }),
    );
    const plainRes = await postJson(indexer, '/api/listings', {
      signedListing: plain,
      anchorTxId: plainTxId,
    });
    assert.equal(plainRes.status, 400);
    const plainJson = (await plainRes.json()) as { code?: string };
    assert.equal(plainJson.code, 'ANCHOR_NOT_BOUND');

    // A non-sampled create with a real bound HWK1 anchor is accepted and served as anchorBound=true.
    const plainBoundBody = listingBody(creator.creator_id, { listingId: 'kaspa-plain-bound' });
    const plainBound = await signListing(creator, plainBoundBody);
    const plainFunder = generateKaspaKeypair('testnet-10');
    const plainBuilt = buildKaspaAnchorTx({
      utxos: [
        {
          outpoint: { transactionId: 'bc'.repeat(32), index: 0 },
          utxoEntry: { amount: 10_000_000n, scriptPublicKey: `20${plainFunder.publicKeyHex}ac` },
        },
      ],
      privateKeyHex: plainFunder.privateKeyHex,
      feeAddress,
      storefrontFeeSompi: 2_500n,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(plainBound)),
      },
      changeAddress: plainFunder.address,
      feeSompi: 5_000n,
    });
    state.transactions.set(plainBuilt.txid, restAnchorTx(plainBuilt.transaction, feeAddress));
    const plainBoundRes = await postJson(indexer, '/api/listings', {
      signedListing: plainBound,
      anchorTxId: plainBuilt.txid,
    });
    assert.equal(plainBoundRes.status, 201);
    const plainBoundSaved = (await plainBoundRes.json()) as { listing: { anchorBound: boolean } };
    assert.equal(plainBoundSaved.listing.anchorBound, true);

    // A real locally-signed HWK1 anchor is accepted and served as anchorBound=true.
    const funder = generateKaspaKeypair('testnet-10');
    const boundBody = sampledListingBody(creator.creator_id, {
      listingId: 'kaspa-sampled-bound',
    });
    const bound = await signListing(creator, boundBody);
    const built = buildKaspaAnchorTx({
      utxos: [
        {
          outpoint: { transactionId: 'cc'.repeat(32), index: 0 },
          utxoEntry: { amount: 10_000_000n, scriptPublicKey: `20${funder.publicKeyHex}ac` },
        },
      ],
      privateKeyHex: funder.privateKeyHex,
      feeAddress,
      storefrontFeeSompi: 2_500n,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(bound)),
      },
      changeAddress: funder.address,
      feeSompi: 5_000n,
    });
    state.transactions.set(built.txid, restAnchorTx(built.transaction, feeAddress));
    const boundRes = await postJson(indexer, '/api/listings', {
      signedListing: bound,
      anchorTxId: built.txid,
    });
    assert.equal(boundRes.status, 201);
    const boundSaved = (await boundRes.json()) as { listing: { anchorBound: boolean } };
    assert.equal(boundSaved.listing.anchorBound, true);

    const fetched = (await (
      await fetch(`${indexer.baseUrl}/api/listings/kaspa-sampled-bound`)
    ).json()) as { listing: { anchorBound: boolean } };
    assert.equal(fetched.listing.anchorBound, true);

    // Revisions of a pre-gate (legacy) sampled listing are grandfathered: no payload requirement.
    const legacyBody = sampledListingBody(creator.creator_id, {
      listingId: 'kaspa-sampled-legacy',
    });
    const legacy = await signListing(creator, legacyBody);
    const legacyTxId = 'dd'.repeat(32);
    indexer.store.upsertListing({
      listingId: legacyBody.listingId,
      creatorId: creator.creator_id,
      revision: 1,
      status: 'active',
      approvalStatus: 'approved',
      anchorTxId: legacyTxId,
      anchorBound: false,
      feePaidSats: 0,
      listingSha256: sha256Hex(canonicalJson(legacy)),
      signedListing: legacy,
    });
    state.transactions.set(legacyTxId, {
      transaction_id: legacyTxId,
      payload: '',
      outputs: [],
    });
    const revision = await signListing(creator, {
      ...legacyBody,
      revision: 2,
      publishedAt: new Date().toISOString(),
    });
    const revisionRes = await postJson(indexer, '/api/listings', {
      signedListing: revision,
      anchorTxId: legacyTxId,
    });
    assert.equal(revisionRes.status, 201);
    const revisionSaved = (await revisionRes.json()) as { listing: { anchorBound: boolean } };
    assert.equal(revisionSaved.listing.anchorBound, false);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Kaspa free listings require a payload-bound anchor', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-nofee-bound-'));
  const { state, client } = createKaspaMock();
  let indexer: RunningIndexer | null = null;
  try {
    const start = () =>
      startIndexerServer({
        dbPath: join(workDir, 'indexer.sqlite'),
        blobDir: join(workDir, 'blobs'),
        chain: 'kaspa',
        network: 'testnet-10',
        kaspaClient: client,
        name: 'Kaspa Free Storefront',
        policy: 'free',
        feeAddress: null,
        minFeeSats: 0,
        approvalRequired: false,
        adminToken: 'kaspa-admin',
        listingSubmitRatePerMinute: 1000,
      });

    indexer = await start();
    const creator = await pqCrypto.generateIdentity();
    const info = (await (
      await fetch(`${indexer.baseUrl}/api/indexer-info`)
    ).json()) as IndexerInfo;
    assert.equal(info.kaspaAnchorBinding, true);

    // (a) Free-policy create with no txid is rejected: free listings still need an on-chain anchor.
    const noAnchor = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-nofee-no-anchor' }),
    );
    const noAnchorRes = await postJson(indexer, '/api/listings', { signedListing: noAnchor });
    assert.equal(noAnchorRes.status, 400);
    const noAnchorJson = (await noAnchorRes.json()) as { code?: string };
    assert.equal(noAnchorJson.code, 'ANCHOR_NOT_BOUND');

    // (b) A locally built zero-fee bound anchor (no fee output) is accepted as anchorBound=true.
    const freeBoundBody = listingBody(creator.creator_id, { listingId: 'kaspa-nofee-bound' });
    const freeBound = await signListing(creator, freeBoundBody);
    const funder = generateKaspaKeypair('testnet-10');
    const dummyFeeAddress = generateKaspaKeypair('testnet-10').address;
    const built = buildKaspaAnchorTx({
      utxos: [
        {
          outpoint: { transactionId: 'ff'.repeat(32), index: 0 },
          utxoEntry: { amount: 10_000_000n, scriptPublicKey: `20${funder.publicKeyHex}ac` },
        },
      ],
      privateKeyHex: funder.privateKeyHex,
      // Unused: a zero-fee anchor emits no storefront fee output.
      feeAddress: dummyFeeAddress,
      storefrontFeeSompi: 0n,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(freeBound)),
      },
      changeAddress: funder.address,
      feeSompi: 5_000n,
    });
    state.transactions.set(built.txid, restAnchorTx(built.transaction, dummyFeeAddress));
    const freeBoundRes = await postJson(indexer, '/api/listings', {
      signedListing: freeBound,
      anchorTxId: built.txid,
    });
    assert.equal(freeBoundRes.status, 201);
    const freeBoundSaved = (await freeBoundRes.json()) as { listing: { anchorBound: boolean } };
    assert.equal(freeBoundSaved.listing.anchorBound, true);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Kaspa anchor lookups retry freshly broadcast transactions before rejecting', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-lookup-retry-'));
  const { state, client } = createKaspaMock();
  let indexer: RunningIndexer | null = null;
  try {
    const feeAddress = generateKaspaKeypair('testnet-10').address;
    const start = (kaspaTxLookupTimeoutMs: number) =>
      startIndexerServer({
        dbPath: join(workDir, 'indexer.sqlite'),
        blobDir: join(workDir, 'blobs'),
        chain: 'kaspa',
        network: 'testnet-10',
        kaspaClient: client,
        name: 'Kaspa Lookup Retry Storefront',
        policy: 'fee',
        feeAddress,
        minFeeSats: 2_500,
        approvalRequired: false,
        adminToken: 'kaspa-admin',
        listingSubmitRatePerMinute: 1000,
        kaspaTxLookupTimeoutMs,
      });

    indexer = await start(10_000);
    const creator = await pqCrypto.generateIdentity();

    // A bound anchor that only becomes visible to the explorer 1.5s after the create arrives,
    // mirroring a transaction the wallet broadcast moments before the listing submit.
    const body = listingBody(creator.creator_id, { listingId: 'kaspa-lookup-retry' });
    const signed = await signListing(creator, body);
    const funder = generateKaspaKeypair('testnet-10');
    const built = buildKaspaAnchorTx({
      utxos: [
        {
          outpoint: { transactionId: 'dd'.repeat(32), index: 0 },
          utxoEntry: { amount: 10_000_000n, scriptPublicKey: `20${funder.publicKeyHex}ac` },
        },
      ],
      privateKeyHex: funder.privateKeyHex,
      feeAddress,
      storefrontFeeSompi: 2_500n,
      anchor: {
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex: sha256Hex(canonicalJson(signed)),
      },
      changeAddress: funder.address,
      feeSompi: 5_000n,
    });
    setTimeout(
      () => state.transactions.set(built.txid, restAnchorTx(built.transaction, feeAddress)),
      1_500,
    );
    const res = await postJson(indexer, '/api/listings', {
      signedListing: signed,
      anchorTxId: built.txid,
    });
    assert.equal(res.status, 201);
    const saved = (await res.json()) as { listing: { anchorBound: boolean } };
    assert.equal(saved.listing.anchorBound, true);

    // Once the bounded window is exhausted, a genuinely unknown txid still rejects instantly.
    await indexer.close();
    indexer = await start(0);
    const ghost = await signListing(
      creator,
      listingBody(creator.creator_id, { listingId: 'kaspa-lookup-ghost' }),
    );
    const ghostRes = await postJson(indexer, '/api/listings', {
      signedListing: ghost,
      anchorTxId: 'ee'.repeat(32),
    });
    assert.equal(ghostRes.status, 400);
    assert.match(
      ((await ghostRes.json()) as { error: string }).error,
      /anchorTxId does not exist/,
    );
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Kaspa cross-storefront mirroring: reuse HWK1 anchor with separate HWKF storefrontFeeTxId', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-mirror-fee-'));
  let indexer: Awaited<ReturnType<typeof startIndexerServer>> | null = null;
  try {
    const feeKeyA = generateKaspaKeypair('testnet-10');
    const feeKeyB = generateKaspaKeypair('testnet-10');
    const { client, state } = createKaspaMock();

    indexer = await startIndexerServer({
      dbPath: join(workDir, 'indexer-b.sqlite'),
      blobDir: join(workDir, 'blobs-b'),
      chain: 'kaspa',
      network: 'testnet-10',
      kaspaClient: client,
      name: 'Kaspa Storefront B',
      policy: 'fee',
      feeAddress: feeKeyB.address,
      minFeeSats: 3_000,
      approvalRequired: false,
      adminToken: 'kaspa-admin',
      listingSubmitRatePerMinute: 1000,
      kaspaTxLookupTimeoutMs: 0,
    });

    const creator = await pqCrypto.generateIdentity();
    const body = listingBody(creator.creator_id, { listingId: 'kaspa-portable-1' });
    const signed = await signListing(creator, body);
    const listingSha256Hex = sha256Hex(canonicalJson(signed));

    // Anchor tx originally paid Storefront A (0 sompi to Storefront B).
    const anchorTxId = 'a5'.repeat(32);
    const anchorPayloadHex = Buffer.from(
      encodeKaspaAnchorPayload({
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex,
      }),
    ).toString('hex');
    state.transactions.set(anchorTxId, {
      transaction_id: anchorTxId,
      is_accepted: true,
      accepting_block_hash: 'bb'.repeat(32),
      payload: anchorPayloadHex,
      outputs: [{ amount: 1_500, script_public_key_address: feeKeyA.address }],
    });

    // Submitting with anchor alone -> 402
    const noFeeRes = await postJson(indexer, '/api/listings', {
      signedListing: signed,
      anchorTxId,
    });
    assert.equal(noFeeRes.status, 402);

    // Separate HWKF fee tx paying Storefront B -> 201
    const feeTxIdB = 'f5'.repeat(32);
    const feePayloadHex = Buffer.from(
      encodeKaspaStorefrontFeePayload({
        creatorIdPrefixHex: creator.creator_id_prefix_hex,
        listingSha256Hex,
      }),
    ).toString('hex');
    state.transactions.set(feeTxIdB, {
      transaction_id: feeTxIdB,
      is_accepted: true,
      accepting_block_hash: 'cc'.repeat(32),
      payload: feePayloadHex,
      outputs: [{ amount: 3_000, script_public_key_address: feeKeyB.address }],
    });

    const okRes = await postJson(indexer, '/api/listings', {
      signedListing: signed,
      anchorTxId,
      storefrontFeeTxId: feeTxIdB,
    });
    assert.equal(okRes.status, 201);
    const saved = (await okRes.json()) as {
      listing: { anchorTxId: string; storefrontFeeTxId: string | null; feePaidSats: number; anchorBound: boolean };
    };
    assert.equal(saved.listing.anchorTxId, anchorTxId);
    assert.equal(saved.listing.storefrontFeeTxId, feeTxIdB);
    assert.equal(saved.listing.feePaidSats, 3_000);
    assert.equal(saved.listing.anchorBound, true);

    // Replaying the same storefrontFeeTxId for a different listing -> 409
    const body2 = listingBody(creator.creator_id, { listingId: 'kaspa-portable-2' });
    const signed2 = await signListing(creator, body2);
    const anchorTxId2 = 'a6'.repeat(32);
    state.transactions.set(anchorTxId2, {
      transaction_id: anchorTxId2,
      is_accepted: true,
      accepting_block_hash: 'dd'.repeat(32),
      payload: Buffer.from(
        encodeKaspaAnchorPayload({
          creatorIdPrefixHex: creator.creator_id_prefix_hex,
          listingSha256Hex: sha256Hex(canonicalJson(signed2)),
        }),
      ).toString('hex'),
      outputs: [{ amount: 1_500, script_public_key_address: feeKeyA.address }],
    });
    const replayRes = await postJson(indexer, '/api/listings', {
      signedListing: signed2,
      anchorTxId: anchorTxId2,
      storefrontFeeTxId: feeTxIdB,
    });
    assert.equal(replayRes.status, 409);
  } finally {
    if (indexer) await indexer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
