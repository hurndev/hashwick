import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { NetworkProvider } from 'cashscript';
import {
  canonicalOfferBytes,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  pqCrypto,
  type FiatCurrencyCode,
  type FiatRatesSnapshot,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import {
  buildClaimEscrowTx,
  checkZeroConfSafety,
  createHashLockEscrow,
  derivePayoutAddressFromXpub,
  derivePerOfferSellerKeypair,
  isValidHdXpub,
  MAX_ESCROW_CLAIM_INPUTS,
  type BchNetwork,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import { BlobStore } from '@hashwick/indexer';
import { DaemonStore } from './store.js';

export interface SellerDaemonOptions {
  dbPath: string;
  blobDir: string;
  provider: NetworkProvider;
  /** Optional Electrum client for live DSProof / 1-conf checks on Chipnet/Mainnet. */
  electrumClient?: ZeroConfElectrumClient;
  /** Wait window for 0-conf DSProofs in ms (default 3500; tests can set 0). */
  dsProofWaitMs?: number;
  /** Seller's hot signing key used to derive unique per-offer escrow keys (never holds earned BCH). */
  sellerBchPrivateKeyHex: string;
  sellerBchPublicKeyHex: string;
  /** Seller's cold storage BCH address where claimed funds are paid directly (fallback if no xpub). */
  payoutAddress: string;
  /** Optional watch-only BIP32 xpub/tpub for fresh per-offer payout addresses. */
  payoutXpub?: string;
  network?: BchNetwork;
  /** Seller's ML-DSA-65 post-quantum identity for signing per-buyer wrapped offers. */
  creatorPublicKeyHex: string;
  creatorSecretKeyHex: string;
  /** Bind host (default '127.0.0.1'; use '0.0.0.0' for Docker/public servers). */
  host?: string;
  /** Optional public URL advertised by this daemon. */
  publicBaseUrl?: string;
  /** Optional indexer base URL for live fiat rate quoting on fiat-pegged catalog items. */
  indexerUrl?: string;
  /** Optional static fiat rates override for tests or offline quoting. */
  fiatRatesOverride?: Record<FiatCurrencyCode, number>;
}

export interface RunningSellerDaemon {
  server: Server;
  port: number;
  baseUrl: string;
  store: DaemonStore;
  blobs: BlobStore;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
  });
  res.end(JSON.stringify(body));
}

async function readJson<T>(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new Error('Body too large');
    chunks.push(b);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export async function startSellerDaemon(
  opts: SellerDaemonOptions,
  port = 0,
): Promise<RunningSellerDaemon> {
  const store = new DaemonStore(opts.dbPath);
  const blobs = new BlobStore(opts.blobDir, 512 * 1024 * 1024);

  const server = createServer(async (req, res) => {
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

      if (req.method === 'GET' && path === '/health') {
        sendJson(res, 200, {
          ok: true,
          sellerBchPubkeyHex: opts.sellerBchPublicKeyHex,
          payoutAddress: opts.payoutAddress,
        });
        return;
      }

      // Seller hosts their own encrypted archives & previews directly over HTTP(S)
      const blobMatch = path.match(/^\/blobs\/([0-9a-f]{64})$/);
      if (req.method === 'GET' && blobMatch) {
        const data = blobs.get(blobMatch[1]);
        if (!data) {
          sendJson(res, 404, { error: 'Blob not found' });
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
        });
        res.end(data);
        return;
      }

      // Phase 2: Buyer requests fresh per-buyer (h_t, e, pi_wrap), optionally sealed in ML-KEM-768
      if (req.method === 'POST' && path === '/purchase') {
        const {
          listingId,
          buyerKemEncapsKeyHex,
          purchaseMode: requestedMode,
          quantity: requestedQuantity,
          offerSats: requestedOfferSats,
        } = await readJson<{
          listingId: string;
          buyerKemEncapsKeyHex?: string;
          purchaseMode?: 'instant' | 'next-block' | 'manual';
          quantity?: number;
          offerSats?: number;
        }>(req);

        const item = store.getCatalogItem(listingId);
        if (!item) {
          sendJson(res, 404, { error: 'Listing not served by this daemon' });
          return;
        }

        const quantity = Math.max(1, Math.min(100, Math.floor(requestedQuantity ?? 1)));
        let quotedUnitSats = item.priceSats;
        let minUnitSats = item.priceSats;
        if (item.pricing) {
          let rates: Record<FiatCurrencyCode, number> | null = opts.fiatRatesOverride ?? null;
          if (!rates && opts.indexerUrl) {
            try {
              const rateRes = await fetch(`${opts.indexerUrl}/api/rates`, {
                signal: AbortSignal.timeout(5_000),
              });
              if (rateRes.ok) {
                const snap = (await rateRes.json()) as FiatRatesSnapshot;
                if (snap?.bchPerCurrency?.USD > 0) rates = snap.bchPerCurrency;
              }
            } catch {
              // Fall back to static priceSats
            }
          }
          const bchPrice = rates?.[item.pricing.displayCurrency];
          if (bchPrice && bchPrice > 0) {
            quotedUnitSats = Math.max(
              1000,
              Math.round(((item.pricing.targetCents / 100) / bchPrice) * 1e8),
            );
            minUnitSats = Math.floor(quotedUnitSats * 0.98);
          }
        }
        const minTotalSats = minUnitSats * quantity;
        let totalPriceSats = quotedUnitSats * quantity;
        if (requestedOfferSats !== undefined && requestedOfferSats !== null) {
          if (!Number.isInteger(requestedOfferSats) || requestedOfferSats < minTotalSats) {
            sendJson(res, 400, {
              error: `offerSats (${requestedOfferSats}) must be an integer >= ${minTotalSats}`,
            });
            return;
          }
          totalPriceSats = requestedOfferSats;
        }
        const purchaseMode = requestedMode ?? item.fulfillmentMode;
        if (purchaseMode === 'instant' && item.fulfillmentMode !== 'instant') {
          sendJson(res, 409, { error: 'Instant fulfilment is not configured for this listing' });
          return;
        }
        const refundTimeoutBlocks =
          purchaseMode === 'instant' ? INSTANT_REFUND_TIMEOUT_BLOCKS : item.refundTimeoutBlocks;
        const proven = await pqCrypto.proveWrap({ kMasterHex: item.kMasterHex });
        const offerId = randomUUID();
        const network: BchNetwork = opts.network ?? 'chipnet';
        const perOfferKey = derivePerOfferSellerKeypair(
          opts.sellerBchPrivateKeyHex,
          offerId,
          network,
        );
        const hasValidXpub = Boolean(opts.payoutXpub && isValidHdXpub(opts.payoutXpub));
        const offerPayoutAddress = hasValidXpub ? undefined : opts.payoutAddress || undefined;
        const offerBody: WrappedOfferBody = {
          version: 1,
          offerId,
          listingId: item.listingId,
          revision: item.revision,
          hashLockHex: proven.h_t_hex,
          wrappedKeyHex: proven.e_hex,
          piWrapHex: proven.pi_wrap_hex,
          sellerBchPubkeyHex: perOfferKey.publicKeyHex,
          ...(offerPayoutAddress ? { payoutAddress: offerPayoutAddress } : {}),
          ...(quantity > 1 ? { quantity } : {}),
          priceSats: totalPriceSats,
          purchaseMode,
          refundTimeoutBlocks,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        };

        const { signature_hex } = await pqCrypto.sign(
          opts.creatorPublicKeyHex,
          opts.creatorSecretKeyHex,
          canonicalOfferBytes(offerBody),
        );

        const signedOffer: SignedWrappedOffer = {
          body: offerBody,
          creatorPublicKeyHex: opts.creatorPublicKeyHex,
          signatureHex: signature_hex,
        };

        store.createSession({
          offerId,
          listingId: item.listingId,
          preimageTHex: proven.preimage_t_hex,
          hashLockHex: proven.h_t_hex,
          wrappedKeyHex: proven.e_hex,
          priceSats: totalPriceSats,
          refundTimeoutBlocks,
          sellerBchPrivKeyHex: perOfferKey.privateKeyHex,
          sellerBchPubKeyHex: perOfferKey.publicKeyHex,
          payoutAddress: offerPayoutAddress ?? null,
          payoutIndex: null,
        });

        if (buyerKemEncapsKeyHex) {
          const envelope = await pqCrypto.sealEnvelope(
            buyerKemEncapsKeyHex,
            Buffer.from(JSON.stringify(signedOffer), 'utf8'),
          );
          sendJson(res, 200, { sealed: true, envelope });
        } else {
          sendJson(res, 200, { sealed: false, offer: signedOffer });
        }
        return;
      }

      // Phase 4: Buyer notifies funded escrow; daemon validates & claims BCH to cold payout address
      if (req.method === 'POST' && path === '/escrow') {
        const { offerId, buyerPubkeyHex, buyerChangePkhHex, escrowTxId } = await readJson<{
          offerId: string;
          buyerPubkeyHex: string;
          buyerChangePkhHex?: string;
          escrowTxId?: string;
        }>(req);

        const session = store.getSession(offerId);
        if (!session) {
          sendJson(res, 404, { error: 'Unknown offerId' });
          return;
        }
        if (session.status === 'claimed' && session.claimTxId && session.claimTxHex) {
          sendJson(res, 200, {
            status: 'claimed',
            claimTxId: session.claimTxId,
            claimTxHex: session.claimTxHex,
          });
          return;
        }

        const item = store.getCatalogItem(session.listingId);
        if (!item) {
          sendJson(res, 404, { error: 'Catalog item missing' });
          return;
        }

        const sellerPubkeyHex = session.sellerBchPubKeyHex || opts.sellerBchPublicKeyHex;
        const sellerPrivkeyHex = session.sellerBchPrivKeyHex || opts.sellerBchPrivateKeyHex;

        // Reconstruct deterministic HashLockEscrow (v1 or v2) and verify funded UTXO(s) >= priceSats
        const escrow = createHashLockEscrow(opts.provider, {
          buyerPubkey: buyerPubkeyHex,
          sellerPubkey: sellerPubkeyHex,
          hashLock: session.hashLockHex,
          refundTimeoutBlocks: session.refundTimeoutBlocks,
          ...(buyerChangePkhHex
            ? { priceSats: session.priceSats, buyerChangePkh: buyerChangePkhHex }
            : {}),
        });

        const utxos = await escrow.getUtxos();
        const targetPrice = BigInt(session.priceSats);
        const singleUtxo =
          (escrowTxId
            ? utxos.find((u) => u.txid === escrowTxId && u.satoshis >= targetPrice)
            : null) ?? utxos.find((u) => u.satoshis >= targetPrice);
        let claimUtxos = singleUtxo ? [singleUtxo] : [];
        if (claimUtxos.length === 0 && utxos.length > 0) {
          const sorted = [...utxos].sort((a, b) => (b.satoshis > a.satoshis ? 1 : -1));
          let sum = 0n;
          const picked = [];
          for (const u of sorted) {
            if (picked.length >= MAX_ESCROW_CLAIM_INPUTS) break;
            picked.push(u);
            sum += u.satoshis;
            if (sum >= targetPrice) {
              claimUtxos = picked;
              break;
            }
          }
        }
        if (claimUtxos.length === 0) {
          sendJson(res, 409, {
            error: `No funded escrow UTXO(s) >= ${session.priceSats} sats found at ${escrow.address}`,
            escrowAddress: escrow.address,
          });
          return;
        }

        // Apply 0-conf DSProof or 1-conf check to every selected input UTXO when connected to live Electrum/Fulcrum
        if (opts.electrumClient) {
          const uniqueTxIds = [...new Set(claimUtxos.map((u) => u.txid))];
          for (const txid of uniqueTxIds) {
            if (item.fulfillmentMode === 'instant') {
              const safety = await checkZeroConfSafety(opts.electrumClient, txid, {
                dsProofWaitMs: opts.dsProofWaitMs ?? 3500,
              });
              if (!safety.safe) {
                if (!safety.hasDoubleSpendProof && !safety.allParentInputsConfirmed) {
                  sendJson(res, 202, {
                    status: 'waiting_confirmation',
                    retryable: true,
                    message:
                      'Your wallet spent an unconfirmed input — waiting for 1 BCH confirmation before releasing key',
                    reason: safety.reason,
                    safety,
                  });
                  return;
                }
                sendJson(res, 409, {
                  error: `0-conf safety check rejected: ${safety.reason}`,
                  safety,
                });
                return;
              }
            } else {
              const txInfo = (await opts.electrumClient.request(
                'blockchain.transaction.get',
                txid,
                true,
              )) as { confirmations?: number };
              if ((txInfo?.confirmations ?? 0) < 1) {
                sendJson(res, 202, {
                  status: 'waiting_confirmation',
                  retryable: true,
                  message: 'Waiting for 1 BCH block confirmation before claiming',
                });
                return;
              }
            }
          }
        }

        // Allocate fresh xpub payout address only once the escrow is confirmed funded (zero gap-limit burn).
        let payoutAddress = session.payoutAddress || '';
        if (!payoutAddress && opts.payoutXpub && isValidHdXpub(opts.payoutXpub)) {
          const payoutIndex = store.allocatePayoutIndex();
          payoutAddress = derivePayoutAddressFromXpub(
            opts.payoutXpub,
            payoutIndex,
            opts.network ?? 'chipnet',
          );
          store.setSessionPayout(offerId, payoutAddress, payoutIndex);
        }
        if (!payoutAddress) payoutAddress = opts.payoutAddress;

        // Broadcast atomic claim(sellerSig, preimage) -> per-offer payout address (+ surplus change output on v2)!
        const claimDetails = await buildClaimEscrowTx({
          provider: opts.provider,
          escrow,
          escrowUtxos: claimUtxos,
          sellerPrivateKey: sellerPrivkeyHex,
          preimage: session.preimageTHex,
          payoutAddress,
          ...(buyerChangePkhHex
            ? { priceSats: session.priceSats, buyerChangePkh: buyerChangePkhHex, network: opts.network }
            : {}),
        }).send();

        store.markClaimed(offerId, claimDetails.txid, claimDetails.hex);
        sendJson(res, 200, {
          status: 'claimed',
          claimTxId: claimDetails.txid,
          claimTxHex: claimDetails.hex,
        });
        return;
      }

      const escrowStatusMatch = path.match(/^\/escrow\/([^/]+)$/);
      if (req.method === 'GET' && escrowStatusMatch) {
        const session = store.getSession(decodeURIComponent(escrowStatusMatch[1]));
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        sendJson(res, 200, {
          status: session.status,
          claimTxId: session.claimTxId,
          claimTxHex: session.claimTxHex,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  const bindHost = opts.host ?? process.env.HASHWICK_HOST ?? '127.0.0.1';
  await new Promise<void>((resolve) => {
    server.listen(port, bindHost, () => resolve());
  });
  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseUrl =
    opts.publicBaseUrl ??
    process.env.HASHWICK_DAEMON_PUBLIC_URL ??
    `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${boundPort}`;

  return {
    server,
    port: boundPort,
    baseUrl,
    store,
    blobs,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
