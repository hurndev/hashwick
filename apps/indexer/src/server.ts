import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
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
  canonicalSellerListingsRequestBytes,
  computeAutoHideThresholdHours,
  computeItemTag16Hex,
  decodeKaspaAnchorPayload,
  decodeKaspaStorefrontFeePayload,
  getInstantRefundTimeoutBlocks,
  INSTANT_OFFER_TIMEOUT_MS,
  pqCrypto,
  resolveExpectedReplyHours,
  selectRandomSampleArtifacts,
  sha256Hex,
  type AnchorBlockInfo,
  type FiatCurrencyCode,
  type FiatPricingSpec,
  type FiatRatesSnapshot,
  type HashwickChain,
  type HashwickNetwork,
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
  type SignedSellerListingsRequest,
  type SignedSellerReportReply,
} from '@hashwick/protocol';
import {
  createHashLockEscrow,
  deriveKaspaEscrowAddress,
  extractPreimageFromClaimTx,
  extractPreimageFromKaspaSignatureScript,
  extractPreimageFromKaspaTx,
  isValidKaspaAddress,
  KaspaRestClient,
  kaspaAddressToScriptPublicKey,
  parseAnchorTxHex,
  type BchNetwork,
  type KaspaNetwork,
  type KaspaRestTransaction,
  type KaspaTransaction,
} from '@hashwick/contracts';
import { deriveHashLockEscrowAddress } from '@hashwick/contracts/browser';
import {
  binToHex,
  cashAddressToLockingBytecode,
  decodeCashAddress,
  decodeTransaction,
  encodeDataPush,
  encodeLockingBytecodeP2pkh,
  encodePrivateKeyWif,
  encodeTransaction,
  generateSigningSerializationBch,
  hash160,
  hash256,
  hexToBin,
  lockingBytecodeToCashAddress,
  secp256k1 as libauthSecp256k1,
  SigningSerializationFlag,
  type Transaction,
} from '@bitauth/libauth';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import type { ElectrumNetworkProvider, NetworkProvider } from 'cashscript';
import { BlobQuotaExceededError, BlobStore } from './blobs.js';
import {
  backfillCoverThumbs,
  deriveThumbnail,
  isThumbWidth,
  type ThumbWidth,
} from './thumbnails.js';
import { verifyMutualNostrAttestation } from './nostr.js';
import { clientKey, FixedWindowRateLimiter } from './rateLimit.js';
import {
  IndexerStore,
  type ApprovalStatus,
  type SellerPresenceRow,
  type StoredListingRow,
} from './store.js';

export interface IndexerServerOptions {
  dbPath: string;
  blobDir: string;
  network: HashwickNetwork;
  /** Settlement chain for this storefront (default 'bch'). */
  chain?: HashwickChain;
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
  /** Optional Kaspa REST client enabling Kaspa chain helpers when `chain === 'kaspa'`. */
  kaspaClient?: KaspaRestClient;
  /**
   * How long to cache an escrow claim detection (claim/refund classification) per escrow
   * address + funding txid. `0` disables the cache (used by deterministic tests).
   * Default 12000ms so the polled `/api/chain/escrow-status` endpoint does not hammer the
   * chain provider.
   */
  escrowClaimCacheTtlMs?: number;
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
  /**
   * Permanently delete cancelled never-funded request rows older than this (default 24 hours).
   * `0` disables deletion. Funded escrows are never purged regardless of this setting.
   */
  cancelledUnfundedRetentionMs?: number;
  /** Optional static fiat rates override for offline dev or deterministic tests. */
  fiatRatesOverride?: Record<FiatCurrencyCode, number>;
  /** Optional hook resolving a listing's rev-1 anchor txid to its confirmed BCH block hash & height. */
  anchorBlockLookup?: (
    anchorTxId: string,
  ) => Promise<{ blockHash: string; blockHeight: number; confirmations: number } | null>;
  /**
   * How long a listing's just-broadcast Kaspa anchor txid keeps being retried before the create
   * is rejected as nonexistent. The public REST explorer can lag the accepting node by a few
   * seconds, so a single lookup of a freshly submitted anchor can miss an on-chain transaction.
   * Default 30 seconds; tests set 0 for instant rejection.
   */
  kaspaTxLookupTimeoutMs?: number;
  /**
   * Optional testnet faucet (BCH only). When enabled, the faucet key is
   * generated once and persisted in indexer_state (same lifecycle as the
   * moderator KEM keypair) — no secret material in environment config.
   * The derived address is exposed via RunningIndexer.faucetAddress and the
   * admin-only GET /api/admin/faucet (reveal=WIF for backup).
   */
  faucet?: { enabled: boolean; dripSats: number };
}

export interface RunningIndexer {
  server: Server;
  port: number;
  baseUrl: string;
  store: IndexerStore;
  blobs: BlobStore;
  /** Derived faucet payout address when the testnet faucet is configured. */
  faucetAddress: string | null;
  close(): Promise<void>;
}

/**
 * Compressed variants of recent GET payloads, keyed by ETag. Catalog payloads
 * are multi-MB and polled by every connected client; compressing once per
 * distinct payload (instead of per request) keeps the CPU cost amortized
 * while conditional requests answer most polls with a bodyless 304.
 */
type CompressedVariants = Partial<Record<'br' | 'gzip', Buffer>>;
const compressedVariantCache = new Map<string, CompressedVariants>();
const COMPRESSED_VARIANT_CACHE_MAX = 16;
const COMPRESS_MIN_BYTES = 4096;

function apiCacheControl(pathname: string): string {
  // Storefront identity/policy changes only on operator action.
  if (pathname === '/api/indexer-info') return 'public, max-age=300';
  // Everything else revalidates against its ETag (cheap 304 when unchanged).
  return 'no-cache';
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, POST, PUT, OPTIONS',
    'access-control-allow-headers': 'content-type, x-admin-token, range',
    'access-control-expose-headers': 'retry-after, x-hashwick-api-version, etag',
    'x-hashwick-api-version': '1',
    ...extraHeaders,
  };

  const req = (res as ServerResponse & { req?: IncomingMessage }).req;
  let responseBody: string | Buffer = payload;
  if (req?.method === 'GET' && status === 200 && !headers.etag && !headers['cache-control']) {
    let pathname: string | null = null;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = null;
    }
    if (pathname?.startsWith('/api/')) {
      const etag = `"${createHash('sha256').update(payload).digest('hex')}"`;
      const cacheControl = apiCacheControl(pathname);
      headers.etag = etag;
      headers['cache-control'] = cacheControl;
      const ifNoneMatch = req.headers['if-none-match'];
      if (
        typeof ifNoneMatch === 'string' &&
        ifNoneMatch
          .split(',')
          .map((v) => v.trim().replace(/^W\//, ''))
          .includes(etag)
      ) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      if (Buffer.byteLength(payload) >= COMPRESS_MIN_BYTES) {
        const acceptEncoding = String(req.headers['accept-encoding'] ?? '').toLowerCase();
        const encoding = acceptEncoding.includes('br')
          ? 'br'
          : acceptEncoding.includes('gzip')
            ? 'gzip'
            : null;
        if (encoding) {
          let variants = compressedVariantCache.get(etag);
          if (!variants) {
            variants = {};
            compressedVariantCache.set(etag, variants);
            while (compressedVariantCache.size > COMPRESSED_VARIANT_CACHE_MAX) {
              const oldest = compressedVariantCache.keys().next().value;
              if (oldest === undefined) break;
              compressedVariantCache.delete(oldest);
            }
          }
          if (!variants[encoding]) {
            variants[encoding] =
              encoding === 'br'
                ? brotliCompressSync(payload, {
                    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
                  })
                : gzipSync(payload, { level: 6 });
          }
          responseBody = variants[encoding];
          headers['content-encoding'] = encoding;
          headers['content-length'] = String(responseBody.length);
          headers.vary = 'Accept-Encoding';
        }
      }
    }
  }

  res.writeHead(status, headers);
  res.end(responseBody);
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

/** Conservative reference KAS unit price used only when live sources are unreachable. */
const KASPA_FALLBACK_FIAT_RATES: Record<FiatCurrencyCode, number> = {
  USD: 0.1,
  EUR: 0.092,
  GBP: 0.079,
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

/** Bounded window for re-checking just-broadcast Kaspa txids (see fetchKaspaTransactionWithRetry). */
const KASPA_TX_LOOKUP_TIMEOUT_MS = 30_000;
const KASPA_TX_LOOKUP_POLL_MS = 2_000;

/**
 * Look up a Kaspa transaction with a bounded retry. The public REST explorer can lag the node
 * that accepted the broadcast by a few seconds, so a freshly submitted txid can 404 on its first
 * lookup even though the transaction is already on-chain. Returns the transaction once visible,
 * or null once the deadline passes — callers treat null as "does not exist".
 */
async function fetchKaspaTransactionWithRetry(
  kaspaClient: KaspaRestClient,
  txId: string,
  timeoutMs: number,
): Promise<Awaited<ReturnType<KaspaRestClient['getTransaction']>> | null> {
  const deadlineMs = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      return await kaspaClient.getTransaction(txId);
    } catch {
      if (Date.now() >= deadlineMs) return null;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, KASPA_TX_LOOKUP_POLL_MS));
  }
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
  const startedAtMs = Date.now();
  const chain: HashwickChain = opts.chain ?? 'bch';
  const kaspaNetwork: KaspaNetwork = opts.network === 'mainnet' ? 'mainnet' : 'testnet-10';
  const bchNetwork = (opts.network === 'mainnet' ? 'mainnet' : 'chipnet') as BchNetwork;
  const maxUploadBytes = opts.maxUploadBytes ?? 2 * 1024 * 1024 * 1024;
  const presenceTtlMs = opts.presenceTtlMs ?? 45_000;
  const trustProxy = opts.trustProxy ?? process.env.HASHWICK_TRUST_PROXY === 'true';
  const store = new IndexerStore(opts.dbPath);
  const blobs = new BlobStore(opts.blobDir, maxUploadBytes, opts.maxTotalBlobBytes);
  // Derived cover thumbnails live beside the blob dir, keyed `<sha>-<width>.webp`.
  const thumbsDir = join(dirname(opts.blobDir), 'thumbs');

  // Testnet faucet identity (BCH only): generated once, persisted in
  // indexer_state, derived address exposed for funding via the admin API.
  const faucet = (() => {
    if (!opts.faucet?.enabled || chain !== 'bch') return null;
    let privateKey: Uint8Array;
    const storedHex = store.getState('faucet_private_key');
    if (storedHex && /^[0-9a-f]{64}$/i.test(storedHex)) {
      privateKey = hexToBin(storedHex);
    } else {
      privateKey = randomBytes(32);
      store.setState('faucet_private_key', binToHex(privateKey));
    }
    const pubkey = secp256k1.getPublicKey(privateKey, true);
    const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(pubkey));
    const expectedPrefix = opts.network === 'mainnet' ? 'bitcoincash' : 'bchtest';
    const encoded = lockingBytecodeToCashAddress({ prefix: expectedPrefix, bytecode: lockingBytecode });
    if (typeof encoded === 'string') {
      throw new Error(`Invalid faucet key: could not derive faucet address (${encoded})`);
    }
    return {
      privateKey,
      pubkey,
      lockingBytecode,
      address: encoded.address,
      expectedPrefix,
      dripSats: opts.faucet.dripSats,
    };
  })();
  const FAUCET_FEE_SATS = 500;
  const FAUCET_ADDRESS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
  const FAUCET_DAILY_CAP = 10;
  const faucetInflight = new Set<string>();
  const faucetIpLimiter = new FixedWindowRateLimiter(5, 60 * 60 * 1000);
  const thumbInflight = new Map<string, Promise<Buffer | null>>();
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
  const sellerListingsLimiter = new FixedWindowRateLimiter(60, 60_000);
  const staleRequestTtlMs = opts.staleRequestTtlMs ?? 7 * 24 * 60 * 60 * 1000;
  const cancelledUnfundedRetentionMs = opts.cancelledUnfundedRetentionMs ?? 24 * 60 * 60 * 1000;
  const maxSsePerIp = opts.maxSsePerIp ?? 10;
  const maxSseTotal = opts.maxSseTotal ?? 500;
  const orphanBlobTtlMs = opts.orphanBlobTtlMs ?? 60 * 60 * 1000;
  const escrowClaimCacheTtlMs = opts.escrowClaimCacheTtlMs ?? 12_000;

  interface EscrowClaimDetection {
    claimPending: boolean;
    claimTxId: string | null;
    preimageHex: string | null;
  }

  // Short-lived per escrow-address + funding-txid detection cache. The escrow-status endpoint
  // is polled by both clients; caching the claim/refund classification avoids hammering
  // Electrum/Kaspa REST on every poll. Values are promises so concurrent polls share one lookup.
  const escrowClaimCache = new Map<
    string,
    { expiresAt: number; value: Promise<EscrowClaimDetection | null> }
  >();

  const debugChain = (message: string, error: unknown): void => {
    if (process.env.HASHWICK_DEBUG !== 'true') return;
    const detail = error instanceof Error ? error.message : String(error);
    console.debug(`[indexer] ${message}: ${detail}`);
  };

  /** Electrum script hash = reversed SHA-256 of the address locking bytecode. */
  const bchScriptHash = (address: string): string | null => {
    const decoded = cashAddressToLockingBytecode(address);
    if (typeof decoded === 'string') return null;
    const hash = createHash('sha256').update(decoded.bytecode).digest();
    hash.reverse();
    return hash.toString('hex');
  };

  /**
   * Classify a spent BCH escrow: find the transaction that spends `fundTxId` via Electrum history,
   * then reuse the canonical preimage extractor. A spend without a matching 32-byte push is a
   * buyer refund. Returns `null` when the spend cannot be located (provider lag/failure).
   */
  const detectBchEscrowClaim = async (
    escrowAddress: string,
    fundTxId: string,
    hashLockHex: string | null,
  ): Promise<EscrowClaimDetection | null> => {
    const provider = opts.provider;
    if (!provider || !('performRequest' in provider)) return null;
    const scriptHash = bchScriptHash(escrowAddress);
    if (!scriptHash) return null;
    const normalizedFundTxId = fundTxId.toLowerCase();
    const history = (await (provider as ElectrumNetworkProvider).performRequest(
      'blockchain.scripthash.get_history',
      scriptHash,
    )) as Array<{ tx_hash?: string; height?: number }>;

    for (const entry of history ?? []) {
      const candidateTxId = entry?.tx_hash;
      if (!candidateTxId || candidateTxId.toLowerCase() === normalizedFundTxId) continue;
      let rawHex: string | null = null;
      try {
        rawHex = await provider.getRawTransaction(candidateTxId);
      } catch {
        continue;
      }
      if (!rawHex) continue;
      let decoded: ReturnType<typeof decodeTransaction>;
      try {
        decoded = decodeTransaction(hexToBin(rawHex));
      } catch {
        continue;
      }
      if (typeof decoded === 'string') continue;
      const spendsFund = decoded.inputs.some(
        (input) => binToHex(input.outpointTransactionHash).toLowerCase() === normalizedFundTxId,
      );
      if (!spendsFund) continue;

      const preimage = extractPreimageFromClaimTx(rawHex, hashLockHex);
      if (!preimage) {
        // A spend that does not reveal a preimage is the buyer's CSV refund, not a seller claim.
        return { claimPending: false, claimTxId: null, preimageHex: null };
      }
      return {
        claimPending: (entry.height ?? 0) <= 0,
        claimTxId: candidateTxId,
        preimageHex: Buffer.from(preimage).toString('hex'),
      };
    }
    return null;
  };

  /**
   * Classify a spent Kaspa escrow by scanning full transactions for the address and matching the
   * funding outpoint. Acceptance distinguishes a mempool claim (`claimPending`) from a confirmed one.
   */
  const detectKaspaEscrowClaim = async (
    escrowAddress: string,
    fundTxId: string,
    hashLockHex: string | null,
  ): Promise<EscrowClaimDetection | null> => {
    const client = opts.kaspaClient;
    if (!client) return null;
    const normalizedFundTxId = fundTxId.toLowerCase();
    const transactions: KaspaRestTransaction[] =
      await client.getFullTransactionsForAddress(escrowAddress);

    for (const tx of transactions ?? []) {
      const candidateTxId = tx.transaction_id;
      if (!candidateTxId || candidateTxId.toLowerCase() === normalizedFundTxId) continue;
      const spendsFund = (tx.inputs ?? []).some((input) => {
        const previous = (input.previous_outpoint_hash ?? input.transaction_id ?? '')
          .replace(/^0x/i, '')
          .toLowerCase();
        return previous === normalizedFundTxId;
      });
      if (!spendsFund) continue;

      let preimage = extractPreimageFromKaspaTx(tx, hashLockHex);
      if (!preimage) {
        // The claim transaction may already be pruned from the node; the SQLite cache survives.
        const cached = store.getCachedClaimPreimage(candidateTxId);
        if (cached && (!hashLockHex || cached.hashLockHex === hashLockHex.toLowerCase())) {
          try {
            preimage = hexToBin(cached.preimageHex);
          } catch {
            preimage = null;
          }
        }
      }
      if (!preimage) {
        // A spend that does not reveal a preimage is the buyer's refund, not a seller claim.
        return { claimPending: false, claimTxId: null, preimageHex: null };
      }

      let accepted = Boolean(tx.is_accepted) || Boolean(tx.accepting_block_hash);
      if (!accepted) {
        try {
          const acceptance = await client.getTransactionAcceptance([candidateTxId]);
          accepted = Boolean(
            acceptance.find((entry) => entry.transactionId === candidateTxId)?.accepted,
          );
        } catch {
          // Acceptance lookup unavailable: treat the claim as pending and retry on the next poll.
        }
      }
      return {
        claimPending: !accepted,
        claimTxId: candidateTxId,
        preimageHex: Buffer.from(preimage).toString('hex'),
      };
    }
    return null;
  };

  const detectEscrowClaimCached = async (
    cacheKey: string,
    detect: () => Promise<EscrowClaimDetection | null>,
  ): Promise<EscrowClaimDetection | null> => {
    if (escrowClaimCacheTtlMs <= 0) {
      try {
        return await detect();
      } catch (error) {
        debugChain(`claim detection failed for ${cacheKey}`, error);
        return null;
      }
    }
    const now = Date.now();
    const cached = escrowClaimCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.value;
    if (escrowClaimCache.size > 1024) {
      for (const [key, entry] of escrowClaimCache) {
        if (entry.expiresAt <= now) escrowClaimCache.delete(key);
      }
    }
    const value = detect()
      .then((result) => {
        if (result) {
          escrowClaimCache.set(cacheKey, {
            expiresAt: Date.now() + escrowClaimCacheTtlMs,
            value: Promise.resolve(result),
          });
        } else {
          // Do not cache "unknown": retry on the next poll so mempool claims are seen quickly.
          escrowClaimCache.delete(cacheKey);
        }
        return result;
      })
      .catch((error) => {
        escrowClaimCache.delete(cacheKey);
        debugChain(`claim detection failed for ${cacheKey}`, error);
        return null;
      });
    escrowClaimCache.set(cacheKey, { expiresAt: now + escrowClaimCacheTtlMs, value });
    return value;
  };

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
    // Cancelled mailboxes that never escrowed anything have no recovery value; reclaim them.
    if (cancelledUnfundedRetentionMs > 0) {
      const purgeCutoff = new Date(Date.now() - cancelledUnfundedRetentionMs).toISOString();
      try {
        store.purgeCancelledUnfundedRequests(purgeCutoff);
      } catch {
        // Never let a transient database error crash the indexer.
      }
    }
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

  /**
   * Batched enrichment reads for catalog-sized responses: one pass per table
   * instead of up to six queries per row. Single-row paths call
   * `enrichListing` without a context and keep the per-row store getters.
   */
  interface EnrichmentContext {
    presence: Map<string, SellerPresenceRow>;
    profiles: Map<string, SignedCreatorProfile>;
    lastSeen: Map<string, number>;
    pendingCounts: Map<string, number>;
    defectCounts: Map<string, number>;
    sampleCounts: Map<string, number>;
  }

  const buildEnrichmentContext = (): EnrichmentContext => ({
    presence: store.getPresenceByListing(),
    profiles: store.getCreatorProfilesById(),
    lastSeen: store.getCreatorLastSeenById(),
    pendingCounts: store.countPendingRequestsByListing(),
    defectCounts: store.countDefectReportsByListing(),
    sampleCounts: store.getRandomSampleCountsByListing(),
  });

  const enrichListing = (row: StoredListingRow, ctx?: EnrichmentContext) => {
    const presence = ctx
      ? (ctx.presence.get(row.listingId) ?? null)
      : store.getPresence(row.listingId);
    const now = Date.now();
    const sellerOnline = Boolean(presence && now - presence.lastSeenMs <= presenceTtlMs);
    const liveFulfillmentMode: 'instant' | 'next-block' | 'manual' = sellerOnline
      ? presence!.mode
      : 'manual';
    const hasRandomSampling = Boolean(row.signedListing.body.randomSampling);
    let hasSampleSet = false;
    let sampleRevealedCount = 0;
    if (hasRandomSampling) {
      if (ctx) {
        hasSampleSet = ctx.sampleCounts.has(row.listingId);
        sampleRevealedCount = ctx.sampleCounts.get(row.listingId) ?? 0;
      } else {
        const sampleSet = store.getRandomSampleSet(row.listingId);
        hasSampleSet = sampleSet !== null;
        sampleRevealedCount = sampleSet?.body.samples.length ?? 0;
      }
    }
    const randomSamplingStatus: 'none' | 'awaiting_block' | 'awaiting_reveal' | 'ready' =
      !hasRandomSampling
        ? 'none'
        : hasSampleSet
          ? 'ready'
          : row.anchorBlockHash
            ? 'awaiting_reveal'
            : 'awaiting_block';

    const profile = ctx
      ? (ctx.profiles.get(row.creatorId) ?? null)
      : store.getCreatorProfile(row.creatorId);
    const body = row.signedListing.body;
    const isFree = Boolean(body.isFreeRelease || body.priceSats === 0);

    // Paid listings auto-hide after `expectedReplyHours * AUTO_HIDE_MULTIPLIER` hours of
    // inactivity (capped at 90 days). Free releases are never auto-hidden.
    let autoHidden = false;
    let autoHideThresholdHours: number | null = null;
    if (!isFree) {
      const expectedHours = resolveExpectedReplyHours(
        profile?.body,
        body.fulfillment?.typicalWaitLabel,
      );
      autoHideThresholdHours = computeAutoHideThresholdHours(expectedHours);
      const creatorLastSeen = ctx
        ? (ctx.lastSeen.get(row.creatorId) ?? 0)
        : (store.getCreatorLastSeenMs(row.creatorId) ?? 0);
      const updatedMs = Date.parse(row.updatedAt) || Date.parse(row.createdAt) || 0;
      const effectiveLastSeenMs = Math.max(
        creatorLastSeen,
        presence?.lastSeenMs ?? 0,
        updatedMs,
      );
      autoHidden =
        !sellerOnline && now - effectiveLastSeenMs >= autoHideThresholdHours * 3_600_000;
    }

    return {
      ...row,
      creatorProfile: profile,
      sellerOnline,
      liveFulfillmentMode,
      pendingRequestsCount: ctx
        ? (ctx.pendingCounts.get(row.listingId) ?? 0)
        : store.countPendingRequests(row.listingId),
      defectReportCount: ctx
        ? (ctx.defectCounts.get(row.listingId) ?? 0)
        : store.countDefectReports(row.listingId),
      randomSamplingStatus,
      randomSampleRevealedCount: sampleRevealedCount,
      autoHidden,
      autoHideThresholdHours,
    };
  };

  /**
   * Lean catalog projection (`GET /api/listings?summary=true`): keeps every
   * field catalog/creator rendering needs plus the row-level live enrichment,
   * and drops the heavy signed-body bulk (provable-sample proofs, the full
   * artifacts manifest, preview sources, the full creator profile) that only
   * the single-listing detail fetch (`GET /api/listings/:id`, always full)
   * delivers. The default listing response is unchanged for desktop clients
   * that verify ML-DSA signatures locally over the full signed body.
   */
  const SUMMARY_BODY_KEYS = [
    'listingId',
    'creatorId',
    'creatorName',
    'verifiedDomain',
    'nostrNpub',
    'nostrAttestation',
    'creatorLinks',
    'sellerKemPubkeyHex',
    'tipAddress',
    'payoutAddress',
    'title',
    'subtitle',
    'description',
    'category',
    'formatSummary',
    'contents',
    'priceSats',
    'pricing',
    'allowPayWhatYouWant',
    'isFreeRelease',
    'fulfillment',
    'masterKeyCommitment',
    'archive',
    'cover',
    'publishedAt',
  ] as const;
  const SUMMARY_PROFILE_KEYS = [
    'creatorId',
    'creatorName',
    'verifiedDomain',
    'tipAddress',
    'nostrNpub',
    'nostrAttestation',
    'creatorLinks',
    'expectedReplyHours',
    'manualRefundHours',
  ] as const;

  const pickKeys = (source: Record<string, unknown>, keys: readonly string[]) => {
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (source[key] !== undefined) out[key] = source[key];
    }
    return out;
  };

  const toSummaryRow = (row: ReturnType<typeof enrichListing>) => {
    const body = row.signedListing.body as unknown as Record<string, unknown>;
    const artifacts = Array.isArray(body.artifacts)
      ? (body.artifacts as Array<Record<string, unknown>>)
      : [];
    const fileSizeBytes =
      artifacts.length > 0
        ? artifacts.reduce((sum, a) => sum + (Number(a.plaintextSizeBytes) || 0), 0)
        : Number((body.archive as Record<string, unknown> | undefined)?.sizeBytes) || 0;
    const profileBody = row.creatorProfile?.body as unknown as
      | Record<string, unknown>
      | undefined;
    return {
      listingId: row.listingId,
      creatorId: row.creatorId,
      revision: row.revision,
      status: row.status,
      approvalStatus: row.approvalStatus,
      anchorTxId: row.anchorTxId,
      initialAnchorTxId: row.initialAnchorTxId,
      anchorBlockHash: row.anchorBlockHash,
      anchorBlockHeight: row.anchorBlockHeight,
      feePaidSats: row.feePaidSats,
      listingSha256: row.listingSha256,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      sellerOnline: row.sellerOnline,
      liveFulfillmentMode: row.liveFulfillmentMode,
      pendingRequestsCount: row.pendingRequestsCount,
      defectReportCount: row.defectReportCount,
      randomSamplingStatus: row.randomSamplingStatus,
      randomSampleRevealedCount: row.randomSampleRevealedCount,
      autoHidden: row.autoHidden,
      autoHideThresholdHours: row.autoHideThresholdHours,
      summaryOnly: true,
      artifactCount: artifacts.length,
      fileSizeBytes,
      creatorProfile: profileBody
        ? { body: pickKeys(profileBody, SUMMARY_PROFILE_KEYS) }
        : null,
      signedListing: {
        body: {
          ...pickKeys(body, SUMMARY_BODY_KEYS),
          fileSizeBytes,
          previews: [],
          provableSamples: [],
          randomSampling: null,
        },
        creatorPublicKeyHex: '',
        signatureHex: '',
      },
    };
  };

  /**
   * Tip/payout address validation is chain-aware: BCH CashAddr on BCH storefronts,
   * `kaspa:` / `kaspatest:` addresses with network binding on Kaspa storefronts.
   */
  const isValidTipAddress = (raw: unknown): raw is string =>
    chain === 'kaspa'
      ? typeof raw === 'string' && isValidKaspaAddress(raw, kaspaNetwork)
      : isValidCashAddress(raw);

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
    } else if (chain === 'kaspa' && opts.kaspaClient) {
      try {
        if (/^[0-9a-f]{64}$/i.test(anchorTxId)) {
          const tx = await opts.kaspaClient.getTransaction(anchorTxId);
          if (tx.is_accepted && tx.accepting_block_hash) {
            resolved = {
              blockHash: tx.accepting_block_hash,
              blockHeight: Number(tx.accepting_block_blue_score ?? 0),
              confirmations: 1,
            };
          }
        }
      } catch {
        resolved = null;
      }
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

  const chainProviderReady = Boolean(chain === 'kaspa' ? opts.kaspaClient : opts.provider);
  const info: IndexerInfo = {
    name: opts.name,
    chain,
    network: opts.network,
    policy: opts.policy,
    feeAddress: opts.feeAddress,
    minFeeSats: opts.minFeeSats,
    salesCutPercent: 0,
    approvalRequired: opts.approvalRequired,
    nonRefundableIfModerated: true,
    /** Every new Kaspa listing must bind its content via an HWK1 anchor payload. */
    kaspaAnchorBinding: true,
    maxUploadBytes,
    moderatorKemPubkeyHex: moderatorKem?.encaps_key_hex ?? null,
    apiVersion: 1,
    protocolVersion: '1.2',
    capabilities: {
      chainHelper: chainProviderReady,
      sse: true,
      randomSampling: true,
      pagination: true,
      swapExportFormat: 'hashwick.swap.v1',
    },
    chainDefaults: {
      instantRefundTimeoutUnits: getInstantRefundTimeoutBlocks(chain),
      defaultManualRefundHours: 24,
      unitLabel: chain === 'kaspa' ? 'daa' : 'blocks',
      ticker: chain === 'kaspa' ? 'KAS' : 'BCH',
      minorUnitName: chain === 'kaspa' ? 'sompi' : 'satoshis',
      atomicUnitsPerCoin: 100_000_000,
    },
  };

  let cachedRates: { snapshot: FiatRatesSnapshot; fetchedAtMs: number } | null = null;
  /**
   * Short-TTL cache for `/api/chain/status`: every connected client's poll
   * otherwise becomes a live Electrum/REST call. Kaspa's DAA score advances
   * ~10/s but only drives display/countdown labels, so a few seconds of
   * staleness is cosmetic; BCH height changes every ~10 min. Failures are
   * never cached, and concurrent fills share one in-flight upstream call.
   */
  const chainStatusTtlMs = chain === 'kaspa' ? 5_000 : 15_000;
  let cachedChainStatus: { fetchedAtMs: number; payload: Record<string, unknown> } | null = null;
  let chainStatusInflight: Promise<Record<string, unknown>> | null = null;
  const getChainStatusPayload = async (): Promise<Record<string, unknown>> => {
    if (cachedChainStatus && Date.now() - cachedChainStatus.fetchedAtMs < chainStatusTtlMs) {
      return cachedChainStatus.payload;
    }
    if (!chainStatusInflight) {
      chainStatusInflight = (async () => {
        let payload: Record<string, unknown>;
        if (chain === 'kaspa') {
          const dag = await opts.kaspaClient!.getBlockDagInfo();
          const virtualDaaScore = Number(dag.virtualDaaScore);
          payload = { chain: 'kaspa', network: opts.network, blockHeight: virtualDaaScore, virtualDaaScore };
        } else {
          const blockHeight = await opts.provider!.getBlockHeight();
          payload = { chain: 'bch', network: opts.network, blockHeight };
        }
        cachedChainStatus = { fetchedAtMs: Date.now(), payload };
        return payload;
      })().finally(() => {
        chainStatusInflight = null;
      });
    }
    return chainStatusInflight;
  };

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

    if (chain === 'kaspa') {
      try {
        const response = await fetch(
          'https://api.coingecko.com/api/v3/simple/price?ids=kaspa&vs_currencies=usd,eur,gbp',
          { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(4_000) },
        );
        if (response.ok) {
          const data = (await response.json()) as {
            kaspa?: { usd?: number; eur?: number; gbp?: number };
          };
          const kaspa = data.kaspa;
          if (kaspa?.usd && kaspa?.eur && kaspa?.gbp) {
            const snapshot: FiatRatesSnapshot = {
              bchPerCurrency: {
                USD: Number(kaspa.usd),
                EUR: Number(kaspa.eur),
                GBP: Number(kaspa.gbp),
              },
              updatedAt: new Date().toISOString(),
              source: 'coingecko',
            };
            cachedRates = { snapshot, fetchedAtMs: now };
            return snapshot;
          }
        }
      } catch {
        // Fall through to the Kaspa REST price or reference fallback.
      }
      if (opts.kaspaClient) {
        try {
          const usd = await opts.kaspaClient.getPriceUsd();
          if (Number.isFinite(usd) && usd > 0) {
            const snapshot: FiatRatesSnapshot = {
              bchPerCurrency: {
                USD: usd,
                EUR: usd * 0.92,
                GBP: usd * 0.79,
              },
              updatedAt: new Date().toISOString(),
              source: 'kaspa-rest',
            };
            cachedRates = { snapshot, fetchedAtMs: now };
            return snapshot;
          }
        } catch {
          // Testnet-10 REST does not serve /info/price; fall through to mainnet Kaspa REST price.
        }
      }
      if (kaspaNetwork !== 'mainnet') {
        try {
          const priceRes = await fetch('https://api.kaspa.org/info/price?stringOnly=false', {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(4_000),
          });
          if (priceRes.ok) {
            const priceJson = (await priceRes.json()) as { price?: number };
            const usd = Number(priceJson?.price);
            if (Number.isFinite(usd) && usd > 0) {
              const snapshot: FiatRatesSnapshot = {
                bchPerCurrency: {
                  USD: usd,
                  EUR: usd * 0.92,
                  GBP: usd * 0.79,
                },
                updatedAt: new Date().toISOString(),
                source: 'kaspa-rest',
              };
              cachedRates = { snapshot, fetchedAtMs: now };
              return snapshot;
            }
          }
        } catch {
          // Fall through to cached or reference fallback rates.
        }
      }
      if (cachedRates) return cachedRates.snapshot;
      return {
        bchPerCurrency: { ...KASPA_FALLBACK_FIAT_RATES },
        updatedAt: new Date().toISOString(),
        source: 'fallback-reference',
      };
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
      // Fall through to secondary live spot API, then cached/fallback rates.
    }
    try {
      const cbRes = await fetch('https://api.coinbase.com/v2/prices/BCH-USD/spot', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(4_000),
      });
      if (cbRes.ok) {
        const cbData = (await cbRes.json()) as { data?: { amount?: string } };
        const usd = Number(cbData?.data?.amount);
        if (Number.isFinite(usd) && usd > 0) {
          const snapshot: FiatRatesSnapshot = {
            bchPerCurrency: {
              USD: usd,
              EUR: usd * 0.92,
              GBP: usd * 0.79,
            },
            updatedAt: new Date().toISOString(),
            source: 'coinbase',
          };
          cachedRates = { snapshot, fetchedAtMs: now };
          return snapshot;
        }
      }
    } catch {
      // Fall through to cached or default fallback rates.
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
            { error: 'Chain helper rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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

      // 1a. Liveness/readiness probe (never rate-limited).
      if (req.method === 'GET' && path === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          chain,
          network: opts.network,
          apiVersion: 1,
          chainProviderReady,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        });
        return;
      }

      // 1a. Live fiat-pegged BCH/KAS exchange rates (optional quoting helper)
      if (req.method === 'GET' && path === '/api/rates') {
        const snapshot = await getFiatRates();
        sendJson(res, 200, chain === 'kaspa' ? { ...snapshot, chain: 'kaspa' } : snapshot);
        return;
      }

      // 1b. Public stateless chain helpers (no private keys; enables browser-native buyers without local bridge!)
      if (req.method === 'GET' && path === '/api/chain/status') {
        if (chain === 'kaspa' && !opts.kaspaClient) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        if (chain !== 'kaspa' && !opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        sendJson(res, 200, await getChainStatusPayload());
        return;
      }

      // 1c. Testnet faucet (BCH only, opt-in via faucet config): fixed drips
      // from the operator's hot wallet so newcomers can fund test purchases.
      if (req.method === 'GET' && path === '/api/faucet/status') {
        if (!faucet) {
          sendJson(res, 200, { enabled: false, chain, network: opts.network });
          return;
        }
        let balanceSats: number | null = null;
        if (opts.provider) {
          try {
            const utxos = await opts.provider.getUtxos(faucet.address);
            balanceSats = utxos.reduce((sum, u) => sum + Number(u.satoshis), 0);
          } catch {
            balanceSats = null;
          }
        }
        sendJson(res, 200, {
          enabled: true,
          chain,
          network: opts.network,
          address: faucet.address,
          dripSats: faucet.dripSats,
          balanceSats,
          cooldownHours: FAUCET_ADDRESS_COOLDOWN_MS / 3_600_000,
        });
        return;
      }

      if (req.method === 'POST' && path === '/api/faucet') {
        if (!faucet || !opts.provider) {
          sendJson(res, 503, { error: 'Faucet is not enabled on this storefront', code: 'FAUCET_DISABLED' });
          return;
        }
        const raw = await readBody(req, 16 * 1024);
        let address: string;
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as { address?: unknown };
          address = typeof parsed.address === 'string' ? parsed.address.trim() : '';
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body', code: 'INVALID_ADDRESS' });
          return;
        }
        const decoded = decodeCashAddress(address);
        if (typeof decoded === 'string' || decoded.prefix !== faucet.expectedPrefix) {
          sendJson(res, 400, {
            error: `Enter a valid ${faucet.expectedPrefix} address for this network`,
            code: 'INVALID_ADDRESS',
          });
          return;
        }
        const dripLockingDecoded = cashAddressToLockingBytecode(address);
        if (typeof dripLockingDecoded === 'string') {
          sendJson(res, 400, { error: 'Invalid destination address', code: 'INVALID_ADDRESS' });
          return;
        }
        const now = Date.now();
        const priorClaim = store.getFaucetClaim(address);
        if (priorClaim && now - priorClaim.lastClaimMs < FAUCET_ADDRESS_COOLDOWN_MS) {
          const retryAfterSec = Math.ceil(
            (FAUCET_ADDRESS_COOLDOWN_MS - (now - priorClaim.lastClaimMs)) / 1000,
          );
          sendJson(
            res,
            429,
            {
              error: 'This address has already claimed from the faucet recently',
              code: 'COOLDOWN',
              retryAfterSec,
            },
            { 'retry-after': String(retryAfterSec) },
          );
          return;
        }
        const recentClaims = store.listFaucetClaimTimesSince(now - 24 * 60 * 60 * 1000);
        if (recentClaims.length >= FAUCET_DAILY_CAP) {
          const retryAfterSec = Math.max(
            60,
            Math.ceil((recentClaims[0]! + 24 * 60 * 60 * 1000 - now) / 1000),
          );
          sendJson(
            res,
            429,
            { error: 'Faucet daily limit reached; try again tomorrow', code: 'DAILY_CAP', retryAfterSec },
            { 'retry-after': String(retryAfterSec) },
          );
          return;
        }
        const ipPeek = faucetIpLimiter.peek(clientKey(req, trustProxy));
        if (!ipPeek.allowed) {
          sendJson(
            res,
            429,
            { error: 'Faucet rate limit exceeded', code: 'RATE_LIMITED', retryAfterSec: ipPeek.retryAfterSec },
            { 'retry-after': String(ipPeek.retryAfterSec) },
          );
          return;
        }
        if (faucetInflight.has(address)) {
          sendJson(
            res,
            429,
            { error: 'A claim for this address is already in progress', code: 'CLAIM_IN_PROGRESS', retryAfterSec: 5 },
            { 'retry-after': '5' },
          );
          return;
        }
        faucetInflight.add(address);
        try {
          const utxos = await opts.provider.getUtxos(faucet.address);
          const input = [...utxos]
            .sort((a, b) => Number(b.satoshis) - Number(a.satoshis))
            .find((u) => Number(u.satoshis) >= faucet.dripSats + FAUCET_FEE_SATS + 546);
          if (!input) {
            sendJson(res, 503, {
              error: 'The faucet is empty right now — check back later',
              code: 'FAUCET_EMPTY',
            });
            return;
          }
          const changeSats = Number(input.satoshis) - faucet.dripSats - FAUCET_FEE_SATS;
          const tx: Transaction = {
            version: 2,
            locktime: 0,
            inputs: [
              {
                outpointTransactionHash: hexToBin(input.txid),
                outpointIndex: input.vout,
                sequenceNumber: 0xffffffff,
                unlockingBytecode: new Uint8Array(),
              },
            ],
            outputs: [
              {
                lockingBytecode: dripLockingDecoded.bytecode,
                valueSatoshis: BigInt(faucet.dripSats),
              },
              {
                lockingBytecode: faucet.lockingBytecode,
                valueSatoshis: BigInt(changeSats),
              },
            ],
          };
          const hashType = SigningSerializationFlag.allOutputs | SigningSerializationFlag.forkId;
          const serialization = generateSigningSerializationBch(
            {
              inputIndex: 0,
              sourceOutputs: [
                { lockingBytecode: faucet.lockingBytecode, valueSatoshis: BigInt(input.satoshis) },
              ],
              transaction: tx,
            },
            {
              coveredBytecode: faucet.lockingBytecode,
              signingSerializationType: new Uint8Array([hashType]),
            },
          );
          const sig = libauthSecp256k1.signMessageHashSchnorr(faucet.privateKey, hash256(serialization));
          if (typeof sig === 'string') throw new Error(`faucet signing failed: ${sig}`);
          const sigWithHashType = new Uint8Array(65);
          sigWithHashType.set(sig, 0);
          sigWithHashType[64] = hashType;
          const push = (data: Uint8Array) => {
            if (data.length < 76) return new Uint8Array([data.length, ...data]);
            if (data.length <= 255) return new Uint8Array([0x4c, data.length, ...data]);
            throw new Error('unexpected push size');
          };
          tx.inputs[0]!.unlockingBytecode = new Uint8Array([
            ...push(sigWithHashType),
            ...push(faucet.pubkey),
          ]);
          // Consume the IP token only now that a broadcastable tx exists, so
          // failed attempts (empty faucet, provider errors) don't burn it.
          if (!faucetIpLimiter.consume(clientKey(req, trustProxy)).allowed) {
            const retryAfterSec = faucetIpLimiter.peek(clientKey(req, trustProxy)).retryAfterSec;
            sendJson(
              res,
              429,
              { error: 'Faucet rate limit exceeded', code: 'RATE_LIMITED', retryAfterSec },
              { 'retry-after': String(retryAfterSec) },
            );
            return;
          }
          const txid = await opts.provider.sendRawTransaction(binToHex(encodeTransaction(tx)));
          store.recordFaucetClaim(address, txid, faucet.dripSats, Date.now());
          sendJson(res, 200, { txid, amountSats: faucet.dripSats, address });
          return;
        } catch {
          sendJson(res, 502, {
            error: 'Faucet broadcast failed; please retry shortly',
            code: 'FAUCET_BROADCAST_FAILED',
          });
          return;
        } finally {
          faucetInflight.delete(address);
        }
      }

      if (req.method === 'POST' && path === '/api/chain/escrow-address') {
        if (chain !== 'kaspa' && !opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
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
        if (chain === 'kaspa') {
          try {
            const escrow = deriveKaspaEscrowAddress({
              buyerPubkeyHex,
              sellerPubkeyHex,
              hashLockHex,
              refundTimeoutDaaScores: refundTimeoutBlocks,
              network: kaspaNetwork,
            });
            sendJson(res, 200, {
              escrowAddress: escrow.escrowAddress,
              buyerPubkeyHex,
              redeemScriptHex: escrow.redeemScriptHex,
              scriptPublicKeyHex: escrow.scriptPublicKeyHex,
            });
          } catch (err) {
            sendJson(res, 400, {
              error: `Invalid Kaspa escrow parameters: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        }
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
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
        if (chain !== 'kaspa' && !opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        const address = url.searchParams.get('address');
        if (!address) {
          sendJson(res, 400, { error: 'address query param required' });
          return;
        }
        if (chain === 'kaspa') {
          if (!opts.kaspaClient) {
            sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
            return;
          }
          const utxos = await opts.kaspaClient.getUtxos(address);
          sendJson(res, 200, {
            utxos: utxos.map((u) => ({
              txid: u.outpoint.transactionId,
              vout: u.outpoint.index,
              satoshis: Number(u.utxoEntry.amount),
              blockDaaScore:
                u.utxoEntry.blockDaaScore === undefined
                  ? undefined
                  : Number(u.utxoEntry.blockDaaScore),
              scriptPublicKeyHex:
                typeof u.utxoEntry.scriptPublicKey === 'string'
                  ? u.utxoEntry.scriptPublicKey
                  : u.utxoEntry.scriptPublicKey.scriptPublicKey,
            })),
          });
          return;
        }
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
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
        if (chain !== 'kaspa' && !opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const { escrowAddress, fundTxId, refundTimeoutBlocks, hashLockHex } = JSON.parse(
          raw.toString('utf8'),
        ) as {
          escrowAddress: string;
          fundTxId?: string;
          refundTimeoutBlocks: number;
          /** Optional: lets the indexer verify which candidate spend is a claim vs. a refund. */
          hashLockHex?: string;
        };
        if (hashLockHex !== undefined && !/^[0-9a-f]{64}$/i.test(hashLockHex)) {
          sendJson(res, 400, { error: 'hashLockHex must be a 32-byte hex string' });
          return;
        }
        const normalizedHashLockHex = hashLockHex ? hashLockHex.toLowerCase() : null;
        if (chain === 'kaspa') {
          if (!opts.kaspaClient) {
            sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
            return;
          }
          const [dagInfo, utxos] = await Promise.all([
            opts.kaspaClient.getBlockDagInfo(),
            opts.kaspaClient.getUtxos(escrowAddress),
          ]);
          const virtualDaaScore = Number(dagInfo.virtualDaaScore);
          const targetUtxo = fundTxId
            ? utxos.find((u) => u.outpoint.transactionId === fundTxId)
            : utxos[0];
          const blockDaaScore =
            targetUtxo?.utxoEntry.blockDaaScore === undefined
              ? null
              : Number(targetUtxo.utxoEntry.blockDaaScore);
          const confirmations =
            targetUtxo && blockDaaScore !== null
              ? Math.max(0, virtualDaaScore - blockDaaScore)
              : 0;
          const blocksRemaining = Math.max(0, refundTimeoutBlocks - confirmations);

          // A funded escrow UTXO disappearing can mean the seller already claimed/refunded it.
          // Distinguish that from a bogus txid: only report `spent` when the funding tx exists.
          let spent = Boolean(fundTxId) && !targetUtxo;
          if (fundTxId && !targetUtxo) {
            const isNotFoundError = (err: unknown): boolean =>
              Boolean(
                err &&
                  typeof err === 'object' &&
                  'status' in err &&
                  (err as { status?: number }).status === 404,
              );
            let accepted = false;
            try {
              const acceptances = await opts.kaspaClient.getTransactionAcceptance([fundTxId]);
              accepted = Boolean(
                acceptances.find((a) => a.transactionId === fundTxId)?.accepted,
              );
            } catch {
              accepted = false;
            }
            if (accepted) {
              spent = true;
            } else {
              try {
                await opts.kaspaClient.getTransaction(fundTxId);
                spent = true;
              } catch (err) {
                // Keep the conservative default on transient/network failures; only a
                // definitive "transaction not found" means the txid was never funded.
                if (isNotFoundError(err)) spent = false;
              }
            }
          }

          let claimPending = false;
          let claimTxId: string | null = null;
          let preimageHex: string | null = null;
          if (fundTxId && !targetUtxo) {
            // The funded UTXO is gone: classify the spend on-chain (never trust seller reports).
            const detection = await detectEscrowClaimCached(
              `kaspa:${escrowAddress.toLowerCase()}:${fundTxId.toLowerCase()}:${normalizedHashLockHex ?? ''}`,
              () => detectKaspaEscrowClaim(escrowAddress, fundTxId, normalizedHashLockHex),
            );
            if (detection) {
              claimPending = detection.claimPending;
              claimTxId = detection.claimTxId;
              preimageHex = detection.preimageHex;
              if (claimTxId && preimageHex && normalizedHashLockHex) {
                try {
                  store.cacheClaimPreimage(claimTxId, normalizedHashLockHex, preimageHex);
                } catch {
                  // Cache failures must not break the status response.
                }
              }
            }
          }
          const claimKnown = claimTxId !== null;

          sendJson(res, 200, {
            blockHeight: virtualDaaScore,
            virtualDaaScore,
            confirmations,
            blocksRemaining,
            // A known claim (pending or confirmed) always blocks the refund race.
            canRefund:
              !claimKnown && Boolean(targetUtxo) && confirmations >= refundTimeoutBlocks,
            spent,
            claimPending,
            claimTxId,
            preimageHex,
            utxos: utxos.map((u) => ({
              txid: u.outpoint.transactionId,
              vout: u.outpoint.index,
              satoshis: Number(u.utxoEntry.amount),
              blockDaaScore:
                u.utxoEntry.blockDaaScore === undefined
                  ? undefined
                  : Number(u.utxoEntry.blockDaaScore),
              scriptPublicKeyHex:
                typeof u.utxoEntry.scriptPublicKey === 'string'
                  ? u.utxoEntry.scriptPublicKey
                  : u.utxoEntry.scriptPublicKey.scriptPublicKey,
            })),
          });
          return;
        }
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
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
        let claimPending = false;
        let claimTxId: string | null = null;
        let preimageHex: string | null = null;
        if (fundTxId && !targetUtxo) {
          // The funded UTXO is gone: classify the spend on-chain (never trust seller reports).
          const detection = await detectEscrowClaimCached(
            `bch:${escrowAddress.toLowerCase()}:${fundTxId.toLowerCase()}:${normalizedHashLockHex ?? ''}`,
            () => detectBchEscrowClaim(escrowAddress, fundTxId, normalizedHashLockHex),
          );
          if (detection) {
            claimPending = detection.claimPending;
            claimTxId = detection.claimTxId;
            preimageHex = detection.preimageHex;
            if (claimTxId && preimageHex && normalizedHashLockHex) {
              try {
                store.cacheClaimPreimage(claimTxId, normalizedHashLockHex, preimageHex);
              } catch {
                // Cache failures must not break the status response.
              }
            }
          }
        }
        const claimKnown = claimTxId !== null;
        sendJson(res, 200, {
          blockHeight,
          confirmations,
          blocksRemaining,
          // A known claim (pending or confirmed) always blocks the refund race.
          canRefund: !claimKnown && Boolean(targetUtxo) && confirmations >= refundTimeoutBlocks,
          spent: Boolean(fundTxId) && !targetUtxo,
          claimPending,
          claimTxId,
          preimageHex,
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
        const { claimTxId, claimTxHex, claimTxJson, hashLockHex } = JSON.parse(
          raw.toString('utf8'),
        ) as {
          claimTxId?: string;
          claimTxHex?: string;
          claimTxJson?: unknown;
          hashLockHex: string;
        };

        if (chain === 'kaspa') {
          if (!/^[0-9a-f]{64}$/i.test(hashLockHex ?? '')) {
            sendJson(res, 400, { error: 'hashLockHex must be a 32-byte hex string' });
            return;
          }
          // Prefer the permanent SQLite cache: Kaspa nodes prune old transactions (~30h).
          if (claimTxId) {
            const cached = store.getCachedClaimPreimage(claimTxId);
            if (cached && cached.hashLockHex === hashLockHex.toLowerCase()) {
              sendJson(res, 200, { preimageTHex: cached.preimageHex });
              return;
            }
          }

          type KaspaPreimageTx = {
            transaction_id?: string;
            inputs?: Array<{ signature_script?: string; signatureScript?: string }>;
          };
          const isTxObject = (value: unknown): value is KaspaPreimageTx =>
            Boolean(value) && typeof value === 'object' && Array.isArray((value as KaspaPreimageTx).inputs);

          let preimage: Uint8Array | null = null;
          let resolvedTxId = claimTxId;

          const candidate = claimTxJson ?? claimTxHex ?? null;
          if (typeof candidate === 'string') {
            const trimmed = candidate.trim();
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed) as unknown;
                if (isTxObject(parsed)) {
                  preimage = extractPreimageFromKaspaTx(parsed, hashLockHex);
                  resolvedTxId = parsed.transaction_id ?? resolvedTxId;
                }
              } catch {
                // Not JSON: fall through to raw signature-script hex extraction.
              }
            }
            if (!preimage && /^[0-9a-f]+$/i.test(trimmed)) {
              preimage = extractPreimageFromKaspaSignatureScript(trimmed, hashLockHex);
            }
          } else if (isTxObject(candidate)) {
            preimage = extractPreimageFromKaspaTx(candidate, hashLockHex);
            resolvedTxId = candidate.transaction_id ?? resolvedTxId;
          }

          if (!preimage && claimTxId && opts.kaspaClient) {
            try {
              const tx = await opts.kaspaClient.getTransaction(claimTxId);
              preimage = extractPreimageFromKaspaTx(tx, hashLockHex);
            } catch {
              preimage = null;
            }
          }

          if (!preimage) {
            sendJson(res, 404, { error: 'No matching preimage found in transaction' });
            return;
          }
          const preimageTHex = Buffer.from(preimage).toString('hex');
          if (resolvedTxId) {
            try {
              store.cacheClaimPreimage(resolvedTxId, hashLockHex.toLowerCase(), preimageTHex);
            } catch {
              // Cache failures must not break the stateless helper response.
            }
          }
          sendJson(res, 200, { preimageTHex });
          return;
        }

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
        if (chain !== 'kaspa' && !opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        const raw = await readBody(req, 512 * 1024);
        const parsed = JSON.parse(raw.toString('utf8')) as {
          rawTxHex?: string;
          transaction?: unknown;
        };
        if (chain === 'kaspa') {
          if (!opts.kaspaClient) {
            sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
            return;
          }
          let payload = parsed.transaction;
          if (payload === undefined && parsed.rawTxHex) {
            try {
              payload = JSON.parse(parsed.rawTxHex) as unknown;
            } catch {
              sendJson(res, 400, {
                error: 'rawTxHex must be JSON-stringified SubmitTransactionRequest or KaspaTransaction',
              });
              return;
            }
          }
          if (!payload || typeof payload !== 'object') {
            sendJson(res, 400, { error: 'transaction or rawTxHex required' });
            return;
          }
          const resubmit = await opts.kaspaClient.submitTransaction(
            payload as Parameters<KaspaRestClient['submitTransaction']>[0],
          );
          if (!resubmit.transactionId) {
            sendJson(res, 502, { error: 'Kaspa node did not return a transactionId' });
            return;
          }
          sendJson(res, 200, { txid: resubmit.transactionId });
          return;
        }
        if (!opts.provider) {
          sendJson(res, 503, { error: 'Chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        if (!parsed.rawTxHex) {
          sendJson(res, 400, { error: 'rawTxHex required' });
          return;
        }
        const cleanRawHex = parsed.rawTxHex.trim();
        const computedTxid = createHash('sha256')
          .update(createHash('sha256').update(Buffer.from(cleanRawHex, 'hex')).digest())
          .digest()
          .reverse()
          .toString('hex');
        try {
          const txid = await opts.provider.sendRawTransaction(cleanRawHex);
          sendJson(res, 200, { txid });
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/already (known|broadcast|have|in block chain)|txn-already-known/i.test(msg)) {
            sendJson(res, 200, { txid: computedTxid, alreadyBroadcast: true });
            return;
          }
          try {
            const existingRaw = await opts.provider.getRawTransaction(computedTxid);
            if (existingRaw) {
              sendJson(res, 200, { txid: computedTxid, alreadyBroadcast: true });
              return;
            }
          } catch {
            // Transaction is not known on-chain; fall through to return the original error.
          }
          throw err;
        }
      }

      if (req.method === 'POST' && path === '/api/chain/find-anchor') {
        if (chain === 'kaspa' || !opts.provider) {
          sendJson(res, 503, { error: 'BCH chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const parsed = JSON.parse(raw.toString('utf8')) as {
          addresses?: string[];
          listingSha256Hex?: string;
          excludeTxids?: string[];
        };
        const expectedSha256 = parsed.listingSha256Hex?.trim().toLowerCase() ?? '';
        const addresses = Array.isArray(parsed.addresses)
          ? [...new Set(parsed.addresses.map((a) => a.trim()).filter(Boolean))].slice(0, 4)
          : [];
        if (!/^[0-9a-f]{64}$/.test(expectedSha256) || addresses.length === 0) {
          sendJson(res, 400, { error: 'addresses[] and 64-char hex listingSha256Hex required' });
          return;
        }
        const excluded = new Set(
          (Array.isArray(parsed.excludeTxids) ? parsed.excludeTxids : [])
            .map((t) => String(t).trim().toLowerCase())
            .filter((t) => /^[0-9a-f]{64}$/.test(t)),
        );
        const candidateTxids: string[] = [];
        const seen = new Set<string>();
        for (const addr of addresses) {
          try {
            const utxos = await opts.provider.getUtxos(addr);
            for (const u of utxos) {
              const id = u.txid.trim().toLowerCase();
              if (!excluded.has(id) && !seen.has(id)) {
                seen.add(id);
                candidateTxids.push(id);
              }
            }
          } catch {
            // Skip unreadable address and continue checking others
          }
        }
        for (const candidateTxid of candidateTxids.slice(0, 12)) {
          try {
            const rawTxHex = await opts.provider.getRawTransaction(candidateTxid);
            if (!rawTxHex) continue;
            const decoded = parseAnchorTxHex(rawTxHex, bchNetwork);
            if (decoded.anchors.some((a) => a.listingSha256Hex === expectedSha256)) {
              sendJson(res, 200, { found: true, txid: candidateTxid, rawTxHex });
              return;
            }
          } catch {
            // Ignore non-anchor or unparseable transactions
          }
        }
        sendJson(res, 200, { found: false });
        return;
      }

      if (req.method === 'POST' && path === '/api/chain/fee-estimate') {
        if (chain !== 'kaspa' || !opts.kaspaClient) {
          sendJson(res, 503, { error: 'Kaspa chain provider not configured on this indexer', code: 'CHAIN_UNAVAILABLE' });
          return;
        }
        const raw = await readBody(req, 256 * 1024);
        let body: { transaction?: unknown } = {};
        if (raw.length > 0) {
          try {
            body = JSON.parse(raw.toString('utf8')) as { transaction?: unknown };
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON fee-estimate body' });
            return;
          }
        }
        if (body.transaction) {
          const estimate = await opts.kaspaClient.estimateFeeForTransaction(
            body.transaction as KaspaTransaction,
          );
          sendJson(res, 200, {
            feeSompi: Number(estimate.feeSompi),
            mass: estimate.mass,
            feerate: estimate.feerate,
          });
          return;
        }
        const feeEstimate = await opts.kaspaClient.getFeeEstimate();
        const feerate = Number(
          feeEstimate.priorityBucket?.feerate ??
            feeEstimate.normalBuckets?.[0]?.feerate ??
            feeEstimate.lowBuckets?.[0]?.feerate ??
            1,
        );
        sendJson(res, 200, { feerate: Number.isFinite(feerate) && feerate > 0 ? feerate : 1 });
        return;
      }

      // 2. Content-addressed encrypted blob upload & download (opaque AES-256-GCM ciphertext only)
      if (req.method === 'POST' && path === '/api/blobs') {
        if (!blobLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Blob upload rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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
          sendJson(res, 404, { error: 'Blob not found', code: 'BLOB_NOT_FOUND' }, {
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          });
          return;
        }
        const meta = blobs.stat(sha256);
        if (!meta) {
          sendJson(res, 404, { error: 'Blob not found', code: 'BLOB_NOT_FOUND' }, {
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

      // 2b. Derived cover thumbnails (`/thumbs/<sha256>?w=480|800|1200`).
      // Display-only derivatives for catalog surfaces; the full blob at
      // `/blobs/<sha256>` remains the seller-committed image of record.
      // Derived on first request from the stored blob, cached immutably on
      // disk, and gated by the same public-access rule as the blob itself.
      const thumbMatch = path.match(/^\/thumbs\/([0-9a-f]{64})$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && thumbMatch) {
        const sha256 = thumbMatch[1]!;
        const widthParam = url.searchParams.get('w');
        if (widthParam !== null && !isThumbWidth(widthParam)) {
          sendJson(res, 400, { error: 'w must be one of 480, 800, 1200', code: 'INVALID_QUERY' });
          return;
        }
        const width = (widthParam === null ? 800 : Number(widthParam)) as ThumbWidth;
        const notFoundHeaders = {
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        };
        const isAdminThumb = adminTokenMatches(req.headers['x-admin-token'], opts.adminToken);
        if (!isAdminThumb && !store.isBlobPubliclyAccessible(sha256)) {
          sendJson(res, 404, { error: 'Blob not found', code: 'BLOB_NOT_FOUND' }, notFoundHeaders);
          return;
        }
        const meta = blobs.stat(sha256);
        if (!meta || meta.sizeBytes > 32 * 1024 * 1024) {
          sendJson(
            res,
            404,
            { error: 'Thumbnail unavailable for this blob', code: 'THUMB_UNAVAILABLE' },
            notFoundHeaders,
          );
          return;
        }
        const thumbPath = join(thumbsDir, `${sha256}-${width}.webp`);
        let thumb: Buffer | null = existsSync(thumbPath) ? readFileSync(thumbPath) : null;
        if (!thumb) {
          const key = `${sha256}:${width}`;
          let pending = thumbInflight.get(key);
          if (!pending) {
            pending = (async () => {
              const source = blobs.get(sha256);
              if (!source) return null;
              const derived = await deriveThumbnail(source, width);
              if (derived) {
                try {
                  mkdirSync(thumbsDir, { recursive: true });
                  writeFileSync(thumbPath, derived);
                } catch {
                  // Serve the derivative even if the disk cache write failed.
                }
              }
              return derived;
            })();
            thumbInflight.set(key, pending);
            pending.finally(() => thumbInflight.delete(key)).catch(() => {});
          }
          thumb = await pending.catch(() => null);
        }
        if (!thumb) {
          sendJson(
            res,
            404,
            { error: 'Thumbnail unavailable for this blob', code: 'THUMB_UNAVAILABLE' },
            notFoundHeaders,
          );
          return;
        }
        const etag = `"${createHash('sha256').update(thumb).digest('hex')}"`;
        const thumbHeaders: Record<string, string> = {
          'content-type': 'image/webp',
          'cache-control': 'public, max-age=31536000, immutable',
          etag,
          'content-length': String(thumb.length),
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'access-control-allow-origin': '*',
        };
        const ifNoneMatch = req.headers['if-none-match'];
        if (
          typeof ifNoneMatch === 'string' &&
          ifNoneMatch
            .split(',')
            .map((v) => v.trim().replace(/^W\//, ''))
            .includes(etag)
        ) {
          res.writeHead(304, thumbHeaders);
          res.end();
          return;
        }
        res.writeHead(200, thumbHeaders);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(thumb);
        return;
      }

      // 3. Browse listings (dynamically enriched with live Instant <-> Manual seller presence)
      if (req.method === 'GET' && path === '/api/listings') {
        const isAdmin = adminTokenMatches(req.headers['x-admin-token'], opts.adminToken);
        const includeAutoHidden = url.searchParams.get('includeAutoHidden') === 'true';
        const modeFilter = url.searchParams.get('mode') ?? undefined;

        // Optional pagination/sorting (omitted -> legacy unpaginated default order).
        const rawLimit = url.searchParams.get('limit');
        const rawOffset = url.searchParams.get('offset');
        const rawSort = url.searchParams.get('sort');
        let limit: number | null = null;
        if (rawLimit !== null) {
          if (!/^\d+$/.test(rawLimit)) {
            sendJson(res, 400, { error: 'limit must be an integer between 1 and 200', code: 'INVALID_QUERY' });
            return;
          }
          limit = Number(rawLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
            sendJson(res, 400, { error: 'limit must be an integer between 1 and 200', code: 'INVALID_QUERY' });
            return;
          }
        }
        let offset = 0;
        if (rawOffset !== null) {
          if (!/^\d+$/.test(rawOffset)) {
            sendJson(res, 400, { error: 'offset must be an integer >= 0', code: 'INVALID_QUERY' });
            return;
          }
          offset = Number(rawOffset);
          if (!Number.isInteger(offset) || offset < 0) {
            sendJson(res, 400, { error: 'offset must be an integer >= 0', code: 'INVALID_QUERY' });
            return;
          }
        }
        if (rawSort !== null && rawSort !== 'newest' && rawSort !== 'price_asc' && rawSort !== 'price_desc') {
          sendJson(res, 400, {
            error: "sort must be one of 'newest', 'price_asc', 'price_desc'",
            code: 'INVALID_QUERY',
          });
          return;
        }

        const rows = store.listListings({
          includePending: isAdmin && url.searchParams.get('includePending') === 'true',
          includeDelisted: isAdmin && url.searchParams.get('includeDelisted') === 'true',
          category: url.searchParams.get('category') ?? undefined,
          query: url.searchParams.get('q') ?? undefined,
          creatorId: url.searchParams.get('creatorId') ?? undefined,
        });
        const enrichmentCtx = rows.length > 0 ? buildEnrichmentContext() : undefined;
        let items = rows.map((row) => enrichListing(row, enrichmentCtx));
        if (modeFilter) {
          items = items.filter((item) => item.liveFulfillmentMode === modeFilter);
        }
        // Auto-hidden listings are omitted from the public catalog (admins and explicit
        // `?includeAutoHidden=true` callers can still see them).
        if (!includeAutoHidden && !isAdmin) {
          items = items.filter((item) => item.autoHidden !== true);
        }
        if (rawSort === 'newest') {
          items = items
            .slice()
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        } else if (rawSort === 'price_asc' || rawSort === 'price_desc') {
          const direction = rawSort === 'price_asc' ? 1 : -1;
          items = items
            .slice()
            .sort(
              (a, b) =>
                direction *
                ((a.signedListing.body.priceSats ?? 0) - (b.signedListing.body.priceSats ?? 0)),
            );
        }
        const total = items.length;
        const effectiveLimit = limit ?? total;
        const pageItems = items.slice(offset, offset + effectiveLimit);
        const summaryOnly =
          url.searchParams.get('summary') === 'true' || url.searchParams.get('view') === 'summary';
        sendJson(res, 200, {
          listings: summaryOnly ? pageItems.map(toSummaryRow) : pageItems,
          total,
          limit: effectiveLimit,
          offset,
          hasMore: offset + pageItems.length < total,
        });
        return;
      }

      // 3a. Single listing lookup (direct deep links still resolve while autoHidden).
      const singleListingMatch = path.match(/^\/api\/listings\/([^/]+)$/);
      if (req.method === 'GET' && singleListingMatch) {
        const isAdmin = adminTokenMatches(req.headers['x-admin-token'], opts.adminToken);
        const listingId = decodeURIComponent(singleListingMatch[1]);
        const row = store.getListing(listingId);
        if (
          !row ||
          (!isAdmin && (row.status === 'delisted' || row.approvalStatus !== 'approved'))
        ) {
          sendJson(res, 404, { error: 'Listing not found', code: 'LISTING_NOT_FOUND' });
          return;
        }
        // Direct links intentionally include auto-hidden listings so shared URLs keep working.
        sendJson(res, 200, { listing: enrichListing(row) });
        return;
      }

      // 4. Submit & anchor a PQ-signed listing (or revision/delist)
      if (req.method === 'POST' && path === '/api/listings') {
        if (!listingSubmitLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Listing submission rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
            { 'retry-after': '60' },
          );
          return;
        }
        const raw = await readBody(req, 16 * 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8')) as {
          signedListing: SignedListing;
          anchorTxHex?: string;
          anchorTxId?: string;
          storefrontFeeTxHex?: string;
          storefrontFeeTxId?: string;
        };

        const { signedListing, anchorTxHex, storefrontFeeTxHex } = body;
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
          // Artifact hashes, salts, filenames, and sizes stay strictly immutable; only mirror URLs
          // inside `source.mirrors` may be updated on revisions so creators can add new storefronts.
          const stripArtifactMirrors = (artifacts: typeof prevBody.artifacts) =>
            (artifacts ?? []).map((artifact) => ({
              ...artifact,
              source: artifact.source
                ? {
                    sha256: artifact.source.sha256,
                    sizeBytes: artifact.source.sizeBytes,
                    mimeType: artifact.source.mimeType,
                  }
                : artifact.source,
            }));
          if (
            canonicalJson(stripArtifactMirrors(signedListing.body.artifacts)) !==
            canonicalJson(stripArtifactMirrors(prevBody.artifacts))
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

        // Verify BCH OP_RETURN HWK1 anchor & storefront fee output, or the Kaspa anchor txid.
        const listingSha256 = sha256Hex(canonicalJson(signedListing));

        let txid: string;
        let feePaidSats = 0;
        let storefrontFeeTxId: string | null = existing?.storefrontFeeTxId ?? null;
        let anchorBound = existing?.anchorBound ?? false;

        if (chain === 'kaspa') {
          const suppliedAnchorTxId =
            typeof body.anchorTxId === 'string' ? body.anchorTxId.trim().toLowerCase() : '';
          const hasSuppliedTxId = /^[0-9a-f]{64}$/.test(suppliedAnchorTxId);
          const suppliedFeeTxId =
            typeof body.storefrontFeeTxId === 'string'
              ? body.storefrontFeeTxId.trim().toLowerCase()
              : '';
          const hasSuppliedFeeTxId = /^[0-9a-f]{64}$/.test(suppliedFeeTxId);

          if (hasSuppliedTxId) {
            txid = suppliedAnchorTxId;
            let anchorPayloadHex: string | null = null;
            if (opts.kaspaClient) {
              // The anchor was typically broadcast moments before this create arrives, so keep
              // re-checking within the bounded window: the explorer lagging the accepting node
              // must not reject a listing whose anchor is already on-chain.
              const anchorTx = await fetchKaspaTransactionWithRetry(
                opts.kaspaClient,
                txid,
                opts.kaspaTxLookupTimeoutMs ?? KASPA_TX_LOOKUP_TIMEOUT_MS,
              );
              if (!anchorTx) {
                sendJson(res, 400, {
                  error: 'anchorTxId does not exist on the configured Kaspa network',
                });
                return;
              }
              anchorPayloadHex =
                typeof anchorTx.payload === 'string' ? anchorTx.payload : '';
              if (opts.policy === 'fee' && opts.feeAddress && opts.minFeeSats > 0) {
                let expectedFeeScript: string | null = null;
                try {
                  expectedFeeScript = kaspaAddressToScriptPublicKey(
                    opts.feeAddress,
                  ).scriptHex.toLowerCase();
                } catch {
                  expectedFeeScript = null;
                }
                const feeAddress = opts.feeAddress.trim().toLowerCase();
                const sumKaspaFeeOutputs = (
                  outputs: typeof anchorTx.outputs,
                ): number =>
                  (outputs ?? [])
                    .filter((output) => {
                      const address =
                        typeof output.script_public_key_address === 'string'
                          ? output.script_public_key_address.trim().toLowerCase()
                          : null;
                      const script =
                        typeof output.script_public_key === 'string'
                          ? output.script_public_key.replace(/^0x/i, '').trim().toLowerCase()
                          : null;
                      return (
                        address === feeAddress ||
                        (expectedFeeScript !== null && script === expectedFeeScript)
                      );
                    })
                    .reduce((sum, output) => sum + Number(output.amount ?? 0), 0);

                feePaidSats = sumKaspaFeeOutputs(anchorTx.outputs);
                if (!existing && feePaidSats < opts.minFeeSats && hasSuppliedFeeTxId) {
                  const feeOwner = store.getListingByStorefrontFeeTxId(suppliedFeeTxId);
                  if (feeOwner && feeOwner.listingId !== signedListing.body.listingId) {
                    sendJson(res, 409, {
                      error: 'storefrontFeeTxId has already been used by another listing',
                    });
                    return;
                  }
                  const feeTx = await fetchKaspaTransactionWithRetry(
                    opts.kaspaClient,
                    suppliedFeeTxId,
                    opts.kaspaTxLookupTimeoutMs ?? KASPA_TX_LOOKUP_TIMEOUT_MS,
                  );
                  if (!feeTx) {
                    sendJson(res, 400, {
                      error: 'storefrontFeeTxId does not exist on the configured Kaspa network',
                    });
                    return;
                  }
                  const decodedFee =
                    typeof feeTx.payload === 'string'
                      ? decodeKaspaStorefrontFeePayload(feeTx.payload)
                      : null;
                  if (
                    !decodedFee ||
                    decodedFee.creatorIdPrefixHex.toLowerCase() !==
                      sigCheck.creator_id_prefix_hex.toLowerCase() ||
                    decodedFee.listingSha256Hex.toLowerCase() !== listingSha256.toLowerCase()
                  ) {
                    sendJson(res, 400, {
                      error:
                        'storefrontFeeTxId must carry an HWKF payload committing to this creator and listing',
                      code: 'FEE_NOT_BOUND',
                    });
                    return;
                  }
                  feePaidSats = sumKaspaFeeOutputs(feeTx.outputs);
                  storefrontFeeTxId = suppliedFeeTxId;
                }
                if (!existing && feePaidSats < opts.minFeeSats) {
                  sendJson(res, 402, {
                    error: `Storefront submission fee required: pay >= ${opts.minFeeSats} sompi to ${opts.feeAddress} (got ${feePaidSats})`,
                  });
                  return;
                }
              }
            }

            // A given on-chain Kaspa anchor may only back one listing (revisions reuse it).
            const anchorOwner = store.getListingByAnchorTxId(txid);
            if (anchorOwner && anchorOwner.listingId !== signedListing.body.listingId) {
              sendJson(res, 409, {
                error: 'anchorTxId has already been used by another listing',
              });
              return;
            }

            // Every new Kaspa listing (fee or free, sampled or not) must bind its content to the
            // anchor transaction. Kaspa's tx-level payload is covered by the Schnorr sighash, so a
            // signed anchor commits the seller to `creatorIdPrefix || listingSha256` before the
            // accepting block hash exists. Revisions reuse the rev-1 anchor and cannot change
            // `randomSampling`, so only gate creates.
            const requiresBoundAnchor = !existing;
            if (requiresBoundAnchor) {
              if (!opts.kaspaClient) {
                sendJson(res, 400, {
                  error:
                    'Cannot verify the Kaspa anchor payload on this storefront (no chain client). Re-publish with a bound HWK1 anchor.',
                  code: 'ANCHOR_NOT_BOUND',
                });
                return;
              }
              const decoded = anchorPayloadHex
                ? decodeKaspaAnchorPayload(anchorPayloadHex)
                : null;
              if (
                !decoded ||
                decoded.creatorIdPrefixHex.toLowerCase() !==
                  sigCheck.creator_id_prefix_hex.toLowerCase() ||
                decoded.listingSha256Hex.toLowerCase() !== listingSha256.toLowerCase()
              ) {
                sendJson(res, 400, {
                  error:
                    'This Kaspa listing anchor transaction must commit to the listing in an HWK1 payload. Publish with a client that binds the listing to an on-chain HWK1 anchor.',
                  code: 'ANCHOR_NOT_BOUND',
                });
                return;
              }
              anchorBound = true;
            }
          } else if (existing) {
            // Revisions keep using the immutable rev-1 anchor; grandfather them without re-gating.
            txid = existing.anchorTxId;
          } else {
            // Every new Kaspa listing needs an on-chain anchor transaction (fee or free).
            sendJson(res, 400, {
              error:
                opts.policy === 'free'
                  ? 'Free Kaspa listings still require an on-chain HWK1 anchor transaction. Publish with a client that binds the listing to a Kaspa anchor.'
                  : 'Kaspa listings require a valid 64-char hex anchorTxId',
              code: 'ANCHOR_NOT_BOUND',
            });
            return;
          }
        } else {
          let resolvedAnchorTxHex = typeof anchorTxHex === 'string' ? anchorTxHex.trim() : '';
          const suppliedAnchorTxId =
            typeof body.anchorTxId === 'string' ? body.anchorTxId.trim().toLowerCase() : '';
          if (!resolvedAnchorTxHex && /^[0-9a-f]{64}$/.test(suppliedAnchorTxId) && opts.provider) {
            try {
              resolvedAnchorTxHex = (await opts.provider.getRawTransaction(suppliedAnchorTxId)) ?? '';
            } catch {
              resolvedAnchorTxHex = '';
            }
          }
          if (!resolvedAnchorTxHex) {
            sendJson(res, 400, { error: 'anchorTxHex is required' });
            return;
          }
          let parsedAnchor: ReturnType<typeof parseAnchorTxHex>;
          try {
            parsedAnchor = parseAnchorTxHex(resolvedAnchorTxHex, bchNetwork);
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

          txid =
            body.anchorTxId ??
            createHash('sha256')
              .update(createHash('sha256').update(Buffer.from(resolvedAnchorTxHex, 'hex')).digest())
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
                await opts.provider.sendRawTransaction(resolvedAnchorTxHex);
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

          if (opts.policy === 'fee' && opts.feeAddress && opts.minFeeSats > 0) {
            feePaidSats = parsedAnchor.payments
              .filter((o) => o.address === opts.feeAddress)
              .reduce((sum, o) => sum + Number(o.amountSats), 0);

            if (!existing && feePaidSats < opts.minFeeSats) {
              let resolvedFeeTxHex =
                typeof storefrontFeeTxHex === 'string' ? storefrontFeeTxHex.trim() : '';
              const suppliedFeeTxId =
                typeof body.storefrontFeeTxId === 'string'
                  ? body.storefrontFeeTxId.trim().toLowerCase()
                  : '';
              if (!resolvedFeeTxHex && /^[0-9a-f]{64}$/.test(suppliedFeeTxId) && opts.provider) {
                try {
                  resolvedFeeTxHex = (await opts.provider.getRawTransaction(suppliedFeeTxId)) ?? '';
                } catch {
                  resolvedFeeTxHex = '';
                }
              }
              if (resolvedFeeTxHex) {
                let parsedFee: ReturnType<typeof parseAnchorTxHex>;
                try {
                  parsedFee = parseAnchorTxHex(resolvedFeeTxHex, bchNetwork);
                } catch (err) {
                  sendJson(res, 400, {
                    error: `Invalid storefrontFeeTxHex: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                const matchingFeeCommitment = parsedFee.storefrontFeeCommitments.find(
                  (c) =>
                    c.creatorIdPrefixHex.toLowerCase() ===
                      sigCheck.creator_id_prefix_hex.toLowerCase() &&
                    c.listingSha256Hex.toLowerCase() === listingSha256.toLowerCase(),
                );
                if (!matchingFeeCommitment) {
                  sendJson(res, 400, {
                    error:
                      'Storefront fee transaction must contain a matching HWKF OP_RETURN commitment for this creator and listing',
                    code: 'FEE_NOT_BOUND',
                  });
                  return;
                }
                const computedFeeTxId = createHash('sha256')
                  .update(createHash('sha256').update(Buffer.from(resolvedFeeTxHex, 'hex')).digest())
                  .digest()
                  .reverse()
                  .toString('hex');
                const feeOwner = store.getListingByStorefrontFeeTxId(computedFeeTxId);
                if (feeOwner && feeOwner.listingId !== signedListing.body.listingId) {
                  sendJson(res, 409, {
                    error: 'storefrontFeeTxId has already been used by another listing',
                  });
                  return;
                }
                if (opts.provider) {
                  let feeVerified = false;
                  try {
                    feeVerified = Boolean(await opts.provider.getRawTransaction(computedFeeTxId));
                  } catch {
                    feeVerified = false;
                  }
                  if (!feeVerified) {
                    try {
                      await opts.provider.sendRawTransaction(resolvedFeeTxHex);
                      feeVerified = true;
                    } catch {
                      feeVerified = false;
                    }
                  }
                  if (!feeVerified) {
                    sendJson(res, 400, {
                      error:
                        'Storefront fee transaction is not valid or could not be verified/broadcast on-chain',
                    });
                    return;
                  }
                }
                feePaidSats = parsedFee.payments
                  .filter((o) => o.address === opts.feeAddress)
                  .reduce((sum, o) => sum + Number(o.amountSats), 0);
                storefrontFeeTxId = computedFeeTxId;
              }
            }

            if (!existing && feePaidSats < opts.minFeeSats) {
              sendJson(res, 402, {
                error: `Storefront submission fee required: pay >= ${opts.minFeeSats} sats to ${opts.feeAddress} (got ${feePaidSats})`,
              });
              return;
            }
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
          anchorBound,
          storefrontFeeTxId,
          feePaidSats,
          listingSha256,
          signedListing,
        });

        store.recordCreatorActivity(sigCheck.creator_id, Date.now());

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

      // 5a0. Testnet faucet administration (moderator token required):
      // address/balance for funding, WIF reveal (?reveal=1) for backup only.
      if (req.method === 'GET' && path === '/api/admin/faucet') {
        if (!adminTokenMatches(req.headers['x-admin-token'], opts.adminToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        if (!faucet) {
          sendJson(res, 200, { enabled: false, chain, network: opts.network });
          return;
        }
        let balanceSats: number | null = null;
        if (opts.provider) {
          try {
            const utxos = await opts.provider.getUtxos(faucet.address);
            balanceSats = utxos.reduce((sum, u) => sum + Number(u.satoshis), 0);
          } catch {
            balanceSats = null;
          }
        }
        const reveal = url.searchParams.get('reveal') === '1';
        sendJson(res, 200, {
          enabled: true,
          chain,
          network: opts.network,
          address: faucet.address,
          dripSats: faucet.dripSats,
          balanceSats,
          claims24h: store.listFaucetClaimTimesSince(Date.now() - 24 * 60 * 60 * 1000).length,
          keySource: 'generated',
          ...(reveal
            ? {
                wif: encodePrivateKeyWif(
                  faucet.privateKey,
                  opts.network === 'mainnet' ? 'mainnet' : 'testnet',
                ),
              }
            : {}),
        });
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
            { error: 'Creator profile rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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
            !isValidTipAddress(profileBody.tipAddress)
          ) {
            sendJson(res, 400, {
              error:
                chain === 'kaspa'
                  ? `profile.body.tipAddress must be null or a valid ${kaspaNetwork} Kaspa address`
                  : 'profile.body.tipAddress must be null or a valid BCH CashAddress',
            });
            return;
          }
        }

        // Optional inactivity/reply fields: accepted when absent (legacy profiles) or
        // explicit `null`, but must be whole hours in [1, 720] when present.
        if (
          profileBody.expectedReplyHours !== undefined &&
          profileBody.expectedReplyHours !== null &&
          (!Number.isInteger(profileBody.expectedReplyHours) ||
            profileBody.expectedReplyHours < 1 ||
            profileBody.expectedReplyHours > 720)
        ) {
          sendJson(res, 400, {
            error: 'profile.body.expectedReplyHours must be an integer between 1 and 720',
          });
          return;
        }
        if (
          profileBody.manualRefundHours !== undefined &&
          profileBody.manualRefundHours !== null &&
          (!Number.isInteger(profileBody.manualRefundHours) ||
            profileBody.manualRefundHours < 1 ||
            profileBody.manualRefundHours > 720)
        ) {
          sendJson(res, 400, {
            error: 'profile.body.manualRefundHours must be an integer between 1 and 720',
          });
          return;
        }
        if (
          typeof profileBody.expectedReplyHours === 'number' &&
          typeof profileBody.manualRefundHours === 'number' &&
          profileBody.manualRefundHours < profileBody.expectedReplyHours
        ) {
          sendJson(res, 400, {
            error: 'Refund timeout must be at least as long as expected reply time',
          });
          return;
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
        store.recordCreatorActivity(sigCheck.creator_id, Date.now());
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
            { error: 'Domain verification rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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
            { error: 'Seller heartbeat rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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
          // Sign-off still counts as activity: the inactivity clock starts from this moment,
          // and the persistent `creator_activity` row is intentionally NOT cleared.
          store.recordCreatorActivity(sigCheck.creator_id, Date.now());
          store.clearPresence(
            sigCheck.creator_id,
            hb.body.listingIds.length > 0 ? hb.body.listingIds : undefined,
            hb.body.clientId,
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

        // Count listings currently auto-hidden so a returning seller can be told they were
        // restored. Measured BEFORE recording activity/presence (which would flip them back).
        let restoredCount = 0;
        let thresholdHours: number | null = null;
        for (const listing of store.listListingsByCreator(sigCheck.creator_id)) {
          if (listing.status !== 'active' || listing.approvalStatus !== 'approved') continue;
          const enriched = enrichListing(listing);
          if (enriched.autoHidden) {
            restoredCount += 1;
            if (thresholdHours === null && typeof enriched.autoHideThresholdHours === 'number') {
              thresholdHours = enriched.autoHideThresholdHours;
            }
          }
        }

        store.recordCreatorActivity(sigCheck.creator_id, seenMs);
        store.recordPresence(
          sigCheck.creator_id,
          ownedIds,
          hb.body.mode === 'next-block' ? 'next-block' : 'instant',
          seenMs,
          hb.body.clientId,
        );
        sendJson(res, 200, {
          ok: true,
          online: true,
          listingsUpdated: ownedIds.length,
          ttlMs: presenceTtlMs,
          ...(restoredCount > 0
            ? { restoredFromInactivity: { count: restoredCount, thresholdHours } }
            : {}),
        });
        return;
      }

      // 6b. Authenticated Seller Listings Lookup (includes pending moderation for the creator's own dashboard)
      if (req.method === 'POST' && path === '/api/seller/listings') {
        if (!sellerListingsLimiter.consume(clientKey(req, trustProxy)).allowed) {
          sendJson(
            res,
            429,
            { error: 'Seller listings rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
            { 'retry-after': '60' },
          );
          return;
        }
        const raw = await readBody(req, 64 * 1024);
        const reqBody = JSON.parse(raw.toString('utf8')) as SignedSellerListingsRequest;
        if (
          !reqBody?.body?.creatorId ||
          !reqBody.creatorPublicKeyHex ||
          !reqBody.signatureHex
        ) {
          sendJson(res, 400, { error: 'Missing signed seller listings request fields' });
          return;
        }
        if (Math.abs(Date.now() - Number(reqBody.body.timestampMs)) > 120_000) {
          sendJson(res, 400, { error: 'Stale seller listings request timestamp' });
          return;
        }
        const sigCheck = await pqCrypto.verifySignature(
          reqBody.creatorPublicKeyHex,
          canonicalSellerListingsRequestBytes(reqBody.body),
          reqBody.signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== reqBody.body.creatorId) {
          sendJson(res, 403, { error: 'Invalid ML-DSA-65 seller listings signature' });
          return;
        }
        const sellerRows = store
          .listListings({
            creatorId: sigCheck.creator_id,
            includePending: true,
            includeDelisted: false,
          })
          .filter((row) => row.approvalStatus !== 'rejected');
        const sellerCtx = sellerRows.length > 0 ? buildEnrichmentContext() : undefined;
        const rows = sellerRows.map((row) => enrichListing(row, sellerCtx));
        sendJson(res, 200, { listings: rows });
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
            { error: 'Too many concurrent event stream connections', code: 'RATE_LIMITED' },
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
          sendJson(res, 429, { error: 'Purchase request rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' });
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
          sendJson(res, 404, { error: 'Listing not found', code: 'LISTING_NOT_FOUND' });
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

        // Auto-hidden (inactive seller) paid listings reject new purchase requests.
        // (A hypothetical 'tip' request kind would bypass this, but all purchase kinds
        //  today — escrow / direct_invoice — must respect the inactivity pause.)
        const enrichedForRequest = enrichListing(listing);
        if ((requestKind as string) !== 'tip' && enrichedForRequest.autoHidden) {
          sendJson(res, 409, {
            error: 'This listing is temporarily paused while the seller is away.',
            code: 'LISTING_PAUSED',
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
            error: `Instant fulfilment is no longer available. Retry in Manual mode; no ${chain === 'kaspa' ? 'KAS' : 'BCH'} was sent.`,
            code: 'INSTANT_UNAVAILABLE',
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
        const rawLimit = url.searchParams.get('limit');
        const rawOffset = url.searchParams.get('offset');
        let limit: number | null = null;
        if (rawLimit !== null) {
          if (!/^\d+$/.test(rawLimit)) {
            sendJson(res, 400, { error: 'limit must be an integer between 1 and 200', code: 'INVALID_QUERY' });
            return;
          }
          limit = Number(rawLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
            sendJson(res, 400, { error: 'limit must be an integer between 1 and 200', code: 'INVALID_QUERY' });
            return;
          }
        }
        let offset = 0;
        if (rawOffset !== null) {
          if (!/^\d+$/.test(rawOffset)) {
            sendJson(res, 400, { error: 'offset must be an integer >= 0', code: 'INVALID_QUERY' });
            return;
          }
          offset = Number(rawOffset);
          if (!Number.isInteger(offset) || offset < 0) {
            sendJson(res, 400, { error: 'offset must be an integer >= 0', code: 'INVALID_QUERY' });
            return;
          }
        }
        const all = store.listPurchaseRequests({ listingId, creatorId, status });
        const total = all.length;
        const effectiveLimit = limit ?? total;
        const pageItems = all.slice(offset, offset + effectiveLimit);
        // The list view omits the (often multi-MB) sealed offer envelope by default: no
        // first-party client reads it from the list — buyers fetch their own request by id —
        // and shipping it to every dashboard/poller load made this endpoint unusably slow and
        // trivially abusable. `full=1` restores complete records for consumers that need them.
        const includeFullRecords = url.searchParams.get('full') === '1';
        const listItems = includeFullRecords
          ? pageItems
          : pageItems.map((row) =>
              row.sealedOfferEnvelope ? { ...row, sealedOfferEnvelope: null } : row,
            );
        sendJson(res, 200, {
          requests: listItems,
          total,
          limit: effectiveLimit,
          offset,
          hasMore: offset + pageItems.length < total,
        });
        return;
      }

      const reqEventsMatch = path.match(/^\/api\/requests\/([^/]+)\/events$/);
      if (req.method === 'GET' && reqEventsMatch) {
        const requestId = decodeURIComponent(reqEventsMatch[1]);
        const current = store.getPurchaseRequest(requestId);
        if (!current) {
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
          return;
        }
        const sseIp = clientKey(req, trustProxy);
        if (!acquireSseSlot(sseIp)) {
          sendJson(
            res,
            429,
            { error: 'Too many concurrent event stream connections', code: 'RATE_LIMITED' },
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
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
          sendJson(res, 403, { error: 'Invalid cancellation token', code: 'INVALID_CANCEL_TOKEN' });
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
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
        // Sealing an offer is active seller work: bump the persistent activity clock.
        store.recordCreatorActivity(existing.creatorId, Date.now());
        emitToRequest(updated);
        sendJson(res, 200, { request: updated });
        return;
      }

      const reqFundMatch = path.match(/^\/api\/requests\/([^/]+)\/fund$/);
      if (req.method === 'POST' && reqFundMatch) {
        const requestId = decodeURIComponent(reqFundMatch[1]);
        const existing = store.getPurchaseRequest(requestId);
        if (!existing) {
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
            sendJson(res, 403, { error: 'Valid buyer cancelToken required', code: 'INVALID_CANCEL_TOKEN' });
            return;
          }
        }
        const expectedInstantTimeout = getInstantRefundTimeoutBlocks(chain);
        if (
          existing.purchaseMode === 'instant' &&
          body.refundTimeoutBlocks !== expectedInstantTimeout
        ) {
          sendJson(res, 400, {
            error:
              chain === 'kaspa'
                ? `Instant purchases require a ${expectedInstantTimeout}-DAA refund timeout`
                : `Instant purchases require a ${expectedInstantTimeout}-block refund timeout`,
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
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
          statusNote ??
          (chain === 'kaspa'
            ? 'Waiting for Kaspa confirmation before seller claims escrow…'
            : 'Waiting for 1 BCH block confirmation before seller claims escrow…');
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
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
            sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
            return;
          }
          // Claiming escrow is active seller work: bump the persistent activity clock.
          store.recordCreatorActivity(existing.creatorId, Date.now());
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
        let preimage: Uint8Array | null = null;
        if (chain === 'kaspa') {
          const trimmed = parsed.claimTxHex.trim();
          try {
            if (trimmed.startsWith('{')) {
              const tx = JSON.parse(trimmed) as {
                inputs?: Array<{ signature_script?: string; signatureScript?: string }>;
              };
              preimage = extractPreimageFromKaspaTx(tx, existing.hashLockHex);
            }
            if (!preimage) {
              preimage = extractPreimageFromKaspaSignatureScript(trimmed, existing.hashLockHex);
            }
          } catch {
            preimage = null;
          }
        } else {
          preimage = extractPreimageFromClaimTx(parsed.claimTxHex, existing.hashLockHex);
        }
        if (!preimage) {
          sendJson(res, 400, {
            error: 'claimTxHex does not reveal preimage matching request hashLock',
          });
          return;
        }
        // Persist the revealed preimage permanently: Kaspa nodes prune txs after ~30 hours,
        // so the chain helper must be able to serve it long after the fact.
        if (chain === 'kaspa') {
          try {
            store.cacheClaimPreimage(
              parsed.claimTxId,
              existing.hashLockHex.toLowerCase(),
              Buffer.from(preimage).toString('hex'),
            );
          } catch {
            // Never fail a valid claim because of a cache write.
          }
        }
        const updated = store.markRequestClaimed(requestId, parsed.claimTxId, parsed.claimTxHex);
        if (!updated) {
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
          return;
        }
        // Claiming escrow is active seller work: bump the persistent activity clock.
        store.recordCreatorActivity(existing.creatorId, Date.now());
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
            sendJson(res, 403, { error: 'Valid buyer cancelToken required', code: 'INVALID_CANCEL_TOKEN' });
            return;
          }
        }
        const updated = store.markRequestRefunded(requestId, refundTxId);
        if (!updated) {
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
          sendJson(res, 404, { error: 'Purchase request not found', code: 'REQUEST_NOT_FOUND' });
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
            { error: 'Defect report rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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

        // Verify the buyer's proof-of-purchase signature over the same canonical payload
        // produced by apps/web `signProofOfPurchaseMessage` (ECDSA for 33-byte pubkeys,
        // or BIP-340 Schnorr for 32-byte x-only Kaspa pubkeys).
        const proofPayload = `${report.listingId}|${report.escrowTxId}|${report.escrowVout}|${report.reason}|${report.details}|${report.createdAt}`;
        let buyerSignatureValid = false;
        if (/^[0-9a-f]{128}$/i.test(report.buyerSignatureHex)) {
          const digest = createHash('sha256').update(proofPayload, 'utf8').digest();
          if (/^[0-9a-f]{66}$/i.test(report.buyerBchPubkeyHex)) {
            try {
              buyerSignatureValid = secp256k1.verify(
                Buffer.from(report.buyerSignatureHex, 'hex'),
                digest,
                Buffer.from(report.buyerBchPubkeyHex, 'hex'),
              );
            } catch {
              buyerSignatureValid = false;
            }
          } else if (chain === 'kaspa' && /^[0-9a-f]{64}$/i.test(report.buyerBchPubkeyHex)) {
            try {
              buyerSignatureValid = schnorr.verify(
                Buffer.from(report.buyerSignatureHex, 'hex'),
                digest,
                Buffer.from(report.buyerBchPubkeyHex, 'hex'),
              );
            } catch {
              buyerSignatureValid = false;
            }
          }
        }
        if (!buyerSignatureValid) {
          sendJson(res, 403, { error: 'Invalid buyer proof-of-purchase signature' });
          return;
        }

        // When a chain provider is available, reject reports for escrows that do not exist.
        if (chain === 'kaspa' && opts.kaspaClient) {
          let escrowExists = false;
          try {
            const escrowTx = await opts.kaspaClient.getTransaction(report.escrowTxId);
            escrowExists = Boolean(escrowTx?.transaction_id);
          } catch {
            escrowExists = false;
          }
          if (!escrowExists) {
            sendJson(res, 400, {
              error: 'escrowTxId does not exist on the configured Kaspa network',
            });
            return;
          }
        } else if (opts.provider) {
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
            if (chain === 'kaspa') {
              const buyerXOnly =
                report.buyerBchPubkeyHex.length === 66
                  ? report.buyerBchPubkeyHex.slice(2)
                  : report.buyerBchPubkeyHex;
              const sellerXOnly =
                offer.body.sellerBchPubkeyHex.length === 66
                  ? offer.body.sellerBchPubkeyHex.slice(2)
                  : offer.body.sellerBchPubkeyHex;
              deriveKaspaEscrowAddress({
                buyerPubkeyHex: buyerXOnly,
                sellerPubkeyHex: sellerXOnly,
                hashLockHex: offer.body.hashLockHex,
                refundTimeoutDaaScores: offer.body.refundTimeoutBlocks,
                network: kaspaNetwork,
              });
            } else {
              deriveHashLockEscrowAddress({
                buyerPubkeyHex: report.buyerBchPubkeyHex,
                sellerPubkeyHex: offer.body.sellerBchPubkeyHex,
                hashLockHex: offer.body.hashLockHex,
                refundTimeoutBlocks: offer.body.refundTimeoutBlocks,
                network: bchNetwork,
              });
            }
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
            { error: 'Defect report reply rate limit exceeded; retry in a minute', code: 'RATE_LIMITED' },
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
          sendJson(res, 429, { error: 'Library sync rate limit exceeded; retry shortly', code: 'RATE_LIMITED' });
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

      sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    } catch (err) {
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: 'Invalid JSON request body', code: 'INVALID_JSON' });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  const bindHost = opts.host ?? process.env.HASHWICK_HOST ?? '127.0.0.1';
  await new Promise<void>((resolve) => {
    server.listen(port, bindHost, () => resolve());
  });

  // Upgrade backfill: convert covers of listings that already exist on this
  // storefront into cached thumbnails. Runs in the background after listen so
  // readiness never waits on image work; idempotent across restarts.
  void backfillCoverThumbs({
    listCoverShas: () =>
      store
        .listListings()
        .map((row) => row.signedListing.body.cover?.sha256)
        .filter((sha): sha is string => Boolean(sha)),
    getBlob: (sha) => blobs.get(sha),
    statBlob: (sha) => blobs.stat(sha),
    thumbsDir,
  })
    .then((r) => {
      if (r.derived > 0 || r.skipped.length > 0) {
        console.log(
          `[hashwick-indexer] thumbnail backfill: derived=${r.derived} present=${r.present} skipped=${r.skipped.length}`,
        );
      }
    })
    .catch(() => {
      // Backfill is best-effort; lazy per-request derivation covers misses.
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
    faucetAddress: faucet?.address ?? null,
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
