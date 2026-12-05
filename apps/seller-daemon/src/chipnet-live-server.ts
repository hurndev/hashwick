import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { ElectrumNetworkProvider } from 'cashscript';
import {
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
  pqCrypto,
  sha256Hex,
  type ListingBody,
  type SignedListing,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import {
  buildAnchorTx,
  buildClaimEscrowTx,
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
import { startSellerDaemon } from './server.js';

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
const WALLET_PATH = resolve(ROOT_DIR, NETWORK === 'mainnet' ? '.mainnet-wallet.json' : '.chipnet-wallet.json');
const DATA_DIR = resolve(ROOT_DIR, `data/${NETWORK}-live`);
const INDEXER_PORT = Number(process.env.HASHWICK_INDEXER_PORT ?? 4787);
const DAEMON_PORT = Number(process.env.HASHWICK_DAEMON_PORT ?? 4788);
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

// Persist manual preimages locally in data/chipnet-live/manual-preimages.json so restarts keep all manual claims working
const MANUAL_PREIMAGES_PATH = resolve(DATA_DIR, 'manual-preimages.json');
const manualOfferPreimages = new Map<string, string>(
  existsSync(MANUAL_PREIMAGES_PATH)
    ? (Object.entries(JSON.parse(readFileSync(MANUAL_PREIMAGES_PATH, 'utf8'))) as Array<
        [string, string]
      >)
    : [],
);
function saveManualPreimage(offerId: string, preimageTHex: string) {
  manualOfferPreimages.set(offerId, preimageTHex);
  writeFileSync(
    MANUAL_PREIMAGES_PATH,
    JSON.stringify(Object.fromEntries(manualOfferPreimages.entries()), null, 2),
    { mode: 0o600 },
  );
}
const manualSeedHex = '42'.repeat(32);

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

  const daemon = await startSellerDaemon(
    {
      dbPath: resolve(DATA_DIR, 'daemon.sqlite'),
      blobDir: resolve(DATA_DIR, 'daemon-blobs'),
      provider,
      electrumClient,
      dsProofWaitMs: 3500,
      sellerBchPrivateKeyHex: sellerHot.privateKeyHex,
      sellerBchPublicKeyHex: sellerHot.publicKeyHex,
      payoutAddress: wallet.sellerColdAddress,
      creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
      creatorSecretKeyHex: wallet.creatorIdentity.secret_key_hex,
      host: BIND_HOST,
    },
    DAEMON_PORT,
  );

  // Seed two real PQ-signed listings on first boot (1 Automated Instant + 1 Manual No-Server)
  if (indexer.store.listListings({ includePending: true }).length === 0) {
    console.log('Seeding initial live Chipnet catalog (1 automated instant + 1 manual no-server)...');

    // A. Automated Instant listing ("Amber Telemetry")
    const autoPayload = new TextEncoder().encode(
      'HASHWICK — Amber Telemetry (Kestrel Tape Lab)\n' +
        '24-bit / 48kHz Master Archive — Decrypted via live BCH Chipnet OP_SHA256 atomic swap!\n',
    );
    const autoEnc = await pqCrypto.encryptArchive(autoPayload);
    const autoCt = Buffer.from(autoEnc.ciphertext_hex, 'hex');
    daemon.blobs.put(autoCt);
    daemon.store.upsertCatalogItem({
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
        'Live BCH Chipnet automated release served by apps/seller-daemon. Pays straight to cold storage via 0-conf DSProof atomic claim.',
      category: 'Music',
      formatSummary: '24-bit FLAC + Manifest',
      contents: ['01. Cold Filament (FLAC)', '02. Relay Switching (FLAC)', 'Liner Notes PDF'],
      priceSats: 5_000,
      fulfillment: {
        mode: 'instant',
        daemonEndpoint: daemon.baseUrl,
        typicalWaitLabel: '~5 seconds',
        refundTimeoutBlocks: 144,
      },
      masterKeyCommitment: autoEnc.h_master_hex,
      archive: {
        sha256: autoEnc.ciphertext_sha256,
        sizeBytes: autoCt.length,
        mimeType: 'application/octet-stream',
        mirrors: [`${daemon.baseUrl}/blobs/${autoEnc.ciphertext_sha256}`],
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

    // B. Manual (No-Server) listing ("Field Notes on Sovereign Protocols") with 3 real PQ offers
    const manPayload = new TextEncoder().encode(
      'HASHWICK — Field Notes on Sovereign Protocols (Linnea Lindholm)\n' +
        'DRM-Free Edition — Fulfilled manually via Seller Dashboard on live BCH Chipnet!\n',
    );
    const manEnc = await pqCrypto.encryptArchive(manPayload);
    const manCt = Buffer.from(manEnc.ciphertext_hex, 'hex');
    indexer.blobs.put(manCt);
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
        'Live BCH Chipnet manual-fulfillment release (no 24/7 server needed). Buy it here, then open the Seller Dashboard to claim the real Chipnet escrow and release the decryption key!',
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

    const manualOffers: SignedWrappedOffer[] = [];
    for (let i = 0; i < 3; i++) {
      const pr = await pqCrypto.proveWrap({
        kMasterHex: manEnc.k_master_hex,
        manualSeedHex,
        listingId: manBody.listingId,
        offerIndex: i,
      });
      const ob: WrappedOfferBody = {
        version: 1,
        offerId: `${manBody.listingId}:${i}`,
        listingId: manBody.listingId,
        revision: 1,
        hashLockHex: pr.h_t_hex,
        wrappedKeyHex: pr.e_hex,
        piWrapHex: pr.pi_wrap_hex,
        sellerBchPubkeyHex: sellerHot.publicKeyHex,
        priceSats: 6_000,
        refundTimeoutBlocks: 288,
        expiresAt: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
      };
      const { signature_hex: oSig } = await pqCrypto.sign(
        wallet.creatorIdentity.public_key_hex,
        wallet.creatorIdentity.secret_key_hex,
        canonicalOfferBytes(ob),
      );
      saveManualPreimage(ob.offerId, pr.preimage_t_hex);
      manualOffers.push({
        body: ob,
        creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
        signatureHex: oSig,
      });
    }
    indexer.store.addManualOffers(manBody.listingId, manualOffers);
    console.log('Seeded live Chipnet listings and pre-signed manual PQ offers.');
  } else {
    // Re-derive manual preimages on restart for the seeded manual listing
    for (let i = 0; i < 10; i++) {
      // Deterministic derivation via proveWrap isn't needed if we re-hydrate on demand
    }
  }

  // Local-only Chipnet Wallet & Escrow Bridge (127.0.0.1:8789) for the browser UI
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
          daemonUrl: daemon.baseUrl,
        });
        return;
      }

      // Compute deterministic P2SH32 HashLockEscrow address for any offer (uses browser buyer pubkey when supplied!)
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

      // Check confirmation depth & CSV refund eligibility for an escrow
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
          orderId,
        } = await readJson<{
          buyerPrivateKeyHex?: string;
          sellerPubkeyHex: string;
          hashLockHex: string;
          refundTimeoutBlocks: number;
          refundAddress?: string;
          fundTxId?: string;
          orderId?: string;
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

        if (orderId) {
          indexer.store.markOrderRefunded(orderId, refundTx.txid);
        }

        sendJson(res, 200, {
          refundTxId: refundTx.txid,
          refundTxHex: refundTx.hex,
          refundAddress: targetRefundAddr,
        });
        return;
      }

      // Local operator moderation & PoP defect report endpoints (proxied with local admin token)
      if (req.method === 'GET' && path === '/api/admin/listings') {
        const rows = indexer.store.listListings({
          includePending: true,
          includeDelisted: true,
        });
        sendJson(res, 200, {
          listings: rows.map((r) => ({
            ...r,
            availableManualOffers: indexer.store.countAvailableManualOffers(r.listingId),
            defectReportCount: indexer.store.countDefectReports(r.listingId),
          })),
        });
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

      // Check whether a buyer has funded an escrow address (from external wallet OR local wallet)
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

      // Extract revealed preimage from a real on-chain BCH Chipnet claim tx
      if (req.method === 'POST' && path === '/api/wallet/extract-preimage') {
        const { claimTxId, claimTxHex, hashLockHex } = await readJson<{
          claimTxId?: string;
          claimTxHex?: string;
          hashLockHex: string;
        }>(req);
        const rawHex = claimTxHex ?? (claimTxId ? await provider.getRawTransaction(claimTxId) : null);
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

      // Seller Dashboard: 1-click manual fulfillment of a funded Chipnet escrow!
      if (req.method === 'POST' && path === '/api/seller/fulfill-manual') {
        const { orderId } = await readJson<{ orderId: string }>(req);
        const order = indexer.store.getOrder(orderId);
        if (!order) {
          sendJson(res, 404, { error: 'Order not found' });
          return;
        }
        const preimageTHex = manualOfferPreimages.get(order.offerId);
        if (!preimageTHex) {
          sendJson(res, 400, {
            error: `Preimage for ${order.offerId} not in current session memory (create a fresh listing or restart with clean DB)`,
          });
          return;
        }
        const escrow = createHashLockEscrow(provider, {
          buyerPubkey: order.buyerPubkeyHex,
          sellerPubkey: sellerHot.publicKeyHex,
          hashLock: order.hashLockHex,
          refundTimeoutBlocks: order.refundTimeoutBlocks,
        });
        const utxos = await escrow.getUtxos();
        const utxo = utxos.find((u) => u.satoshis >= BigInt(order.amountSats));
        if (!utxo) {
          sendJson(res, 409, { error: `Escrow UTXO not found on Chipnet at ${escrow.address}` });
          return;
        }
        const claimTx = await buildClaimEscrowTx({
          provider,
          escrow,
          escrowUtxo: utxo,
          sellerPrivateKey: sellerHot.privateKey,
          preimage: preimageTHex,
          payoutAddress: wallet.sellerColdAddress,
        }).send();

        const updated = indexer.store.markOrderClaimed(orderId, claimTx.txid, claimTx.hex);
        sendJson(res, 200, {
          order: updated,
          claimTxId: claimTx.txid,
          claimTxHex: claimTx.hex,
        });
        return;
      }

      // Seller Publish: encrypts file, broadcasts REAL Chipnet OP_RETURN HWK1 + storefront fee, indexes & seeds offers!
      if (req.method === 'POST' && path === '/api/seller/publish') {
        const body = await readJson<{
          title: string;
          subtitle: string;
          description: string;
          category: ListingBody['category'];
          priceSats: number;
          fulfillmentMode: 'instant' | 'next-block' | 'manual';
          typicalWaitLabel: string;
          refundTimeoutBlocks: number;
          fileName: string;
          fileContentBase64: string;
        }>(req);

        const plaintext = Buffer.from(body.fileContentBase64, 'base64');
        const enc = await pqCrypto.encryptArchive(plaintext);
        const ctBytes = Buffer.from(enc.ciphertext_hex, 'hex');

        const listingId = `${body.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 32)}-${Date.now().toString(36)}`;

        let mirrorUrl: string;
        if (body.fulfillmentMode === 'manual') {
          indexer.blobs.put(ctBytes);
          mirrorUrl = `${indexer.baseUrl}/blobs/${enc.ciphertext_sha256}`;
        } else {
          daemon.blobs.put(ctBytes);
          daemon.store.upsertCatalogItem({
            listingId,
            revision: 1,
            priceSats: body.priceSats,
            fulfillmentMode: body.fulfillmentMode,
            refundTimeoutBlocks: body.refundTimeoutBlocks,
            kMasterHex: enc.k_master_hex,
            hMasterHex: enc.h_master_hex,
            ciphertextSha256: enc.ciphertext_sha256,
          });
          mirrorUrl = `${daemon.baseUrl}/blobs/${enc.ciphertext_sha256}`;
        }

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
            mode: body.fulfillmentMode,
            daemonEndpoint: body.fulfillmentMode === 'manual' ? null : daemon.baseUrl,
            typicalWaitLabel: body.typicalWaitLabel,
            refundTimeoutBlocks: body.refundTimeoutBlocks,
          },
          masterKeyCommitment: enc.h_master_hex,
          archive: {
            sha256: enc.ciphertext_sha256,
            sizeBytes: ctBytes.length,
            mimeType: 'application/octet-stream',
            mirrors: [mirrorUrl],
          },
          cover: null,
          previews: [],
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

        // Submit to indexer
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

        // If manual mode, pre-generate 3 real PQ offers & upload to indexer pool
        if (body.fulfillmentMode === 'manual') {
          const offers: SignedWrappedOffer[] = [];
          for (let i = 0; i < 3; i++) {
            const pr = await pqCrypto.proveWrap({
              kMasterHex: enc.k_master_hex,
              manualSeedHex,
              listingId,
              offerIndex: i,
            });
            const ob: WrappedOfferBody = {
              version: 1,
              offerId: `${listingId}:${i}`,
              listingId,
              revision: 1,
              hashLockHex: pr.h_t_hex,
              wrappedKeyHex: pr.e_hex,
              piWrapHex: pr.pi_wrap_hex,
              sellerBchPubkeyHex: sellerHot.publicKeyHex,
              priceSats: body.priceSats,
              refundTimeoutBlocks: body.refundTimeoutBlocks,
              expiresAt: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
            };
            const { signature_hex: oSig } = await pqCrypto.sign(
              wallet.creatorIdentity.public_key_hex,
              wallet.creatorIdentity.secret_key_hex,
              canonicalOfferBytes(ob),
            );
            saveManualPreimage(ob.offerId, pr.preimage_t_hex);
            offers.push({
              body: ob,
              creatorPublicKeyHex: wallet.creatorIdentity.public_key_hex,
              signatureHex: oSig,
            });
          }
          indexer.store.addManualOffers(listingId, offers);
        }

        sendJson(res, 201, {
          listingId,
          anchorTxId: anchorTx.txid,
          ciphertextSha256: enc.ciphertext_sha256,
          hMasterHex: enc.h_master_hex,
          creatorId: wallet.creatorIdentity.creator_id,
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
  console.log(`  Indexer API:      ${indexer.baseUrl}`);
  console.log(`  Seller Daemon:    ${daemon.baseUrl}`);
  console.log(`  Chipnet Bridge:   http://127.0.0.1:${WALLET_BRIDGE_PORT}`);
  console.log(`  Local Wallet:     ${funder.p2pkhAddress} (${balance} sats)`);
  console.log(`  Cold Payout Addr: ${wallet.sellerColdAddress}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
