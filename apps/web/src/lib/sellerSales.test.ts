import { describe, expect, it } from 'vitest';
import type { LivePurchaseRequest, LivePurchaseRequestStatus } from './liveApi';
import type { SellerOfferSession, SellerVault } from './sellerVault';
import {
  aggregateSellerSales,
  findSellerSession,
  formatRelativeTime,
  formatSatsAmount,
  resolveSaleAmount,
  type SellerFundingNotice,
} from './sellerSales';

function request(
  requestId: string,
  listingId: string,
  status: LivePurchaseRequestStatus,
  overrides: Partial<LivePurchaseRequest> = {},
): LivePurchaseRequest {
  return {
    requestId,
    listingId,
    creatorId: 'creator-1',
    buyerKemPubkeyHex: 'aa'.repeat(32),
    purchaseMode: 'instant',
    quantity: 1,
    offerSats: null,
    requestKind: 'escrow',
    offerDeadlineAt: null,
    status,
    offerId: null,
    sealedOfferEnvelope: null,
    sealedFundingEnvelope: null,
    sealedClaimEnvelope: null,
    escrowAddress: null,
    escrowTxId: null,
    escrowVout: null,
    buyerPubkeyHex: null,
    hashLockHex: null,
    amountSats: null,
    refundTimeoutBlocks: null,
    claimTxId: null,
    claimTxHex: null,
    statusNote: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function session(overrides: Partial<SellerOfferSession> = {}): SellerOfferSession {
  return {
    requestId: 'r1',
    offerId: 'offer-1',
    listingId: 'l1',
    buyerKemPubkeyHex: 'aa'.repeat(32),
    preimageTHex: 'bb'.repeat(32),
    hashLockHex: 'cc'.repeat(32),
    wrappedKeyHex: 'dd'.repeat(32),
    priceSats: 10000,
    refundTimeoutBlocks: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function vault(overrides: Partial<SellerVault> = {}): SellerVault {
  return {
    version: 1,
    creatorName: 'Seller',
    verifiedDomain: '',
    payoutAddress: '',
    identity: {
      creator_id: 'creator-1',
      creator_id_hash_hex: 'aa'.repeat(32),
      creator_id_prefix_hex: 'bb'.repeat(8),
      public_key_hex: 'cc'.repeat(32),
      secret_key_hex: 'dd'.repeat(32),
    },
    escrowClaimKey: { privateKeyHex: 'ee'.repeat(32), publicKeyHex: 'ff'.repeat(32) },
    catalog: {},
    sessions: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const listings = [
  { listingId: 'l1', title: 'First Album', priceSats: 5000 },
  { listingId: 'l2', title: 'Second Book', priceSats: 2000 },
];

describe('aggregateSellerSales', () => {
  it('aggregates multi-copy, pay-what-you-want, blind funding, and fallback amounts', () => {
    const notices: Record<string, SellerFundingNotice> = {
      r1: {
        requestId: 'r1',
        amountSats: 15000,
        escrowTxId: 'escrow-blind-1',
        escrowAddress: 'bchtest:qblind',
      },
    };
    const aggregate = aggregateSellerSales({
      listings,
      fundingNotices: notices,
      requests: [
        // Blind 2× order with extra support (15,000 paid vs 10,000 asking).
        request('r1', 'l1', 'claimed', {
          quantity: 2,
          sealedFundingEnvelope: {
            kem_ciphertext_hex: 'aa',
            nonce_hex: 'bb',
            ciphertext_hex: 'cc',
          },
        }),
        // Plaintext amount from a public order.
        request('r2', 'l2', 'claimed', { amountSats: 2000, escrowTxId: 'escrow-public' }),
        // Buyer offer below asking is still the agreed amount.
        request('r3', 'l2', 'claimed', { quantity: 3, offerSats: 5000 }),
        // No reported amount: estimate from listing unit price × quantity.
        request('r4', 'l2', 'claimed', { quantity: 1 }),
        request('r5', 'l1', 'funded'),
        request('r6', 'l2', 'requested'),
        // Never counted as sales or pending work.
        request('r7', 'l1', 'cancelled', { amountSats: 99999 }),
        request('r8', 'l2', 'refunded', { amountSats: 99999 }),
      ],
    });

    expect(aggregate.totals).toEqual({
      sales: 4,
      copies: 7,
      earnedSats: 24000,
      pending: 2,
    });

    expect(aggregate.perListing.l1).toMatchObject({
      title: 'First Album',
      sales: 1,
      copies: 2,
      earnedSats: 15000,
      pending: 1,
    });
    expect(aggregate.perListing.l2).toMatchObject({
      title: 'Second Book',
      sales: 3,
      copies: 5,
      earnedSats: 9000,
      pending: 1,
    });

    const blind = aggregate.fulfilled.find((sale) => sale.request.requestId === 'r1');
    expect(blind).toMatchObject({
      listingTitle: 'First Album',
      quantity: 2,
      amountSats: 15000,
      amountSource: 'funding',
      amountVerified: true,
      isPayWhatYouWant: true,
      escrowTxId: 'escrow-blind-1',
    });

    const estimated = aggregate.fulfilled.find((sale) => sale.request.requestId === 'r4');
    expect(estimated).toMatchObject({ amountSats: 2000, amountSource: 'estimated' });
    expect(estimated?.amountVerified).toBe(false);
  });

  it('ignores unpaid requests and does not count them as fulfilled', () => {
    const aggregate = aggregateSellerSales({
      listings,
      requests: [
        request('r1', 'l1', 'requested'),
        request('r2', 'l1', 'offered'),
        request('r3', 'l1', 'funded'),
        request('r4', 'l1', 'waiting_confirm'),
      ],
    });

    expect(aggregate.fulfilled).toHaveLength(0);
    expect(aggregate.totals).toEqual({ sales: 0, copies: 0, earnedSats: 0, pending: 4 });
    expect(aggregate.perListing.l1.pending).toBe(4);
  });

  it('uses locally recorded claim payout and txid for blind fulfilled orders', () => {
    const local = session({
      requestId: 'r1',
      offerId: 'offer-blind',
      payoutSats: 12345,
      claimTxId: 'claim-local-tx',
      claimedAt: '2026-02-01T12:00:00.000Z',
    });
    const aggregate = aggregateSellerSales({
      listings,
      vault: vault({ sessions: { r1: local } }),
      requests: [request('r1', 'l1', 'claimed', { offerId: 'offer-blind' })],
    });

    expect(aggregate.fulfilled[0]).toMatchObject({
      amountSats: 12345,
      amountSource: 'session',
      amountVerified: true,
      claimTxId: 'claim-local-tx',
      payoutSats: 12345,
      occurredAt: '2026-02-01T12:00:00.000Z',
    });
  });
});

describe('resolveSaleAmount fallback order', () => {
  const base = request('r1', 'l1', 'claimed', { quantity: 2, offerSats: 7000 });

  it('prefers funding notice, then local payout, then plaintext, offer, estimate', () => {
    expect(
      resolveSaleAmount({
        request: { ...base, amountSats: 9000 },
        notice: { requestId: 'r1', amountSats: 8000 },
        session: session({ payoutSats: 8500 }),
        unitPriceSats: 5000,
      }),
    ).toEqual({ amountSats: 8000, source: 'funding', verified: true });

    expect(
      resolveSaleAmount({
        request: { ...base, amountSats: 9000 },
        session: session({ payoutSats: 8500 }),
        unitPriceSats: 5000,
      }),
    ).toEqual({ amountSats: 8500, source: 'session', verified: true });

    expect(
      resolveSaleAmount({
        request: { ...base, amountSats: 9000 },
        unitPriceSats: 5000,
      }),
    ).toEqual({ amountSats: 9000, source: 'plaintext', verified: true });

    expect(resolveSaleAmount({ request: base, unitPriceSats: 5000 })).toEqual({
      amountSats: 7000,
      source: 'offer',
      verified: false,
    });

    expect(
      resolveSaleAmount({
        request: request('r2', 'l1', 'claimed', { quantity: 2 }),
        unitPriceSats: 5000,
      }),
    ).toEqual({ amountSats: 10000, source: 'estimated', verified: false });

    expect(resolveSaleAmount({ request: request('r3', 'l1', 'claimed') })).toEqual({
      amountSats: null,
      source: null,
      verified: false,
    });
  });
});

describe('seller sales formatting and session lookup', () => {
  it('formats chain amounts and relative timestamps', () => {
    expect(formatSatsAmount(15000, 'BCH')).toBe('0.000150 BCH');
    expect(formatSatsAmount(0, 'KAS')).toBe('0.000000 KAS');
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    expect(formatRelativeTime('2026-01-01T11:59:30.000Z', now)).toBe('just now');
    expect(formatRelativeTime('2026-01-01T11:30:00.000Z', now)).toBe('30m ago');
    expect(formatRelativeTime('2026-01-01T09:00:00.000Z', now)).toBe('3h ago');
    expect(formatRelativeTime('2025-12-30T12:00:00.000Z', now)).toBe('2d ago');
  });

  it('finds sessions by request id, offer id, or hash lock', () => {
    const local = session({ requestId: 'stored-key', offerId: 'offer-9' });
    const withSession = vault({ sessions: { 'stored-key': local } });

    expect(findSellerSession(withSession, request('stored-key', 'l1', 'funded'))).toBe(local);
    expect(
      findSellerSession(withSession, request('r2', 'l1', 'funded', { offerId: 'offer-9' })),
    ).toBe(local);
    expect(
      findSellerSession(
        withSession,
        request('r3', 'l1', 'funded', { hashLockHex: local.hashLockHex }),
      ),
    ).toBe(local);
  });
});
