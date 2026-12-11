import React, { useState } from 'react';
import { CheckCircle2, Heart, Loader2, Wallet, X } from 'lucide-react';
import { chainTicker, chainUnit, type HashwickChain } from '../lib/chainConfig';
import { kaspaWalletConnector } from '../lib/kaspaWalletConnector';
import { bchWalletConnector, type ConnectedWalletState } from '../lib/walletConnector';
import { CopyableHash } from './CopyableHash';
import { QrCodeSvg } from './QrCodeSvg';

interface DirectSupportPanelProps {
  creatorName: string;
  listingTitle?: string;
  payoutAddress: string;
  defaultAmountBch?: number;
  chain?: HashwickChain;
  connectedWallet: ConnectedWalletState | null;
  onClose: () => void;
}

function formatBchInput(value: number): string {
  return Number(value.toFixed(8)).toString();
}

export const DirectSupportPanel: React.FC<DirectSupportPanelProps> = ({
  creatorName,
  listingTitle,
  payoutAddress,
  defaultAmountBch,
  chain = 'bch',
  connectedWallet,
  onClose,
}) => {
  const ticker = chainTicker(chain);
  const unit = chainUnit(chain);
  const isKaspa = chain === 'kaspa';
  const hasListingBase = typeof defaultAmountBch === 'number' && defaultAmountBch > 0;
  const initialBch = hasListingBase ? defaultAmountBch : 0.01;
  const [amountInput, setAmountInput] = useState(() => formatBchInput(initialBch));
  const [sending, setSending] = useState(false);
  const [sentTxId, setSentTxId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const parsedBch = Number(amountInput);
  const validAmount = Number.isFinite(parsedBch) && parsedBch >= 0.00000546;
  const amountSats = validAmount ? Math.round(parsedBch * 1e8) : 0;

  const bip21Uri = validAmount
    ? `${payoutAddress}?amount=${formatBchInput(parsedBch)}`
    : payoutAddress;

  const presets = hasListingBase
    ? [
        { label: '1×', bch: defaultAmountBch },
        { label: '2×', bch: defaultAmountBch * 2 },
        { label: '5×', bch: defaultAmountBch * 5 },
      ]
    : [
        { label: `0.005 ${unit}`, bch: 0.005 },
        { label: `0.01 ${unit}`, bch: 0.01 },
        { label: `0.05 ${unit}`, bch: 0.05 },
      ];

  const handleDirectWalletSend = async () => {
    if (!connectedWallet || !validAmount) return;
    setSending(true);
    setError(null);
    try {
      if (isKaspa) {
        const txid = await kaspaWalletConnector.sendKaspa(payoutAddress, amountSats);
        setSentTxId(txid);
        return;
      }
      const res = await bchWalletConnector.sendDirectPaymentWithConnectedWallet({
        recipientAddress: payoutAddress,
        amountSats,
        memoLabel: listingTitle ? `${creatorName} (${listingTitle})` : `Tip for ${creatorName}`,
      });
      setSentTxId(res.txid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-bold text-[var(--hw-ink)] flex items-center gap-2">
            <Heart className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
            Tip {creatorName}
          </h2>
          <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
            Goes straight to the creator&apos;s {ticker} address.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer shrink-0"
          aria-label="Close tip panel"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {sentTxId ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            Sent {formatBchInput(parsedBch)} {unit} directly to {creatorName}
          </div>
          <CopyableHash
            variant="box"
            label="Transaction"
            value={sentTxId}
            defaultExpanded
            expandable={false}
            valueClassName="text-[var(--hw-verified)]"
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-5 items-center">
          <div className="sm:col-span-4 flex justify-center">
            <div className="rounded-2xl bg-white p-3 border border-[var(--hw-border)]">
              <QrCodeSvg value={bip21Uri} size={172} />
            </div>
          </div>

          <div className="sm:col-span-8 space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold uppercase tracking-wider text-[var(--hw-ink-faint)]">
                  Amount ({unit})
                </label>
                <div className="flex items-center gap-1.5">
                  {presets.map((preset) => {
                    const active = Math.abs(parsedBch - preset.bch) < 1e-9;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setAmountInput(formatBchInput(preset.bch))}
                        className={`rounded-lg px-2.5 py-1 font-mono-code text-xs font-semibold border transition-colors cursor-pointer ${
                          active
                            ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                            : 'border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <input
                type="text"
                inputMode="decimal"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
              />
            </div>

            <CopyableHash
              variant="box"
              label="Creator address"
              value={payoutAddress}
              defaultExpanded
              expandable={false}
              valueClassName="text-[var(--hw-ink)]"
            />

            {error && (
              <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-xs text-[var(--hw-warning)]">
                {error}
              </div>
            )}

            {connectedWallet && (
              <button
                type="button"
                onClick={() => void handleDirectWalletSend()}
                disabled={sending || !validAmount}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
              >
                {sending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Wallet className="h-4 w-4" />
                )}
                {sending
                  ? `Confirm in ${connectedWallet.walletName}…`
                  : `Send ${validAmount ? formatBchInput(parsedBch) : '0'} ${unit}`}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
