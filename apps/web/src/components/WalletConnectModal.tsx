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
import {
  chainNetworkBadgeLabel,
  chainUnit,
  type HashwickChain,
  type HashwickNetwork,
} from '../lib/chainConfig';
import {
  claimFaucetLive,
  fetchFaucetStatusLive,
  type LiveFaucetStatus,
} from '../lib/liveApi';
import {
  detectKaspaWallets,
  kaspaWalletConnector,
} from '../lib/kaspaWalletConnector';
import { QrCodeSvg } from './QrCodeSvg';
import { CopyableHash } from './CopyableHash';

interface WalletConnectModalProps {
  open: boolean;
  chain?: HashwickChain;
  network: HashwickNetwork;
  connectedWallet: ConnectedWalletState | null;
  onClose: () => void;
}

export const WalletConnectModal: React.FC<WalletConnectModalProps> = ({
  open,
  chain = 'bch',
  network,
  connectedWallet,
  onClose,
}) => {
  const isKaspa = chain === 'kaspa';
  const kaspaNetwork = network === 'mainnet' ? 'mainnet' : 'testnet-10';
  const bchNetwork: BrowserBchNetwork = network === 'mainnet' ? 'mainnet' : 'chipnet';
  const [tab, setTab] = useState<WalletProtocol>('wizardconnect');
  const [qrUri, setQrUri] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const [faucetStatus, setFaucetStatus] = useState<LiveFaucetStatus | null>(null);
  const [faucetAddress, setFaucetAddress] = useState('');
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [faucetTxid, setFaucetTxid] = useState<string | null>(null);
  const [faucetError, setFaucetError] = useState<string | null>(null);
  const [kaspaConnecting, setKaspaConnecting] = useState<'kasware' | 'kastle' | null>(null);
  const [kaspaWallets, setKaspaWallets] = useState(() => detectKaspaWallets());
  const wcProjectId = getSavedWcProjectId();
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
    if (isKaspa) {
      stopPendingPairing();
      setKaspaWallets(detectKaspaWallets());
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
  }, [open, tab, connectedWallet?.address, isKaspa]);

  const startWizard = () => {
    stopPendingPairing();
    setError(null);
    setPairing(true);
    try {
      const session = bchWalletConnector.startWizardConnect(bchNetwork);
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
      const session = await bchWalletConnector.startWalletConnect(bchNetwork, pid);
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

  const connectKaspa = async (protocol: 'kasware' | 'kastle') => {
    setError(null);
    setKaspaConnecting(protocol);
    try {
      if (protocol === 'kasware') {
        await kaspaWalletConnector.connectKasware(kaspaNetwork);
      } else {
        await kaspaWalletConnector.connectKastle(kaspaNetwork);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setKaspaConnecting(null);
    }
  };

  useEffect(() => {
    if (!open || isKaspa) return;
    let cancelled = false;
    void fetchFaucetStatusLive().then((status) => {
      if (!cancelled) setFaucetStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [open, isKaspa]);

  useEffect(() => {
    if (connectedWallet?.address) setFaucetAddress(connectedWallet.address);
  }, [connectedWallet?.address]);

  const formatFaucetSats = (sats: number) =>
    `${(sats / 1e8).toFixed(8).replace(/\.?0+$/, '')} ${chainUnit(chain, network)}`;

  const handleClaimFaucet = async () => {
    setFaucetBusy(true);
    setFaucetError(null);
    setFaucetTxid(null);
    try {
      const result = await claimFaucetLive(faucetAddress.trim());
      setFaucetTxid(result.txid);
      const status = await fetchFaucetStatusLive();
      if (status) setFaucetStatus(status);
    } catch (err) {
      setFaucetError(err instanceof Error ? err.message : String(err));
    } finally {
      setFaucetBusy(false);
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
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-wordmark text-lg font-bold text-[var(--hw-ink)] flex items-center gap-2">
                <Wallet className="h-5 w-5 text-[var(--hw-accent)]" />
                {isKaspa
                  ? connectedWallet
                    ? 'Connected Kaspa Wallet'
                    : 'Connect Kaspa Wallet'
                  : connectedWallet
                    ? 'Connected BCH Wallet'
                    : 'Connect BCH Wallet'}
              </h2>
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-semibold ${
                  (connectedWallet?.network ?? network) === 'mainnet'
                    ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                    : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                }`}
              >
                {isKaspa
                  ? chainNetworkBadgeLabel('kaspa', connectedWallet?.network ?? network)
                  : (connectedWallet?.network ?? network) === 'mainnet'
                    ? 'BCH Mainnet'
                    : 'BCH Chipnet'}
              </span>
            </div>
            {!connectedWallet && (
              <p className="text-sm text-[var(--hw-ink-muted)]">
                {isKaspa
                  ? 'Connect a Kaspa browser extension for 1-tap payments — or just scan the checkout QR with any Kaspa wallet.'
                  : 'Sign listing anchors and optional 1-tap escrow payments directly from your wallet.'}
              </p>
            )}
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
                    : connectedWallet.protocol === 'wc2'
                      ? 'WalletConnect v2'
                      : connectedWallet.protocol === 'kasware'
                        ? 'KasWare'
                        : 'Kastle'}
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
                void (isKaspa ? kaspaWalletConnector : bchWalletConnector).disconnect();
              }}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] hover:text-[var(--hw-warning)] transition-colors cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
              Disconnect Wallet
            </button>
          </div>
        ) : isKaspa ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="text-sm font-semibold text-[var(--hw-ink)]">KasWare</div>
                  <p className="text-sm text-[var(--hw-ink-muted)]">
                    Popular Kaspa browser extension wallet.
                  </p>
                </div>
                {kaspaWallets.kasware ? (
                  <button
                    type="button"
                    onClick={() => void connectKaspa('kasware')}
                    disabled={kaspaConnecting !== null}
                    className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer shrink-0"
                  >
                    {kaspaConnecting === 'kasware' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    Connect
                  </button>
                ) : (
                  <a
                    href="https://kasware.xyz"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm font-semibold text-[var(--hw-accent)] hover:underline shrink-0"
                  >
                    Install KasWare
                  </a>
                )}
              </div>

              <div className="border-t border-[var(--hw-border)] pt-4 flex items-start justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="text-sm font-semibold text-[var(--hw-ink)]">Kastle</div>
                  <p className="text-sm text-[var(--hw-ink-muted)]">
                    Multi-chain Kaspa wallet extension.
                  </p>
                </div>
                {kaspaWallets.kastle ? (
                  <button
                    type="button"
                    onClick={() => void connectKaspa('kastle')}
                    disabled={kaspaConnecting !== null}
                    className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer shrink-0"
                  >
                    {kaspaConnecting === 'kastle' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    Connect
                  </button>
                ) : (
                  <a
                    href="https://kastle.cc"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm font-semibold text-[var(--hw-accent)] hover:underline shrink-0"
                  >
                    Install Kastle
                  </a>
                )}
              </div>
            </div>

            <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
              Using a mobile or desktop wallet like Kaspium or Kaspa NG? You can skip connecting an
              extension entirely and scan the payment QR directly at checkout.
            </p>

            {error && (
              <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
                {error}
              </div>
            )}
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

            {tab === 'wc2' && !qrUri && pairing && (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-8 gap-3">
                <Loader2 className="h-6 w-6 animate-spin text-[var(--hw-accent)]" />
                <span className="text-sm text-[var(--hw-ink-muted)]">
                  Generating WalletConnect QR code…
                </span>
              </div>
            )}

            {tab === 'wc2' && !qrUri && !pairing && !wcProjectId.trim() && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 text-sm text-[var(--hw-ink-muted)]">
                WalletConnect v2 is unavailable right now. Use WizardConnect instead.
              </div>
            )}

            {tab === 'wc2' && !qrUri && !pairing && wcProjectId.trim() && (
              <button
                type="button"
                onClick={() => void startWc2(wcProjectId)}
                className="w-full rounded-xl px-4 py-2.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
              >
                Try again
              </button>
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
          </div>
        )}

        {!isKaspa && network !== 'mainnet' && faucetStatus?.enabled && (
          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3">
            <div className="space-y-0.5">
              <div className="text-sm font-semibold text-[var(--hw-ink)]">Free testnet funds</div>
              <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                The faucet sends {faucetStatus.dripSats ? formatFaucetSats(faucetStatus.dripSats) : 'test'}
                coins to any chipnet address — one drip per address per week, for testing with
                worthless test money.
                {typeof faucetStatus.balanceSats === 'number' && (
                  <> Faucet balance: {formatFaucetSats(faucetStatus.balanceSats)}.</>
                )}
              </p>
            </div>
            <input
              type="text"
              value={faucetAddress}
              onChange={(e) => {
                setFaucetAddress(e.target.value);
                setFaucetTxid(null);
                setFaucetError(null);
              }}
              placeholder="bchtest:q... address"
              className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
            />
            {faucetTxid ? (
              <div className="space-y-2">
                <div className="flex items-start gap-2 text-sm text-[var(--hw-verified)]">
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>
                    Sent! It may take a few minutes (next block) before you can spend it.
                  </span>
                </div>
                <CopyableHash label="Faucet txid:" value={faucetTxid} />
              </div>
            ) : (
              <>
                {faucetError && (
                  <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                    {faucetError}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => void handleClaimFaucet()}
                  disabled={faucetBusy || !faucetAddress.trim()}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  {faucetBusy && <Loader2 className="h-4 w-4 animate-spin" />}
                  {faucetStatus.dripSats
                    ? `Claim ${formatFaucetSats(faucetStatus.dripSats)}`
                    : 'Claim test funds'}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
