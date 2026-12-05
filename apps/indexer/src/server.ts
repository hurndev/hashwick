import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  canonicalJson,
  canonicalListingBytes,
  canonicalOfferBytes,
  pqCrypto,
  sha256Hex,
  type IndexerInfo,
  type ProofOfPurchaseReport,
  type SignedListing,
  type SignedWrappedOffer,
} from '@hashwick/protocol';
import {
  extractPreimageFromClaimTx,
  parseAnchorTxHex,
  type BchNetwork,
} from '@hashwick/contracts';
import { BlobStore } from './blobs.js';
import { IndexerStore, type ApprovalStatus } from './store.js';

export interface IndexerServerOptions {
  dbPath: string;
  blobDir: string;
  network: BchNetwork;
  name: string;
  policy: 'fee' | 'free' | 'burn';
  feeAddress: string | null;
  minFeeSats: number;
  approvalRequired: boolean;
  adminToken: string;
  maxUploadBytes?: number;
}

export interface RunningIndexer {
  server: Server;
  port: number;
  baseUrl: string;
  store: IndexerStore;
  blobs: BlobStore;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
    'access-control-allow-headers': 'content-type, x-admin-token',
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function startIndexerServer(
  opts: IndexerServerOptions,
  port = 0,
): Promise<RunningIndexer> {
  const maxUploadBytes = opts.maxUploadBytes ?? 64 * 1024 * 1024;
  const store = new IndexerStore(opts.dbPath);
  const blobs = new BlobStore(opts.blobDir, maxUploadBytes);

  const info: IndexerInfo = {
    name: opts.name,
    network: opts.network,
    policy: opts.policy,
    feeAddress: opts.feeAddress,
    minFeeSats: opts.minFeeSats,
    salesCutPercent: 0,
    approvalRequired: opts.approvalRequired,
    nonRefundableIfModerated: true,
    maxUploadBytes,
  };

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
          'access-control-allow-headers': 'content-type, x-admin-token',
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      // 1. Storefront discovery & fee policy
      if (req.method === 'GET' && path === '/api/indexer-info') {
        sendJson(res, 200, info);
        return;
      }

      // 2. Content-addressed blob upload & download
      if (req.method === 'POST' && path === '/api/blobs') {
        const raw = await readBody(req, maxUploadBytes);
        const stored = blobs.put(raw);
        sendJson(res, 201, stored);
        return;
      }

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

      // 3. Browse listings
      if (req.method === 'GET' && path === '/api/listings') {
        const isAdmin = req.headers['x-admin-token'] === opts.adminToken;
        const rows = store.listListings({
          includePending: isAdmin && url.searchParams.get('includePending') === 'true',
          includeDelisted: isAdmin && url.searchParams.get('includeDelisted') === 'true',
          category: url.searchParams.get('category') ?? undefined,
          mode: url.searchParams.get('mode') ?? undefined,
          query: url.searchParams.get('q') ?? undefined,
        });
        const items = rows.map((r) => ({
          ...r,
          availableManualOffers: store.countAvailableManualOffers(r.listingId),
        }));
        sendJson(res, 200, { listings: items });
        return;
      }

      // 4. Submit & anchor a PQ-signed listing (or revision/delist)
      if (req.method === 'POST' && path === '/api/listings') {
        const raw = await readBody(req, 2 * 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8')) as {
          signedListing: SignedListing;
          anchorTxHex: string;
          anchorTxId?: string;
        };

        const { signedListing, anchorTxHex } = body;
        if (!signedListing?.body || !signedListing.creatorPublicKeyHex || !signedListing.signatureHex) {
          sendJson(res, 400, { error: 'Missing signedListing fields' });
          return;
        }

        // Verify ML-DSA-65 signature & creatorId binding
        const sigCheck = await pqCrypto.verifySignature(
          signedListing.creatorPublicKeyHex,
          canonicalListingBytes(signedListing.body),
          signedListing.signatureHex,
        );
        if (!sigCheck.valid) {
          sendJson(res, 400, { error: 'Invalid ML-DSA-65 listing signature' });
          return;
        }
        if (sigCheck.creator_id !== signedListing.body.creatorId) {
          sendJson(res, 400, { error: 'creatorId does not match ML-DSA-65 public key' });
          return;
        }

        // Verify BCH OP_RETURN HWK1 anchor commits to exact listing hash & creator prefix
        const listingSha256 = sha256Hex(canonicalJson(signedListing));
        const parsedAnchor = parseAnchorTxHex(anchorTxHex, opts.network);
        const matchedAnchor = parsedAnchor.anchors.find(
          (a) =>
            a.creatorIdPrefixHex === sigCheck.creator_id_prefix_hex &&
            a.listingSha256Hex === listingSha256,
        );
        if (!matchedAnchor) {
          sendJson(res, 400, {
            error: 'Anchor transaction missing matching HWK1 OP_RETURN commitment for this listing',
          });
          return;
        }

        // Revision & storefront fee policy check
        const existing = store.getListing(signedListing.body.listingId);
        if (existing) {
          if (existing.creatorId !== sigCheck.creator_id) {
            sendJson(res, 403, { error: 'Only original PQ creator identity can update this listing' });
            return;
          }
          if (signedListing.body.revision <= existing.revision) {
            sendJson(res, 409, {
              error: `Revision must be greater than current revision (${existing.revision})`,
            });
            return;
          }
        }

        let feePaidSats = 0;
        if (opts.policy === 'fee' && opts.feeAddress) {
          for (const p of parsedAnchor.payments) {
            if (p.address === opts.feeAddress) {
              feePaidSats += Number(p.amountSats);
            }
          }
          // Initial listing submission requires the storefront fee; updates by same PQ creator are free
          if (!existing && feePaidSats < opts.minFeeSats) {
            sendJson(res, 402, {
              error: `Storefront submission fee required: pay >= ${opts.minFeeSats} sats to ${opts.feeAddress} (got ${feePaidSats})`,
            });
            return;
          }
        }

        const txid =
          body.anchorTxId ??
          createHash('sha256')
            .update(createHash('sha256').update(Buffer.from(anchorTxHex, 'hex')).digest())
            .digest()
            .reverse()
            .toString('hex');

        const approvalStatus: ApprovalStatus = existing
          ? existing.approvalStatus
          : opts.approvalRequired
            ? 'pending'
            : 'approved';

        const saved = store.upsertListing({
          listingId: signedListing.body.listingId,
          creatorId: sigCheck.creator_id,
          revision: signedListing.body.revision,
          status: signedListing.body.status,
          approvalStatus,
          anchorTxId: txid,
          feePaidSats,
          listingSha256,
          signedListing,
        });

        sendJson(res, 201, { listing: saved });
        return;
      }

      // 5. Moderation approval / rejection endpoint
      const modMatch = path.match(/^\/api\/admin\/listings\/([^/]+)\/moderate$/);
      if (req.method === 'POST' && modMatch) {
        if (req.headers['x-admin-token'] !== opts.adminToken) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const { approvalStatus } = JSON.parse(raw.toString('utf8')) as {
          approvalStatus: ApprovalStatus;
        };
        if (!['pending', 'approved', 'rejected'].includes(approvalStatus)) {
          sendJson(res, 400, { error: 'Invalid approvalStatus' });
          return;
        }
        const updated = store.setApprovalStatus(decodeURIComponent(modMatch[1]), approvalStatus);
        if (!updated) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        sendJson(res, 200, { listing: updated });
        return;
      }

      // 6. Manual seller pre-signed offer pool upload (verifies ML-DSA-65 + PQ pi_wrap!)
      const offersMatch = path.match(/^\/api\/listings\/([^/]+)\/offers$/);
      if (req.method === 'POST' && offersMatch) {
        const listingId = decodeURIComponent(offersMatch[1]);
        const listing = store.getListing(listingId);
        if (!listing) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        const raw = await readBody(req, 32 * 1024 * 1024);
        const { offers } = JSON.parse(raw.toString('utf8')) as { offers: SignedWrappedOffer[] };
        if (!Array.isArray(offers) || offers.length === 0) {
          sendJson(res, 400, { error: 'offers array required' });
          return;
        }
        for (const offer of offers) {
          if (offer.body.listingId !== listingId) {
            sendJson(res, 400, { error: 'Offer listingId mismatch' });
            return;
          }
          const sigOk = await pqCrypto.verifySignature(
            offer.creatorPublicKeyHex,
            canonicalOfferBytes(offer.body),
            offer.signatureHex,
          );
          if (!sigOk.valid || sigOk.creator_id !== listing.creatorId) {
            sendJson(res, 400, { error: `Invalid ML-DSA-65 signature on offer ${offer.body.offerId}` });
            return;
          }
          const zkOk = await pqCrypto.verifyWrap({
            hTHex: offer.body.hashLockHex,
            hMasterHex: listing.signedListing.body.masterKeyCommitment,
            eHex: offer.body.wrappedKeyHex,
            piWrapHex: offer.body.piWrapHex,
          });
          if (!zkOk) {
            sendJson(res, 400, { error: `Invalid PQ pi_wrap proof on offer ${offer.body.offerId}` });
            return;
          }
        }
        const added = store.addManualOffers(listingId, offers);
        sendJson(res, 201, {
          added,
          available: store.countAvailableManualOffers(listingId),
        });
        return;
      }

      // 7. Reserve a single-use manual offer for a buyer
      const reserveMatch = path.match(/^\/api\/listings\/([^/]+)\/offers\/reserve$/);
      if (req.method === 'POST' && reserveMatch) {
        const listingId = decodeURIComponent(reserveMatch[1]);
        const offer = store.reserveManualOffer(listingId);
        if (!offer) {
          sendJson(res, 409, { error: 'No manual offers currently available for this listing' });
          return;
        }
        sendJson(res, 200, { offer });
        return;
      }

      // 8. Register & query manual/tracked orders
      if (req.method === 'POST' && path === '/api/orders') {
        const raw = await readBody(req, 256 * 1024);
        const body = JSON.parse(raw.toString('utf8')) as {
          listingId: string;
          offerId: string;
          escrowAddress: string;
          escrowTxId: string;
          escrowVout: number;
          buyerPubkeyHex: string;
          hashLockHex: string;
          amountSats: number;
          refundTimeoutBlocks: number;
        };
        const order = store.createOrder({
          orderId: randomUUID(),
          ...body,
        });
        sendJson(res, 201, { order });
        return;
      }

      if (req.method === 'GET' && path === '/api/orders') {
        const listingId = url.searchParams.get('listingId') ?? undefined;
        sendJson(res, 200, { orders: store.listOrders(listingId) });
        return;
      }

      const orderClaimMatch = path.match(/^\/api\/orders\/([^/]+)\/claim$/);
      if (req.method === 'POST' && orderClaimMatch) {
        const orderId = decodeURIComponent(orderClaimMatch[1]);
        const order = store.getOrder(orderId);
        if (!order) {
          sendJson(res, 404, { error: 'Order not found' });
          return;
        }
        const raw = await readBody(req, 512 * 1024);
        const { claimTxId, claimTxHex } = JSON.parse(raw.toString('utf8')) as {
          claimTxId: string;
          claimTxHex: string;
        };
        const preimage = extractPreimageFromClaimTx(claimTxHex, order.hashLockHex);
        if (!preimage) {
          sendJson(res, 400, { error: 'claimTxHex does not reveal preimage matching order hashLock' });
          return;
        }
        const updated = store.markOrderClaimed(orderId, claimTxId, claimTxHex);
        sendJson(res, 200, { order: updated });
        return;
      }

      // 9. Proof-of-Purchase gated defect reports
      if (req.method === 'POST' && path === '/api/reports') {
        const raw = await readBody(req, 128 * 1024);
        const report = JSON.parse(raw.toString('utf8')) as ProofOfPurchaseReport;
        if (!report.listingId || !report.escrowTxId || !report.buyerBchPubkeyHex || !report.buyerSignatureHex) {
          sendJson(res, 400, { error: 'Incomplete Proof-of-Purchase defect report' });
          return;
        }
        store.addDefectReport(report);
        sendJson(res, 201, { status: 'recorded' });
        return;
      }

      if (req.method === 'GET' && path === '/api/reports') {
        const listingId = url.searchParams.get('listingId') ?? undefined;
        sendJson(res, 200, { reports: store.listDefectReports(listingId) });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    store,
    blobs,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
