import type { HashwickChain } from './chainConfig';

/** Shared fulfillment preset options used by Publish and Seller Dashboard revision editing. */
export const MANUAL_WAIT_OPTIONS = [
  { value: '~6 hours', label: 'Usually ~6 hours' },
  { value: '~1 day', label: 'Usually ~1 day' },
  { value: '~3 days', label: 'Usually ~3 days' },
  { value: '~1 week', label: 'Usually ~1 week' },
  { value: '~1 month', label: 'Usually ~1 month' },
] as const;

export const REFUND_TIMEOUT_OPTIONS = [
  { hours: '24', blocks: 144, label: '1 day (144 blocks)' },
  { hours: '48', blocks: 288, label: '2 days (288 blocks)' },
  { hours: '72', blocks: 432, label: '3 days (432 blocks)' },
  { hours: '168', blocks: 1008, label: '1 week (1,008 blocks)' },
  { hours: '336', blocks: 2016, label: '2 weeks (2,016 blocks)' },
  { hours: '720', blocks: 4320, label: '1 month (4,320 blocks)' },
] as const;

/** Creator-profile expected reply time presets (shared across Publish and Seller Dashboard). */
export const EXPECTED_REPLY_HOUR_OPTIONS = [
  { hours: 6, value: '~6 hours', label: 'Usually ~6 hours' },
  { hours: 24, value: '~1 day', label: 'Usually ~1 day' },
  { hours: 72, value: '~3 days', label: 'Usually ~3 days' },
  { hours: 168, value: '~1 week', label: 'Usually ~1 week' },
  { hours: 720, value: '~1 month', label: 'Usually ~1 month' },
] as const;

/** Format a creator's expected reply time from a whole-hour value. */
export function formatExpectedReplyHours(hours: number): string {
  const safe = Math.max(1, Math.round(hours));
  switch (safe) {
    case 6:
      return '~6 hours';
    case 24:
      return '~1 day';
    case 72:
      return '~3 days';
    case 168:
      return '~1 week';
    case 720:
      return '~1 month';
    default:
      break;
  }
  if (safe % 24 === 0) {
    const days = safe / 24;
    return `~${days} day${days === 1 ? '' : 's'}`;
  }
  return `~${safe} hour${safe === 1 ? '' : 's'}`;
}

/** Parse a typical-wait label ("~3 days", "1 week", "Usually ~1 month") into whole hours. */
export function parseTypicalWaitHours(label: string | null | undefined): number | null {
  if (!label) return null;
  const match = label
    .trim()
    .toLowerCase()
    .match(/(\d+(?:\.\d+)?)\s*(hours?|days?|weeks?|months?)\b/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2];
  const hoursPer = unit.startsWith('month')
    ? 720
    : unit.startsWith('week')
      ? 168
      : unit.startsWith('day')
        ? 24
        : 1;
  return Math.round(value * hoursPer);
}

/** Humanize an inactivity threshold (hours) into a concise month/day/hour duration. */
export function formatInactivityDuration(hours: number): string {
  // The auto-hide threshold never exceeds 3 months (2,160 hours), so clamp for a clean label.
  const safe = Math.min(2160, Math.max(0, Math.round(hours)));
  if (safe >= 720 && safe % 720 === 0) {
    const months = Math.round(safe / 720);
    return `${months} month${months === 1 ? '' : 's'}`;
  }
  if (safe % 24 === 0) {
    const days = safe / 24;
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  return `${safe} hour${safe === 1 ? '' : 's'}`;
}

/** Kaspa refund timeout presets expressed in DAA scores (~10 BPS). */
export const KASPA_REFUND_TIMEOUT_OPTIONS = [
  { hours: '24', blocks: 864_000, label: '1 day' },
  { hours: '48', blocks: 1_728_000, label: '2 days' },
  { hours: '72', blocks: 2_592_000, label: '3 days' },
  { hours: '168', blocks: 6_048_000, label: '1 week' },
  { hours: '336', blocks: 12_096_000, label: '2 weeks' },
  { hours: '720', blocks: 25_920_000, label: '1 month' },
] as const;

function formatKaspaRefundWindow(blocks: number): string {
  const safeBlocks = Math.max(1, Math.round(blocks));
  if (safeBlocks % 864_000 === 0) {
    const days = safeBlocks / 864_000;
    if (days === 30) return '1 month';
    if (days % 7 === 0) {
      const weeks = days / 7;
      return `${weeks} week${weeks === 1 ? '' : 's'}`;
    }
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  if (safeBlocks % 36_000 === 0) {
    const hours = safeBlocks / 36_000;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `~${Math.max(1, Math.round(safeBlocks / 600))} min`;
}

/** Shared display formatting so refund wording cannot drift between checkout, purchases, and catalog. */
export function formatRefundWindow(blocks: number, chain: HashwickChain = 'bch'): string {
  if (chain === 'kaspa') return formatKaspaRefundWindow(blocks);
  const safeBlocks = Math.max(1, Math.round(blocks));
  if (safeBlocks === 2) return '2 blocks (~20 min)';
  if (safeBlocks % 144 === 0) {
    const days = safeBlocks / 144;
    if (days === 30) return '1 month';
    if (days % 7 === 0) {
      const weeks = days / 7;
      return `${weeks} week${weeks === 1 ? '' : 's'}`;
    }
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  if (safeBlocks % 6 === 0) {
    const hours = safeBlocks / 6;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `${safeBlocks} block${safeBlocks === 1 ? '' : 's'}`;
}

/** Compact badge phrasing for manual reply time on catalog cards (e.g. "~3 days" -> "~3d"). */
export function formatWaitBadge(typicalWaitLabel: string): string {
  return typicalWaitLabel
    .replace(/\s+months?/i, 'mo')
    .replace(/\s+weeks?/i, 'w')
    .replace(/\s+days?/i, 'd')
    .replace(/\s+hours?/i, 'h');
}

export function formatBlocksRemaining(blocks: number, chain: HashwickChain = 'bch'): string {
  const safeBlocks = Math.max(0, Math.round(blocks));
  if (chain === 'kaspa') {
    if (safeBlocks === 0) return '0s';
    if (safeBlocks < 600) return `~${Math.ceil(safeBlocks / 10)}s`;
    return `~${Math.ceil(safeBlocks / 600)} min`;
  }
  return `${safeBlocks} block${safeBlocks === 1 ? '' : 's'}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Strip legacy "· N verifiable slices" suffix from listing format summaries on cards. */
export function cleanCardFormatSummary(summary: string): string {
  return summary.replace(/\s*·\s*\d+\s+verifiable\s+slices?\b/i, '').trim();
}

/**
 * Compute a display-only USD estimate strictly from a live spot rate.
 * Returns `0` (so the UI hides the USD estimate) whenever no live rate is available — never
 * falls back to a hardcoded coin price for BCH, Kaspa, or any future chain.
 */
export function computeLiveUsdEstimate(priceCoins: number, usdPerCoin?: number): number {
  if (
    !Number.isFinite(priceCoins) ||
    priceCoins <= 0 ||
    typeof usdPerCoin !== 'number' ||
    !Number.isFinite(usdPerCoin) ||
    usdPerCoin <= 0
  ) {
    return 0;
  }
  return Number((priceCoins * usdPerCoin).toFixed(2));
}

// Legacy helper retained for unit test compatibility; live storefront UI uses `computeLiveUsdEstimate`.
const USD_PER_BCH = 400;

export function estimateUsdFromBch(priceBch: number): number {
  return Number((priceBch * USD_PER_BCH).toFixed(2));
}
