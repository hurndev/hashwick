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

/** Shared display formatting so refund wording cannot drift between checkout, purchases, and catalog. */
export function formatRefundWindow(blocks: number): string {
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

export function formatBlocksRemaining(blocks: number): string {
  const safeBlocks = Math.max(0, Math.round(blocks));
  return `${safeBlocks} block${safeBlocks === 1 ? '' : 's'}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Display-only estimate. The indexer never quotes fiat prices; checkout always settles in BCH.
const USD_PER_BCH = 400;

export function estimateUsdFromBch(priceBch: number): number {
  return Number((priceBch * USD_PER_BCH).toFixed(2));
}
