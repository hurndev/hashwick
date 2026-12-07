import { describe, expect, it } from 'vitest';
import {
  canTransitionCheckout,
  checkoutStepIndex,
  isEscrowCheckoutStage,
  isFundedCheckoutStage,
  isStepActive,
  isStepDone,
} from './checkoutMachine';

describe('canTransitionCheckout', () => {
  it('allows the normal payment path', () => {
    expect(canTransitionCheckout('browse', 'negotiating')).toBe(true);
    expect(canTransitionCheckout('negotiating', 'funding')).toBe(true);
    expect(canTransitionCheckout('funding', 'settling')).toBe(true);
    expect(canTransitionCheckout('settling', 'waiting_confirm')).toBe(true);
    expect(canTransitionCheckout('waiting_confirm', 'unlocked')).toBe(true);
  });

  it('blocks a late async result from reopening a closed checkout', () => {
    expect(canTransitionCheckout('browse', 'settling')).toBe(false);
    expect(canTransitionCheckout('browse', 'unlocked')).toBe(false);
    expect(canTransitionCheckout('offer-expired', 'unlocked')).toBe(false);
  });

  it('allows explicit retry and refund paths', () => {
    expect(canTransitionCheckout('offer-expired', 'negotiating')).toBe(true);
    expect(canTransitionCheckout('unlocked', 'negotiating')).toBe(true);
    expect(canTransitionCheckout('funding', 'refunded')).toBe(true);
    expect(canTransitionCheckout('settling', 'refunded')).toBe(true);
    expect(canTransitionCheckout('refunded', 'browse')).toBe(true);
  });
});

describe('checkout step helpers', () => {
  it('maps stages onto the three checkout steps', () => {
    expect(checkoutStepIndex('negotiating')).toBe(0);
    expect(checkoutStepIndex('funding')).toBe(1);
    expect(checkoutStepIndex('waiting_confirm')).toBe(1);
    expect(checkoutStepIndex('unlocked')).toBe(2);
  });

  it('marks completed and active steps consistently', () => {
    expect(isStepDone(0, 'funding')).toBe(true);
    expect(isStepDone(1, 'funding')).toBe(false);
    expect(isStepActive(1, 'funding')).toBe(true);
    expect(isStepActive(2, 'unlocked')).toBe(false);
  });

  it('identifies escrow and funded stages', () => {
    expect(isEscrowCheckoutStage('settling')).toBe(true);
    expect(isEscrowCheckoutStage('funding')).toBe(false);
    expect(isFundedCheckoutStage('unlocked')).toBe(true);
    expect(isFundedCheckoutStage('negotiating')).toBe(false);
  });
});
