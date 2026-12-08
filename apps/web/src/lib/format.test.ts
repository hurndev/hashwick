import { describe, expect, it } from 'vitest';
import {
  EXPECTED_REPLY_HOUR_OPTIONS,
  cleanCardFormatSummary,
  estimateUsdFromBch,
  formatBlocksRemaining,
  formatExpectedReplyHours,
  formatFileSize,
  formatInactivityDuration,
  formatRefundWindow,
  formatWaitBadge,
  parseTypicalWaitHours,
} from './format';

describe('formatRefundWindow', () => {
  it('uses the Instant wording for the fixed 2-block term', () => {
    expect(formatRefundWindow(2)).toBe('2 blocks (~20 min)');
  });

  it('renders sub-day hourly terms in hours', () => {
    expect(formatRefundWindow(36)).toBe('6 hours');
    expect(formatRefundWindow(72)).toBe('12 hours');
  });

  it('renders day, week, and month terms cleanly', () => {
    expect(formatRefundWindow(144)).toBe('1 day');
    expect(formatRefundWindow(288)).toBe('2 days');
    expect(formatRefundWindow(432)).toBe('3 days');
    expect(formatRefundWindow(1008)).toBe('1 week');
    expect(formatRefundWindow(2016)).toBe('2 weeks');
    expect(formatRefundWindow(4320)).toBe('1 month');
  });

  it('falls back to blocks for non-hourly terms', () => {
    expect(formatRefundWindow(7)).toBe('7 blocks');
    expect(formatRefundWindow(1)).toBe('1 block');
  });
});

describe('formatWaitBadge', () => {
  it('compacts hours, days, weeks, and months cleanly', () => {
    expect(formatWaitBadge('~6 hours')).toBe('~6h');
    expect(formatWaitBadge('~1 day')).toBe('~1d');
    expect(formatWaitBadge('~3 days')).toBe('~3d');
    expect(formatWaitBadge('~1 week')).toBe('~1w');
    expect(formatWaitBadge('~1 month')).toBe('~1mo');
  });
});

describe('formatBlocksRemaining', () => {
  it('never displays a negative countdown', () => {
    expect(formatBlocksRemaining(-3)).toBe('0 blocks');
  });
});

describe('formatFileSize', () => {
  it('formats bytes, kilobytes, and megabytes', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatFileSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});

describe('estimateUsdFromBch', () => {
  it('returns a display-only fixed estimate', () => {
    expect(estimateUsdFromBch(0.022)).toBe(8.8);
  });
});

describe('cleanCardFormatSummary', () => {
  it('strips legacy verifiable slice counts while preserving file/format summaries', () => {
    expect(cleanCardFormatSummary('1 file · 12 verifiable slices')).toBe('1 file');
    expect(cleanCardFormatSummary('PDF · 20 verifiable slices')).toBe('PDF');
    expect(cleanCardFormatSummary('3 files · 1 verifiable slice')).toBe('3 files');
    expect(cleanCardFormatSummary('FLAC')).toBe('FLAC');
  });
});

describe('expected reply hours', () => {
  it('exposes the shared creator-profile presets', () => {
    expect(EXPECTED_REPLY_HOUR_OPTIONS.map((option) => option.hours)).toEqual([
      6, 24, 72, 168, 720,
    ]);
  });

  it('formats known and arbitrary whole-hour values', () => {
    expect(formatExpectedReplyHours(6)).toBe('~6 hours');
    expect(formatExpectedReplyHours(24)).toBe('~1 day');
    expect(formatExpectedReplyHours(72)).toBe('~3 days');
    expect(formatExpectedReplyHours(168)).toBe('~1 week');
    expect(formatExpectedReplyHours(720)).toBe('~1 month');
    expect(formatExpectedReplyHours(48)).toBe('~2 days');
    expect(formatExpectedReplyHours(12)).toBe('~12 hours');
    expect(formatExpectedReplyHours(1)).toBe('~1 hour');
  });

  it('parses typical-wait labels back into hours', () => {
    expect(parseTypicalWaitHours('~6 hours')).toBe(6);
    expect(parseTypicalWaitHours('~1 day')).toBe(24);
    expect(parseTypicalWaitHours('~3 days')).toBe(72);
    expect(parseTypicalWaitHours('~1 week')).toBe(168);
    expect(parseTypicalWaitHours('~1 month')).toBe(720);
    expect(parseTypicalWaitHours('Usually ~1 month')).toBe(720);
    expect(parseTypicalWaitHours('')).toBeNull();
    expect(parseTypicalWaitHours(null)).toBeNull();
    expect(parseTypicalWaitHours('Free download')).toBeNull();
  });
});

describe('formatInactivityDuration', () => {
  it('caps at three months and uses the largest clean unit', () => {
    expect(formatInactivityDuration(2160)).toBe('3 months');
    expect(formatInactivityDuration(4320)).toBe('3 months');
    expect(formatInactivityDuration(1440)).toBe('2 months');
    expect(formatInactivityDuration(720)).toBe('1 month');
    expect(formatInactivityDuration(120)).toBe('5 days');
    expect(formatInactivityDuration(24)).toBe('1 day');
    expect(formatInactivityDuration(30)).toBe('30 hours');
    expect(formatInactivityDuration(1)).toBe('1 hour');
  });
});
