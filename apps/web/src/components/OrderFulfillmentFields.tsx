import React from 'react';
import { Check, Clock, Settings, Zap } from 'lucide-react';
import { hoursToRefundBlocks, type HashwickChain } from '../lib/chainConfig';
import {
  KASPA_REFUND_TIMEOUT_OPTIONS,
  MANUAL_WAIT_OPTIONS,
  REFUND_TIMEOUT_OPTIONS,
  formatRefundWindow,
  parseTypicalWaitHours,
} from '../lib/format';

interface OrderFulfillmentFieldsProps {
  autoSpeed: 'instant' | 'next-block';
  manualTypicalWait: string;
  maxRefundHours: string;
  chain?: HashwickChain;
  /** Resolved creator-profile reply/refund values; when present, replaces the two dropdowns. */
  profileSummary?: {
    expectedReplyLabel: string;
    refundLabel: string;
  } | null;
  onAutoSpeedChange: (value: 'instant' | 'next-block') => void;
  onManualTypicalWaitChange: (value: string) => void;
  onMaxRefundHoursChange: (value: string) => void;
}

const CONFIRMATION_OPTIONS = [
  {
    id: 'instant' as const,
    icon: Zap,
    title: '0-conf',
    tag: 'Seconds',
    desc: 'Release the key immediately after a DSProof check while online. Best for everyday amounts.',
  },
  {
    id: 'next-block' as const,
    icon: Clock,
    title: '1-conf',
    tag: '~10 min avg',
    desc: 'Wait for 1 block confirmation before releasing. Recommended for large amounts.',
  },
];

export const OrderFulfillmentFields: React.FC<OrderFulfillmentFieldsProps> = ({
  autoSpeed,
  manualTypicalWait,
  maxRefundHours,
  chain = 'bch',
  profileSummary = null,
  onAutoSpeedChange,
  onManualTypicalWaitChange,
  onMaxRefundHoursChange,
}) => {
  const isKaspa = chain === 'kaspa';
  const manualBlocks = hoursToRefundBlocks(Number(maxRefundHours || '48'), chain);
  const refundOptions = isKaspa ? KASPA_REFUND_TIMEOUT_OPTIONS : REFUND_TIMEOUT_OPTIONS;
  const replyHours = parseTypicalWaitHours(manualTypicalWait);

  return (
    <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-5">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Order Fulfillment</h2>
        <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
          {isKaspa
            ? 'Orders confirm on Kaspa in seconds and complete automatically while your dashboard or seller server is online, falling back to manual approval when offline.'
            : 'Orders complete automatically while your dashboard or seller server is online, and fall back to manual approval when offline.'}
        </p>
      </div>

      {!isKaspa && (
        <div className="space-y-2.5">
          <div className="text-sm font-medium text-[var(--hw-ink-muted)]">Payment confirmation</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {CONFIRMATION_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = autoSpeed === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onAutoSpeedChange(opt.id)}
                  className={`text-left rounded-xl border p-4 transition-colors cursor-pointer space-y-1.5 ${
                    active
                      ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]'
                      : 'border-[var(--hw-border)] bg-[var(--hw-bg)] hover:border-[var(--hw-border-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                      <Icon className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                      <span>{opt.title}</span>
                      <span className="font-mono-code text-sm font-normal text-[var(--hw-ink-faint)]">
                        · {opt.tag}
                      </span>
                    </div>
                    <span
                      className={`flex h-5 w-5 items-center justify-center rounded-full border shrink-0 ${
                        active
                          ? 'border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                          : 'border-[var(--hw-border-strong)]'
                      }`}
                    >
                      {active && <Check className="h-3 w-3 stroke-[3]" />}
                    </span>
                  </div>
                  <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">{opt.desc}</p>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-2.5 pt-2 border-t border-[var(--hw-border)]">
        {profileSummary ? (
          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-3 space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
              <Settings className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
              Manual reply: {profileSummary.expectedReplyLabel} · Refund timeout:{' '}
              {profileSummary.refundLabel}
            </div>
            <p className="text-sm text-[var(--hw-ink-faint)]">Managed in Seller Profile.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                Expected reply time <span className="font-normal text-[var(--hw-ink-faint)]">(required)</span>
              </label>
              <select
                required
                value={manualTypicalWait}
                onChange={(event) => onManualTypicalWaitChange(event.target.value)}
                className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
              >
                <option value="">Select your usual reply time</option>
                {manualTypicalWait && !MANUAL_WAIT_OPTIONS.some((opt) => opt.value === manualTypicalWait) && (
                  <option value={manualTypicalWait}>Usually {manualTypicalWait}</option>
                )}
                {MANUAL_WAIT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                Refund timeout
              </label>
              <select
                value={maxRefundHours}
                onChange={(event) => onMaxRefundHoursChange(event.target.value)}
                className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
              >
                {!refundOptions.some((opt) => opt.hours === maxRefundHours) && (
                  <option value={maxRefundHours}>
                    {isKaspa
                      ? formatRefundWindow(manualBlocks, chain)
                      : `${formatRefundWindow(manualBlocks, chain)} (${manualBlocks} blocks)`}
                  </option>
                )}
                {refundOptions.map((opt) => {
                  const hours = Number(opt.hours);
                  const tooShort = replyHours != null && hours < replyHours;
                  return (
                    <option key={opt.hours} value={opt.hours} disabled={tooShort}>
                      {opt.label}
                      {tooShort ? ' (shorter than reply time)' : ''}
                    </option>
                  );
                })}
              </select>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
