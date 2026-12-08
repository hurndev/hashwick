import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_HIDE_MULTIPLIER,
  MAX_AUTO_HIDE_HOURS,
  DEFAULT_EXPECTED_REPLY_HOURS,
  parseTypicalWaitHours,
  resolveExpectedReplyHours,
  computeAutoHideThresholdHours,
  hoursToChainRefundTimeout,
} from './inactivity.js';
import type { CreatorProfileBody } from './types.js';

test('inactivity constants match the specification', () => {
  assert.equal(AUTO_HIDE_MULTIPLIER, 5);
  assert.equal(MAX_AUTO_HIDE_HOURS, 2160);
  assert.equal(DEFAULT_EXPECTED_REPLY_HOURS, 24);
});

test('parseTypicalWaitHours parses human labels into hours', () => {
  assert.equal(parseTypicalWaitHours('~6 hours'), 6);
  assert.equal(parseTypicalWaitHours('~1 day'), 24);
  assert.equal(parseTypicalWaitHours('~3 days'), 72);
  assert.equal(parseTypicalWaitHours('~1 week'), 168);
  assert.equal(parseTypicalWaitHours('~1 month'), 720);
  assert.equal(parseTypicalWaitHours('~2 weeks'), 336);
  assert.equal(parseTypicalWaitHours('~0.5 hour'), 0.5);
  assert.equal(parseTypicalWaitHours('2 hrs'), 2);
  assert.equal(parseTypicalWaitHours('1 wk'), 168);
  assert.equal(parseTypicalWaitHours('1 mo'), 720);
});

test('parseTypicalWaitHours falls back to 24 for unparseable or non-positive labels', () => {
  assert.equal(parseTypicalWaitHours(null), 24);
  assert.equal(parseTypicalWaitHours(undefined), 24);
  assert.equal(parseTypicalWaitHours(''), 24);
  assert.equal(parseTypicalWaitHours('no wait info'), 24);
  assert.equal(parseTypicalWaitHours('~0 hours'), 24);
  assert.equal(parseTypicalWaitHours('~-3 days'), 24);
});

test('resolveExpectedReplyHours prefers the profile field and falls back to the label', () => {
  const profile = (patch: Partial<CreatorProfileBody> = {}): CreatorProfileBody =>
    ({
      version: 1,
      creatorId: 'hwk1inactivity',
      revision: 1,
      creatorName: 'Inactive',
      verifiedDomain: null,
      nostrNpub: null,
      nostrAttestation: null,
      creatorLinks: [],
      tipAddress: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...patch,
    }) as CreatorProfileBody;

  assert.equal(resolveExpectedReplyHours(profile({ expectedReplyHours: 48 }), '~1 week'), 48);
  assert.equal(resolveExpectedReplyHours(profile({ expectedReplyHours: null }), '~3 days'), 72);
  assert.equal(resolveExpectedReplyHours(profile(), '~6 hours'), 6);
  // A fractional (invalid) profile value falls back to the label.
  assert.equal(resolveExpectedReplyHours(profile({ expectedReplyHours: 1.5 }), '~1 day'), 24);
  // A profile value of 0 or negative is invalid and falls back.
  assert.equal(resolveExpectedReplyHours(profile({ expectedReplyHours: 0 }), '~1 day'), 24);
  // No profile and a bogus label falls back to the default.
  assert.equal(resolveExpectedReplyHours(null, 'garbage'), 24);
  assert.equal(resolveExpectedReplyHours(undefined, undefined), 24);
});

test('computeAutoHideThresholdHours multiplies by 5 and caps at 90 days (2160h)', () => {
  assert.equal(computeAutoHideThresholdHours(1), 5);
  assert.equal(computeAutoHideThresholdHours(6), 30);
  assert.equal(computeAutoHideThresholdHours(24), 120);
  assert.equal(computeAutoHideThresholdHours(432), 2160); // 432h * 5 = 2160h exactly
  assert.equal(computeAutoHideThresholdHours(720), 2160); // 1 month (720h) caps at 90 days
  assert.equal(computeAutoHideThresholdHours(5000), 2160); // absurd value still capped
  assert.equal(computeAutoHideThresholdHours(0), 1); // floored at 1 hour
});

test('hoursToChainRefundTimeout converts hours to chain-native units', () => {
  assert.equal(hoursToChainRefundTimeout(24, 'bch'), 144); // 24h * 6 blocks/h
  assert.equal(hoursToChainRefundTimeout(1, 'bch'), 6);
  assert.equal(hoursToChainRefundTimeout(24, 'kaspa'), 864_000); // 24h * 36,000 DAA/h
  assert.equal(hoursToChainRefundTimeout(1, 'kaspa'), 36_000);
});
