import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockNetworkProvider } from 'cashscript';
import {
  deriveHdPrivateNodeFromSeed,
  deriveHdPublicNode,
  encodeHdPublicKey,
} from '@bitauth/libauth';
import {
  canonicalJson,
  canonicalListingBytes,
  pqCrypto,
  sha256Hex,
  type ClaimedEscrowNotice,
  type FundedEscrowNotice,
  type ListingBody,
  type PurchaseRequestRecord,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  deriveKaspaEscrowAddress,
  deriveKaspaPayoutAddressFromXpub,
  derivePerOfferKaspaSellerKeypair,
  extractPreimageFromKaspaTx,
  generateBchKeypair,
  generateKaspaKeypair,
  isValidKaspaAddress,
  kaspaAddressToScriptPublicKey,
  KaspaRestClient,
  type KaspaKeypair,
  type KaspaNetwork,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import {
  KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
  OutboundSellerWorker,
} from './outbound-worker.js';

const KASPA_NETWORK: KaspaNetwork = 'testnet-10';
const PRICE_SATSU = 500_000;

interface RawKaspaUtxo {
  address: string;
  outpoint: { transactionId: string; index: number };
  utxoEntry: {
    amount: string;
    scriptPublicKey: { version: number; scriptPublicKey: string };
    blockDaaScore?: string;
    isCoinbase?: boolean;
  };
}

interface MockKaspaRestState {
  utxos: Map<string, RawKaspaUtxo[]>;
  acceptedTxIds: Set<string>;
  submitted: Array<{ transaction: Record<string, unknown>; allowOrphan?: boolean }>;
  mass: number;
  feerate: number;
}

interface KaspaHarness {
  baseUrl: string;
  listingId: string;
  listingBody: ListingBody;
  worker: OutboundSellerWorker;
  store: DaemonStore;
  state: MockKaspaRestState;
  sellerKem: Awaited<ReturnType<typeof pqCrypto.generateKem>>;
  kaspaRoot: KaspaKeypair;
  payoutXpub: string;
  cleanup: () => Promise<void>;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createMockKaspaClient(state: MockKaspaRestState): KaspaRestClient {
  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const path = decodeURIComponent(url.pathname);
    const method = init?.method ?? 'GET';

    if (method === 'GET' && path.startsWith('/addresses/') && path.endsWith('/utxos')) {
      const address = path.slice('/addresses/'.length, -'/utxos'.length);
      return jsonResponse(state.utxos.get(address) ?? []);
    }
    if (method === 'POST' && path === '/transactions/acceptance') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { transactionIds?: string[] };
      return jsonResponse(
        (body.transactionIds ?? []).map((transactionId) => ({
          transactionId,
          accepted: state.acceptedTxIds.has(transactionId),
        })),
      );
    }
    if (method === 'POST' && path === '/transactions/mass') {
      return jsonResponse({
        mass: state.mass,
        storage_mass: state.mass,
        compute_mass: state.mass,
      });
    }
    if (method === 'GET' && path === '/info/fee-estimate') {
      return jsonResponse({ priorityBucket: { feerate: state.feerate, estimatedSeconds: 1 } });
    }
    if (method === 'POST' && path === '/transactions') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        transaction: Record<string, unknown>;
        allowOrphan?: boolean;
      };
      state.submitted.push(body);
      return jsonResponse({ transactionId: 'ab'.repeat(32) });
    }
    return new Response(JSON.stringify({ error: `unexpected mock Kaspa route ${method} ${path}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };
  return new KaspaRestClient({ network: KASPA_NETWORK, fetchImpl });
}

async function createHarness(options?: {
  itemRefundTimeoutBlocks?: number;
  accepted?: boolean;
}): Promise<KaspaHarness> {
  const workDir = mkdtempSync(join(tmpdir(), 'hashwick-kaspa-e2e-'));
  const provider = new MockNetworkProvider();
  const creator = await pqCrypto.generateIdentity();
  const sellerKem = await pqCrypto.generateKem();
  const sellerRootKey = generateBchKeypair('chipnet');
  const kaspaRoot = generateKaspaKeypair(KASPA_NETWORK);
  const sellerFunder = generateBchKeypair('chipnet');

  const hdPriv = deriveHdPrivateNodeFromSeed(new Uint8Array(32).fill(0x6b));
  const hdPub = deriveHdPublicNode(hdPriv);
  const xpubResult = encodeHdPublicKey({ network: 'mainnet', node: hdPub });
  assert.ok(typeof xpubResult !== 'string');
  const payoutXpub = xpubResult.hdPublicKey;

  const indexer = await startIndexerServer({
    dbPath: join(workDir, 'indexer.sqlite'),
    blobDir: join(workDir, 'indexer-blobs'),
    network: 'chipnet',
    name: 'Kaspa Test Storefront',
    policy: 'free',
    feeAddress: null,
    minFeeSats: 0,
    approvalRequired: false,
    adminToken: 'kaspa-secret',
  });

  const store = new DaemonStore(join(workDir, 'seller.sqlite'));
  const state: MockKaspaRestState = {
    utxos: new Map(),
    acceptedTxIds: new Set(),
    submitted: [],
    mass: 10_000,
    feerate: 2,
  };
  const kaspaClient = createMockKaspaClient(state);

  const listingId = 'kaspa-kaspa-zine';
  const listingBody: ListingBody = {
    version: 1,
    listingId,
    revision: 1,
    status: 'active',
    creatorId: creator.creator_id,
    creatorName: 'Kaspa Author',
    verifiedDomain: null,
    sellerKemPubkeyHex: sellerKem.encaps_key_hex,
    title: 'Kaspa Zine',
    subtitle: 'Settled on the block DAG',
    description: 'Tests the Kaspa seller claim path end-to-end.',
    category: 'Books & Zines',
    formatSummary: 'PDF',
    contents: ['zine.pdf'],
    priceSats: PRICE_SATSU,
    fulfillment: {
      mode: 'manual',
      daemonEndpoint: null,
      typicalWaitLabel: '~10 s',
      refundTimeoutBlocks:
        options?.itemRefundTimeoutBlocks ?? KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
    },
    masterKeyCommitment: '',
    archive: {
      sha256: '',
      sizeBytes: 0,
      mimeType: 'application/octet-stream',
      mirrors: [],
    },
    cover: null,
    previews: [],
    publishedAt: new Date().toISOString(),
  };

  const plaintext = Buffer.from('Kaspa test payload — x-only Schnorr escrow claim!', 'utf8');
  const enc = await pqCrypto.encryptArchive(plaintext);
  const ciphertextBytes = Buffer.from(enc.ciphertext_hex, 'hex');
  const blobRes = await fetch(`${indexer.baseUrl}/api/blobs`, {
    method: 'POST',
    body: ciphertextBytes,
  });
  assert.equal(blobRes.status, 201);

  listingBody.masterKeyCommitment = enc.h_master_hex;
  listingBody.archive = {
    sha256: enc.ciphertext_sha256,
    sizeBytes: ciphertextBytes.length,
    mimeType: 'application/octet-stream',
    mirrors: [`${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`],
  };

  const { signature_hex: listingSig } = await pqCrypto.sign(
    creator.public_key_hex,
    creator.secret_key_hex,
    canonicalListingBytes(listingBody),
  );
  const signedListing: SignedListing = {
    body: listingBody,
    creatorPublicKeyHex: creator.public_key_hex,
    signatureHex: listingSig,
  };

  provider.addUtxo(sellerFunder.p2pkhAddress, {
    txid: '30'.repeat(32),
    vout: 0,
    satoshis: 100_000n,
  });
  const anchorTx = await buildAnchorTx({
    provider,
    sellerPrivateKey: sellerFunder.privateKey,
    sellerUtxos: await provider.getUtxos(sellerFunder.p2pkhAddress),
    changeAddress: sellerFunder.p2pkhAddress,
    anchor: {
      creatorIdPrefixHex: creator.creator_id_prefix_hex,
      listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
    },
  }).send();
  const submitRes = await fetch(`${indexer.baseUrl}/api/listings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      signedListing,
      anchorTxHex: anchorTx.hex,
      anchorTxId: anchorTx.txid,
    }),
  });
  assert.equal(submitRes.status, 201);

  store.upsertCatalogItem({
    listingId,
    revision: 1,
    priceSats: PRICE_SATSU,
    fulfillmentMode: 'instant',
    refundTimeoutBlocks:
      options?.itemRefundTimeoutBlocks ?? KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
    kMasterHex: enc.k_master_hex,
    hMasterHex: enc.h_master_hex,
    ciphertextSha256: enc.ciphertext_sha256,
  });

  const worker = new OutboundSellerWorker({
    indexerUrl: indexer.baseUrl,
    store,
    chain: 'kaspa',
    network: KASPA_NETWORK,
    kaspaClient,
    creatorId: creator.creator_id,
    creatorPublicKeyHex: creator.public_key_hex,
    creatorSecretKeyHex: creator.secret_key_hex,
    sellerBchPrivateKeyHex: sellerRootKey.privateKeyHex,
    sellerBchPublicKeyHex: sellerRootKey.publicKeyHex,
    sellerKaspaPrivateKeyHex: kaspaRoot.privateKeyHex,
    sellerKaspaPublicKeyHex: kaspaRoot.publicKeyHex,
    payoutAddress: '',
    payoutXpub,
    sellerKemEncapsKeyHex: sellerKem.encaps_key_hex,
    sellerKemDecapsKeyHex: sellerKem.decaps_key_hex,
    defaultMode: 'instant',
    kaspaUtxoRetryAttempts: 1,
    kaspaUtxoRetryDelayMs: 0,
  });

  return {
    baseUrl: indexer.baseUrl,
    listingId,
    listingBody,
    worker,
    store,
    state,
    sellerKem,
    kaspaRoot,
    payoutXpub,
    cleanup: async () => {
      store.close();
      await indexer.close();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

async function createPurchaseRequest(
  baseUrl: string,
  listingId: string,
  buyerKemPubkeyHex: string,
): Promise<PurchaseRequestRecord> {
  const res = await fetch(`${baseUrl}/api/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      listingId,
      buyerKemPubkeyHex,
      purchaseMode: 'manual',
    }),
  });
  assert.equal(res.status, 201);
  const { request } = (await res.json()) as { request: PurchaseRequestRecord };
  return request;
}

async function sealOffer(
  worker: OutboundSellerWorker,
  request: PurchaseRequestRecord,
  buyerKemDecapsKeyHex: string,
): Promise<{ offered: PurchaseRequestRecord; signedOffer: SignedWrappedOffer }> {
  const offered = await worker.sealOfferForRequest(request);
  assert.ok(offered.sealedOfferEnvelope);
  const opened = await pqCrypto.openEnvelope(
    buyerKemDecapsKeyHex,
    offered.sealedOfferEnvelope,
  );
  const signedOffer = JSON.parse(Buffer.from(opened).toString('utf8')) as SignedWrappedOffer;
  return { offered, signedOffer };
}

async function fundKaspaEscrow(params: {
  harness: KaspaHarness;
  request: PurchaseRequestRecord;
  signedOffer: SignedWrappedOffer;
  buyerKaspa: KaspaKeypair;
  accepted: boolean;
}): Promise<{ fundedReq: PurchaseRequestRecord; escrowAddress: string; fundTxId: string }> {
  const { harness, request, signedOffer, buyerKaspa, accepted } = params;
  const escrow = deriveKaspaEscrowAddress({
    buyerPubkeyHex: buyerKaspa.publicKeyHex,
    sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
    hashLockHex: signedOffer.body.hashLockHex,
    refundTimeoutDaaScores: signedOffer.body.refundTimeoutBlocks,
    network: KASPA_NETWORK,
  });
  const script = kaspaAddressToScriptPublicKey(escrow.escrowAddress);
  const fundTxId = `${(0x40 + harness.state.utxos.size).toString(16)}`.repeat(32);
  harness.state.utxos.set(escrow.escrowAddress, [
    {
      address: escrow.escrowAddress,
      outpoint: { transactionId: fundTxId, index: 0 },
      utxoEntry: {
        amount: String(signedOffer.body.priceSats),
        scriptPublicKey: { version: 0, scriptPublicKey: script.scriptHex },
      },
    },
  ]);
  if (accepted) harness.state.acceptedTxIds.add(fundTxId);

  const notice: FundedEscrowNotice = {
    version: 1,
    requestId: request.requestId,
    offerId: signedOffer.body.offerId,
    escrowAddress: escrow.escrowAddress,
    escrowTxId: fundTxId,
    escrowVout: 0,
    buyerPubkeyHex: buyerKaspa.publicKeyHex,
    hashLockHex: signedOffer.body.hashLockHex,
    amountSats: signedOffer.body.priceSats,
    refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
  };
  const sealedFundingEnvelope = await pqCrypto.sealEnvelope(
    harness.sellerKem.encaps_key_hex,
    Buffer.from(JSON.stringify(notice), 'utf8'),
  );
  const fundRes = await fetch(
    `${harness.baseUrl}/api/requests/${request.requestId}/fund`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sealedFundingEnvelope,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
      }),
    },
  );
  assert.equal(fundRes.status, 200);
  const { request: fundedReq } = (await fundRes.json()) as {
    request: PurchaseRequestRecord;
  };
  return { fundedReq, escrowAddress: escrow.escrowAddress, fundTxId };
}

async function fetchRequest(
  baseUrl: string,
  requestId: string,
): Promise<PurchaseRequestRecord> {
  const res = await fetch(`${baseUrl}/api/requests/${requestId}`);
  assert.equal(res.status, 200);
  const { request } = (await res.json()) as { request: PurchaseRequestRecord };
  return request;
}

test('KASPA E2E: per-offer Schnorr key + P2SH escrow -> accepted UTXO -> dynamic fee claim -> sealed preimage reveal', async () => {
  const harness = await createHarness({
    itemRefundTimeoutBlocks: KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
    accepted: true,
  });
  try {
    const buyerKem = await pqCrypto.generateKem();
    const buyerKaspa = generateKaspaKeypair(KASPA_NETWORK);

    const request = await createPurchaseRequest(
      harness.baseUrl,
      harness.listingId,
      buyerKem.encaps_key_hex,
    );
    const { signedOffer } = await sealOffer(
      harness.worker,
      request,
      buyerKem.decaps_key_hex,
    );
    const body = signedOffer.body as SignedWrappedOffer['body'] & {
      sellerPubkeyHex?: string;
    };

    // Offer carries a fresh x-only BIP-340 Schnorr key (64 hex), not a 33-byte BCH key.
    assert.match(body.sellerBchPubkeyHex, /^[0-9a-f]{64}$/);
    assert.equal(body.sellerPubkeyHex, body.sellerBchPubkeyHex);
    assert.equal(
      body.sellerBchPubkeyHex,
      derivePerOfferKaspaSellerKeypair(
        harness.kaspaRoot.privateKeyHex,
        body.offerId,
        KASPA_NETWORK,
      ).publicKeyHex,
    );
    assert.equal(body.refundTimeoutBlocks, KASPA_DEFAULT_REFUND_TIMEOUT_DAA);

    // xpub payoutAddress is deferred until claim() time so unfunded offers cannot burn gap-limit indices.
    assert.equal(body.payoutAddress, undefined);
    const expectedPayout = deriveKaspaPayoutAddressFromXpub(
      harness.payoutXpub,
      0,
      KASPA_NETWORK,
    );
    assert.ok(expectedPayout.startsWith('kaspatest:q'));
    assert.equal(isValidKaspaAddress(expectedPayout, KASPA_NETWORK), true);

    // P2SH escrow address uses the Kaspa script-hash version.
    const escrow = deriveKaspaEscrowAddress({
      buyerPubkeyHex: buyerKaspa.publicKeyHex,
      sellerPubkeyHex: body.sellerBchPubkeyHex,
      hashLockHex: body.hashLockHex,
      refundTimeoutDaaScores: body.refundTimeoutBlocks,
      network: KASPA_NETWORK,
    });
    assert.ok(escrow.escrowAddress.startsWith('kaspatest:p'));

    const { fundedReq, fundTxId } = await fundKaspaEscrow({
      harness,
      request,
      signedOffer,
      buyerKaspa,
      accepted: true,
    });
    assert.equal(fundedReq.status, 'funded');

    const claim = await harness.worker.claimFundedRequest(fundedReq);
    assert.equal(claim.status, 'claimed');
    if (claim.status !== 'claimed') throw new Error('expected claimed');

    // Indexer stores only the sealed claim envelope (no plaintext claim txid/hex).
    assert.equal(claim.request.claimTxId, null);
    assert.equal(claim.request.claimTxHex, null);
    assert.ok(claim.request.sealedClaimEnvelope);

    // The Kaspa REST client received exactly one signed claim submission.
    assert.equal(harness.state.submitted.length, 1);
    const submission = harness.state.submitted[0];
    assert.equal(submission.allowOrphan, false);
    const submittedTx = submission.transaction as {
      inputs: Array<{
        previousOutpoint: { transactionId: string; index: number };
        signatureScript?: string;
      }>;
      outputs: Array<{ amount: number; scriptPublicKey: { scriptPublicKey: string } }>;
    };
    assert.equal(submittedTx.inputs[0].previousOutpoint.transactionId, fundTxId);
    // mass 10,000 * feerate 2 * 1.25 safety = 25,000 sompi fee.
    assert.equal(submittedTx.outputs[0].amount, PRICE_SATSU - 25_000);
    assert.equal(
      submittedTx.outputs[0].scriptPublicKey.scriptPublicKey,
      kaspaAddressToScriptPublicKey(expectedPayout).scriptHex,
    );

    // The claim reveals the exact preimage and its SHA-256 matches the offer hash lock.
    const submittedPreimage = extractPreimageFromKaspaTx(
      submittedTx,
      body.hashLockHex,
    );
    assert.ok(submittedPreimage);
    const submittedPreimageHex = Buffer.from(submittedPreimage).toString('hex');
    assert.equal(sha256Hex(submittedPreimage), body.hashLockHex);
    assert.equal(
      submittedPreimageHex,
      harness.store.getSession(body.offerId)!.preimageTHex,
    );

    // Buyer unseals the claim envelope locally, extracts the preimage, and decrypts the archive.
    const openedClaim = await pqCrypto.openEnvelope(
      buyerKem.decaps_key_hex,
      claim.request.sealedClaimEnvelope!,
    );
    const claimNotice = JSON.parse(
      Buffer.from(openedClaim).toString('utf8'),
    ) as ClaimedEscrowNotice & { preimageTHex?: string };
    assert.equal(claimNotice.claimTxId, claim.claimTxId);
    assert.equal(claimNotice.preimageTHex, submittedPreimageHex);
    const buyerPreimage = extractPreimageFromKaspaTx(
      JSON.parse(claimNotice.claimTxHex) as {
        inputs?: Array<{ signatureScript?: string }>;
      },
      body.hashLockHex,
    );
    assert.ok(buyerPreimage);
    const buyerPreimageHex = Buffer.from(buyerPreimage).toString('hex');
    assert.equal(sha256Hex(buyerPreimage), body.hashLockHex);
    assert.equal(buyerPreimageHex, submittedPreimageHex);

    const kMasterHex = await pqCrypto.unwrapKey(
      body.wrappedKeyHex,
      buyerPreimageHex,
      harness.listingBody.masterKeyCommitment,
    );
    assert.equal(kMasterHex, harness.store.getCatalogItem(harness.listingId)!.kMasterHex);
  } finally {
    await harness.cleanup();
  }
});

test('KASPA finality: an unaccepted UTXO reports waiting_confirm, then claims cleanly once accepted', async () => {
  const harness = await createHarness({
    itemRefundTimeoutBlocks: KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
    accepted: false,
  });
  try {
    const buyerKem = await pqCrypto.generateKem();
    const buyerKaspa = generateKaspaKeypair(KASPA_NETWORK);
    const request = await createPurchaseRequest(
      harness.baseUrl,
      harness.listingId,
      buyerKem.encaps_key_hex,
    );
    const { signedOffer } = await sealOffer(
      harness.worker,
      request,
      buyerKem.decaps_key_hex,
    );
    const { fundedReq, fundTxId } = await fundKaspaEscrow({
      harness,
      request,
      signedOffer,
      buyerKaspa,
      accepted: false,
    });

    const waiting = await harness.worker.claimFundedRequest(fundedReq);
    assert.equal(waiting.status, 'waiting_confirmation');
    if (waiting.status !== 'waiting_confirmation') throw new Error('expected waiting');
    assert.match(waiting.message, /Kaspa escrow transaction detected/i);
    assert.equal(harness.state.submitted.length, 0);

    // The indexer records the creator-signed waiting_confirm status note.
    const waitingReq = await fetchRequest(harness.baseUrl, fundedReq.requestId);
    assert.equal(waitingReq.status, 'waiting_confirm');
    assert.match(waitingReq.statusNote ?? '', /Kaspa escrow transaction detected/i);

    // Once the UTXO is accepted on-chain, the next poll claims it without any 0-conf DSP.
    harness.state.acceptedTxIds.add(fundTxId);
    const claimed = await harness.worker.claimFundedRequest(waitingReq);
    assert.equal(claimed.status, 'claimed');
    if (claimed.status !== 'claimed') throw new Error('expected claimed');
    assert.equal(harness.state.submitted.length, 1);

    const submittedPreimage = extractPreimageFromKaspaTx(
      harness.state.submitted[0].transaction as {
        inputs?: Array<{ signatureScript?: string }>;
      },
      signedOffer.body.hashLockHex,
    );
    assert.ok(submittedPreimage);
    assert.equal(
      Buffer.from(submittedPreimage).toString('hex'),
      harness.store.getSession(signedOffer.body.offerId)!.preimageTHex,
    );
  } finally {
    await harness.cleanup();
  }
});

test('KASPA payouts: payoutXpub derives unique unlinkable kaspatest:q addresses and safe DAA timeouts per offer', async () => {
  const harness = await createHarness({ itemRefundTimeoutBlocks: 144 });
  try {
    const buyerKemA = await pqCrypto.generateKem();
    const buyerKemB = await pqCrypto.generateKem();
    const requestA = await createPurchaseRequest(
      harness.baseUrl,
      harness.listingId,
      buyerKemA.encaps_key_hex,
    );
    const requestB = await createPurchaseRequest(
      harness.baseUrl,
      harness.listingId,
      buyerKemB.encaps_key_hex,
    );
    const saleA = await sealOffer(
      harness.worker,
      requestA,
      buyerKemA.decaps_key_hex,
    );
    const saleB = await sealOffer(
      harness.worker,
      requestB,
      buyerKemB.decaps_key_hex,
    );

    // 144 is a BCH block count, not a Kaspa DAA timeout — fall back to 1 hour.
    assert.equal(
      saleA.signedOffer.body.refundTimeoutBlocks,
      KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
    );
    assert.equal(
      saleB.signedOffer.body.refundTimeoutBlocks,
      KASPA_DEFAULT_REFUND_TIMEOUT_DAA,
    );

    // xpub payout addresses are omitted at offer time and only allocated at claim() time.
    assert.equal(saleA.signedOffer.body.payoutAddress, undefined);
    assert.equal(saleB.signedOffer.body.payoutAddress, undefined);
    assert.equal(harness.store.getNextPayoutIndex(), 0);

    // An unfunded spam offer must not consume a payout index.
    const spamKem = await pqCrypto.generateKem();
    const spamReq = await createPurchaseRequest(
      harness.baseUrl,
      harness.listingId,
      spamKem.encaps_key_hex,
    );
    await sealOffer(harness.worker, spamReq, spamKem.decaps_key_hex);
    assert.equal(harness.store.getNextPayoutIndex(), 0);

    // Claiming saleA and saleB allocates sequential indices 0 and 1.
    const buyerKaspaA = generateKaspaKeypair(KASPA_NETWORK);
    const buyerKaspaB = generateKaspaKeypair(KASPA_NETWORK);
    const fundedA = await fundKaspaEscrow({
      harness,
      request: requestA,
      signedOffer: saleA.signedOffer,
      buyerKaspa: buyerKaspaA,
      accepted: true,
    });
    const fundedB = await fundKaspaEscrow({
      harness,
      request: requestB,
      signedOffer: saleB.signedOffer,
      buyerKaspa: buyerKaspaB,
      accepted: true,
    });
    const claimA = await harness.worker.claimFundedRequest(fundedA.fundedReq);
    const claimB = await harness.worker.claimFundedRequest(fundedB.fundedReq);
    assert.equal(claimA.status, 'claimed');
    assert.equal(claimB.status, 'claimed');

    const payoutA = harness.store.getSession(saleA.signedOffer.body.offerId)?.payoutAddress ?? '';
    const payoutB = harness.store.getSession(saleB.signedOffer.body.offerId)?.payoutAddress ?? '';
    assert.equal(payoutA, deriveKaspaPayoutAddressFromXpub(harness.payoutXpub, 0, KASPA_NETWORK));
    assert.equal(payoutB, deriveKaspaPayoutAddressFromXpub(harness.payoutXpub, 1, KASPA_NETWORK));
    assert.notEqual(payoutA, payoutB);
    assert.ok(payoutA.startsWith('kaspatest:q'));
    assert.ok(payoutB.startsWith('kaspatest:q'));
    assert.equal(isValidKaspaAddress(payoutA, KASPA_NETWORK), true);
    assert.equal(isValidKaspaAddress(payoutB, KASPA_NETWORK), true);
    assert.equal(harness.store.getNextPayoutIndex(), 2);

    // Per-offer seller keys stay unique as well.
    assert.notEqual(
      saleA.signedOffer.body.sellerBchPubkeyHex,
      saleB.signedOffer.body.sellerBchPubkeyHex,
    );
    assert.match(saleA.signedOffer.body.sellerBchPubkeyHex, /^[0-9a-f]{64}$/);
    assert.match(saleB.signedOffer.body.sellerBchPubkeyHex, /^[0-9a-f]{64}$/);
  } finally {
    await harness.cleanup();
  }
});
