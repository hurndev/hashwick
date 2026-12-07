import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  canonicalCreatorProfileBytes,
  canonicalDirectInvoiceBytes,
  canonicalHeartbeatBytes,
  canonicalJson,
  canonicalListingBytes,
  canonicalMailboxClaimSubmissionBytes,
  canonicalMailboxOfferSubmissionBytes,
  canonicalOfferBytes,
  canonicalRandomSampleSetBytes,
  canonicalReportReplyBytes,
  computeItemTag16Hex,
  INSTANT_OFFER_TIMEOUT_MS,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  pqCrypto,
  selectRandomSampleArtifacts,
  sha256Hex,
  type AnchorBlockInfo,
  type FiatCurrencyCode,
  type FiatPricingSpec,
  type FiatRatesSnapshot,
  type IndexerInfo,
  type ProofOfPurchaseReport,
  type PurchaseRequestKind,
  type PurchaseRequestRecord,
  type PurchaseRequestStatus,
  type SealedEnvelope,
  type SignedCreatorProfile,
  type SignedListing,
  type SignedMailboxClaimSubmission,
  type SignedMailboxOfferSubmission,
  type SignedRandomSampleSet,
  type SignedSellerHeartbeat,
  type SignedSellerReportReply,
} from '@hashwick/protocol';
import {
  createHashLockEscrow,
  extractPreimageFromClaimTx,
  parseAnchorTxHex,
  type BchNetwork,
} from '@hashwick/contracts';
import { deriveHashLockEscrowAddress } from '@hashwick/contracts/browser';
import { secp256k1 } from '@noble/curves/secp256k1';
import type { ElectrumNetworkProvider, NetworkProvider } from 'cashscript';
import { BlobQuotaExceededError, BlobStore } from './blobs.js';
import { verifyMutualNostrAttestation } from './nostr.js';
import { clientKey, FixedWindowRateLimiter } from './rateLimit.js';
import { IndexerStore, type ApprovalStatus, type StoredListingRow } from './store.js';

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
  /** Optional total disk quota for stored blobs (bytes). New uploads beyond it are rejected. */
  maxTotalBlobBytes?: number;
  /** Trust `x-forwarded-for` / `x-real-ip` for rate limiting (enable only behind a trusted proxy). */
  trustProxy?: boolean;
  /** Optional BCH NetworkProvider enabling public stateless chain helpers (/api/chain/*). */
  provider?: NetworkProvider;
  /** Bind address (default '127.0.0.1'; set '0.0.0.0' for Docker/public deployment). */
  host?: string;
  /** Heartbeat freshness TTL in ms before a seller automatically falls back to Manual (default 45000). */
  presenceTtlMs?: number;
  /** Test/dev injection for DNS TXT domain-ownership checks (defaults to node:dns resolveTxt). */
  resolveDomainTxt?: (domain: string) => Promise<string[]>;
  /** Max purchase requests per client IP per minute (default 30). */
  requestRatePerMinute?: number;
  /** Max blob uploads per client IP per minute (default 2400 to support large sliced listings). */
  blobUploadRatePerMinute?: number;
  /** Max /api/chain/* calls per client IP per minute (default 120). */
  chainRatePerMinute?: number;
  /** Max live creator domain verification checks per client IP per minute (default 15). */
  domainVerifyRatePerMinute?: number;
  /** Max listing submissions per client IP per minute (default 20). */
  listingSubmitRatePerMinute?: number;
  /** Max creator profile publications per client IP per minute (default 20). */
  profileRatePerMinute?: number;
  /** Max defect report submissions and replies per client IP per minute (default 15). */
  reportRatePerMinute?: number;
  /** Max seller heartbeat requests per client IP per minute (default 60). */
  heartbeatRatePerMinute?: number;
  /** Max concurrent seller/buyer SSE connections per client IP (default 10). */
  maxSsePerIp?: number;
  /** Max concurrent SSE connections across all clients (default 500). */
  maxSseTotal?: number;
  /** Age after which an unreferenced blob is eligible for orphan reaping (default 1 hour). */
  orphanBlobTtlMs?: number;
  /** Cancel unfunded requested/offered requests older than this (default 7 days). */
  staleRequestTtlMs?: number;
  /** Optional static fiat rates override for offline dev or deterministic tests. */
  fiatRatesOverride?: Record<FiatCurrencyCode, number>;
  /** Optional hook resolving a listing's rev-1 anchor txid to its confirmed BCH block hash & height. */
  anchorBlockLookup?: (
    anchorTxId: string,
  ) => Promise<{ blockHash: string; blockHeight: number; confirmations: number } | null>;
}

export interface RunningIndexer {
  server: Server;
  port: number;
  baseUrl: string;
  store: IndexerStore;
  blobs: BlobStore;
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, POST, PUT, OPTIONS',
    'access-control-allow-headers': 'content-type, x-admin-token, range',
    'access-control-expose-headers': 'retry-after',
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Non-scriptable media types that are safe to render inline from this origin.
 * Anything else (notably `image/svg+xml`, `text/html`, `application/xhtml+xml`, or JS)
 * is forced to an attachment with an opaque content type.
 */
const SAFE_INLINE_BLOB_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/flac',
  'audio/aac',
  'audio/mp4',
  'audio/webm',
  'video/mp4',
  'video/webm',
  'application/pdf',
  'text/plain',
]);

/** Constant-time comparison for admin bearer-style tokens, tolerating length mismatches. */
function adminTokenMatches(provided: string | string[] | undefined, expected: string): boolean {
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (typeof value !== 'string') return false;
  const providedDigest = createHash('sha256').update(value, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

const DEFAULT_FALLBACK_FIAT_RATES: Record<FiatCurrencyCode, number> = {
  USD: 450,
  EUR: 415,
  GBP: 355,
};

function parseSingleByteRange(
  rangeHeader: string,
  totalBytes: number,
): { start: number; end: number } | 'invalid' {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || totalBytes <= 0) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return 'invalid';
  let start: number;
  let end: number;
  if (rawStart === '') {
    const suffixLength = Number(rawEnd);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return 'invalid';
    start = Math.max(0, totalBytes - suffixLength);
    end = totalBytes - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? totalBytes - 1 : Number(rawEnd);
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalBytes ||
    end < start
  ) {
    return 'invalid';
  }
  return { start, end: Math.min(end, totalBytes - 1) };
}

function computeFiatMinSats(
  pricing: FiatPricingSpec,
  rates: Record<FiatCurrencyCode, number>,
): number {
  const bchPrice = rates[pricing.displayCurrency];
  if (!bchPrice || bchPrice <= 0) return 0;
  return Math.max(1000, Math.round(((pricing.targetCents / 100) / bchPrice) * 1e8));
}

function normalizeDomainInput(raw: string): string | null {
  const domain = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain) ||
    domain.length > 253
  ) {
    return null;
  }
  return domain;
}

const DOMAIN_TXT_PREFIX = '_hashwick.';
const DOMAIN_TXT_VALUE_PREFIX = 'hashwick-verify=';

const PROFILE_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/;
const CASHADDR_CHARSET_PATTERN = /^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{42,64}$/;

/** Strict lowercase profile domain validation (no scheme/path/port, no unsafe TLDs). */
function isValidProfileDomain(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const domain = raw.trim().toLowerCase();
  if (domain.length === 0 || domain.length > 253) return false;
  if (domain.includes('..')) return false;
  if (!PROFILE_DOMAIN_PATTERN.test(domain)) return false;
  if (
    domain === 'localhost' ||
    domain.endsWith('.localhost') ||
    domain === 'internal' ||
    domain.endsWith('.internal')
  ) {
    return false;
  }
  return true;
}

/** Accept `bitcoincash:` / `bchtest:` prefixed (case-insensitive) or bare CashAddr payloads (P2PKH/P2SH20/P2SH32). */
function isValidCashAddress(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const body = trimmed.replace(/^(?:bitcoincash|bchtest):/i, '').toLowerCase();
  return CASHADDR_CHARSET_PATTERN.test(body);
}

async function defaultResolveDomainTxt(domain: string): Promise<string[]> {
  const records = await resolveTxt(domain);
  return records.map((chunks) => chunks.join('').trim());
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

function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // ignore broken pipe on closing stream
  }
}

export async function startIndexerServer(
  opts: IndexerServerOptions,
  port = 0,
): Promise<RunningIndexer> {
  const maxUploadBytes = opts.maxUploadBytes ?? 2 * 1024 * 1024 * 1024;
  const presenceTtlMs = opts.presenceTtlMs ?? 45_000;
  const trustProxy = opts.trustProxy ?? process.env.HASHWICK_TRUST_PROXY === 'true';
  const store = new IndexerStore(opts.dbPath);
  const blobs = new BlobStore(opts.blobDir, maxUploadBytes, opts.maxTotalBlobBytes);
  const requestLimiter = new FixedWindowRateLimiter(opts.requestRatePerMinute ?? 30, 60_000);
  const blobLimiter = new FixedWindowRateLimiter(opts.blobUploadRatePerMinute ?? 2_400, 60_000);
  const chainLimiter = new FixedWindowRateLimiter(opts.chainRatePerMinute ?? 120, 60_000);
  const domainVerifyLimiter = new FixedWindowRateLimiter(
    opts.domainVerifyRatePerMinute ?? 15,
    60_000,
  );
  const listingSubmitLimiter = new FixedWindowRateLimiter(
    opts.listingSubmitRatePerMinute ?? 20,
    60_000,
  );
  const profileLimiter = new FixedWindowRateLimiter(opts.profileRatePerMinute ?? 20, 60_000);
  const reportLimiter = new FixedWindowRateLimiter(opts.reportRatePerMinute ?? 15, 60_000);
  const heartbeatLimiter = new FixedWindowRateLimiter(opts.heartbeatRatePerMinute ?? 60, 60_000);
  const staleRequestTtlMs = opts.staleRequestTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxSsePerIp = opts.maxSsePerIp ?? 10;
  const maxSseTotal = opts.maxSseTotal ?? 500;
  const orphanBlobTtlMs = opts.orphanBlobTtlMs ?? 60 * 60 * 1000;

  // Short-lived domain verification cache so repeated UI checks don't hammer creator domains.
  const domainVerifyCache = new Map<string, { body: unknown; expiresAt: number }>();
  const DOMAIN_VERIFY_CACHE_MS = 5 * 60 * 1000;

  // Live SSE connection accounting (per-IP and global caps prevent socket exhaustion).
  const sseCountsByIp = new Map<string, number>();
  let sseTotal = 0;

  const acquireSseSlot = (ip: string): boolean => {
    const current = sseCountsByIp.get(ip) ?? 0;
    if (current >= maxSsePerIp || sseTotal >= maxSseTotal) return false;
    sseCountsByIp.set(ip, current + 1);
    sseTotal += 1;
    return true;
  };

  const releaseSseSlot = (ip: string): void => {
    const current = sseCountsByIp.get(ip) ?? 0;
    if (current <= 1) sseCountsByIp.delete(ip);
    else sseCountsByIp.set(ip, current - 1);
    sseTotal = Math.max(0, sseTotal - 1);
  };

  // Live SSE subscriber registries (outbound-only seller servers + waiting buyers)
  const sellerStreams = new Map<string, Set<ServerResponse>>();
  const requestStreams = new Map<string, Set<ServerResponse>>();

  const addStream = (map: Map<string, Set<ServerResponse>>, key: string, res: ServerResponse) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(res);
  };

  const removeStream = (
    map: Map<string, Set<ServerResponse>>,
    key: string,
    res: ServerResponse,
  ) => {
    const set = map.get(key);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) map.delete(key);
  };

  const emitToSeller = (creatorId: string, event: string, payload: unknown) => {
    const set = sellerStreams.get(creatorId);
    if (!set) return;
    for (const res of set) {
      writeSseEvent(res, event, payload);
    }
  };

  const emitToRequest = (request: PurchaseRequestRecord) => {
    const set = requestStreams.get(request.requestId);
    if (!set) return;
    for (const res of set) {
      writeSseEvent(res, 'request_updated', { request });
    }
  };

  const sseKeepAlive = setInterval(() => {
    for (const set of sellerStreams.values()) {
      for (const res of set) {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': keepalive\n\n');
          } catch {
            // ignore
          }
        }
      }
    }
    for (const set of requestStreams.values()) {
      for (const res of set) {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': keepalive\n\n');
          } catch {
            // ignore
          }
        }
      }
    }
  }, 20_000);
  sseKeepAlive.unref();

  // Pre-funding requests have no escrow obligation; expire abandoned mailboxes automatically.
  const staleRequestCleanup = setInterval(() => {
    const cutoff = new Date(Date.now() - staleRequestTtlMs).toISOString();
    store.expireStaleRequests(cutoff);
    store.expireExpiredInstantRequests();
  }, 60_000);
  staleRequestCleanup.unref();

  // Reclaim disk from abandoned uploads/unreferenced blobs (e.g. failed listing submissions).
  const orphanBlobReaper = setInterval(() => {
    try {
      blobs.pruneOrphans(store.getAllReferencedBlobHashes(), orphanBlobTtlMs);
    } catch {
      // Never let a transient filesystem error crash the indexer.
    }
  }, 10 * 60 * 1000);
  orphanBlobReaper.unref();

  const enrichListing = (row: StoredListingRow) => {
    const presence = store.getPresence(row.listingId);
    const now = Date.now();
    const sellerOnline = Boolean(presence && now - presence.lastSeenMs <= presenceTtlMs);
    const liveFulfillmentMode: 'instant' | 'next-block' | 'manual' = sellerOnline
      ? presence!.mode
      : 'manual';
    const hasRandomSampling = Boolean(row.signedListing.body.randomSampling);
    const sampleSet = hasRandomSampling ? store.getRandomSampleSet(row.listingId) : null;
    const randomSamplingStatus: 'none' | 'awaiting_block' | 'awaiting_reveal' | 'ready' =
      !hasRandomSampling
        ? 'none'
        : sampleSet
          ? 'ready'
          : row.anchorBlockHash
            ? 'awaiting_reveal'
            : 'awaiting_block';
    return {
      ...row,
      creatorProfile: store.getCreatorProfile(row.creatorId),
      sellerOnline,
      liveFulfillmentMode,
      lastHeartbeatAt: presence ? new Date(presence.lastSeenMs).toISOString() : null,
      pendingRequestsCount: store.countPendingRequests(row.listingId),
      defectReportCount: store.countDefectReports(row.listingId),
      randomSamplingStatus,
      randomSampleRevealedCount: sampleSet ? sampleSet.body.samples.length : 0,
    };
  };

  /**
   * Resolve and persist the confirmed BCH block hash + height for a listing's immutable rev-1
   * anchor transaction. Once confirmed, the block hash is stored permanently in SQLite so
   * random sampling selection is frozen and cannot be re-rolled by metadata revisions.
   */
  const resolveAnchorBlock = async (row: StoredListingRow): Promise<AnchorBlockInfo> => {
    const anchorTxId = row.initialAnchorTxId || row.anchorTxId;
    if (row.anchorBlockHash && row.anchorBlockHeight) {
      return {
        listingId: row.listingId,
        anchorTxId,
        confirmed: true,
        anchorBlockHash: row.anchorBlockHash,
        anchorBlockHeight: row.anchorBlockHeight,
        confirmations: 1,
      };
    }

    let resolved: { blockHash: string; blockHeight: number; confirmations: number } | null = null;
    if (opts.anchorBlockLookup) {
      resolved = await opts.anchorBlockLookup(anchorTxId);
    } else if (opts.provider && 'performRequest' in opts.provider) {
      try {
        const txInfo = (await (opts.provider as ElectrumNetworkProvider).performRequest(
          'blockchain.transaction.get',
          anchorTxId,
          true,
        )) as { blockhash?: string; confirmations?: number };
        const confirmations = Math.max(0, Number(txInfo?.confirmations ?? 0));
        if (
          txInfo?.blockhash &&
          /^[0-9a-f]{64}$/i.test(txInfo.blockhash) &&
          confirmations >= 1
        ) {
          const tipHeight = await opts.provider.getBlockHeight();
          const blockHeight = Math.max(1, tipHeight - confirmations + 1);
          resolved = {
            blockHash: txInfo.blockhash.toLowerCase(),
            blockHeight,
            confirmations,
          };
        }
      } catch {
        resolved = null;
      }
    }

    if (
      resolved &&
      /^[0-9a-f]{64}$/i.test(resolved.blockHash) &&
      Number.isInteger(resolved.blockHeight) &&
      resolved.blockHeight >= 1 &&
      resolved.confirmations >= 1
    ) {
      const normalizedHash = resolved.blockHash.toLowerCase();
      store.recordAnchorBlockConfirmation(row.listingId, normalizedHash, resolved.blockHeight);
      return {
        listingId: row.listingId,
        anchorTxId,
        confirmed: true,
        anchorBlockHash: normalizedHash,
        anchorBlockHeight: resolved.blockHeight,
        confirmations: resolved.confirmations,
      };
    }

    return {
      listingId: row.listingId,
      anchorTxId,
      confirmed: false,
      anchorBlockHash: null,
      anchorBlockHeight: null,
      confirmations: 0,
    };
  };

  // Load or generate persistent storefront moderator ML-KEM-768 keypair for opt-in dispute inspection.
  let moderatorKem: { encaps_key_hex: string; decaps_key_hex: string } | null = null;
  const savedModKem = store.getState('moderator_kem');
  if (savedModKem) {
    moderatorKem = JSON.parse(savedModKem) as { encaps_key_hex: string; decaps_key_hex: string };
  } else {
    try {
      moderatorKem = await pqCrypto.generateKem();
      store.setState('moderator_kem', JSON.stringify(moderatorKem));
    } catch {
      moderatorKem = null;
    }
  }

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
    moderatorKemPubkeyHex: moderatorKem?.encaps_key_hex ?? null,
  };

  let cachedRates: { snapshot: FiatRatesSnapshot; fetchedAtMs: number } | null = null;
  const getFiatRates = async (): Promise<FiatRatesSnapshot> => {
    if (opts.fiatRatesOverride) {
      return {
        bchPerCurrency: opts.fiatRatesOverride,
        updatedAt: new Date().toISOString(),
        source: 'configured-override',
      };
    }
    const now = Date.now();
    if (cachedRates && now - cachedRates.fetchedAtMs < 60_000) {
      return cachedRates.snapshot;
    }
    try {
      const response = await fetch(
        'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin-cash&vs_currencies=usd,eur,gbp',
        { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(4_000) },
      );
      if (response.ok) {
        const data = (await response.json()) as {
          'bitcoin-cash'?: { usd?: number; eur?: number; gbp?: number };
        };
        const bch = data['bitcoin-cash'];
        if (bch?.usd && bch?.eur && bch?.gbp) {
          const snapshot: FiatRatesSnapshot = {
            bchPerCurrency: {
              USD: Number(bch.usd),
              EUR: Number(bch.eur),
              GBP: Number(bch.gbp),
            },
            updatedAt: new Date().toISOString(),
            source: 'coingecko',
          };
          cachedRates = { snapshot, fetchedAtMs: now };
          return snapshot;
        }
      }
    } catch {
      // Fall through to cached or default fallback rates
    }
    if (cachedRates) return cachedRates.snapshot;
    return {
      bchPerCurrency: { ...DEFAULT_FALLBACK_FIAT_RATES },
      updatedAt: new Date().toISOString(),
      source: 'fallback-reference',
    };
  };

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, POST, PUT, OPTIONS',
          'access-control-allow-headers': 'content-type, x-admin-token, range',
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      // Expensive outbound chain helpers are rate-limited as a group before any provider work.
      if (path.startsWith('/api/chain/')) {
        if (!chainLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Chain helper rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
      }

      // 1. Storefront discovery & fee policy
      if (req.method === 'GET' && path === '/api/indexer-info') {
        sendJson(res, 200, info);
        return;
      }

      // 1a. Live fiat-pegged BCH exchange rates (optional quoting helper)
      if (req.method === 'GET' && path === '/api/rates') {
        const snapshot = await getFiatRates();
        sendJson(res, 200, snapshot);
        return;
      }

      // 1b. Public stateless BCH chain helpers (no private keys; enables browser-native buyers without local bridge!)
      if (req.method === 'GET' && path === '/api/chain/status') {
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer' });
          return;
        }
        const blockHeight = await opts.provider.getBlockHeight();
        sendJson(res, 200, { network: opts.network, blockHeight });
        return;
      }

      if (req.method === 'POST' && path === '/api/chain/escrow-address') {
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const {
          buyerPubkeyHex,
          sellerPubkeyHex,
          hashLockHex,
          refundTimeoutBlocks,
          priceSats,
          buyerChangePkhHex,
        } = JSON.parse(raw.toString('utf8')) as {
          buyerPubkeyHex: string;
          sellerPubkeyHex: string;
          hashLockHex: string;
          refundTimeoutBlocks: number;
          priceSats?: number;
          buyerChangePkhHex?: string;
        };
        const escrow = createHashLockEscrow(opts.provider, {
          buyerPubkey: buyerPubkeyHex,
          sellerPubkey: sellerPubkeyHex,
          hashLock: hashLockHex,
          refundTimeoutBlocks,
          ...(priceSats !== undefined && buyerChangePkhHex !== undefined
            ? { priceSats, buyerChangePkh: buyerChangePkhHex }
            : {}),
        });
        sendJson(res, 200, { escrowAddress: escrow.address, buyerPubkeyHex });
        return;
      }

      if (req.method === 'GET' && path === '/api/chain/utxos') {
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer' });
          return;
        }
        const address = url.searchParams.get('address');
        if (!address) {
          sendJson(res, 400, { error: 'address query param required' });
          return;
        }
        const utxos = await opts.provider.getUtxos(address);
        sendJson(res, 200, {
          utxos: utxos.map((u) => ({
            txid: u.txid,
            vout: u.vout,
            satoshis: Number(u.satoshis),
          })),
        });
        return;
      }

      if (req.method === 'POST' && path === '/api/chain/escrow-status') {
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const { escrowAddress, fundTxId, refundTimeoutBlocks } = JSON.parse(
          raw.toString('utf8'),
        ) as {
          escrowAddress: string;
          fundTxId?: string;
          refundTimeoutBlocks: number;
        };
        const [blockHeight, utxos] = await Promise.all([
          opts.provider.getBlockHeight(),
          opts.provider.getUtxos(escrowAddress),
        ]);
        const targetUtxo = fundTxId ? utxos.find((u) => u.txid === fundTxId) : utxos[0];
        let confirmations = 0;
        const txToCheck = targetUtxo?.txid ?? fundTxId;
        if (txToCheck && 'performRequest' in opts.provider) {
          try {
            const txInfo = (await (opts.provider as ElectrumNetworkProvider).performRequest(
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

      if (req.method === 'POST' && path === '/api/chain/extract-preimage') {
        const raw = await readBody(req, 512 * 1024);
        const { claimTxId, claimTxHex, hashLockHex } = JSON.parse(raw.toString('utf8')) as {
          claimTxId?: string;
          claimTxHex?: string;
          hashLockHex: string;
        };
        const rawHex =
          claimTxHex ??
          (claimTxId && opts.provider ? await opts.provider.getRawTransaction(claimTxId) : null);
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

      if (req.method === 'POST' && path === '/api/chain/broadcast') {
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer' });
          return;
        }
        const raw = await readBody(req, 512 * 1024);
        const { rawTxHex } = JSON.parse(raw.toString('utf8')) as { rawTxHex: string };
        if (!rawTxHex) {
          sendJson(res, 400, { error: 'rawTxHex required' });
          return;
        }
        const txid = await opts.provider.sendRawTransaction(rawTxHex);
        sendJson(res, 200, { txid });
        return;
      }

      // 2. Content-addressed encrypted blob upload & download (opaque AES-256-GCM ciphertext only)
      if (req.method === 'POST' && path === '/api/blobs') {
        if (!blobLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Blob upload rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
        let stored: { sha256: string; sizeBytes: number };
        try {
          stored = await blobs.putStream(req, maxUploadBytes);
        } catch (err) {
          if (err instanceof BlobQuotaExceededError) {
            sendJson(res, 507, {
              error: 'Blob storage quota exceeded; try again after the storefront operator frees space',
            });
            return;
          }
          throw err;
        }
        sendJson(res, 201, stored);
        return;
      }

      const blobMatch = path.match(/^\/blobs\/([0-9a-f]{64})$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && blobMatch) {
        const sha256 = blobMatch[1];
        // Public media is only readable while referenced by an approved, active listing.
        // Moderators may inspect pending/rejected listing media with the admin token.
        const isAdmin = adminTokenMatches(req.headers['x-admin-token'], opts.adminToken);
        if (!isAdmin && !store.isBlobPubliclyAccessible(sha256)) {
          sendJson(res, 404, { error: 'Blob not found' }, {
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          });
          return;
        }
        const meta = blobs.stat(sha256);
        if (!meta) {
          sendJson(res, 404, { error: 'Blob not found' }, {
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          });
          return;
        }
        const total = meta.sizeBytes;
        const publicMimeType = store.findBlobMimeType(sha256);
        const normalizedMime = publicMimeType?.split(';')[0]?.trim().toLowerCase() ?? null;
        const safeInline = normalizedMime !== null && SAFE_INLINE_BLOB_MIMES.has(normalizedMime);
        const baseHeaders: Record<string, string> = {
          'content-type': safeInline ? normalizedMime! : 'application/octet-stream',
          'content-disposition': safeInline ? 'inline' : 'attachment',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'accept-ranges': 'bytes',
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'content-range, accept-ranges, content-length',
        };

        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
          const parsedRange = parseSingleByteRange(rangeHeader, total);
          if (parsedRange === 'invalid') {
            res.writeHead(416, {
              ...baseHeaders,
              'content-range': `bytes */${total}`,
            });
            res.end();
            return;
          }
          const chunkLength = parsedRange.end - parsedRange.start + 1;
          res.writeHead(206, {
            ...baseHeaders,
            'content-range': `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
            'content-length': String(chunkLength),
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          const stream = blobs.createStream(sha256, parsedRange);
          if (!stream) {
            res.end();
            return;
          }
          stream.on('error', () => {
            if (!res.writableEnded) res.end();
          });
          stream.pipe(res);
          return;
        }

        res.writeHead(200, {
          ...baseHeaders,
          'content-length': String(total),
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = blobs.createStream(sha256);
        if (!stream) {
          res.end();
          return;
        }
        stream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        stream.pipe(res);
        return;
      }

      // 3. Browse listings (dynamically enriched with live Instant <-> Manual seller presence)
      if (req.method === 'GET' && path === '/api/listings') {
        const isAdmin = adminTokenMatches(req.headers['x-admin-token'], opts.adminToken);
        const modeFilter = url.searchParams.get('mode') ?? undefined;
        const rows = store.listListings({
          includePending: isAdmin && url.searchParams.get('includePending') === 'true',
          includeDelisted: isAdmin && url.searchParams.get('includeDelisted') === 'true',
          category: url.searchParams.get('category') ?? undefined,
          query: url.searchParams.get('q') ?? undefined,
          creatorId: url.searchParams.get('creatorId') ?? undefined,
        });
        let items = rows.map(enrichListing);
        if (modeFilter) {
          items = items.filter((item) => item.liveFulfillmentMode === modeFilter);
        }
        sendJson(res, 200, { listings: items });
        return;
      }

      // 4. Submit & anchor a PQ-signed listing (or revision/delist)
      if (req.method === 'POST' && path === '/api/listings') {
        if (!listingSubmitLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Listing submission rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
        const raw = await readBody(req, 16 * 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8')) as {
          signedListing: SignedListing;
          anchorTxHex: string;
          anchorTxId?: string;
        };

        const { signedListing, anchorTxHex } = body;
        if (
          !signedListing?.body ||
          !signedListing.creatorPublicKeyHex ||
          !signedListing.signatureHex
        ) {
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
        if (store.isCreatorBanned(sigCheck.creator_id)) {
          sendJson(res, 403, { error: 'Creator is banned on this storefront' });
          return;
        }

        // Validate pricing & free-release constraints
        if (
          !Number.isInteger(signedListing.body.priceSats) ||
          signedListing.body.priceSats < 0
        ) {
          sendJson(res, 400, { error: 'priceSats must be a non-negative integer' });
          return;
        }
        if (signedListing.body.pricing) {
          const { displayCurrency, targetCents } = signedListing.body.pricing;
          if (!['USD', 'EUR', 'GBP'].includes(displayCurrency)) {
            sendJson(res, 400, { error: 'pricing.displayCurrency must be USD, EUR, or GBP' });
            return;
          }
          if (!Number.isInteger(targetCents) || targetCents < 1) {
            sendJson(res, 400, { error: 'pricing.targetCents must be a positive integer' });
            return;
          }
        }
        const isFree =
          signedListing.body.isFreeRelease === true || signedListing.body.priceSats === 0;
        if (!isFree && !/^[0-9a-f]{64}$/i.test(signedListing.body.masterKeyCommitment)) {
          sendJson(res, 400, {
            error: 'Paid listings require a valid 64-char hex masterKeyCommitment',
          });
          return;
        }

        // Verify mutual Nostr npub <-> hwk1... BIP-340 attestation if attached
        if (signedListing.body.nostrAttestation) {
          if (!signedListing.body.nostrNpub) {
            sendJson(res, 400, { error: 'nostrAttestation requires nostrNpub' });
            return;
          }
          const nostrCheck = verifyMutualNostrAttestation(
            signedListing.body.creatorId,
            signedListing.body.nostrNpub,
            signedListing.body.nostrAttestation,
          );
          if (!nostrCheck.valid) {
            sendJson(res, 400, {
              error: `Invalid mutual Nostr attestation: ${nostrCheck.reason}`,
            });
            return;
          }
        }

        const existing = store.getListing(signedListing.body.listingId);
        if (existing) {
          if (existing.creatorId !== sigCheck.creator_id) {
            sendJson(res, 403, { error: 'Only original PQ creator may update this listing' });
            return;
          }
          if (signedListing.body.revision <= existing.revision) {
            sendJson(res, 409, { error: `Revision must be > ${existing.revision}` });
            return;
          }
          // Immutability rule: revisions may update metadata, price, status, or fulfillment,
          // but must preserve masterKeyCommitment, primary archive hash, and committed artifacts[].
          const prevBody = existing.signedListing.body;
          if (signedListing.body.masterKeyCommitment !== prevBody.masterKeyCommitment) {
            sendJson(res, 409, {
              error:
                'Listing files are immutable: masterKeyCommitment cannot be changed in a revision.',
            });
            return;
          }
          if (signedListing.body.archive.sha256 !== prevBody.archive.sha256) {
            sendJson(res, 409, {
              error:
                'Listing files are immutable: archive ciphertext sha256 cannot be changed in a revision.',
            });
            return;
          }
          if (
            canonicalJson(signedListing.body.artifacts ?? []) !==
            canonicalJson(prevBody.artifacts ?? [])
          ) {
            sendJson(res, 409, {
              error:
                'Listing files are immutable: committed artifacts[] cannot be modified in a revision.',
            });
            return;
          }
          if (
            canonicalJson(signedListing.body.provableSamples ?? []) !==
            canonicalJson(prevBody.provableSamples ?? [])
          ) {
            sendJson(res, 409, {
              error:
                'Listing samples are immutable: committed provableSamples[] cannot be modified in a revision.',
            });
            return;
          }
          if (
            canonicalJson(signedListing.body.randomSampling ?? null) !==
            canonicalJson(prevBody.randomSampling ?? null)
          ) {
            sendJson(res, 409, {
              error:
                'Random sampling parameters are immutable: committed randomSampling cannot be modified in a revision.',
            });
            return;
          }
        }

        // Validate opt-in BCH block-hash randomSampling commitment if present
        if (signedListing.body.randomSampling) {
          const rs = signedListing.body.randomSampling;
          if (isFree) {
            sendJson(res, 400, {
              error: 'randomSampling is only applicable to encrypted paid listings',
            });
            return;
          }
          if (!['epub', 'cbz', 'bundle'].includes(rs.containerFormat)) {
            sendJson(res, 400, {
              error: 'randomSampling.containerFormat must be epub, cbz, or bundle',
            });
            return;
          }
          if (
            !Array.isArray(rs.sliceArtifactIds) ||
            rs.sliceArtifactIds.length === 0 ||
            new Set(rs.sliceArtifactIds).size !== rs.sliceArtifactIds.length
          ) {
            sendJson(res, 400, {
              error: 'randomSampling.sliceArtifactIds must be a non-empty list of unique artifact IDs',
            });
            return;
          }
          if (
            !Number.isInteger(rs.sampleCount) ||
            rs.sampleCount < 1 ||
            rs.sampleCount > 15
          ) {
            sendJson(res, 400, {
              error: 'randomSampling.sampleCount must be an integer between 1 and 15',
            });
            return;
          }
          if (
            rs.selectionMode !== undefined &&
            rs.selectionMode !== 'byte-weighted' &&
            rs.selectionMode !== 'per-file'
          ) {
            sendJson(res, 400, {
              error: 'randomSampling.selectionMode must be "byte-weighted" or "per-file"',
            });
            return;
          }
          const committedIds = new Set((signedListing.body.artifacts ?? []).map((a) => a.id));
          for (const sliceId of rs.sliceArtifactIds) {
            if (!committedIds.has(sliceId)) {
              sendJson(res, 400, {
                error: `randomSampling slice "${sliceId}" does not exist in artifacts[]`,
              });
              return;
            }
          }
          if (rs.containerShellArtifactId && !committedIds.has(rs.containerShellArtifactId)) {
            sendJson(res, 400, {
              error: `randomSampling containerShellArtifactId "${rs.containerShellArtifactId}" does not exist in artifacts[]`,
            });
            return;
          }
          if (
            rs.containerShellArtifactId &&
            rs.sliceArtifactIds.includes(rs.containerShellArtifactId)
          ) {
            sendJson(res, 400, { error: 'The container shell cannot be a random sample slice' });
            return;
          }
          if (rs.containerFormat !== 'bundle' && !rs.containerShellArtifactId) {
            sendJson(res, 400, {
              error: `${rs.containerFormat} random sampling requires containerShellArtifactId`,
            });
            return;
          }
        }

        // Verify all provableSamples[] via 2-block KKW ZK proof `pi_sample` against masterKeyCommitment
        if (signedListing.body.provableSamples && signedListing.body.provableSamples.length > 0) {
          const artifactById = new Map(
            (signedListing.body.artifacts ?? []).map((a) => [a.id, a]),
          );
          for (const sample of signedListing.body.provableSamples) {
            const artifact = artifactById.get(sample.artifactId);
            if (!artifact) {
              sendJson(res, 400, {
                error: `provableSample "${sample.artifactId}" does not reference a committed artifact in artifacts[]`,
              });
              return;
            }
            const expectedTag16 = createHash('sha256')
              .update('hashwick:item:v1', 'utf8')
              .update(artifact.id, 'utf8')
              .update(Buffer.from(artifact.keySaltHex, 'hex'))
              .digest('hex')
              .slice(0, 32);
            if (sample.tag16Hex.toLowerCase() !== expectedTag16) {
              sendJson(res, 400, {
                error: `provableSample "${sample.artifactId}" tag16Hex does not match artifact salt`,
              });
              return;
            }
            const sampleValid = await pqCrypto.verifySample({
              hMasterHex: signedListing.body.masterKeyCommitment,
              tag16Hex: sample.tag16Hex,
              kItemHex: sample.kItemHex,
              piSampleHex: sample.piSampleHex,
            });
            if (!sampleValid) {
              sendJson(res, 400, {
                error: `provableSample "${sample.artifactId}" failed 2-block pi_sample ZK verification`,
              });
              return;
            }
          }
        }

        // Verify BCH OP_RETURN HWK1 anchor & storefront fee output
        const listingSha256 = sha256Hex(canonicalJson(signedListing));
        if (!anchorTxHex) {
          sendJson(res, 400, { error: 'anchorTxHex is required' });
          return;
        }
        let parsedAnchor: ReturnType<typeof parseAnchorTxHex>;
        try {
          parsedAnchor = parseAnchorTxHex(anchorTxHex, opts.network);
        } catch (err) {
          sendJson(res, 400, {
            error: `Invalid anchorTxHex: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
        const matchingAnchor = parsedAnchor.anchors.find(
          (a) => a.listingSha256Hex === listingSha256,
        );
        if (!matchingAnchor) {
          sendJson(res, 400, {
            error: 'Transaction does not contain a matching HWK1 OP_RETURN anchor for this listing',
          });
          return;
        }

        const txid =
          body.anchorTxId ??
          createHash('sha256')
            .update(createHash('sha256').update(Buffer.from(anchorTxHex, 'hex')).digest())
            .digest()
            .reverse()
            .toString('hex');

        // When a chain provider is configured, prove the anchor actually exists on-chain or in
        // the mempool. If not, try broadcasting the signed transaction first so a legitimate
        // listing whose anchor has not been relayed yet still succeeds.
        if (opts.provider) {
          let anchorVerified = false;
          try {
            anchorVerified = Boolean(await opts.provider.getRawTransaction(txid));
          } catch {
            anchorVerified = false;
          }
          if (!anchorVerified) {
            try {
              await opts.provider.sendRawTransaction(anchorTxHex);
              anchorVerified = true;
            } catch {
              anchorVerified = false;
            }
          }
          if (!anchorVerified) {
            sendJson(res, 400, {
              error: 'Anchor transaction is not valid or could not be verified/broadcast on-chain',
            });
            return;
          }
        }

        let feePaidSats = 0;
        if (opts.policy === 'fee' && opts.feeAddress && opts.minFeeSats > 0) {
          feePaidSats = parsedAnchor.payments
            .filter((o) => o.address === opts.feeAddress)
            .reduce((sum, o) => sum + Number(o.amountSats), 0);

          if (!existing && feePaidSats < opts.minFeeSats) {
            sendJson(res, 402, {
              error: `Storefront submission fee required: pay >= ${opts.minFeeSats} sats to ${opts.feeAddress} (got ${feePaidSats})`,
            });
            return;
          }
        }

        const approvalStatus: ApprovalStatus = existing
          ? opts.approvalRequired && signedListing.body.status !== 'delisted'
            ? 'pending'
            : existing.approvalStatus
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

        emitToSeller(saved.creatorId, 'listing_updated', {
          listingId: saved.listingId,
          revision: saved.revision,
          status: saved.status,
          approvalStatus: saved.approvalStatus,
        });

        sendJson(res, 201, { listing: enrichListing(saved) });
        return;
      }

      // 4b. Phase 2.2: Anchor block confirmation & deterministic random slice selection lookup
      const anchorBlockMatch = path.match(/^\/api\/listings\/([^/]+)\/anchor-block$/);
      if (req.method === 'GET' && anchorBlockMatch) {
        const listingId = decodeURIComponent(anchorBlockMatch[1]);
        const row = store.getListing(listingId);
        if (!row) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        const anchorBlock = await resolveAnchorBlock(row);
        const rs = row.signedListing.body.randomSampling ?? null;
        const selectedSlices =
          anchorBlock.confirmed && anchorBlock.anchorBlockHash && rs
            ? selectRandomSampleArtifacts({
                anchorBlockHash: anchorBlock.anchorBlockHash,
                listingId: row.listingId,
                artifacts: row.signedListing.body.artifacts ?? [],
                randomSampling: rs,
              })
            : null;
        sendJson(res, 200, {
          anchorBlock,
          randomSampling: rs,
          selectedSlices,
        });
        return;
      }

      // 4c. Phase 2.2: Fetch or publish signed post-confirmation random sample reveal sidecar
      const randomSamplesMatch = path.match(/^\/api\/listings\/([^/]+)\/random-samples$/);
      if (randomSamplesMatch && (req.method === 'GET' || req.method === 'POST')) {
        const listingId = decodeURIComponent(randomSamplesMatch[1]);
        const row = store.getListing(listingId);
        if (!row) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        const rs = row.signedListing.body.randomSampling ?? null;

        if (req.method === 'GET') {
          const anchorBlock = await resolveAnchorBlock(row);
          const sampleSet = store.getRandomSampleSet(listingId);
          const selectedSlices =
            anchorBlock.confirmed && anchorBlock.anchorBlockHash && rs
              ? selectRandomSampleArtifacts({
                  anchorBlockHash: anchorBlock.anchorBlockHash,
                  listingId: row.listingId,
                  artifacts: row.signedListing.body.artifacts ?? [],
                  randomSampling: rs,
                })
              : null;
          sendJson(res, 200, {
            listingId,
            anchorBlock,
            randomSampling: rs,
            selectedSlices,
            sampleSet,
          });
          return;
        }

        // POST /api/listings/:id/random-samples
        if (!rs) {
          sendJson(res, 400, { error: 'Random sampling is not enabled on this listing' });
          return;
        }
        const anchorBlock = await resolveAnchorBlock(row);
        if (!anchorBlock.confirmed || !anchorBlock.anchorBlockHash || !anchorBlock.anchorBlockHeight) {
          sendJson(res, 409, {
            error:
              'Listing anchor transaction is not yet confirmed in a BCH block. Wait for 1 confirmation before revealing random samples.',
            anchorBlock,
          });
          return;
        }

        const raw = await readBody(req, 1024 * 1024);
        const sampleSet = JSON.parse(raw.toString('utf8')) as SignedRandomSampleSet;
        if (
          !sampleSet?.body ||
          !sampleSet.creatorPublicKeyHex ||
          !sampleSet.signatureHex ||
          !Array.isArray(sampleSet.body.samples)
        ) {
          sendJson(res, 400, { error: 'Missing SignedRandomSampleSet fields' });
          return;
        }
        if (sampleSet.body.listingId !== listingId) {
          sendJson(res, 400, { error: 'SignedRandomSampleSet listingId mismatch' });
          return;
        }
        if (sampleSet.body.version !== 1 || sampleSet.body.revision !== 1) {
          sendJson(res, 400, {
            error: 'SignedRandomSampleSet must attest to the immutable revision-1 artifacts',
          });
          return;
        }
        if (sampleSet.creatorPublicKeyHex !== row.signedListing.creatorPublicKeyHex) {
          sendJson(res, 403, { error: 'Only the listing creator may publish random samples' });
          return;
        }
        if (
          sampleSet.body.anchorBlockHash.toLowerCase() !== anchorBlock.anchorBlockHash.toLowerCase() ||
          sampleSet.body.anchorBlockHeight !== anchorBlock.anchorBlockHeight
        ) {
          sendJson(res, 400, {
            error: `anchorBlockHash/height mismatch: expected block ${anchorBlock.anchorBlockHeight} (${anchorBlock.anchorBlockHash})`,
          });
          return;
        }

        // Verify ML-DSA-65 signature
        const sigCheck = await pqCrypto.verifySignature(
          sampleSet.creatorPublicKeyHex,
          canonicalRandomSampleSetBytes(sampleSet.body),
          sampleSet.signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== row.creatorId) {
          sendJson(res, 403, { error: 'Invalid ML-DSA-65 signature on SignedRandomSampleSet' });
          return;
        }

        // Deterministically recompute the exact required slice selection from the confirmed BCH block hash
        const expectedSlices = selectRandomSampleArtifacts({
          anchorBlockHash: anchorBlock.anchorBlockHash,
          listingId,
          artifacts: row.signedListing.body.artifacts ?? [],
          randomSampling: rs,
        });
        if (sampleSet.body.samples.length !== expectedSlices.length) {
          sendJson(res, 400, {
            error: `Expected exactly ${expectedSlices.length} revealed random slices, received ${sampleSet.body.samples.length}`,
          });
          return;
        }

        const artifactById = new Map(
          (row.signedListing.body.artifacts ?? []).map((a) => [a.id, a]),
        );
        for (let i = 0; i < expectedSlices.length; i++) {
          const expected = expectedSlices[i];
          const revealed = sampleSet.body.samples[i];
          if (
            revealed.artifactId !== expected.artifactId ||
            revealed.sliceIndex !== expected.sliceIndex
          ) {
            sendJson(res, 400, {
              error: `Cherry-picking rejected at position ${i}: expected slice "${expected.artifactId}" (#${expected.sliceIndex}), got "${revealed.artifactId}" (#${revealed.sliceIndex})`,
            });
            return;
          }
          const artifact = artifactById.get(revealed.artifactId);
          if (!artifact) {
            sendJson(res, 400, { error: `Unknown artifact "${revealed.artifactId}"` });
            return;
          }
          const expectedTag16 = computeItemTag16Hex(artifact.id, artifact.keySaltHex);
          if (revealed.tag16Hex.toLowerCase() !== expectedTag16) {
            sendJson(res, 400, {
              error: `Random sample "${revealed.artifactId}" tag16Hex does not match committed artifact salt`,
            });
            return;
          }
          if (!/^[0-9a-f]{64}$/i.test(revealed.piSampleSha256)) {
            sendJson(res, 400, {
              error: `Random sample "${revealed.artifactId}" has invalid piSampleSha256`,
            });
            return;
          }
          const proofBytes = blobs.get(revealed.piSampleSha256.toLowerCase());
          if (!proofBytes) {
            sendJson(res, 400, {
              error: `pi_sample proof blob ${revealed.piSampleSha256} must be uploaded to /api/blobs first`,
            });
            return;
          }
          const proofValid = await pqCrypto.verifySample({
            hMasterHex: row.signedListing.body.masterKeyCommitment,
            tag16Hex: expectedTag16,
            kItemHex: revealed.kItemHex,
            piSampleHex: proofBytes.toString('hex'),
          });
          if (!proofValid) {
            sendJson(res, 400, {
              error: `Random sample "${revealed.artifactId}" failed 2-block pi_sample ZK verification against h_master`,
            });
            return;
          }
        }

        store.upsertRandomSampleSet(sampleSet);
        sendJson(res, 201, {
          listingId,
          anchorBlock,
          sampleSet,
        });
        return;
      }

      // 5. Moderation approval / rejection endpoint
      const modMatch = path.match(/^\/api\/admin\/listings\/([^/]+)\/moderate$/);
      if (req.method === 'POST' && modMatch) {
        if (!adminTokenMatches(req.headers['x-admin-token'], opts.adminToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const { approvalStatus, purgeBlobs } = JSON.parse(raw.toString('utf8')) as {
          approvalStatus: ApprovalStatus;
          purgeBlobs?: boolean;
        };
        if (!['pending', 'approved', 'rejected'].includes(approvalStatus)) {
          sendJson(res, 400, { error: 'Invalid approvalStatus' });
          return;
        }
        const listingId = decodeURIComponent(modMatch[1]);
        const existing = store.getListing(listingId);
        if (!existing) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        const updated = store.setApprovalStatus(listingId, approvalStatus);
        if (!updated) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        let purgedBlobCount = 0;
        if (approvalStatus === 'rejected' && purgeBlobs !== false) {
          for (const hash of store.collectListingBlobHashes(updated)) {
            if (!store.isBlobReferencedByOtherListing(hash, listingId) && blobs.delete(hash)) {
              purgedBlobCount += 1;
            }
          }
        }
        emitToSeller(updated.creatorId, 'listing_updated', {
          listingId: updated.listingId,
          revision: updated.revision,
          status: updated.status,
          approvalStatus: updated.approvalStatus,
        });
        sendJson(res, 200, { listing: enrichListing(updated), purgedBlobCount });
        return;
      }

      // 5a. Creator banlist administration (moderator token required)
      if (req.method === 'GET' && path === '/api/admin/banned-creators') {
        if (!adminTokenMatches(req.headers['x-admin-token'], opts.adminToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        sendJson(res, 200, { bannedCreators: store.listBannedCreators() });
        return;
      }

      const creatorBanMatch = path.match(/^\/api\/admin\/creators\/([^/]+)\/ban$/);
      if (req.method === 'POST' && creatorBanMatch) {
        if (!adminTokenMatches(req.headers['x-admin-token'], opts.adminToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const creatorId = decodeURIComponent(creatorBanMatch[1]);
        const raw = await readBody(req, 64 * 1024);
        let banBody: { reason?: string; rejectListings?: boolean } = {};
        if (raw.length > 0) {
          banBody = JSON.parse(raw.toString('utf8') || '{}') as typeof banBody;
        }
        const reason = banBody.reason?.trim() || 'Banned by storefront moderator';
        store.banCreator(creatorId, reason);
        let rejectedListings = 0;
        let purgedBlobCount = 0;
        if (banBody.rejectListings !== false) {
          const listings = store.listListingsByCreator(creatorId);
          for (const listing of listings) {
            if (listing.approvalStatus === 'rejected') continue;
            const updated = store.setApprovalStatus(listing.listingId, 'rejected');
            if (!updated) continue;
            rejectedListings += 1;
            for (const hash of store.collectListingBlobHashes(updated)) {
              if (
                !store.isBlobReferencedByOtherListing(hash, listing.listingId) &&
                blobs.delete(hash)
              ) {
                purgedBlobCount += 1;
              }
            }
          }
        }
        sendJson(res, 200, { banned: true, creatorId, rejectedListings, purgedBlobCount });
        return;
      }

      const creatorUnbanMatch = path.match(/^\/api\/admin\/creators\/([^/]+)\/unban$/);
      if (req.method === 'POST' && creatorUnbanMatch) {
        if (!adminTokenMatches(req.headers['x-admin-token'], opts.adminToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const creatorId = decodeURIComponent(creatorUnbanMatch[1]);
        store.unbanCreator(creatorId);
        sendJson(res, 200, { banned: false, creatorId });
        return;
      }

      // 5a-2. Global PQ-signed creator profile (edit once -> applies to all listings)
      const creatorProfileMatch = path.match(/^\/api\/creators\/([^/]+)\/profile$/);
      if (creatorProfileMatch && (req.method === 'GET' || req.method === 'POST')) {
        const creatorId = decodeURIComponent(creatorProfileMatch[1]);

        if (req.method === 'GET') {
          sendJson(res, 200, { profile: store.getCreatorProfile(creatorId) });
          return;
        }

        if (!profileLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Creator profile rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }

        let profile: SignedCreatorProfile;
        try {
          const raw = await readBody(req, 128 * 1024);
          profile = JSON.parse(raw.toString('utf8')) as SignedCreatorProfile;
        } catch {
          sendJson(res, 400, { error: 'Invalid creator profile payload (max 128 KB JSON)' });
          return;
        }

        if (!profile?.body || !profile.creatorPublicKeyHex || !profile.signatureHex) {
          sendJson(res, 400, { error: 'Missing SignedCreatorProfile fields' });
          return;
        }
        const profileBody = profile.body;
        if (profileBody.version !== 1) {
          sendJson(res, 400, { error: 'profile.body.version must be 1' });
          return;
        }
        if (profileBody.creatorId !== creatorId) {
          sendJson(res, 400, { error: 'profile.body.creatorId does not match URL creatorId' });
          return;
        }
        if (!Number.isInteger(profileBody.revision) || profileBody.revision < 1) {
          sendJson(res, 400, { error: 'profile.body.revision must be an integer >= 1' });
          return;
        }
        if (
          typeof profileBody.creatorName !== 'string' ||
          profileBody.creatorName.trim().length < 1 ||
          profileBody.creatorName.trim().length > 80
        ) {
          sendJson(res, 400, { error: 'profile.body.creatorName must be 1..80 characters' });
          return;
        }
        if (
          profileBody.verifiedDomain !== null &&
          !isValidProfileDomain(profileBody.verifiedDomain)
        ) {
          sendJson(res, 400, {
            error:
              'profile.body.verifiedDomain must be null or a valid lowercase domain (e.g. example.com)',
          });
          return;
        }
        if (profileBody.nostrNpub !== null && typeof profileBody.nostrNpub !== 'string') {
          sendJson(res, 400, { error: 'profile.body.nostrNpub must be null or a string' });
          return;
        }
        if (profileBody.nostrAttestation) {
          if (!profileBody.nostrNpub) {
            sendJson(res, 400, { error: 'nostrAttestation requires nostrNpub' });
            return;
          }
          const nostrCheck = verifyMutualNostrAttestation(
            creatorId,
            profileBody.nostrNpub,
            profileBody.nostrAttestation,
          );
          if (!nostrCheck.valid) {
            sendJson(res, 400, {
              error: `Invalid mutual Nostr attestation: ${nostrCheck.reason}`,
            });
            return;
          }
        }
        if (!Array.isArray(profileBody.creatorLinks) || profileBody.creatorLinks.length > 5) {
          sendJson(res, 400, { error: 'profile.body.creatorLinks must be an array of at most 5 links' });
          return;
        }
        for (const link of profileBody.creatorLinks) {
          if (
            !link ||
            typeof link.label !== 'string' ||
            link.label.trim().length < 1 ||
            link.label.trim().length > 40 ||
            typeof link.url !== 'string'
          ) {
            sendJson(res, 400, {
              error: 'Each creator link requires a label (1..40 chars) and a URL',
            });
            return;
          }
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(link.url);
          } catch {
            sendJson(res, 400, { error: `Invalid creator link URL: ${link.url}` });
            return;
          }
          if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            sendJson(res, 400, { error: 'Creator link URLs must use http or https' });
            return;
          }
        }
        if (profileBody.tipAddress !== null) {
          if (
            typeof profileBody.tipAddress !== 'string' ||
            profileBody.tipAddress.trim().length === 0 ||
            profileBody.tipAddress.trim().length > 120 ||
            !isValidCashAddress(profileBody.tipAddress)
          ) {
            sendJson(res, 400, {
              error: 'profile.body.tipAddress must be null or a valid BCH CashAddress',
            });
            return;
          }
        }

        const sigCheck = await pqCrypto.verifySignature(
          profile.creatorPublicKeyHex,
          canonicalCreatorProfileBytes(profileBody),
          profile.signatureHex,
        );
        if (!sigCheck.valid) {
          sendJson(res, 400, { error: 'Invalid ML-DSA-65 creator profile signature' });
          return;
        }
        if (sigCheck.creator_id !== creatorId) {
          sendJson(res, 403, { error: 'Only the creator may publish this profile' });
          return;
        }
        if (store.isCreatorBanned(creatorId)) {
          sendJson(res, 403, { error: 'Creator is banned on this storefront' });
          return;
        }

        const existingProfile = store.getCreatorProfile(creatorId);
        if (existingProfile && profileBody.revision <= existingProfile.body.revision) {
          sendJson(res, 409, {
            error: `Revision must be > ${existingProfile.body.revision}`,
            currentRevision: existingProfile.body.revision,
          });
          return;
        }

        const savedProfile = store.upsertCreatorProfile(profile);
        for (const key of [...domainVerifyCache.keys()]) {
          if (key.startsWith(`${creatorId}:`)) domainVerifyCache.delete(key);
        }
        sendJson(res, 200, { profile: savedProfile });
        return;
      }

      // 5b. Live DNS TXT creator domain verification
      const creatorVerifyMatch = path.match(/^\/api\/creators\/([^/]+)\/verify-domain$/);
      if (req.method === 'GET' && creatorVerifyMatch) {
        if (!domainVerifyLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Domain verification rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
        const creatorId = decodeURIComponent(creatorVerifyMatch[1]);
        const requestUrl = new URL(req.url ?? '/', 'http://localhost');
        const rawDomain = requestUrl.searchParams.get('domain');
        const forceRefresh = requestUrl.searchParams.get('refresh') === '1';
        const requestedDomain = rawDomain ? normalizeDomainInput(rawDomain) : null;
        if (rawDomain && !requestedDomain) {
          sendJson(res, 400, {
            status: 'invalid',
            domain: null,
            creatorId,
            creatorPublicKeyHex: null,
            message: 'Enter a valid domain such as example.com (no path or port).',
            checkedAt: new Date().toISOString(),
          });
          return;
        }

        const creatorPublicKeyHex = store.getCreatorPublicKey(creatorId);
        if (!creatorPublicKeyHex) {
          sendJson(res, 404, {
            status: 'unverified',
            domain: requestedDomain,
            creatorId,
            creatorPublicKeyHex: null,
            message:
              'Publish at least one listing before verifying a domain for this creator identity.',
            checkedAt: new Date().toISOString(),
          });
          return;
        }

        const claimed = store.getCreatorDomainMaterial(creatorId);
        const domain = requestedDomain ?? claimed?.domain ?? null;
        if (!domain) {
          sendJson(res, 404, {
            status: 'unverified',
            domain: null,
            creatorId,
            creatorPublicKeyHex,
            message: 'This creator has not claimed a domain in any signed listing.',
            checkedAt: new Date().toISOString(),
          });
          return;
        }

        const cacheKey = `${creatorId}:${domain}`;
        if (!forceRefresh) {
          const cached = domainVerifyCache.get(cacheKey);
          if (cached && cached.expiresAt > Date.now()) {
            sendJson(res, 200, cached.body);
            return;
          }
        }
        const respond = (body: unknown) => {
          domainVerifyCache.set(cacheKey, {
            body,
            expiresAt: Date.now() + DOMAIN_VERIFY_CACHE_MS,
          });
          sendJson(res, 200, body);
        };

        const recordName = `${DOMAIN_TXT_PREFIX}${domain}`;
        const expectedValue = `${DOMAIN_TXT_VALUE_PREFIX}${creatorId}`.toLowerCase();
        const resolver = opts.resolveDomainTxt ?? defaultResolveDomainTxt;
        try {
          const records = await resolver(recordName);
          const matched = records.some(
            (record) => record.replace(/^"|"$/g, '').trim().toLowerCase() === expectedValue,
          );
          respond({
            status: matched ? 'verified' : 'invalid',
            domain,
            creatorId,
            creatorPublicKeyHex,
            message: matched
              ? `Verified via DNS TXT record ${recordName}.`
              : `No matching TXT record at ${recordName}. Expected "${expectedValue}".`,
            checkedAt: new Date().toISOString(),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          respond({
            status: 'unreachable',
            domain,
            creatorId,
            creatorPublicKeyHex,
            message: `Could not resolve DNS TXT for ${recordName}: ${message}`,
            checkedAt: new Date().toISOString(),
          });
        }
        return;
      }

      // 6. Outbound Seller Presence Heartbeat (ML-DSA-65 signed; zero port forwarding!)
      if (req.method === 'POST' && path === '/api/seller/heartbeat') {
        if (!heartbeatLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Seller heartbeat rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
        const raw = await readBody(req, 256 * 1024);
        const hb = JSON.parse(raw.toString('utf8')) as SignedSellerHeartbeat;
        if (!hb?.body || !hb.creatorPublicKeyHex || !hb.signatureHex) {
          sendJson(res, 400, { error: 'Missing signed heartbeat fields' });
          return;
        }
        if (Math.abs(Date.now() - Number(hb.body.timestampMs)) > 120_000) {
          sendJson(res, 400, { error: 'Stale heartbeat timestamp' });
          return;
        }
        const sigCheck = await pqCrypto.verifySignature(
          hb.creatorPublicKeyHex,
          canonicalHeartbeatBytes(hb.body),
          hb.signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== hb.body.creatorId) {
          sendJson(res, 403, { error: 'Invalid ML-DSA-65 heartbeat signature' });
          return;
        }

        if (hb.body.offline) {
          store.clearPresence(
            sigCheck.creator_id,
            hb.body.listingIds.length > 0 ? hb.body.listingIds : undefined,
          );
          sendJson(res, 200, { ok: true, online: false, listingsUpdated: hb.body.listingIds.length });
          return;
        }

        // Only update presence for listings actually owned by this creatorId
        const ownedIds = hb.body.listingIds.filter((id) => {
          const listing = store.getListing(id);
          return listing && listing.creatorId === sigCheck.creator_id;
        });
        const seenMs = Date.now();
        store.recordPresence(
          sigCheck.creator_id,
          ownedIds,
          hb.body.mode === 'next-block' ? 'next-block' : 'instant',
          seenMs,
        );
        sendJson(res, 200, {
          ok: true,
          online: true,
          listingsUpdated: ownedIds.length,
          ttlMs: presenceTtlMs,
        });
        return;
      }

      // 7. Outbound Seller Event Stream (SSE — zero inbound ports needed on seller machine!)
      if (req.method === 'GET' && path === '/api/seller/events') {
        const creatorId = url.searchParams.get('creatorId');
        if (!creatorId) {
          sendJson(res, 400, { error: 'creatorId query param required' });
          return;
        }
        const sseIp = clientKey(req, trustProxy);
        if (!acquireSseSlot(sseIp)) {
          sendJson(
            res,
            429,
            { error: 'Too many concurrent event stream connections' },
            { 'retry-after': '60' },
          );
          return;
        }
        let sseReleased = false;
        const releaseSse = () => {
          if (sseReleased) return;
          sseReleased = true;
          releaseSseSlot(sseIp);
          removeStream(sellerStreams, creatorId, res);
        };
        req.on('close', releaseSse);
        res.on('close', releaseSse);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'access-control-allow-origin': '*',
        });
        addStream(sellerStreams, creatorId, res);
        writeSseEvent(res, 'connected', { creatorId, ts: Date.now() });
        return;
      }

      // 8. Blind PQ-Sealed Mailbox: Buyer creates purchase request (ML-KEM-768 pubkey only)
      if (req.method === 'POST' && path === '/api/requests') {
        if (!requestLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(res, 429, { error: 'Purchase request rate limit exceeded; retry in a minute' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const {
          listingId,
          buyerKemPubkeyHex,
          cancelTokenHash,
          purchaseMode: requestedMode,
          quantity: requestedQuantity,
          offerSats: requestedOfferSats,
          requestKind: requestedKind,
        } = JSON.parse(raw.toString('utf8')) as {
          listingId: string;
          buyerKemPubkeyHex: string;
          cancelTokenHash?: string;
          purchaseMode?: 'instant' | 'next-block' | 'manual';
          quantity?: number;
          offerSats?: number;
          requestKind?: PurchaseRequestKind;
        };
        if (!listingId || !buyerKemPubkeyHex || !/^[0-9a-f]+$/i.test(buyerKemPubkeyHex)) {
          sendJson(res, 400, { error: 'listingId and valid hex buyerKemPubkeyHex required' });
          return;
        }
        if (cancelTokenHash && !/^[0-9a-f]{64}$/i.test(cancelTokenHash)) {
          sendJson(res, 400, { error: 'cancelTokenHash must be a SHA-256 hex digest' });
          return;
        }
        const quantity =
          requestedQuantity === undefined ? 1 : Number(requestedQuantity);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
          sendJson(res, 400, { error: 'quantity must be an integer between 1 and 100' });
          return;
        }
        if (
          requestedKind !== undefined &&
          requestedKind !== 'escrow' &&
          requestedKind !== 'direct_invoice'
        ) {
          sendJson(res, 400, { error: 'requestKind must be escrow or direct_invoice' });
          return;
        }
        const requestKind: PurchaseRequestKind = requestedKind ?? 'escrow';
        const listing = store.getListing(listingId);
        if (!listing) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        if (listing.approvalStatus !== 'approved' || listing.status !== 'active') {
          sendJson(res, 403, { error: 'Listing is not currently available for purchase' });
          return;
        }
        const listingBody = listing.signedListing.body;
        if (listingBody.isFreeRelease || listingBody.priceSats === 0) {
          sendJson(res, 400, {
            error: 'Free releases can be downloaded directly without escrow checkout.',
          });
          return;
        }

        let validatedOfferSats: number | null = null;
        if (requestedOfferSats !== undefined && requestedOfferSats !== null) {
          if (!Number.isInteger(requestedOfferSats) || requestedOfferSats < 1000) {
            sendJson(res, 400, { error: 'offerSats must be an integer >= 1000 satoshis' });
            return;
          }
          let minUnitSats = listingBody.priceSats;
          if (listingBody.pricing) {
            const rates = await getFiatRates();
            const fiatQuoted = computeFiatMinSats(listingBody.pricing, rates.bchPerCurrency);
            if (fiatQuoted > 0) {
              // Allow 2% slippage cushion for live fiat quoting between buyer view and request arrival
              minUnitSats = Math.floor(fiatQuoted * 0.98);
            }
          }
          const minTotalSats = minUnitSats * quantity;
          if (requestedOfferSats < minTotalSats) {
            sendJson(res, 400, {
              error: `offerSats (${requestedOfferSats}) is below the listing minimum (${minTotalSats} sats)`,
            });
            return;
          }
          if (!listingBody.allowPayWhatYouWant && !listingBody.pricing && requestedOfferSats !== listingBody.priceSats * quantity) {
            sendJson(res, 400, {
              error: 'This listing has a fixed price (Pay-What-You-Want is not enabled)',
            });
            return;
          }
          validatedOfferSats = requestedOfferSats;
        }
        if (
          requestedMode !== undefined &&
          requestedMode !== 'instant' &&
          requestedMode !== 'next-block' &&
          requestedMode !== 'manual'
        ) {
          sendJson(res, 400, { error: 'purchaseMode must be instant, next-block, or manual' });
          return;
        }
        const presence = store.getPresence(listing.listingId);
        const sellerOnline = Boolean(presence && Date.now() - presence.lastSeenMs <= presenceTtlMs);
        const purchaseMode = requestedMode ?? 'manual';
        if (purchaseMode === 'instant' && (!sellerOnline || presence?.mode !== 'instant')) {
          sendJson(res, 409, {
            error: 'Instant fulfilment is no longer available. Retry in Manual mode; no BCH was sent.',
          });
          return;
        }
        const request = store.createPurchaseRequest({
          requestId: randomUUID(),
          listingId: listing.listingId,
          creatorId: listing.creatorId,
          buyerKemPubkeyHex: buyerKemPubkeyHex.toLowerCase(),
          cancelTokenHash: cancelTokenHash?.toLowerCase(),
          purchaseMode,
          quantity,
          offerSats: validatedOfferSats,
          requestKind,
          offerDeadlineAt:
            purchaseMode === 'instant'
              ? new Date(Date.now() + INSTANT_OFFER_TIMEOUT_MS).toISOString()
              : null,
        });
        emitToSeller(listing.creatorId, 'request_created', { request });
        sendJson(res, 201, { request, sellerOnline });
        return;
      }

      if (req.method === 'GET' && path === '/api/requests') {
        const listingId = url.searchParams.get('listingId') ?? undefined;
        const creatorId = url.searchParams.get('creatorId') ?? undefined;
        const status = (url.searchParams.get('status') ?? undefined) as
          | PurchaseRequestStatus
          | undefined;
        sendJson(res, 200, {
          requests: store.listPurchaseRequests({ listingId, creatorId, status }),
        });
        return;
      }

      const reqEventsMatch = path.match(/^\/api\/requests\/([^/]+)\/events$/);
      if (req.method === 'GET' && reqEventsMatch) {
        const requestId = decodeURIComponent(reqEventsMatch[1]);
        const current = store.getPurchaseRequest(requestId);
        if (!current) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        const sseIp = clientKey(req, trustProxy);
        if (!acquireSseSlot(sseIp)) {
          sendJson(
            res,
            429,
            { error: 'Too many concurrent event stream connections' },
            { 'retry-after': '60' },
          );
          return;
        }
        let sseReleased = false;
        const releaseSse = () => {
          if (sseReleased) return;
          sseReleased = true;
          releaseSseSlot(sseIp);
          removeStream(requestStreams, requestId, res);
        };
        req.on('close', releaseSse);
        res.on('close', releaseSse);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'access-control-allow-origin': '*',
        });
        addStream(requestStreams, requestId, res);
        writeSseEvent(res, 'request_updated', { request: current });
        return;
      }

      const reqCancelMatch = path.match(/^\/api\/requests\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && reqCancelMatch) {
        const requestId = decodeURIComponent(reqCancelMatch[1]);
        const existing = store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        if (existing.status !== 'requested' && existing.status !== 'offered') {
          sendJson(res, 409, { error: `Request cannot be cancelled in status '${existing.status}'` });
          return;
        }
        const raw = await readBody(req, 4 * 1024);
        const { cancelToken } = JSON.parse(raw.toString('utf8')) as { cancelToken?: string };
        if (!cancelToken || !/^[0-9a-f]{64}$/i.test(cancelToken)) {
          sendJson(res, 400, { error: 'A valid cancelToken is required' });
          return;
        }
        const cancelTokenHash = createHash('sha256').update(cancelToken, 'utf8').digest('hex');
        const updated = store.cancelPurchaseRequest(requestId, cancelTokenHash);
        if (!updated) {
          sendJson(res, 403, { error: 'Invalid cancellation token' });
          return;
        }
        emitToSeller(updated.creatorId, 'request_cancelled', { request: updated });
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqOfferMatch = path.match(/^\/api\/requests\/([^/]+)\/offer$/);
      if (req.method === 'POST' && reqOfferMatch) {
        const requestId = decodeURIComponent(reqOfferMatch[1]);
        const existing = store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        if (existing.status !== 'requested') {
          sendJson(res, 409, { error: `Request is already in status '${existing.status}'` });
          return;
        }
        if (
          existing.purchaseMode === 'instant' &&
          existing.offerDeadlineAt &&
          Date.now() > Date.parse(existing.offerDeadlineAt)
        ) {
          sendJson(res, 409, {
            error: 'Instant offer deadline expired. The buyer can retry in Manual mode without funding.',
          });
          return;
        }
        const raw = await readBody(req, 16 * 1024 * 1024);
        const submission = JSON.parse(raw.toString('utf8')) as SignedMailboxOfferSubmission;
        if (
          !submission?.body ||
          !submission.sealedOfferEnvelope ||
          !submission.creatorPublicKeyHex ||
          !submission.signatureHex
        ) {
          sendJson(res, 400, { error: 'Missing signed sealed offer submission fields' });
          return;
        }
        if (
          submission.body.requestId !== requestId ||
          submission.body.listingId !== existing.listingId
        ) {
          sendJson(res, 400, { error: 'Offer submission requestId/listingId mismatch' });
          return;
        }
        const expectedEnvHash = sha256Hex(canonicalJson(submission.sealedOfferEnvelope));
        if (submission.body.envelopeSha256 !== expectedEnvHash) {
          sendJson(res, 400, { error: 'envelopeSha256 does not match sealedOfferEnvelope' });
          return;
        }
        const sigCheck = await pqCrypto.verifySignature(
          submission.creatorPublicKeyHex,
          canonicalMailboxOfferSubmissionBytes(submission.body),
          submission.signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== existing.creatorId) {
          sendJson(res, 403, { error: 'Invalid ML-DSA-65 creator signature on sealed offer' });
          return;
        }
        // Indexer stores ONLY the opaque ML-KEM-768 envelope — it NEVER sees e, h_t, or k_master!
        const updated = store.attachSealedOffer(
          requestId,
          submission.body.offerId,
          submission.sealedOfferEnvelope,
        );
        if (!updated) {
          sendJson(res, 409, { error: 'Failed to attach sealed offer' });
          return;
        }
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqFundMatch = path.match(/^\/api\/requests\/([^/]+)\/fund$/);
      if (req.method === 'POST' && reqFundMatch) {
        const requestId = decodeURIComponent(reqFundMatch[1]);
        const existing = store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        const raw = await readBody(req, 256 * 1024);
        let body: {
          sealedFundingEnvelope?: SealedEnvelope;
          escrowAddress?: string;
          escrowTxId?: string;
          escrowVout?: number;
          buyerPubkeyHex?: string;
          hashLockHex?: string;
          amountSats?: number;
          refundTimeoutBlocks: number;
          cancelToken?: string;
        };
        try {
          body = JSON.parse(raw.toString('utf8') || '{}') as typeof body;
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON funding body' });
          return;
        }
        const requiredCancelTokenHash = store.getRequestCancelTokenHash(requestId);
        if (requiredCancelTokenHash) {
          const provided = body.cancelToken;
          const validFormat = typeof provided === 'string' && /^[0-9a-f]{64}$/i.test(provided);
          const providedHash = validFormat
            ? createHash('sha256').update(provided, 'utf8').digest('hex')
            : null;
          if (!providedHash || providedHash !== requiredCancelTokenHash) {
            sendJson(res, 403, { error: 'Valid buyer cancelToken required' });
            return;
          }
        }
        if (
          existing.purchaseMode === 'instant' &&
          body.refundTimeoutBlocks !== INSTANT_REFUND_TIMEOUT_BLOCKS
        ) {
          sendJson(res, 400, {
            error: `Instant purchases require a ${INSTANT_REFUND_TIMEOUT_BLOCKS}-block refund timeout`,
          });
          return;
        }
        let updated: PurchaseRequestRecord | null = null;
        if (body.sealedFundingEnvelope) {
          const env = body.sealedFundingEnvelope;
          if (!env.kem_ciphertext_hex || !env.nonce_hex || !env.ciphertext_hex) {
            sendJson(res, 400, { error: 'Incomplete sealedFundingEnvelope' });
            return;
          }
          // Blind mode: storefront stores ONLY the opaque ML-KEM-768 funding envelope.
          updated = store.markRequestFunded(requestId, {
            sealedFundingEnvelope: env,
            refundTimeoutBlocks: body.refundTimeoutBlocks,
          });
        } else {
          if (
            !body.escrowAddress ||
            !body.escrowTxId ||
            body.escrowVout === undefined ||
            !body.buyerPubkeyHex ||
            !body.hashLockHex ||
            body.amountSats === undefined
          ) {
            sendJson(res, 400, { error: 'Missing funding fields or sealedFundingEnvelope' });
            return;
          }
          updated = store.markRequestFunded(requestId, {
            escrowAddress: body.escrowAddress,
            escrowTxId: body.escrowTxId,
            escrowVout: body.escrowVout,
            buyerPubkeyHex: body.buyerPubkeyHex,
            hashLockHex: body.hashLockHex,
            amountSats: body.amountSats,
            refundTimeoutBlocks: body.refundTimeoutBlocks,
          });
        }
        if (!updated) {
          sendJson(res, 409, { error: 'Request cannot be marked funded in current state' });
          return;
        }
        emitToSeller(updated.creatorId, 'request_funded', { request: updated });
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqWaitMatch = path.match(/^\/api\/requests\/([^/]+)\/waiting-confirm$/);
      if (req.method === 'POST' && reqWaitMatch) {
        const requestId = decodeURIComponent(reqWaitMatch[1]);
        const existing = store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        let waitBody: {
          statusNote?: string;
          creatorPublicKeyHex?: string;
          signatureHex?: string;
          timestampMs?: number;
        };
        try {
          waitBody = JSON.parse(raw.toString('utf8') || '{}') as typeof waitBody;
        } catch {
          sendJson(res, 403, {
            error: 'Valid creator ML-DSA-65 waiting-confirm signature required',
          });
          return;
        }
        const { statusNote, creatorPublicKeyHex, signatureHex, timestampMs } = waitBody;
        const effectiveNote =
          statusNote ?? 'Waiting for 1 BCH block confirmation before seller claims escrow…';
        const timestamp = Number(timestampMs);
        if (
          !creatorPublicKeyHex ||
          !signatureHex ||
          !Number.isFinite(timestamp) ||
          Math.abs(Date.now() - timestamp) > 120_000
        ) {
          sendJson(res, 403, {
            error: 'Valid creator ML-DSA-65 waiting-confirm signature required',
          });
          return;
        }
        const sigCheck = await pqCrypto.verifySignature(
          creatorPublicKeyHex,
          Buffer.from(
            `hashwick:waiting-confirm:v1:${requestId}:${timestamp}:${effectiveNote}`,
            'utf8',
          ),
          signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== existing.creatorId) {
          sendJson(res, 403, {
            error: 'Valid creator ML-DSA-65 waiting-confirm signature required',
          });
          return;
        }
        const updated = store.markRequestWaitingConfirm(requestId, effectiveNote);
        if (!updated) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqClaimMatch = path.match(/^\/api\/requests\/([^/]+)\/claim$/);
      if (req.method === 'POST' && reqClaimMatch) {
        const requestId = decodeURIComponent(reqClaimMatch[1]);
        const existing = store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        const raw = await readBody(req, 2 * 1024 * 1024);
        const parsed = JSON.parse(raw.toString('utf8')) as Partial<SignedMailboxClaimSubmission> & {
          claimTxId?: string;
          claimTxHex?: string;
        };

        // Private blind claim path: ML-KEM-768 envelope sealed to buyer + creator ML-DSA-65 sig
        if (parsed.sealedClaimEnvelope) {
          if (!parsed.body || !parsed.creatorPublicKeyHex || !parsed.signatureHex) {
            sendJson(res, 400, { error: 'Missing signed sealed claim submission fields' });
            return;
          }
          if (
            parsed.body.requestId !== requestId ||
            parsed.body.listingId !== existing.listingId
          ) {
            sendJson(res, 400, { error: 'Claim submission requestId/listingId mismatch' });
            return;
          }
          const expectedEnvHash = sha256Hex(canonicalJson(parsed.sealedClaimEnvelope));
          if (parsed.body.envelopeSha256 !== expectedEnvHash) {
            sendJson(res, 400, { error: 'envelopeSha256 does not match sealedClaimEnvelope' });
            return;
          }
          const sigCheck = await pqCrypto.verifySignature(
            parsed.creatorPublicKeyHex,
            canonicalMailboxClaimSubmissionBytes(parsed.body),
            parsed.signatureHex,
          );
          if (!sigCheck.valid || sigCheck.creator_id !== existing.creatorId) {
            sendJson(res, 403, { error: 'Invalid ML-DSA-65 creator signature on sealed claim' });
            return;
          }
          const updated = store.markRequestClaimedSealed(requestId, parsed.sealedClaimEnvelope);
          if (!updated) {
            sendJson(res, 404, { error: 'Purchase request not found' });
            return;
          }
          emitToRequest(updated);
          sendJson(res, 200, { request: updated });
          return;
        }

        // Legacy plaintext claim fallback
        if (!existing.hashLockHex) {
          sendJson(res, 400, {
            error: 'Private request requires a signed sealedClaimEnvelope',
          });
          return;
        }
        if (!parsed.claimTxId || !parsed.claimTxHex) {
          sendJson(res, 400, { error: 'claimTxId and claimTxHex required' });
          return;
        }
        const preimage = extractPreimageFromClaimTx(parsed.claimTxHex, existing.hashLockHex);
        if (!preimage) {
          sendJson(res, 400, {
            error: 'claimTxHex does not reveal preimage matching request hashLock',
          });
          return;
        }
        const updated = store.markRequestClaimed(requestId, parsed.claimTxId, parsed.claimTxHex);
        if (!updated) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqRefundMatch = path.match(/^\/api\/requests\/([^/]+)\/refund$/);
      if (req.method === 'POST' && reqRefundMatch) {
        const requestId = decodeURIComponent(reqRefundMatch[1]);
        const raw = await readBody(req, 64 * 1024);
        let refundBody: { refundTxId?: string; cancelToken?: string } = {};
        if (raw.length > 0) {
          try {
            refundBody = JSON.parse(raw.toString('utf8')) as typeof refundBody;
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON refund body' });
            return;
          }
        }
        const { refundTxId, cancelToken } = refundBody;
        const requiredCancelTokenHash = store.getRequestCancelTokenHash(requestId);
        if (requiredCancelTokenHash) {
          const validFormat = typeof cancelToken === 'string' && /^[0-9a-f]{64}$/i.test(cancelToken);
          const providedHash = validFormat
            ? createHash('sha256').update(cancelToken, 'utf8').digest('hex')
            : null;
          if (!providedHash || providedHash !== requiredCancelTokenHash) {
            sendJson(res, 403, { error: 'Valid buyer cancelToken required' });
            return;
          }
        }
        const updated = store.markRequestRefunded(requestId, refundTxId);
        if (!updated) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqSingleMatch = path.match(/^\/api\/requests\/([^/]+)$/);
      if (req.method === 'GET' && reqSingleMatch) {
        const requestId = decodeURIComponent(reqSingleMatch[1]);
        const found = store.getPurchaseRequest(requestId);
        if (!found) {
          sendJson(res, 404, { error: 'Purchase request not found' });
          return;
        }
        sendJson(res, 200, { request: found });
        return;
      }

      // 9. Buyer-verified defect reports (with dispute-only disclosure of signedOffer)
      if (req.method === 'POST' && path === '/api/reports') {
        if (!reportLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Defect report rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
        const raw = await readBody(req, 16 * 1024 * 1024);
        const report = JSON.parse(raw.toString('utf8')) as ProofOfPurchaseReport;
        if (
          !report.listingId ||
          !report.escrowTxId ||
          !report.buyerBchPubkeyHex ||
          !report.buyerSignatureHex
        ) {
          sendJson(res, 400, { error: 'Incomplete defect report' });
          return;
        }
        const listing = store.getListing(report.listingId);
        if (!listing) {
          sendJson(res, 404, { error: 'Listing not found for defect report' });
          return;
        }

        // Verify the buyer's compact ECDSA proof-of-purchase signature over the same
        // canonical payload produced by apps/web `signProofOfPurchaseMessage`.
        const proofPayload = `${report.listingId}|${report.escrowTxId}|${report.escrowVout}|${report.reason}|${report.details}|${report.createdAt}`;
        let buyerSignatureValid = false;
        if (
          /^[0-9a-f]{128}$/i.test(report.buyerSignatureHex) &&
          /^[0-9a-f]{66}$/i.test(report.buyerBchPubkeyHex)
        ) {
          try {
            const digest = createHash('sha256').update(proofPayload, 'utf8').digest();
            buyerSignatureValid = secp256k1.verify(
              Buffer.from(report.buyerSignatureHex, 'hex'),
              digest,
              Buffer.from(report.buyerBchPubkeyHex, 'hex'),
            );
          } catch {
            buyerSignatureValid = false;
          }
        }
        if (!buyerSignatureValid) {
          sendJson(res, 403, { error: 'Invalid buyer proof-of-purchase signature' });
          return;
        }

        // When a chain provider is available, reject reports for escrows that do not exist.
        if (opts.provider) {
          let escrowExists = false;
          try {
            escrowExists = Boolean(await opts.provider.getRawTransaction(report.escrowTxId));
          } catch {
            escrowExists = false;
          }
          if (!escrowExists) {
            sendJson(res, 400, {
              error: 'escrowTxId does not exist on the configured BCH network',
            });
            return;
          }
        }

        if (
          !listing.signedListing.body.sellerBchPubkeyHex &&
          !report.signedOffer &&
          !report.signedInvoice
        ) {
          sendJson(res, 400, {
            error:
              'This privacy-preserving listing requires attaching the creator-signed offer (signedOffer) or direct invoice (signedInvoice) to prove purchase ownership.',
          });
          return;
        }
        if (report.signedInvoice) {
          const invoice = report.signedInvoice;
          if (
            !invoice.body ||
            !invoice.creatorPublicKeyHex ||
            !invoice.signatureHex ||
            invoice.body.listingId !== report.listingId
          ) {
            sendJson(res, 400, { error: 'Invalid signedInvoice attached to defect report' });
            return;
          }
          if (invoice.creatorPublicKeyHex !== listing.signedListing.creatorPublicKeyHex) {
            sendJson(res, 403, { error: 'signedInvoice creator key does not match listing creator' });
            return;
          }
          if (invoice.body.amountSats < listing.signedListing.body.priceSats) {
            sendJson(res, 400, {
              error: 'Direct invoice amount is less than the listing price',
            });
            return;
          }
          const invSig = await pqCrypto.verifySignature(
            invoice.creatorPublicKeyHex,
            canonicalDirectInvoiceBytes(invoice.body),
            invoice.signatureHex,
          );
          if (!invSig.valid || invSig.creator_id !== listing.creatorId) {
            sendJson(res, 403, { error: 'Invalid ML-DSA-65 signature on attached signedInvoice' });
            return;
          }
        } else if (report.signedOffer) {
          const offer = report.signedOffer;
          if (
            !offer.body ||
            !offer.creatorPublicKeyHex ||
            !offer.signatureHex ||
            offer.body.listingId !== report.listingId
          ) {
            sendJson(res, 400, { error: 'Invalid signedOffer attached to defect report' });
            return;
          }
          if (offer.creatorPublicKeyHex !== listing.signedListing.creatorPublicKeyHex) {
            sendJson(res, 403, { error: 'signedOffer creator key does not match listing creator' });
            return;
          }
          const offerSig = await pqCrypto.verifySignature(
            offer.creatorPublicKeyHex,
            canonicalOfferBytes(offer.body),
            offer.signatureHex,
          );
          if (!offerSig.valid || offerSig.creator_id !== listing.creatorId) {
            sendJson(res, 403, { error: 'Invalid ML-DSA-65 signature on attached signedOffer' });
            return;
          }
          try {
            deriveHashLockEscrowAddress({
              buyerPubkeyHex: report.buyerBchPubkeyHex,
              sellerPubkeyHex: offer.body.sellerBchPubkeyHex,
              hashLockHex: offer.body.hashLockHex,
              refundTimeoutBlocks: offer.body.refundTimeoutBlocks,
              network: opts.network,
            });
          } catch (err) {
            sendJson(res, 400, {
              error: `Invalid escrow parameters in defect report: ${err instanceof Error ? err.message : String(err)}`,
            });
            return;
          }
        }

        // Objective cryptographic fraud proof verification (AES-GCM auth failure or plaintextSha256 mismatch)
        report.fraudProofVerified = false;
        if (report.fraudProof) {
          if (!report.signedOffer) {
            sendJson(res, 400, {
              error: 'Objective fraudProof requires attaching the creator-signed offer (signedOffer)',
            });
            return;
          }
          const { preimageTHex, artifactId } = report.fraudProof;
          if (!/^[0-9a-f]{64}$/i.test(preimageTHex)) {
            sendJson(res, 400, { error: 'Invalid preimageTHex in fraudProof' });
            return;
          }
          const preimageHash = createHash('sha256')
            .update(Buffer.from(preimageTHex, 'hex'))
            .digest('hex');
          if (preimageHash !== report.signedOffer.body.hashLockHex.toLowerCase()) {
            sendJson(res, 400, {
              error: 'fraudProof preimageTHex does not match signedOffer hashLockHex',
            });
            return;
          }
          let kMasterHex: string;
          try {
            kMasterHex = await pqCrypto.unwrapKey(
              report.signedOffer.body.wrappedKeyHex,
              preimageTHex,
              listing.signedListing.body.masterKeyCommitment,
            );
          } catch {
            sendJson(res, 400, {
              error: 'fraudProof preimageTHex failed to unwrap masterKeyCommitment',
            });
            return;
          }

          const targetArtifact = artifactId
            ? listing.signedListing.body.artifacts?.find((a) => a.id === artifactId)
            : listing.signedListing.body.artifacts?.[0];
          const targetSha256 = targetArtifact
            ? targetArtifact.source.sha256
            : listing.signedListing.body.archive.sha256;
          const ciphertext = blobs.get(targetSha256);
          if (!ciphertext) {
            sendJson(res, 400, {
              error: 'Cannot verify objective fraudProof: listing ciphertext blob is not hosted on this storefront',
            });
            return;
          }
          const decryptKeyHex = targetArtifact
            ? (
                await pqCrypto.deriveItemKey(
                  kMasterHex,
                  targetArtifact.id,
                  targetArtifact.keySaltHex,
                )
              ).k_item_hex
            : kMasterHex;

          let objectiveDefectConfirmed = false;
          try {
            const decrypted = await pqCrypto.decryptArchive(ciphertext, decryptKeyHex);
            if (
              targetArtifact &&
              decrypted.sha256.toLowerCase() !== targetArtifact.plaintextSha256.toLowerCase()
            ) {
              objectiveDefectConfirmed = true;
              report.fraudProof.failureKind = 'plaintext_sha256_mismatch';
            }
          } catch {
            objectiveDefectConfirmed = true;
            report.fraudProof.failureKind = 'gcm_auth_failed';
          }

          if (!objectiveDefectConfirmed) {
            sendJson(res, 400, {
              error:
                'Objective fraudProof rejected: committed archive decrypted cleanly and matched plaintextSha256.',
            });
            return;
          }
          report.fraudProofVerified = true;
        }
        try {
          store.addDefectReport(report);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('UNIQUE')) {
            sendJson(res, 409, {
              error: 'A defect report already exists for this purchase.',
            });
            return;
          }
          throw err;
        }
        sendJson(res, 201, { status: 'recorded', report });
        return;
      }

      // 9b. Creator ML-DSA-65 signed reply on a buyer defect report
      if (req.method === 'POST' && path === '/api/reports/reply') {
        if (!reportLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Defect report reply rate limit exceeded; retry in a minute' },
            { 'retry-after': '60' },
          );
          return;
        }
        const raw = await readBody(req, 128 * 1024);
        const reply = JSON.parse(raw.toString('utf8')) as SignedSellerReportReply;
        if (
          !reply?.body ||
          !reply.creatorPublicKeyHex ||
          !reply.signatureHex ||
          !reply.body.replyText?.trim()
        ) {
          sendJson(res, 400, { error: 'Incomplete signed seller reply' });
          return;
        }
        const listing = store.getListing(reply.body.listingId);
        if (!listing) {
          sendJson(res, 404, { error: 'Listing not found' });
          return;
        }
        const existingReport = store.getDefectReport(
          reply.body.escrowTxId,
          reply.body.escrowVout,
        );
        if (!existingReport || existingReport.listingId !== reply.body.listingId) {
          sendJson(res, 404, { error: 'Defect report not found' });
          return;
        }
        const sigCheck = await pqCrypto.verifySignature(
          reply.creatorPublicKeyHex,
          canonicalReportReplyBytes(reply.body),
          reply.signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== listing.creatorId) {
          sendJson(res, 403, { error: 'Only the listing creator may sign a reply to this report' });
          return;
        }
        store.upsertReportReply(reply);
        sendJson(res, 200, { ok: true, reply });
        return;
      }

      // 9c. Opt-in moderator inspection: admin decrypts buyer-attached K_master sealed to moderatorKem
      if (req.method === 'POST' && path === '/api/admin/reports/decrypt-key') {
        if (!adminTokenMatches(req.headers['x-admin-token'], opts.adminToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        if (!moderatorKem) {
          sendJson(res, 503, { error: 'Moderator KEM key is not configured on this storefront' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const { escrowTxId, escrowVout } = JSON.parse(raw.toString('utf8')) as {
          escrowTxId: string;
          escrowVout: number;
        };
        const report = store.getDefectReport(escrowTxId, escrowVout ?? 0);
        if (!report?.moderatorSealedKeyEnvelope) {
          sendJson(res, 404, {
            error: 'No moderator-encrypted inspection key attached to this report',
          });
          return;
        }
        const opened = await pqCrypto.openEnvelope(
          moderatorKem.decaps_key_hex,
          report.moderatorSealedKeyEnvelope,
        );
        sendJson(res, 200, { inspection: JSON.parse(Buffer.from(opened).toString('utf8')) });
        return;
      }

      if (req.method === 'GET' && path === '/api/reports') {
        const listingId = url.searchParams.get('listingId') ?? undefined;
        sendJson(res, 200, { reports: store.listDefectReports(listingId) });
        return;
      }

      // 10. Optional blind end-to-end encrypted buyer library sync (opaque AES-256-GCM blob)
      const syncMatch = path.match(/^\/api\/library-sync\/([0-9a-f]{64})$/);
      if (syncMatch && req.method === 'PUT') {
        if (!requestLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(res, 429, { error: 'Library sync rate limit exceeded; retry shortly' });
          return;
        }
        const slotId = syncMatch[1];
        const raw = await readBody(req, 2 * 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8')) as {
          authToken?: string;
          ivHex?: string;
          ciphertextHex?: string;
        };
        if (
          !body.authToken ||
          !/^[0-9a-f]{64}$/i.test(body.authToken) ||
          !body.ivHex ||
          !body.ciphertextHex
        ) {
          sendJson(res, 400, { error: 'Valid authToken, ivHex, and ciphertextHex required' });
          return;
        }
        const authTokenHash = createHash('sha256')
          .update(body.authToken.toLowerCase(), 'utf8')
          .digest('hex');
        const saved = store.putEncryptedLibrary(
          slotId,
          authTokenHash,
          JSON.stringify({ ivHex: body.ivHex, ciphertextHex: body.ciphertextHex }),
        );
        if (!saved.ok) {
          sendJson(res, 403, { error: 'Invalid library sync auth token for this slot' });
          return;
        }
        sendJson(res, 200, { ok: true, slotId, updatedAt: saved.updatedAt });
        return;
      }

      if (syncMatch && req.method === 'GET') {
        const slotId = syncMatch[1];
        const found = store.getEncryptedLibrary(slotId);
        if (!found) {
          sendJson(res, 404, { error: 'No encrypted library backup found for this recovery seed' });
          return;
        }
        const parsed = JSON.parse(found.payloadJson) as { ivHex: string; ciphertextHex: string };
        sendJson(res, 200, {
          slotId,
          ivHex: parsed.ivHex,
          ciphertextHex: parsed.ciphertextHex,
          updatedAt: found.updatedAt,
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
  const publicBaseUrl =
    process.env.HASHWICK_INDEXER_PUBLIC_URL ??
    `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${boundPort}`;

  return {
    server,
    port: boundPort,
    baseUrl: publicBaseUrl,
    store,
    blobs,
    close: async () => {
      clearInterval(sseKeepAlive);
      clearInterval(staleRequestCleanup);
      clearInterval(orphanBlobReaper);
      for (const set of sellerStreams.values()) {
        for (const r of set) {
          try {
            r.end();
          } catch {
            // ignore
          }
        }
      }
      for (const set of requestStreams.values()) {
        for (const r of set) {
          try {
            r.end();
          } catch {
            // ignore
          }
        }
      }
      sellerStreams.clear();
      requestStreams.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
