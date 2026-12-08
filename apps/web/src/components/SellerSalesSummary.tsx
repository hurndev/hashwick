import React from 'react';
import { Clock, Coins, Layers, ReceiptText } from 'lucide-react';
import { formatSatsAmount, type SellerSalesAggregate } from '../lib/sellerSales';

interface SellerSalesSummaryProps {
  aggregate: SellerSalesAggregate;
  ticker: string;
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

/** Seller sales KPI strip: fulfilled orders, copies sold, earned, and pending. */
export const SellerSalesSummary: React.FC<SellerSalesSummaryProps> = ({ aggregate, ticker }) => {
  const { totals } = aggregate;

  return (
    <section aria-label="Sales overview">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <KpiCard
          label="fulfilled sales"
          value={String(totals.sales)}
          icon={<ReceiptText className="h-4 w-4 text-[var(--hw-verified)]" />}
          valueClassName="text-[var(--hw-verified)]"
        />
        <KpiCard
          label="copies sold"
          value={String(totals.copies)}
          icon={<Layers className="h-4 w-4 text-[var(--hw-accent)]" />}
        />
        <KpiCard
          label="earned"
          value={formatSatsAmount(totals.earnedSats, ticker)}
          icon={<Coins className="h-4 w-4 text-[var(--hw-verified)]" />}
          valueClassName="text-[var(--hw-ink)]"
        />
        <KpiCard
          label="pending orders"
          value={String(totals.pending)}
          icon={<Clock className="h-4 w-4 text-[var(--hw-warning)]" />}
          valueClassName={
            totals.pending > 0 ? 'text-[var(--hw-warning)]' : 'text-[var(--hw-ink-muted)]'
          }
        />
      </div>
    </section>
  );
};
