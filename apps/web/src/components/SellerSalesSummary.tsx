import React from 'react';
import { Clock, Coins, ReceiptText } from 'lucide-react';
import { formatSatsAmount, type SellerSalesAggregate } from '../lib/sellerSales';

interface SellerSalesSummaryProps {
  aggregate: SellerSalesAggregate;
  ticker: string;
  /**
   * True while the first storefront fetch has not completed. KPIs then show a placeholder
   * instead of zeros, so a slow or unreachable storefront can never read as "no sales".
   */
  loading?: boolean;
}

interface KpiCardProps {
  label: string;
  value: string;
  icon: React.ReactNode;
  valueClassName?: string;
}

const KpiCard: React.FC<KpiCardProps> = ({ label, value, icon, valueClassName }) => (
  <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4 sm:p-5 space-y-1.5">
    <div className="flex items-center gap-1.5 text-sm font-mono-code text-[var(--hw-ink)]">
      {icon}
      <span>{label}</span>
    </div>
    <div
      className={`font-mono-code text-xl sm:text-2xl font-bold break-words ${
        valueClassName ?? 'text-[var(--hw-ink)]'
      }`}
    >
      {value}
    </div>
  </div>
);

/** Seller sales KPI strip: copies sold, earned, and pending. */
export const SellerSalesSummary: React.FC<SellerSalesSummaryProps> = ({
  aggregate,
  ticker,
  loading = false,
}) => {
  const { totals } = aggregate;
  const placeholder = '—';
  const placeholderClass = 'text-[var(--hw-ink-muted)]';

  return (
    <section aria-label="Sales overview">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <KpiCard
          label="Sales"
          value={loading ? placeholder : String(totals.copies)}
          icon={<ReceiptText className="h-4 w-4 text-[var(--hw-verified)]" />}
          valueClassName={loading ? placeholderClass : undefined}
        />
        <KpiCard
          label="Earned"
          value={loading ? placeholder : formatSatsAmount(totals.earnedSats, ticker)}
          icon={<Coins className="h-4 w-4 text-[var(--hw-verified)]" />}
          valueClassName={loading ? placeholderClass : 'text-[var(--hw-ink)]'}
        />
        <KpiCard
          label="Pending Orders"
          value={loading ? placeholder : String(totals.pending)}
          icon={<Clock className="h-4 w-4 text-[var(--hw-warning)]" />}
          valueClassName={
            loading
              ? placeholderClass
              : totals.pending > 0
                ? 'text-[var(--hw-warning)]'
                : 'text-[var(--hw-ink-muted)]'
          }
        />
      </div>
    </section>
  );
};
