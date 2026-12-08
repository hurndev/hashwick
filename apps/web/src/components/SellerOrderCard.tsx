import React from 'react';
import { AlertTriangle, CheckCircle2, Hourglass, KeyRound, Zap } from 'lucide-react';
import type { LivePurchaseRequest } from '../lib/liveApi';
import {
  formatRelativeTime,
  formatSatsAmount,
  requestQuantity,
  SALE_AMOUNT_SOURCE_LABEL,
  type SellerSaleAmountResolution,
} from '../lib/sellerSales';
import { CopyableHash } from './CopyableHash';

export type SellerOrderCardVariant = 'incoming' | 'funded' | 'fulfilled';

interface SellerOrderCardProps {
  request: LivePurchaseRequest;
  variant: SellerOrderCardVariant;
  ticker: string;
  listingTitle: string | null;
  unitPriceSats: number | null;
  amount: SellerSaleAmountResolution;
  escrowTxId?: string | null;
  claimTxId?: string | null;
  occurredAt?: string | null;
  statusBadge?: React.ReactNode;
  trailing?: React.ReactNode;
  onOpenListing?: () => void;
}

const variantIcon = (variant: SellerOrderCardVariant) => {
  if (variant === 'incoming') {
    return <Hourglass className="h-4 w-4 text-[var(--hw-warning)] shrink-0" />;
  }
  if (variant === 'funded') {
    return <KeyRound className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />;
  }
  return <CheckCircle2 className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />;
};

/**
 * Shared seller order row for incoming requests, funded escrows, and fulfilled orders.
 * Resolves human listing titles, copy counts, pay-what-you-want amounts, and blind txids.
 */
export const SellerOrderCard: React.FC<SellerOrderCardProps> = ({
  request,
  variant,
  ticker,
  listingTitle,
  unitPriceSats,
  amount,
  escrowTxId,
  claimTxId,
  occurredAt,
  statusBadge,
  trailing,
  onOpenListing,
}) => {
  const quantity = requestQuantity(request);
  const isDirectInvoice = request.requestKind === 'direct_invoice';
  const isPayWhatYouWant =
    amount.amountSats != null &&
    unitPriceSats != null &&
    amount.amountSats > unitPriceSats * quantity;
  const timestamp = formatRelativeTime(occurredAt ?? request.updatedAt ?? request.createdAt);
  const fullTimestamp = occurredAt ?? request.updatedAt ?? request.createdAt;
  const amountPrefix = amount.source === 'estimated' ? '~' : '';

  return (
    <div
      className={`rounded-2xl bg-[var(--hw-surface)] p-4 sm:p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-3 ${
        variant === 'fulfilled'
          ? 'border border-[var(--hw-border)]'
          : 'border border-[var(--hw-border-strong)]'
      }`}
    >
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
          {variantIcon(variant)}
          {listingTitle && onOpenListing ? (
            <button
              type="button"
              onClick={onOpenListing}
              className="min-w-0 max-w-full truncate text-left hover:text-[var(--hw-accent)] cursor-pointer"
              title={listingTitle}
            >
              {listingTitle}
            </button>
          ) : (
            <span className="min-w-0 max-w-full truncate font-mono-code text-sm">
              {listingTitle ?? request.listingId}
            </span>
          )}
          {quantity > 1 && (
            <span className="rounded-full bg-[var(--hw-surface-subtle)] px-2.5 py-0.5 text-xs font-semibold text-[var(--hw-ink-muted)] shrink-0">
              {quantity}× copies
            </span>
          )}
          {isDirectInvoice && (
            <span className="rounded-full border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--hw-accent)] shrink-0">
              Direct invoice · extra copies
            </span>
          )}
          {isPayWhatYouWant && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--hw-warning)] shrink-0">
              <Zap className="h-3 w-3" />
              Pay what you want
            </span>
          )}
          {statusBadge}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--hw-ink-faint)]">
          {timestamp && (
            <span title={fullTimestamp ? new Date(fullTimestamp).toLocaleString() : undefined}>
              {timestamp}
            </span>
          )}
          {amount.source && <span>{SALE_AMOUNT_SOURCE_LABEL[amount.source]}</span>}
          {isDirectInvoice && <span>No escrow · paid directly to your payout address</span>}
        </div>

        <div className="space-y-1 min-w-0">
          {escrowTxId && <CopyableHash label="Escrow tx:" value={escrowTxId} />}
          {claimTxId && <CopyableHash label="Claim tx:" value={claimTxId} />}
          {variant === 'incoming' && request.buyerKemPubkeyHex && (
            <CopyableHash
              label="Buyer ML-KEM-768 key:"
              value={request.buyerKemPubkeyHex}
              head={14}
              tail={8}
            />
          )}
        </div>
      </div>

      <div className="flex sm:flex-col sm:items-end items-center justify-between gap-2 shrink-0">
        {amount.amountSats != null ? (
          <span
            className={`rounded-full px-3 py-1 font-mono-code text-sm font-bold ${
              variant === 'funded'
                ? 'bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]'
                : variant === 'fulfilled'
                  ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : 'bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)]'
            }`}
          >
            {variant === 'fulfilled' ? '+' : ''}
            {amountPrefix}
            {formatSatsAmount(amount.amountSats, ticker)}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-warning-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--hw-warning)]">
            <AlertTriangle className="h-3 w-3" />
            Amount pending
          </span>
        )}
        {trailing && (
          <span className="text-xs text-[var(--hw-ink-faint)] sm:text-right">{trailing}</span>
        )}
      </div>
    </div>
  );
};
