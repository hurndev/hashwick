import React from 'react';
import { Clock, Coins, Layers, ReceiptText } from 'lucide-react';
import { computeLiveUsdEstimate } from '../lib/format';
import { formatSatsAmount, type SellerSalesAggregate } from '../lib/sellerSales';

interface SellerSalesSummaryProps {
  aggregate: SellerSalesAggregate;
  ticker: string;
  usdPerCoin?: number;
}

interface KpiCardProps {
  label: string;
  value: string;
  hint: string;
  icon: React.ReactNode;
  valueClassName?: string;
}

const KpiCard: React.FC<KpiCardProps> = ({ label, value, hint, icon, valueClassName }) => (
  <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-4 sm:p-5 space-y-1.5">
    <div className="flex items-center gap-1.5 text-xs font-mono-code text-[var(--hw-ink-faint)] uppercase tracking-[0.06em]">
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
    <div className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">{hint}</div>
  </div>
);

/**
 * Seller sales KPI strip: fulfilled orders, copies, earned (chain units + live fiat), and pending.
 * Every chain-specific label comes from the active ticker; fiat only appears with a live rate.
 */
export const SellerSalesSummary: React.FC<SellerSalesSummaryProps> = ({
  aggregate,
  ticker,
  usdPerCoin,
}) => {
  const { totals } = aggregate;
  const earnedCoins = totals.earnedSats / 1e8;
  const earnedUsd = computeLiveUsdEstimate(earnedCoins, usdPerCoin);

  return (
    <section aria-label="Sales overview" className="space-y-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <KpiCard
          label="Fulfilled sales"
          value={String(totals.sales)}
          hint={totals.sales === 1 ? '1 order delivered' : `${totals.sales} orders delivered`}
          icon={<ReceiptText className="h-3.5 w-3.5 text-[var(--hw-verified)]" />}
          valueClassName="text-[var(--hw-verified)]"
        />
        <KpiCard
          label="Copies sold"
          value={String(totals.copies)}
          hint="Including multi-copy orders"
          icon={<Layers className="h-3.5 w-3.5 text-[var(--hw-accent)]" />}
        />
        <KpiCard
          label="Earned"
          value={formatSatsAmount(totals.earnedSats, ticker)}
          hint={
            earnedUsd > 0
              ? `≈ ${new Intl.NumberFormat('en-US', {
                  style: 'currency',
                  currency: 'USD',
                }).format(earnedUsd)} USD at live rate`
              : 'Live fiat estimate unavailable'
          }
          icon={<Coins className="h-3.5 w-3.5 text-[var(--hw-verified)]" />}
          valueClassName="text-[var(--hw-ink)]"
        />
        <KpiCard
          label="Pending orders"
          value={String(totals.pending)}
          hint="Requested · offered · funded"
          icon={<Clock className="h-3.5 w-3.5 text-[var(--hw-warning)]" />}
          valueClassName={
            totals.pending > 0 ? 'text-[var(--hw-warning)]' : 'text-[var(--hw-ink-muted)]'
          }
        />
      </div>
      <p className="text-xs text-[var(--hw-ink-faint)] leading-relaxed">
        Sales update automatically as orders move through requested → offered → funded → claimed.
        Free releases and direct on-chain tips or extra-copy invoices settle directly without
        escrow, so they show no escrow transaction.
      </p>
    </section>
  );
};
