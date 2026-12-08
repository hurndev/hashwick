import type { CreatorProfileBody, HashwickChain } from './types.js';

/**
 * Paid listings auto-hide after `expectedReplyHours * AUTO_HIDE_MULTIPLIER` hours of
 * seller inactivity (capped at `MAX_AUTO_HIDE_HOURS` = 90 days / 3 months).
 */
export const AUTO_HIDE_MULTIPLIER = 5;
export const MAX_AUTO_HIDE_HOURS = 2160;
export const DEFAULT_EXPECTED_REPLY_HOURS = 24;

const KSEC_BLOCK_RATE = 6; // 1 BCH block ≈ 10 minutes → 6 blocks/hour
const KASPA_DAA_PER_HOUR = 36_000; // 10 DAA scores/sec → 36_000 DAA scores/hour

/**
 * Matches human wait labels like `"~6 hours"`, `"~1 day"`, `"~3 days"`, `"~1 week"`,
 * `"~1 month"`. The lookbehind rejects negative values such as `"~-3 days"` while still
 * allowing decimals (`"0.5 hour"`) and labels prefixed with `~`.
 */
const TYPICAL_WAIT_PATTERN =
  /(?<![\d.-])(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?)\b/i;

/**
 * Parse a human-readable typical wait label into whole (or fractional) hours.
 *
 * Returns `DEFAULT_EXPECTED_REPLY_HOURS` (24) when the label is unparseable or <= 0.
 */
export function parseTypicalWaitHours(label: string | null | undefined): number {
  if (typeof label !== 'string') return DEFAULT_EXPECTED_REPLY_HOURS;
  const match = TYPICAL_WAIT_PATTERN.exec(label);
  if (!match) return DEFAULT_EXPECTED_REPLY_HOURS;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_EXPECTED_REPLY_HOURS;
  const unit = match[2].toLowerCase()[0];
  let hours: number;
  if (unit === 'm') hours = value * 720;
  else if (unit === 'w') hours = value * 168;
  else if (unit === 'd') hours = value * 24;
  else hours = value; // 'h'
  return hours > 0 ? hours : DEFAULT_EXPECTED_REPLY_HOURS;
}

/**
 * Resolve a creator's expected reply time in hours, preferring the explicit
 * `profile.expectedReplyHours` field and falling back to parsing the listing's
 * `typicalWaitLabel` (and finally the `DEFAULT_EXPECTED_REPLY_HOURS` default).
 */
export function resolveExpectedReplyHours(
  profile: CreatorProfileBody | null | undefined,
  typicalWaitLabel?: string | null,
): number {
  const expected = profile?.expectedReplyHours;
  if (typeof expected === 'number' && Number.isInteger(expected) && expected >= 1) {
    return expected;
  }
  return parseTypicalWaitHours(typicalWaitLabel);
}

/**
 * Number of hours of inactivity after which a paid listing is auto-hidden:
 * `expectedReplyHours * AUTO_HIDE_MULTIPLIER`, floored at 1 hour and capped at
 * `MAX_AUTO_HIDE_HOURS` (90 days / 3 months).
 */
export function computeAutoHideThresholdHours(expectedReplyHours: number): number {
  return Math.max(1, Math.min(Math.round(expectedReplyHours * AUTO_HIDE_MULTIPLIER), MAX_AUTO_HIDE_HOURS));
}

/**
 * Convert a whole-hours refund timeout into chain-native units:
 * - Kaspa: DAA scores (10/sec → 36,000/hour)
 * - BCH: blocks (≈6/hour)
 */
export function hoursToChainRefundTimeout(hours: number, chain: HashwickChain): number {
  return chain === 'kaspa'
    ? Math.round(hours * KASPA_DAA_PER_HOUR)
    : Math.round(hours * KSEC_BLOCK_RATE);
}
