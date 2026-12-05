import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  LogOut,
  QrCode,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import type { BrowserBchNetwork } from '@hashwick/contracts/browser';
import {
  bchWalletConnector,
  getSavedWcProjectId,
  type ConnectedWalletState,
  type WalletProtocol,
} from '../lib/walletConnector';
import { QrCodeSvg } from './QrCodeSvg';
import { CopyableHash } from './CopyableHash';

interface WalletConnectModalProps {
  open: boolean;
  network: BrowserBchNetwork;
  connectedWallet: ConnectedWalletState | null;
  onClose: () => void;
}

export const WalletConnectModal: React.FC<WalletConnectModalProps> = ({
  open,
  network,
  connectedWallet,
  onClose,
}) => {
  const [tab, setTab] = useState<WalletProtocol>('wizardconnect');
  const [qrUri, setQrUri] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const [wcProjectId, setWcProjectId] = useState(() => getSavedWcProjectId());
  const cancelRef = useRef<(() => void) | null>(null);

  const stopPendingPairing = () => {
    if (cancelRef.current) {
      cancelRef.current();
      cancelRef.current = null;
    }
    setQrUri(null);
    setPairing(false);
  };

  useEffect(() => {
    if (!open) {
      stopPendingPairing();
      setError(null);
      return;
    }
    if (connectedWallet) {
      stopPendingPairing();
      return;
    }
    if (tab === 'wizardconnect') {
      startWizard();
    } else if (tab === 'wc2' && wcProjectId.trim()) {
      void startWc2(wcProjectId);
    } else {
      stopPendingPairing();
    }
    return () => {
      stopPendingPairing();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, connectedWallet?.address]);

  const startWizard = () => {
    stopPendingPairing();
    setError(null);
    setPairing(true);
    try {
      const session = bchWalletConnector.startWizardConnect(network);
      cancelRef.current = session.cancel;
      setQrUri(session.qrUri);
      void session.waitForConnection
        .then(() => {
          // The pairing session is now the live wallet session. Closing the modal must not
          // run its cancellation cleanup, which would destroy the connected manager.
          cancelRef.current = null;
          setPairing(false);
          setQrUri(null);
          onClose();
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes('cancelled')) {
            setError(msg);
          }
          setPairing(false);
        });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPairing(false);
    }
  };

  const startWc2 = async (pid: string) => {
    stopPendingPairing();
    setError(null);
    setPairing(true);
    try {
      const session = await bchWalletConnector.startWalletConnect(network, pid);
      cancelRef.current = session.cancel;
      setQrUri(session.qrUri);
      await session.waitForConnection;
      cancelRef.current = null;
      setPairing(false);
      setQrUri(null);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('cancelled')) {
        setError(msg);
      }
      setPairing(false);
    }
  };

  const handleCopyUri = async () => {
    if (!qrUri) return;
    await navigator.clipboard.writeText(qrUri);
    setCopiedUri(true);
    window.setTimeout(() => setCopiedUri(false), 1800);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-6 space-y-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="font-wordmark text-lg font-bold text-[var(--hw-ink)] flex items-center gap-2">
              <Wallet className="h-5 w-5 text-[var(--hw-accent)]" />
              {connectedWallet ? 'Connected BCH Wallet' : 'Connect BCH Wallet'}
            </h2>
            <p className="text-sm text-[var(--hw-ink-muted)]">
              {connectedWallet
                ? `Active on BCH ${connectedWallet.network === 'mainnet' ? 'Mainnet' : 'Chipnet'}.`
                : 'Sign listing anchors and optional 1-tap escrow payments directly from your wallet.'}
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {connectedWallet ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)]/30 p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--hw-verified)]">
                  <CheckCircle2 className="h-4 w-4" />
                  {connectedWallet.walletName}
                </span>
                <span className="rounded-full px-2.5 py-0.5 font-mono-code text-sm bg-[var(--hw-surface)] text-[var(--hw-ink-muted)] border border-[var(--hw-border)]">
                  {connectedWallet.protocol === 'wizardconnect'
                    ? 'WizardConnect'
                    : 'WalletConnect v2'}
                </span>
              </div>
              <CopyableHash
                value={connectedWallet.address}
                defaultExpanded
                expandable={false}
                valueClassName="text-[var(--hw-ink)]"
              />
            </div>

            <button
              onClick={() => {
                void bchWalletConnector.disconnect();
              }}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] hover:text-[var(--hw-warning)] transition-colors cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              Disconnect Wallet
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Protocol Tabs */}
            <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-1">
              <button
                onClick={() => setTab('wizardconnect')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                  tab === 'wizardconnect'
                    ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                    : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                WizardConnect
              </button>
              <button
                onClick={() => setTab('wc2')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                  tab === 'wc2'
                    ? 'bg-[var(--hw-ink)] text-[var(--hw-surface)]'
                    : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
                }`}
              >
                <QrCode className="h-3.5 w-3.5" />
                WalletConnect v2
              </button>
            </div>

            {tab === 'wc2' && !qrUri && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void startWc2(wcProjectId);
                }}
                className="space-y-3 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4"
              >
                <div className="space-y-1">
                  <label className="block text-sm font-semibold text-[var(--hw-ink)]">
                    WalletConnect / Reown Project ID
                  </label>
                  <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                    Compatible with Cashonize, Paytaca, and Zapit. Set{' '}
                    <code className="font-mono-code">VITE_WC_PROJECT_ID</code> or paste your free
                    Project ID below (or use WizardConnect with zero API key).
                  </p>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={wcProjectId}
                    onChange={(e) => setWcProjectId(e.target.value)}
                    placeholder="Paste Reown Project ID…"
                    className="flex-1 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-2 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                  <button
                    type="submit"
                    disabled={pairing || !wcProjectId.trim()}
                    className="rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    Pair
                  </button>
                </div>
              </form>
            )}

            {qrUri && (
              <div className="space-y-3">
                <div className="flex flex-col items-center justify-center rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-5 gap-3">
                  <div className="rounded-xl bg-white p-3">
                    <QrCodeSvg value={qrUri} size={208} />
                  </div>
                  <div className="inline-flex items-center gap-2 text-sm text-[var(--hw-ink-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--hw-accent)]" />
                    {tab === 'wizardconnect'
                      ? 'Scan with Cashonize / WizardConnect wallet…'
                      : 'Scan with Cashonize, Paytaca, or Zapit…'}
                  </div>
                </div>

                <button
                  onClick={() => void handleCopyUri()}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
                >
                  {copiedUri ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                      Copied pairing URI
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy Pairing URI (for same-device wallet)
                    </>
                  )}
                </button>
              </div>
            )}

            {error && (
              <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
                {error}
              </div>
            )}

            <p className="text-sm text-[var(--hw-ink-faint)] leading-relaxed">
              No connection needed for QR checkout. Connect to publish listings or enable 1-tap
              payments.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
