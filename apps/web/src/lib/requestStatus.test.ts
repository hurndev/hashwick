import { describe, expect, it } from 'vitest';
import {
  isEscrowLockedSwap,
  isNonCancelledRequest,
  isOpenBuyerSwap,
  isRequestAwaitingClaim,
  isRequestAwaitingOffer,
  isRequestAwaitingPayment,
  isRequestClaimed,
  isSellerPendingRequest,
} from './requestStatus';
import type { LivePurchaseRequest, LivePurchaseRequestStatus } from './liveApi';
import type { BuyerSwapStatus, StoredBuyerSwap } from './buyerVault';

function request(status: LivePurchaseRequestStatus): LivePurchaseRequest {
  return { status } as LivePurchaseRequest;
}

function swap(status: BuyerSwapStatus): StoredBuyerSwap {
  return { status } as StoredBuyerSwap;
}

describe('request status helpers', () => {
  it('separates seller chores from finished requests', () => {
    expect(isSellerPendingRequest(request('requested'))).toBe(true);
    expect(isSellerPendingRequest(request('offered'))).toBe(true);
    expect(isSellerPendingRequest(request('claimed'))).toBe(false);
    expect(isSellerPendingRequest(request('cancelled'))).toBe(false);
  });

  it('maps request phases explicitly', () => {
    expect(isRequestAwaitingOffer(request('requested'))).toBe(true);
    expect(isRequestAwaitingPayment(request('offered'))).toBe(true);
    expect(isRequestAwaitingClaim(request('funded'))).toBe(true);
    expect(isRequestAwaitingClaim(request('waiting_confirm'))).toBe(true);
    expect(isRequestClaimed(request('claimed'))).toBe(true);
    expect(isNonCancelledRequest(request('cancelled'))).toBe(false);
  });

  it('classifies buyer vault states', () => {
    expect(isOpenBuyerSwap(swap('requested'))).toBe(true);
    expect(isOpenBuyerSwap(swap('unlocked'))).toBe(false);
    expect(isEscrowLockedSwap(swap('settling'))).toBe(true);
    expect(isEscrowLockedSwap(swap('refunded'))).toBe(false);
  });
});
