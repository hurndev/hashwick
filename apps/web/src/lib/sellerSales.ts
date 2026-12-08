// Seller-side sales tracking helpers.
//
// Blind (private) orders store no plaintext amount, escrow txid, or claim txid on the indexer.
// The seller can still recover them locally by unsealing the buyer's ML-KEM-768 funding notice with
// the Browser Seller Vault KEM key. Results are cached in memory per request so re-renders never
// re-decrypt the same envelope, and a missing/mismatched KEM key simply yields no notice.

import { useEffect, useState } from 'react';
import type { LivePurchaseRequest, LivePurchaseRequestStatus } from './liveApi';
import type { SellerOfferSession, SellerVault } from './sellerVault';
import { wasmCrypto, type WasmSealedEnvelope } from './wasmCrypto';

export interface SellerFundingNotice {
  version?: number;
  requestId: string;
  offerId?: string;
  escrowAddress?: string | null;
  escrowTxId?: string | null;
  escrowVout?: number | null;
  buyerPubkeyHex?: string | null;
  buyerChangePkhHex?: string | null;
  hashLockHex?: string | null;
  amountSats?: number | null;
  refundTimeoutBlocks?: number | null;
}

export type SellerSaleAmountSource =
  | 'funding'
  | 'session'
  | 'plaintext'
  | 'offer'
  | 'estimated';

export interface SellerSaleAmountResolution {
  amountSats: number | null;
  source: SellerSaleAmountSource | null;
  /** True when the amount came from a funding notice, local claim record, or on-chain plaintext. */
  verified: boolean;
}

export interface SellerSaleRecord {
  request: LivePurchaseRequest;
  listingId: string;
  listingTitle: string | null;
  quantity: number;
  unitPriceSats: number | null;
  amountSats: number | null;
  amountSource: SellerSaleAmountSource | null;
  amountVerified: boolean;
  isPayWhatYouWant: boolean;
  isDirectInvoice: boolean;
  escrowTxId: string | null;
  claimTxId: string | null;
  payoutSats: number | null;
  occurredAt: string | null;
}

export interface SellerListingSalesStats {
  listingId: string;
  title: string | null;
  sales: number;
  copies: number;
  earnedSats: number;
  pending: number;
  lastSaleAt: string | null;
}

export interface SellerSalesAggregate {
  totals: {
    sales: number;
    copies: number;
    earnedSats: number;
    pending: number;
  };
  perListing: Record<string, SellerListingSalesStats>;
  fulfilled: SellerSaleRecord[];
}

export interface SellerListingDescriptor {
  listingId: string;
  title: string;
  priceSats: number;
}

const PENDING_STATUSES = new Set<LivePurchaseRequestStatus>([
  'requested',
  'offered',
  'funded',
  'waiting_confirm',
]);

const FULFILLED_STATUSES = new Set<LivePurchaseRequestStatus>(['claimed']);

export const SALE_AMOUNT_SOURCE_LABEL: Record<SellerSaleAmountSource, string> = {
  funding: 'Verified from funding notice',
  session: 'Claimed locally',
  plaintext: 'Reported on-chain',
  offer: 'Accepted offer',
  estimated: 'Estimated',
};

interface FundingNoticeCacheEntry {
  envelopeKey: string;
  decapsKeyHex: string;
  notice: SellerFundingNotice | null;
}

const fundingNoticeCache = new Map<string, FundingNoticeCacheEntry>();

function envelopeCacheKey(envelope: WasmSealedEnvelope | null | undefined): string {
  if (!envelope) return '';
  return `${envelope.kem_ciphertext_hex}:${envelope.nonce_hex}:${envelope.ciphertext_hex}`;
}

function readFundingNoticeCache(
  requestId: string,
  envelope: WasmSealedEnvelope | null | undefined,
  decapsKeyHex: string | null,
): SellerFundingNotice | null | undefined {
  const entry = fundingNoticeCache.get(requestId);
  if (
    !entry ||
    entry.envelopeKey !== envelopeCacheKey(envelope) ||
    entry.decapsKeyHex !== (decapsKeyHex ?? '')
  ) {
    return undefined;
  }
  return entry.notice;
}

function writeFundingNoticeCache(
  requestId: string,
  envelope: WasmSealedEnvelope | null | undefined,
  decapsKeyHex: string | null,
  notice: SellerFundingNotice | null,
): SellerFundingNotice | null {
  fundingNoticeCache.set(requestId, {
    envelopeKey: envelopeCacheKey(envelope),
    decapsKeyHex: decapsKeyHex ?? '',
    notice,
  });
  return notice;
}

/** Drop cached decrypted funding notices (used when switching seller identities in tests). */
export function clearSellerFundingNoticeCache(): void {
  fundingNoticeCache.clear();
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

/**
 * Decrypt a buyer's sealed funding notice for one request. Returns `null` when the vault has no
 * KEM key, the envelope is missing, the notice belongs to another request, or decryption fails
 * (for example because a different seller identity is loaded).
 */
export async function decryptFundingNotice(
  request: LivePurchaseRequest,
  vault: SellerVault | null,
): Promise<SellerFundingNotice | null> {
  const decapsKeyHex = vault?.kemKey?.decapsKeyHex ?? null;
  if (!request.sealedFundingEnvelope || !decapsKeyHex) return null;

  const cached = readFundingNoticeCache(
    request.requestId,
    request.sealedFundingEnvelope,
    decapsKeyHex,
  );
  if (cached !== undefined) return cached;

  try {
    const opened = await wasmCrypto.openEnvelope(
      decapsKeyHex,
      request.sealedFundingEnvelope,
    );
    const parsed = JSON.parse(new TextDecoder().decode(opened)) as Partial<SellerFundingNotice>;
    if (parsed.requestId && parsed.requestId !== request.requestId) {
      return writeFundingNoticeCache(
        request.requestId,
        request.sealedFundingEnvelope,
        decapsKeyHex,
        null,
      );
    }
    const notice: SellerFundingNotice = {
      ...parsed,
      requestId: parsed.requestId ?? request.requestId,
      amountSats: finiteNonNegative(parsed.amountSats),
      escrowVout: finiteNonNegative(parsed.escrowVout),
      refundTimeoutBlocks: finiteNonNegative(parsed.refundTimeoutBlocks),
    };
    return writeFundingNoticeCache(
      request.requestId,
      request.sealedFundingEnvelope,
      decapsKeyHex,
      notice,
    );
  } catch {
    return writeFundingNoticeCache(
      request.requestId,
      request.sealedFundingEnvelope,
      decapsKeyHex,
      null,
    );
  }
}

export interface SellerFundingNoticeState {
  notices: Record<string, SellerFundingNotice>;
  loading: Record<string, boolean>;
}

/**
 * Reactively decrypt funding notices as requests arrive. Previously resolved notices stay visible
 * while new ones decrypt, so the dashboard never blanks or flashes.
 */
export function useSellerFundingNotices(
  requests: LivePurchaseRequest[],
  vault: SellerVault | null,
): SellerFundingNoticeState {
  const decapsKeyHex = vault?.kemKey?.decapsKeyHex ?? null;
  const [notices, setNotices] = useState<Record<string, SellerFundingNotice>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let active = true;
    const targets = requests.filter((request) => Boolean(request.sealedFundingEnvelope));
    const targetIds = new Set(targets.map((request) => request.requestId));
    const cachedEntries: Array<[string, SellerFundingNotice]> = [];
    const toDecrypt: LivePurchaseRequest[] = [];

    for (const request of targets) {
      const cached = readFundingNoticeCache(
        request.requestId,
        request.sealedFundingEnvelope,
        decapsKeyHex,
      );
      if (cached === undefined) {
        toDecrypt.push(request);
      } else if (cached) {
        cachedEntries.push([request.requestId, cached]);
      }
    }

    setNotices((previous) => {
      let changed = false;
      const next: Record<string, SellerFundingNotice> = {};
      for (const [requestId, notice] of Object.entries(previous)) {
        if (targetIds.has(requestId)) {
          next[requestId] = notice;
        } else {
          changed = true;
        }
      }
      for (const [requestId, notice] of cachedEntries) {
        if (next[requestId] !== notice) {
          next[requestId] = notice;
          changed = true;
        }
      }
      return changed ? next : previous;
    });

    if (!decapsKeyHex || toDecrypt.length === 0) {
      setLoading((previous) => (Object.keys(previous).length === 0 ? previous : {}));
      return () => {
        active = false;
      };
    }

    setLoading(
      Object.fromEntries(toDecrypt.map((request) => [request.requestId, true])),
    );

    void Promise.all(
      toDecrypt.map(async (request) => {
        const notice = await decryptFundingNotice(request, vault);
        return [request.requestId, notice] as const;
      }),
    ).then((results) => {
      if (!active) return;
      setNotices((previous) => {
        let next = previous;
        for (const [requestId, notice] of results) {
          if (!notice || next[requestId] === notice) continue;
          if (next === previous) next = { ...previous };
          next[requestId] = notice;
        }
        return next;
      });
      setLoading({});
    });

    return () => {
      active = false;
    };
  }, [requests, vault, decapsKeyHex]);

  return { notices, loading };
}

/** Find the local offer session for a request, tolerating legacy session keys. */
export function findSellerSession(
  vault: SellerVault | null | undefined,
  request: LivePurchaseRequest,
): SellerOfferSession | null {
  if (!vault) return null;
  return (
    vault.sessions[request.requestId] ??
    Object.values(vault.sessions).find(
      (session) =>
        (request.offerId != null && session.offerId === request.offerId) ||
        (request.hashLockHex != null && session.hashLockHex === request.hashLockHex),
    ) ??
    null
  );
}

export function requestQuantity(request: LivePurchaseRequest): number {
  return Math.max(1, Math.min(100, Math.floor(request.quantity ?? 1)));
}

/**
 * Resolve the best known paid amount for a request.
 *
 * Order: decrypted funding notice -> locally recorded claim payout -> indexer plaintext amount ->
 * accepted offer -> listing unit price × quantity (explicitly marked as an estimate).
 */
export function resolveSaleAmount(params: {
  request: LivePurchaseRequest;
  notice?: SellerFundingNotice | null;
  session?: SellerOfferSession | null;
  unitPriceSats?: number | null;
}): SellerSaleAmountResolution {
  const noticeAmount = finiteNonNegative(params.notice?.amountSats);
  if (noticeAmount != null) {
    return { amountSats: noticeAmount, source: 'funding', verified: true };
  }

  const payoutSats = finiteNonNegative(params.session?.payoutSats);
  if (payoutSats != null) {
    return { amountSats: payoutSats, source: 'session', verified: true };
  }

  const plaintext = finiteNonNegative(params.request.amountSats);
  if (plaintext != null) {
    return { amountSats: plaintext, source: 'plaintext', verified: true };
  }

  const offer = finiteNonNegative(params.request.offerSats);
  if (offer != null) {
    return { amountSats: offer, source: 'offer', verified: false };
  }

  const unit = finiteNonNegative(params.unitPriceSats);
  if (unit != null) {
    return {
      amountSats: unit * requestQuantity(params.request),
      source: 'estimated',
      verified: false,
    };
  }

  return { amountSats: null, source: null, verified: false };
}

function lookupSessionInMap(
  request: LivePurchaseRequest,
  sessions: Record<string, SellerOfferSession> | null | undefined,
): SellerOfferSession | null {
  if (!sessions) return null;
  return (
    sessions[request.requestId] ??
    Object.values(sessions).find(
      (session) =>
        (request.offerId != null && session.offerId === request.offerId) ||
        (request.hashLockHex != null && session.hashLockHex === request.hashLockHex),
    ) ??
    null
  );
}

/**
 * Aggregate fulfilled sales and per-listing stats, ignoring cancelled, refunded, and unpaid
 * requests. Multi-copy quantities, pay-what-you-want amounts, blind funding notices, local claim
 * payouts, and plaintext fallbacks are all handled here.
 */
export function aggregateSellerSales(params: {
  requests: LivePurchaseRequest[];
  listings?: SellerListingDescriptor[];
  vault?: SellerVault | null;
  fundingNotices?: Record<string, SellerFundingNotice | undefined | null>;
}): SellerSalesAggregate {
  const listingById = new Map<string, SellerListingDescriptor>();
  for (const listing of params.listings ?? []) {
    listingById.set(listing.listingId, listing);
  }
  for (const [listingId, entry] of Object.entries(params.vault?.catalog ?? {})) {
    if (!listingById.has(listingId)) {
      listingById.set(listingId, {
        listingId,
        title: entry.title,
        priceSats: entry.priceSats,
      });
    }
  }

  const perListing: Record<string, SellerListingSalesStats> = {};
  const fulfilled: SellerSaleRecord[] = [];
  const totals = { sales: 0, copies: 0, earnedSats: 0, pending: 0 };

  const ensureListing = (listingId: string, title: string | null) => {
    let stats = perListing[listingId];
    if (!stats) {
      stats = {
        listingId,
        title,
        sales: 0,
        copies: 0,
        earnedSats: 0,
        pending: 0,
        lastSaleAt: null,
      };
      perListing[listingId] = stats;
    } else if (!stats.title && title) {
      stats.title = title;
    }
    return stats;
  };

  for (const request of params.requests) {
    const listing = listingById.get(request.listingId);
    const title = listing?.title ?? null;
    const unitPriceSats = listing?.priceSats ?? null;
    const quantity = requestQuantity(request);
    const stats = ensureListing(request.listingId, title);

    if (PENDING_STATUSES.has(request.status)) {
      stats.pending += 1;
      totals.pending += 1;
      continue;
    }

    if (!FULFILLED_STATUSES.has(request.status)) {
      // cancelled / refunded / unknown states never count as sales or pending work.
      continue;
    }

    const session = lookupSessionInMap(request, params.vault?.sessions);
    const notice = params.fundingNotices?.[request.requestId] ?? null;
    const amount = resolveSaleAmount({ request, notice, session, unitPriceSats });
    const isPayWhatYouWant =
      amount.amountSats != null &&
      unitPriceSats != null &&
      amount.amountSats > unitPriceSats * quantity;
    const occurredAt = session?.claimedAt ?? request.updatedAt ?? request.createdAt ?? null;

    const record: SellerSaleRecord = {
      request,
      listingId: request.listingId,
      listingTitle: title,
      quantity,
      unitPriceSats,
      amountSats: amount.amountSats,
      amountSource: amount.source,
      amountVerified: amount.verified,
      isPayWhatYouWant,
      isDirectInvoice: request.requestKind === 'direct_invoice',
      escrowTxId: notice?.escrowTxId ?? request.escrowTxId ?? null,
      claimTxId: request.claimTxId ?? session?.claimTxId ?? null,
      payoutSats: session?.payoutSats ?? null,
      occurredAt,
    };
    fulfilled.push(record);

    stats.sales += 1;
    stats.copies += quantity;
    stats.earnedSats += amount.amountSats ?? 0;
    if (occurredAt && (!stats.lastSaleAt || occurredAt > stats.lastSaleAt)) {
      stats.lastSaleAt = occurredAt;
    }

    totals.sales += 1;
    totals.copies += quantity;
    totals.earnedSats += amount.amountSats ?? 0;
  }

  fulfilled.sort((a, b) => {
    const aTime = a.occurredAt ? Date.parse(a.occurredAt) : 0;
    const bTime = b.occurredAt ? Date.parse(b.occurredAt) : 0;
    return bTime - aTime;
  });

  return { totals, perListing, fulfilled };
}

/** Format a satoshi/sompi amount in whole chain units using the dashboard's 6-decimal style. */
export function formatSatsAmount(sats: number, ticker: string): string {
  const safe = Number.isFinite(sats) ? Math.max(0, sats) : 0;
  return `${(safe / 1e8).toFixed(6)} ${ticker}`;
}

/** Compact relative timestamp for order rows ("just now", "3m ago", "2d ago"). */
export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diff = Math.max(0, nowMs - ms);
  if (diff < 60_000) return 'just now';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}
