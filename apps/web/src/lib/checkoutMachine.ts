/**
 * Checkout is a small explicit state machine. Every transition lives here so a stale async
 * callback cannot move checkout backwards or into a state that was never paid for.
 */
export type CheckoutStage =
  | 'browse'
  | 'negotiating'
  | 'offer-expired'
  | 'requested'
  | 'funding'
  | 'waiting_confirm'
  | 'settling'
  | 'unlocked'
  | 'refunded';

const TRANSITIONS: Record<CheckoutStage, ReadonlySet<CheckoutStage>> = {
  browse: new Set(['negotiating']),
  negotiating: new Set(['requested', 'funding', 'offer-expired', 'browse']),
  'offer-expired': new Set(['negotiating', 'browse']),
  requested: new Set(['funding', 'offer-expired', 'browse']),
  funding: new Set(['settling', 'waiting_confirm', 'offer-expired', 'refunded', 'browse']),
  settling: new Set(['waiting_confirm', 'unlocked', 'refunded', 'browse']),
  waiting_confirm: new Set(['settling', 'unlocked', 'refunded', 'browse']),
  unlocked: new Set(['negotiating', 'refunded', 'browse']),
  refunded: new Set(['negotiating', 'browse']),
};

export const CHECKOUT_STEPS = [
  { id: 'verify', label: '1. Verify Proof' },
  { id: 'fund', label: '2. Lock Escrow' },
  { id: 'unlock', label: '3. Unlock File' },
] as const;

export function canTransitionCheckout(from: CheckoutStage, to: CheckoutStage): boolean {
  return from === to || TRANSITIONS[from].has(to);
}

export function isEscrowCheckoutStage(stage: CheckoutStage): boolean {
  return stage === 'settling' || stage === 'waiting_confirm';
}

export function isFundedCheckoutStage(stage: CheckoutStage): boolean {
  return (
    stage === 'settling' ||
    stage === 'waiting_confirm' ||
    stage === 'unlocked' ||
    stage === 'refunded'
  );
}

export function checkoutStepIndex(stage: CheckoutStage): number {
  switch (stage) {
    case 'browse':
      return -1;
    case 'negotiating':
    case 'offer-expired':
    case 'requested':
      return 0;
    case 'funding':
    case 'settling':
    case 'waiting_confirm':
      return 1;
    case 'unlocked':
    case 'refunded':
      return 2;
  }
}

export function isStepDone(stepIndex: number, stage: CheckoutStage): boolean {
  const current = checkoutStepIndex(stage);
  if (stage === 'refunded') return stepIndex < 2;
  return current > stepIndex;
}

export function isStepActive(stepIndex: number, stage: CheckoutStage): boolean {
  return checkoutStepIndex(stage) === stepIndex && stage !== 'unlocked' && stage !== 'refunded';
}
