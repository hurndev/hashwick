import type { BuyerSwapStatus, StoredBuyerSwap } from './buyerVault';
import type { LivePurchaseRequest, LivePurchaseRequestStatus } from './liveApi';

const SELLER_PENDING_STATUSES = new Set<LivePurchaseRequestStatus>([
  'requested',
  'offered',
  'funded',
  'waiting_confirm',
]);

const SELLER_ACTIONABLE_STATUSES = new Set<LivePurchaseRequestStatus>([
  'requested',
  'offered',
  'funded',
  'waiting_confirm',
]);

const OPEN_BUYER_STATUSES = new Set<BuyerSwapStatus>([
  'requested',
  'funding',
  'waiting_confirm',
  'settling',
]);

const ESCROW_STATUSES = new Set<BuyerSwapStatus>(['waiting_confirm', 'settling']);

export function isSellerPendingRequest(request: LivePurchaseRequest): boolean {
  return SELLER_PENDING_STATUSES.has(request.status);
}

export function isSellerActionableRequest(request: LivePurchaseRequest): boolean {
  return SELLER_ACTIONABLE_STATUSES.has(request.status);
}

export function isOpenBuyerSwap(swap: StoredBuyerSwap): boolean {
  return OPEN_BUYER_STATUSES.has(swap.status);
}

export function isEscrowLockedSwap(swap: StoredBuyerSwap): boolean {
  return ESCROW_STATUSES.has(swap.status);
}

export function isRequestOffered(status: LivePurchaseRequestStatus | undefined): boolean {
  return status === 'offered';
}

export function isNonCancelledRequest(request: LivePurchaseRequest): boolean {
  return request.status !== 'cancelled';
}

export function isRequestAwaitingOffer(request: LivePurchaseRequest): boolean {
  return request.status === 'requested';
}

export function isRequestAwaitingPayment(request: LivePurchaseRequest): boolean {
  return request.status === 'offered';
}

export function isRequestAwaitingClaim(request: LivePurchaseRequest): boolean {
  return request.status === 'funded' || request.status === 'waiting_confirm';
}

export function isRequestClaimed(request: LivePurchaseRequest): boolean {
  return request.status === 'claimed';
}
