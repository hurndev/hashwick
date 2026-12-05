import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { ElectrumNetworkProvider } from 'cashscript';
import {
  canonicalJson,
  canonicalListingBytes,
  pqCrypto,
  sha256Hex,
  type ListingBody,
  type SignedListing,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildFundEscrowTx,
  buildRefundEscrowTx,
  createHashLockEscrow,
  extractPreimageFromClaimTx,
  generateBchKeypair,
  keypairFromPrivateKey,
  type BchNetwork,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import { startIndexerServer } from '@hashwick/indexer';
import { DaemonStore } from './store.js';
import { OutboundSellerWorker } from './outbound-worker.js';

interface SavedChipnetWallet {
  createdAt: string;
  funderPrivKeyHex: string;
  funderAddress: string;
  sellerHotPrivKeyHex: string;
  sellerColdAddress: string;
  storefrontFeeAddress: string;
  creatorIdentity: {
    creator_id: string;
    creator_id_prefix_hex: string;
    public_key_hex: string;
    secret_key_hex: string;
  };
}

const ROOT_DIR = resolve(process.cwd());
const NETWORK: BchNetwork = process.env.HASHWICK_NETWORK === 'mainnet' ? 'mainnet' : 'chipnet';
const BIND_HOST = process.env.HASHWICK_HOST ?? '127.0.0.1';
const WALLET_PATH = resolve(
  ROOT_DIR,
  NETWORK === 'mainnet' ? '.mainnet-wallet.json' : '.chipnet-wallet.json',
);
const DATA_DIR = resolve(ROOT_DIR, `data/${NETWORK}-live`);
const INDEXER_PORT = Number(process.env.HASHWICK_INDEXER_PORT ?? 4787);
const WALLET_BRIDGE_PORT = Number(process.env.HASHWICK_WALLET_PORT ?? 4789);
const ADMIN_TOKEN = process.env.HASHWICK_ADMIN_TOKEN ?? 'chipnet-dev-admin';
const APPROVAL_REQUIRED = process.env.HASHWICK_APPROVAL_REQUIRED === 'true';

async function loadOrCreateWallet(): Promise<SavedChipnetWallet> {
  if (existsSync(WALLET_PATH)) {
    return JSON.parse(readFileSync(WALLET_PATH, 'utf8')) as SavedChipnetWallet;
  }
  const funder = generateBchKeypair(NETWORK);
  const sellerHot = generateBchKeypair(NETWORK);
  const sellerCold = generateBchKeypair(NETWORK);
  const storefrontFee = generateBchKeypair(NETWORK);
  const creatorIdentity = await pqCrypto.generateIdentity();
  const saved: SavedChipnetWallet = {
    createdAt: new Date().toISOString(),
    funderPrivKeyHex: funder.privateKeyHex,
    funderAddress: funder.p2pkhAddress,
    sellerHotPrivKeyHex: sellerHot.privateKeyHex,
    sellerColdAddress: sellerCold.p2pkhAddress,
    storefrontFeeAddress: storefrontFee.p2pkhAddress,
    creatorIdentity: {
      creator_id: creatorIdentity.creator_id,
      creator_id_prefix_hex: creatorIdentity.creator_id_prefix_hex,
      public_key_hex: creatorIdentity.public_key_hex,
      secret_key_hex: creatorIdentity.secret_key_hex,
    },
  };
  writeFileSync(WALLET_PATH, JSON.stringify(saved, null, 2), { mode: 0o600 });
  return saved;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-admin-token',
  });
  res.end(JSON.stringify(body));
}

async function readJson<T>(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Body too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

async function main() {
  const wallet = await loadOrCreateWallet();
  const provider = new ElectrumNetworkProvider(NETWORK);
  const funder = keypairFromPrivateKey(Buffer.from(wallet.funderPrivKeyHex, 'hex'), NETWORK);
  const sellerHot = keypairFromPrivateKey(Buffer.from(wallet.sellerHotPrivKeyHex, 'hex'), NETWORK);

  const electrumClient: ZeroConfElectrumClient = {
    async request(method: string, ...params: unknown[]) {
      return provider.performRequest(method, ...(params as Array<string | number | boolean>));
    },
  };

  const indexer = await startIndexerServer(
    {
      dbPath: resolve(DATA_DIR, 'indexer.sqlite'),
      blobDir: resolve(DATA_DIR, 'indexer-blobs'),
      network: NETWORK,
      name: NETWORK === 'mainnet' ? 'Hashwick Mainnet Flagship' : 'Hashwick Chipnet Flagship',
      policy: 'fee',
      feeAddress: wallet.storefrontFeeAddress,
      minFeeSats: 2_000,
      approvalRequired: APPROVAL_REQUIRED,
      adminToken: ADMIN_TOKEN,
      provider,
      host: BIND_HOST,
    },
    INDEXER_PORT,
  );

  // Seller's private local key vault (k_master + preimages NEVER leave this local SQLite DB!)
  const sellerStore = new DaemonStore(resolve(DATA_DIR, 'daemon.sqlite'));

  // Seed two unified PQ-signed listings on first boot:
  //   1) Amber Telemetry (served by outbound auto-worker -> Instant while online, Manual if toggled off)
  //   2) Field Notes on Sovereign Protocols (kept manual by default to demo offline PQ-sealed approval)
  const manualDemoIds = new Set<string>(['sovereign-protocols']);

  if (indexer.store.listListings({ includePending: true }).length === 0) {
    console.log(
      'Seeding initial live Chipnet catalog (unified PQ-sealed mailbox · zero port forwarding)...',
    );

    // A. Amber Telemetry
    const autoPayload = new TextEncoder().encode(
      'HASHWICK — Amber Telemetry (Kestrel Tape Lab)\n' +
        '24-bit / 48kHz Master Archive — Decrypted via blind PQ-sealed mailbox + BCH OP_SHA256 swap!\n',
    );
    const autoEnc = await pqCrypto.encryptArchive(autoPayload);
    const autoCt = Buffer.from(autoEnc.ciphertext_hex, 'hex');
    indexer.blobs.put(autoCt);
    sellerStore.upsertCatalogItem({
      listingId: 'amber-telemetry',
      revision: 1,
      priceSats: 5_000,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 144,
      kMasterHex: autoEnc.k_master_hex,
      hMasterHex: autoEnc.h_master_hex,
      ciphertextSha256: autoEnc.ciphertext_sha256,
    });
    const autoBody: ListingBody = {
      version: 1,
      listingId: 'amber-telemetry',
      revision: 1,
      status: 'active',
      creatorId: wallet.creatorIdentity.creator_id,
      creatorName: 'Kestrel Tape Lab',
      verifiedDomain: 'kestrel.audio',
      sellerBchPubkeyHex: sellerHot.publicKeyHex,
      payoutAddress: wallet.sellerColdAddress,
      title: 'Amber Telemetry',
      subtitle: 'Nine analog synth & tape-loop studies recorded straight to 1/4-inch reel.',
      description:
        'Live BCH release using Hashwick’s blind PQ-sealed mailbox. Instant while the seller’s lightweight server is online; reverts to manual approval when offline.',
      category: 'Music',
      formatSummary: '24-bit FLAC + Manifest',
      contents: ['01. Cold Filament (FLAC)', '02. Relay Switching (FLAC)', 'Liner Notes PDF'],
      priceSats: 5_000,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: null,
        typicalWaitLabel: '~5 seconds',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: autoEnc.h_master_hex,
      archive: {
        sha256: autoEnc.ciphertext_sha256,
        sizeBytes: autoCt.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer.baseUrl}/blobs/${autoEnc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };
    const { signature_hex: autoSig } = await pqCrypto.sign(
      wallet.creatorIdentity.public_key_hex,
      wallet.creatorIdentity.secret_key_hex,
      canonicalListingBytes(autoBody),
    );
    const signedAuto: SignedListing = {
      body: autoBody,
      creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
      signatureHex: autoSig,
    };
    indexer.store.upsertListing({
      listingId: autoBody.listingId,
      creatorId: autoBody.creatorId,
      revision: 1,
      status: 'active',
      approvalStatus: 'approved',
      anchorTxId: '75d522b78183014f7e7e6594b92e035c492c15a2c856852e067c671d57eb2180',
      feePaidSats: 2_000,
      listingSha256: sha256Hex(canonicalJson(signedAuto)),
      signedListing: signedAuto,
    });

    // B. Field Notes on Sovereign Protocols (manual approval demo — NO plaintext offers on indexer!)
    const manPayload = new TextEncoder().encode(
      'HASHWICK — Field Notes on Sovereign Protocols (Linnea Lindholm)\n' +
        'DRM-Free Edition — Approved & sealed end-to-end with ML-KEM-768 via Seller Dashboard!\n',
    );
    const manEnc = await pqCrypto.encryptArchive(manPayload);
    const manCt = Buffer.from(manEnc.ciphertext_hex, 'hex');
    indexer.blobs.put(manCt);
    sellerStore.upsertCatalogItem({
      listingId: 'sovereign-protocols',
      revision: 1,
      priceSats: 6_000,
      fulfillmentMode: 'instant',
      refundTimeoutBlocks: 288,
      kMasterHex: manEnc.k_master_hex,
      hMasterHex: manEnc.h_master_hex,
      ciphertextSha256: manEnc.ciphertext_sha256,
    });
    const manBody: ListingBody = {
      version: 1,
      listingId: 'sovereign-protocols',
      revision: 1,
      status: 'active',
      creatorId: wallet.creatorIdentity.creator_id,
      creatorName: 'Linnea Lindholm',
      verifiedDomain: 'linnea.press',
      sellerBchPubkeyHex: sellerHot.publicKeyHex,
      payoutAddress: wallet.sellerColdAddress,
      title: 'Field Notes on Sovereign Protocols',
      subtitle: 'A practical handbook on peer-to-peer cryptography and post-quantum design.',
      description:
        'Manual-approval demo listing (seller server offline). Request purchase with zero BCH locked, approve & seal in Seller Dashboard, pay escrow, then claim to unlock.',
      category: 'Books & Zines',
      formatSummary: 'EPUB + PDF',
      contents: ['Typeset PDF (264 pages)', 'DRM-free EPUB 3', 'Protocol test vectors'],
      priceSats: 6_000,
      fulfillment: {
        mode: 'manual',
        daemonEndpoint: null,
        typicalWaitLabel: '~2 hours',
        refundTimeoutBlocks: 288,
      },
      masterKeyCommitment: manEnc.h_master_hex,
      archive: {
        sha256: manEnc.ciphertext_sha256,
        sizeBytes: manCt.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${indexer.baseUrl}/blobs/${manEnc.ciphertext_sha256}`],
      },
      cover: null,
      previews: [],
      publishedAt: new Date().toISOString(),
    };
    const { signature_hex: manSig } = await pqCrypto.sign(
      wallet.creatorIdentity.public_key_hex,
      wallet.creatorIdentity.secret_key_hex,
      canonicalListingBytes(manBody),
    );
    const signedMan: SignedListing = {
      body: manBody,
      creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
      signatureHex: manSig,
    };
    indexer.store.upsertListing({
      listingId: manBody.listingId,
      creatorId: manBody.creatorId,
      revision: 1,
      status: 'active',
      approvalStatus: 'approved',
      anchorTxId: '75d522b78183014f7e7e6594b92e035c492c15a2c856852e067c671d57eb2180',
      feePaidSats: 2_000,
      listingSha256: sha256Hex(canonicalJson(signedMan)),
      signedListing: signedMan,
    });
    console.log('Seeded unified live Chipnet listings (zero plaintext offers on indexer).');
  }

  // Migrate any legacy seeded amber-telemetry blob mirror that pointed at old :4788 port
  const existingAmber = indexer.store.getListing('amber-telemetry');
  if (
    existingAmber &&
    existingAmber.signedListing.body.archive.mirrors[0]?.includes(':4788/')
  ) {
    const sha = existingAmber.signedListing.body.archive.sha256;
    const legacyBlobPath = resolve(DATA_DIR, 'daemon-blobs', sha);
    if (!indexer.blobs.get(sha) && existsSync(legacyBlobPath)) {
      indexer.blobs.put(readFileSync(legacyBlobPath));
    }
    const updatedBody: ListingBody = {
      ...existingAmber.signedListing.body,
      fulfillment: {
        ...existingAmber.signedListing.body.fulfillment,
        daemonEndpoint: null,
      },
      archive: {
        ...existingAmber.signedListing.body.archive,
        mirrors: [`${indexer.baseUrl}/blobs/${sha}`],
      },
    };
    const { signature_hex } = await pqCrypto.sign(
      wallet.creatorIdentity.public_key_hex,
      wallet.creatorIdentity.secret_key_hex,
      canonicalListingBytes(updatedBody),
    );
    const resigned: SignedListing = {
      body: updatedBody,
      creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
      signatureHex: signature_hex,
    };
    indexer.store.upsertListing({
      ...existingAmber,
      listingSha256: sha256Hex(canonicalJson(resigned)),
      signedListing: resigned,
    });
  }

  // Lightweight Outbound-Only Seller Worker (ZERO inbound listening port!)
  const worker = new OutboundSellerWorker({
    indexerUrl: indexer.baseUrl,
    store: sellerStore,
    provider,
    electrumClient,
    dsProofWaitMs: 3500,
    creatorId: wallet.creatorIdentity.creator_id,
    creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
    creatorSecretKeyHex: wallet.creatorIdentity.secret_key_hex,
    sellerBchPrivateKeyHex: sellerHot.privateKeyHex,
    sellerBchPublicKeyHex: sellerHot.publicKeyHex,
    payoutAddress: wallet.sellerColdAddress,
    defaultMode: 'instant',
    autoListingFilter: (listingId) => !manualDemoIds.has(listingId),
  });
  await worker.start();

  // Local-only Chipnet Wallet & Seller Dashboard Bridge (127.0.0.1:4789)
  const walletServer = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/api/wallet/status') {
        const [height, utxos, coldUtxos] = await Promise.all([
          provider.getBlockHeight(),
          provider.getUtxos(funder.p2pkhAddress),
          provider.getUtxos(wallet.sellerColdAddress),
        ]);
        const balanceSats = utxos.reduce((s, u) => s + u.satoshis, 0n);
        const coldBalanceSats = coldUtxos.reduce((s, u) => s + u.satoshis, 0n);
        sendJson(res, 200, {
          network: NETWORK,
          blockHeight: height,
          funderAddress: funder.p2pkhAddress,
          buyerPubkeyHex: funder.publicKeyHex,
          balanceSats: Number(balanceSats),
          utxoCount: utxos.length,
          sellerHotPubkeyHex: sellerHot.publicKeyHex,
          sellerColdAddress: wallet.sellerColdAddress,
          coldBalanceSats: Number(coldBalanceSats),
          storefrontFeeAddress: wallet.storefrontFeeAddress,
          creatorId: wallet.creatorIdentity.creator_id,
          indexerUrl: indexer.baseUrl,
          outboundDaemonRunning: worker.isRunning(),
        });
        return;
      }

      // Toggle lightweight outbound auto-server ON / OFF (flips listings live between Instant & Manual!)
      if (req.method === 'POST' && path === '/api/seller/daemon-toggle') {
        const { enabled } = await readJson<{ enabled: boolean }>(req);
        if (enabled) {
          await worker.start();
        } else {
          await worker.stop();
        }
        sendJson(res, 200, { outboundDaemonRunning: worker.isRunning() });
        return;
      }

      // Manual Seller Action #1: Approve a pending purchase request & seal (h_t, e, pi_wrap) to buyer's ML-KEM-768 key
      if (req.method === 'POST' && path === '/api/seller/approve-request') {
        const { requestId } = await readJson<{ requestId: string }>(req);
        const existing = indexer.store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        const updated = await worker.sealOfferForRequest(existing);
        sendJson(res, 200, { request: updated });
        return;
      }

      // Manual Seller Action #2: Claim a funded BCH escrow directly to cold storage & release preimage t
      if (req.method === 'POST' && path === '/api/seller/claim-request') {
        const { requestId } = await readJson<{ requestId: string }>(req);
        const existing = indexer.store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        const result = await worker.claimFundedRequest(existing, { manualBypassZeroConf: true });
        if (result.status !== 'claimed') {
          sendJson(res, 202, result);
          return;
        }
        sendJson(res, 200, {
          request: result.request,
          claimTxId: result.claimTxId,
          claimTxHex: result.claimTxHex,
        });
        return;
      }

      // Compute deterministic P2SH32 HashLockEscrow address
      if (req.method === 'POST' && path === '/api/wallet/escrow-address') {
        const { buyerPubkeyHex, sellerPubkeyHex, hashLockHex, refundTimeoutBlocks } =
          await readJson<{
            buyerPubkeyHex?: string;
            sellerPubkeyHex: string;
            hashLockHex: string;
            refundTimeoutBlocks: number;
          }>(req);
        const effectiveBuyerPk = buyerPubkeyHex || funder.publicKeyHex;
        const escrow = createHashLockEscrow(provider, {
          buyerPubkey: effectiveBuyerPk,
          sellerPubkey: sellerPubkeyHex,
          hashLock: hashLockHex,
          refundTimeoutBlocks,
        });
        sendJson(res, 200, {
          escrowAddress: escrow.address,
          buyerPubkeyHex: effectiveBuyerPk,
        });
        return;
      }

      // Check confirmation depth & CSV refund eligibility
      if (req.method === 'POST' && path === '/api/wallet/escrow-status') {
        const { escrowAddress, fundTxId, refundTimeoutBlocks } = await readJson<{
          escrowAddress: string;
          fundTxId?: string;
          refundTimeoutBlocks: number;
        }>(req);
        const [blockHeight, utxos] = await Promise.all([
          provider.getBlockHeight(),
          provider.getUtxos(escrowAddress),
        ]);
        const targetUtxo = fundTxId ? utxos.find((u) => u.txid === fundTxId) : utxos[0];
        let confirmations = 0;
        const txToCheck = targetUtxo?.txid ?? fundTxId;
        if (txToCheck) {
          try {
            const txInfo = (await provider.performRequest(
              'blockchain.transaction.get',
              txToCheck,
              true,
            )) as { confirmations?: number };
            confirmations = Math.max(0, Number(txInfo?.confirmations ?? 0));
          } catch {
            confirmations = 0;
          }
        }
        const blocksRemaining = Math.max(0, refundTimeoutBlocks - confirmations);
        sendJson(res, 200, {
          blockHeight,
          confirmations,
          blocksRemaining,
          canRefund: Boolean(targetUtxo) && confirmations >= refundTimeoutBlocks,
          spent: Boolean(fundTxId) && !targetUtxo,
          utxos: utxos.map((u) => ({
            txid: u.txid,
            vout: u.vout,
            satoshis: Number(u.satoshis),
          })),
        });
        return;
      }

      // Unilateral buyer refund(buyerSig) after BIP68 CSV timeout
      if (req.method === 'POST' && path === '/api/wallet/refund-escrow') {
        const {
          buyerPrivateKeyHex,
          sellerPubkeyHex,
          hashLockHex,
          refundTimeoutBlocks,
          refundAddress,
          fundTxId,
          requestId,
        } = await readJson<{
          buyerPrivateKeyHex?: string;
          sellerPubkeyHex: string;
          hashLockHex: string;
          refundTimeoutBlocks: number;
          refundAddress?: string;
          fundTxId?: string;
          requestId?: string;
        }>(req);

        const buyerKey = buyerPrivateKeyHex
          ? keypairFromPrivateKey(Buffer.from(buyerPrivateKeyHex, 'hex'), NETWORK)
          : funder;
        const escrow = createHashLockEscrow(provider, {
          buyerPubkey: buyerKey.publicKey,
          sellerPubkey: sellerPubkeyHex,
          hashLock: hashLockHex,
          refundTimeoutBlocks,
        });
        const utxos = await escrow.getUtxos();
        const utxo = fundTxId ? utxos.find((u) => u.txid === fundTxId) : utxos[0];
        if (!utxo) {
          sendJson(res, 409, {
            error: `No unspent escrow UTXO found at ${escrow.address} (may already be claimed or refunded)`,
          });
          return;
        }
        const txInfo = (await provider.performRequest(
          'blockchain.transaction.get',
          utxo.txid,
          true,
        )) as { confirmations?: number };
        const confirmations = Math.max(0, Number(txInfo?.confirmations ?? 0));
        if (confirmations < refundTimeoutBlocks) {
          sendJson(res, 409, {
            error: `CSV timelock not elapsed yet: ${confirmations}/${refundTimeoutBlocks} confirmations (${refundTimeoutBlocks - confirmations} blocks remaining).`,
            confirmations,
            blocksRemaining: refundTimeoutBlocks - confirmations,
          });
          return;
        }

        const targetRefundAddr = refundAddress || funder.p2pkhAddress;
        const refundTx = await buildRefundEscrowTx({
          provider,
          escrow,
          escrowUtxo: utxo,
          buyerPrivateKey: buyerKey.privateKey,
          refundAddress: targetRefundAddr,
          refundTimeoutBlocks,
        }).send();

        if (requestId) {
          await fetch(`${indexer.baseUrl}/api/requests/${requestId}/refund`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ refundTxId: refundTx.txid }),
          }).catch(() => {});
        }

        sendJson(res, 200, {
          refundTxId: refundTx.txid,
          refundTxHex: refundTx.hex,
          refundAddress: targetRefundAddr,
        });
        return;
      }

      // Local operator moderation & PoP defect report endpoints
      if (req.method === 'GET' && path === '/api/admin/listings') {
        const resIdx = await fetch(
          `${indexer.baseUrl}/api/listings?includePending=true&includeDelisted=true`,
          { headers: { 'x-admin-token': ADMIN_TOKEN } },
        );
        const data = await resIdx.json();
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'POST' && path === '/api/admin/moderate') {
        const { listingId, approvalStatus } = await readJson<{
          listingId: string;
          approvalStatus: 'pending' | 'approved' | 'rejected';
        }>(req);
        if (!['pending', 'approved', 'rejected'].includes(approvalStatus)) {
          sendJson(res, 400, { error: 'Invalid approvalStatus' });
          return;
        }
        const updated = indexer.store.setApprovalStatus(listingId, approvalStatus);
        if (!updated) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        sendJson(res, 200, { listing: updated });
        return;
      }

      if (req.method === 'GET' && path === '/api/admin/reports') {
        sendJson(res, 200, { reports: indexer.store.listDefectReports() });
        return;
      }

      if (req.method === 'GET' && path === '/api/wallet/escrow-utxos') {
        const address = url.searchParams.get('address');
        if (!address) {
          sendJson(res, 400, { error: 'address query param required' });
          return;
        }
        const utxos = await provider.getUtxos(address);
        sendJson(res, 200, {
          utxos: utxos.map((u) => ({
            txid: u.txid,
            vout: u.vout,
            satoshis: Number(u.satoshis),
          })),
        });
        return;
      }

      // 1-click fund a P2SH32 escrow on REAL BCH Chipnet using local .chipnet-wallet.json
      if (req.method === 'POST' && path === '/api/wallet/fund-escrow') {
        const { escrowAddress, amountSats } = await readJson<{
          escrowAddress: string;
          amountSats: number;
        }>(req);
        const utxos = await provider.getUtxos(funder.p2pkhAddress);
        const total = utxos.reduce((s, u) => s + u.satoshis, 0n);
        if (total < BigInt(amountSats) + 500n) {
          sendJson(res, 400, {
            error: `Insufficient local Chipnet balance (${total} sats) at ${funder.p2pkhAddress}`,
          });
          return;
        }
        const tx = await buildFundEscrowTx({
          provider,
          buyerPrivateKey: funder.privateKey,
          buyerUtxos: utxos,
          buyerChangeAddress: funder.p2pkhAddress,
          escrowAddress,
          amountSats: BigInt(amountSats),
          feeRateSatsPerByte: 1.5,
        }).send();
        sendJson(res, 200, { txid: tx.txid, hex: tx.hex, buyerPubkeyHex: funder.publicKeyHex });
        return;
      }

      if (req.method === 'POST' && path === '/api/wallet/extract-preimage') {
        const { claimTxId, claimTxHex, hashLockHex } = await readJson<{
          claimTxId?: string;
          claimTxHex?: string;
          hashLockHex: string;
        }>(req);
        const rawHex =
          claimTxHex ?? (claimTxId ? await provider.getRawTransaction(claimTxId) : null);
        if (!rawHex) {
          sendJson(res, 400, { error: 'claimTxHex or claimTxId required' });
          return;
        }
        const preimage = extractPreimageFromClaimTx(rawHex, hashLockHex);
        if (!preimage) {
          sendJson(res, 404, { error: 'No matching preimage found in transaction' });
          return;
        }
        sendJson(res, 200, { preimageTHex: Buffer.from(preimage).toString('hex') });
        return;
      }

      // Unified Seller Publish: encrypts locally, uploads opaque C, keeps k_master private on seller device!
      if (req.method === 'POST' && path === '/api/seller/publish') {
        const body = await readJson<{
          title: string;
          subtitle: string;
          description: string;
          category: ListingBody['category'];
          priceSats: number;
          autoSpeed?: 'instant' | 'next-block';
          typicalWaitLabel: string;
          refundTimeoutBlocks: number;
          fileName: string;
          fileContentBase64: string;
          cover?: { mimeType: string; contentBase64: string };
          previews?: Array<{
            title: string;
            mimeType: string;
            contentBase64: string;
          }>;
        }>(req);

        const plaintext = Buffer.from(body.fileContentBase64, 'base64');
        const enc = await pqCrypto.encryptArchive(plaintext);
        const ctBytes = Buffer.from(enc.ciphertext_hex, 'hex');

        const listingId = `${body.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 32)}-${Date.now().toString(36)}`;

        // Upload opaque encrypted ciphertext C to indexer blob store (k_master stays strictly local!)
        indexer.blobs.put(ctBytes);
        const mirrorUrl = `${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`;

        const cover = body.cover
          ? (() => {
              const bytes = Buffer.from(body.cover.contentBase64, 'base64');
              const stored = indexer.blobs.put(bytes);
              return {
                sha256: stored.sha256,
                sizeBytes: stored.sizeBytes,
                mimeType: body.cover.mimeType || 'image/jpeg',
                mirrors: [`${indexer.baseUrl}/blobs/${stored.sha256}`],
              };
            })()
          : null;

        const previews = (body.previews ?? []).map((preview) => {
          const bytes = Buffer.from(preview.contentBase64, 'base64');
          const stored = indexer.blobs.put(bytes);
          return {
            title: preview.title || 'Free preview',
            source: {
              sha256: stored.sha256,
              sizeBytes: stored.sizeBytes,
              mimeType: preview.mimeType || 'application/octet-stream',
              mirrors: [`${indexer.baseUrl}/blobs/${stored.sha256}`],
            },
          };
        });

        sellerStore.upsertCatalogItem({
          listingId,
          revision: 1,
          priceSats: body.priceSats,
          fulfillmentMode: body.autoSpeed === 'next-block' ? 'next-block' : 'instant',
          refundTimeoutBlocks: body.refundTimeoutBlocks,
          kMasterHex: enc.k_master_hex,
          hMasterHex: enc.h_master_hex,
          ciphertextSha256: enc.ciphertext_sha256,
        });

        const listingBody: ListingBody = {
          version: 1,
          listingId,
          revision: 1,
          status: 'active',
          creatorId: wallet.creatorIdentity.creator_id,
          creatorName: 'Local Chipnet Creator',
          verifiedDomain: null,
          sellerBchPubkeyHex: sellerHot.publicKeyHex,
          payoutAddress: wallet.sellerColdAddress,
          title: body.title,
          subtitle: body.subtitle || `Direct DRM-free release (${body.fileName})`,
          description: body.description || `Published live to BCH Chipnet.`,
          category: body.category,
          formatSummary: body.fileName,
          contents: [body.fileName],
          priceSats: body.priceSats,
          fulfillment: {
            mode: body.autoSpeed === 'next-block' ? 'next-block' : 'instant',
            daemonEndpoint: null,
            typicalWaitLabel: body.typicalWaitLabel || '~6 hours',
            refundTimeoutBlocks: body.refundTimeoutBlocks,
          },
          masterKeyCommitment: enc.h_master_hex,
          archive: {
            sha256: enc.ciphertext_sha256,
            sizeBytes: ctBytes.length,
            mimeType: 'application/octet-stream',
            mirrors: [mirrorUrl],
          },
          cover,
          previews,
          publishedAt: new Date().toISOString(),
        };

        const { signature_hex } = await pqCrypto.sign(
          wallet.creatorIdentity.public_key_hex,
          wallet.creatorIdentity.secret_key_hex,
          canonicalListingBytes(listingBody),
        );
        const signedListing: SignedListing = {
          body: listingBody,
          creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
          signatureHex: signature_hex,
        };

        // Broadcast REAL OP_RETURN HWK1 anchor + 2,000 sat storefront fee on BCH Chipnet!
        const utxos = await provider.getUtxos(funder.p2pkhAddress);
        const anchorTx = await buildAnchorTx({
          provider,
          sellerPrivateKey: funder.privateKey,
          sellerUtxos: utxos,
          changeAddress: funder.p2pkhAddress,
          anchor: {
            creatorIdPrefixHex: wallet.creatorIdentity.creator_id_prefix_hex,
            listingSha256Hex: sha256Hex(canonicalJson(signedListing)),
          },
          storefrontFees: [{ address: wallet.storefrontFeeAddress, amountSats: 2_000n }],
          feeRateSatsPerByte: 1.5,
        }).send();

        const idxResp = await fetch(`${indexer.baseUrl}/api/listings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            signedListing,
            anchorTxHex: anchorTx.hex,
            anchorTxId: anchorTx.txid,
          }),
        });
        if (!idxResp.ok) {
          sendJson(res, 400, { error: await idxResp.text() });
          return;
        }

        // If the seller's lightweight outbound server is online, advertise the new listing as Instant immediately!
        if (worker.isRunning()) {
          await worker.sendHeartbeat(false);
        }

        sendJson(res, 201, {
          listingId,
          anchorTxId: anchorTx.txid,
          ciphertextSha256: enc.ciphertext_sha256,
          hMasterHex: enc.h_master_hex,
          creatorId: wallet.creatorIdentity.creator_id,
          sellerOnline: worker.isRunning(),
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolveReady) => {
    walletServer.listen(WALLET_BRIDGE_PORT, '127.0.0.1', () => resolveReady());
  });

  const height = await provider.getBlockHeight();
  const utxos = await provider.getUtxos(funder.p2pkhAddress);
  const balance = utxos.reduce((s, u) => s + u.satoshis, 0n);

  console.log(`\nHashwick Live BCH ${NETWORK.toUpperCase()} Stack Ready (block ${height})`);
  console.log(`  Indexer Mailbox:  ${indexer.baseUrl} (blind PQ-sealed relay · zero plaintext offers)`);
  console.log(`  Outbound Worker:  ONLINE (outbound-only · zero port forwarding)`);
  console.log(`  Chipnet Bridge:   http://127.0.0.1:${WALLET_BRIDGE_PORT}`);
  console.log(`  Local Wallet:     ${funder.p2pkhAddress} (${balance} sats)`);
  console.log(`  Cold Payout Addr: ${wallet.sellerColdAddress}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
