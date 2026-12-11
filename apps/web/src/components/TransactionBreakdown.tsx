import React from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Coins,
  FileKey2,
  Loader2,
  LockKeyhole,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import type { WalletTransactionReview } from '../lib/walletConnector';
import { chainUnit } from '../lib/chainConfig';

interface TransactionBreakdownProps {
  review: WalletTransactionReview;
  onClose: () => void;
  onConfirm?: () => void;
  confirmLabel?: string;
  confirmBusy?: boolean;
}

function formatBch(satoshis: number): string {
  return `${(satoshis / 1e8).toFixed(8).replace(/\.?0+$/, '')} ${chainUnit()}`;
}

function shorten(value: string, head = 10, tail = 6): string {
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

const outputIcon = {
  escrow: LockKeyhole,
  change: Wallet,
  fee: Coins,
  data: FileKey2,
};

export const TransactionBreakdown: React.FC<TransactionBreakdownProps> = ({
  review,
  onClose,
  onConfirm,
  confirmLabel,
  confirmBusy = false,
}) => {
  const [contractExpanded, setContractExpanded] = React.useState(false);

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !confirmBusy) onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose, confirmBusy]);

  const modal = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 sm:p-6"
      onClick={() => {
        if (!confirmBusy) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        className="max-h-[90vh] w-full max-w-5xl overflow-y-auto overscroll-contain rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] shadow-xl"
        aria-label="Transaction breakdown"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[var(--hw-border)] px-4 py-4 sm:px-5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[var(--hw-ink)]">Transaction breakdown</h3>
              <span className="rounded-full bg-[var(--hw-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--hw-accent)]">
                Unsigned
              </span>
              <span
                className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-verified-soft)] px-2 py-0.5 text-xs font-medium text-[var(--hw-verified)]"
                title={`Unsigned tx SHA-256: ${review.unsignedTxHash}`}
              >
                <ShieldCheck className="h-3 w-3" />
                Decoded from raw tx · {shorten(review.unsignedTxHash, 8, 6)}
              </span>
            </div>
            <p className="mt-1 text-sm text-[var(--hw-ink-muted)]">
              Review the exact transaction bytes before opening your wallet.
            </p>
          </div>
          <button
            type="button"
            disabled={confirmBusy}
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:bg-[var(--hw-surface-subtle)] hover:text-[var(--hw-ink)] disabled:opacity-50 cursor-pointer"
            aria-label="Hide transaction breakdown"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 p-4 sm:p-5">
          <div className="grid grid-cols-1 items-stretch gap-3 md:grid-cols-[1fr_auto_1fr]">
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink-muted)]">
                <Wallet className="h-4 w-4 text-[var(--hw-accent)]" />
                Inputs · from your wallet
              </div>
              {review.inputs.map((input) => (
                <div
                  key={`${input.txid}:${input.vout}`}
                  className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-3"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span
                      className="font-mono-code text-sm text-[var(--hw-ink-muted)]"
                      title={`${input.txid}:${input.vout}`}
                    >
                      {shorten(input.txid)}:{input.vout}
                    </span>
                    <span className="whitespace-nowrap font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
                      {formatBch(input.satoshis)}
                    </span>
                  </div>
                  <div className="mt-1 text-sm text-[var(--hw-ink-faint)]">
                    Existing coin selected to fund this transaction
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-center text-[var(--hw-accent)] md:px-1">
              <span className="hidden md:block">
                <ArrowRight className="h-5 w-5" />
              </span>
              <span className="md:hidden">
                <ArrowDown className="h-5 w-5" />
              </span>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink-muted)]">
                <Coins className="h-4 w-4 text-[var(--hw-verified)]" />
                Outputs · where BCH goes
              </div>
              {review.outputs.map((output, index) => {
                const Icon = outputIcon[output.kind];
                return (
                  <div
                    key={`${output.kind}-${index}`}
                    className={`rounded-xl border p-3 ${
                      output.kind === 'escrow' || output.kind === 'data'
                        ? 'border-[var(--hw-accent)]/40 bg-[var(--hw-accent-soft)]'
                        : 'border-[var(--hw-border)] bg-[var(--hw-bg)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="flex items-center gap-1.5 text-sm font-semibold text-[var(--hw-ink)]">
                        <Icon className="h-4 w-4 shrink-0 text-[var(--hw-accent)]" />
                        {output.label}
                      </span>
                      <span className="whitespace-nowrap font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
                        {formatBch(output.satoshis)}
                      </span>
                    </div>
                    <div className="mt-1 text-sm text-[var(--hw-ink-muted)]">{output.description}</div>
                    {output.address && (
                      <div
                        className="mt-1 truncate font-mono-code text-sm text-[var(--hw-ink-faint)]"
                        title={output.address}
                      >
                        {shorten(output.address, 16, 8)}
                      </div>
                    )}
                    {output.dataDetail && (
                      <div className="mt-1 truncate font-mono-code text-xs text-[var(--hw-ink-faint)]">
                        {output.dataDetail}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm">
            <span className="text-[var(--hw-ink-muted)]">Bitcoin Cash network fee</span>
            <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
              {formatBch(review.feeSats)}
            </span>
          </div>

          {review.contract && (
            <div className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/50 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <LockKeyhole className="h-5 w-5 shrink-0 text-[var(--hw-verified)]" />
                  <div>
                    <h4 className="text-sm font-bold text-[var(--hw-ink)]">{review.contract.name}</h4>
                    <p className="text-sm text-[var(--hw-ink-muted)]">
                      Verified P2SH32 smart contract
                    </p>
                  </div>
                </div>
                <span
                  className="font-mono-code text-xs text-[var(--hw-verified)]"
                  title={`P2SH32 script hash (OP_HASH256): ${review.contract.scriptHashHex}`}
                >
                  P2SH32 {shorten(review.contract.scriptHashHex, 10, 6)}
                </span>
              </div>
              <p className="mt-3 text-sm font-medium leading-relaxed text-[var(--hw-ink)]">
                {review.contract.summary}
              </p>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {review.contract.rules.map((rule) => (
                  <div
                    key={rule}
                    className="flex items-start gap-2 rounded-xl bg-[var(--hw-surface)]/80 p-3 text-sm text-[var(--hw-ink-muted)]"
                  >
                    {rule.toLowerCase().includes('refund') || rule.toLowerCase().includes('recover') ? (
                      <RotateCcw className="mt-0.5 h-4 w-4 shrink-0 text-[var(--hw-verified)]" />
                    ) : (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--hw-verified)]" />
                    )}
                    <span>{rule}</span>
                  </div>
                ))}
              </div>

              <button
                type="button"
                onClick={() => setContractExpanded((expanded) => !expanded)}
                className="mt-4 flex w-full items-center justify-between gap-3 border-t border-[var(--hw-verified)]/20 pt-3 text-left text-sm font-semibold text-[var(--hw-verified)] cursor-pointer"
                aria-expanded={contractExpanded}
              >
                <span>How it works &amp; CashScript source</span>
                {contractExpanded ? (
                  <ChevronUp className="h-4 w-4 shrink-0" />
                ) : (
                  <ChevronDown className="h-4 w-4 shrink-0" />
                )}
              </button>

              {contractExpanded && (
                <div className="mt-4 space-y-4 border-t border-[var(--hw-verified)]/20 pt-4">
                  <div>
                    <h5 className="text-sm font-bold text-[var(--hw-ink)]">Two ways to spend the escrow</h5>
                    <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
                      <div className="rounded-xl bg-[var(--hw-surface)]/80 p-3.5">
                        <div className="font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
                          claim(sellerSig, preimage)
                        </div>
                        <p className="mt-1.5 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                          The seller provides a valid signature and the 32-byte secret whose SHA-256
                          matches the lock. The contract also enforces the agreed price across 1–4
                          escrow inputs and returns any overpayment to your change address.
                        </p>
                      </div>
                      <div className="rounded-xl bg-[var(--hw-surface)]/80 p-3.5">
                        <div className="font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
                          refund(buyerSig)
                        </div>
                        <p className="mt-1.5 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                          After the refund timeout, the buyer can sign a refund transaction. No seller
                          signature or secret is needed.
                        </p>
                      </div>
                    </div>
                  </div>

                  <div>
                    <h5 className="text-sm font-bold text-[var(--hw-ink)]">
                      {review.contract.name}.cash
                    </h5>
                    <p className="mt-1 text-sm text-[var(--hw-ink-muted)]">
                      Exact CashScript source from the compiled artifact whose P2SH32 hash matches
                      output 0 of this transaction.
                    </p>
                    <pre
                      tabIndex={0}
                      className="mt-3 max-h-96 overflow-auto rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 font-mono-code text-sm leading-relaxed text-[var(--hw-ink)]"
                    >
                      <code>{review.contract.source}</code>
                    </pre>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Your signature authorizes these exact inputs and outputs. Your wallet will still ask
              for final approval before signing.
            </p>
            {onConfirm && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={onClose}
                  className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={onConfirm}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--hw-accent)] px-5 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  {confirmBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Wallet className="h-4 w-4" />
                  )}
                  {confirmLabel ?? 'Sign in wallet'}
                </button>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
