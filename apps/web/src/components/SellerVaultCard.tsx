import React from 'react';
import {
  ChevronDown,
  ChevronUp,
  KeyRound,
  Loader2,
  RotateCcw,
  Settings,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { isValidHdXpub } from '@hashwick/contracts/browser';
import {
  chainTicker,
  hoursToRefundBlocks,
  isValidChainAddress,
  type HashwickChain,
  type HashwickNetwork,
} from '../lib/chainConfig';
import {
  EXPECTED_REPLY_HOUR_OPTIONS,
  KASPA_REFUND_TIMEOUT_OPTIONS,
  REFUND_TIMEOUT_OPTIONS,
  formatRefundWindow,
} from '../lib/format';
import { INDEXER_URL, type CreatorDomainVerification } from '../lib/liveApi';
import type { ConnectedWalletState } from '../lib/walletConnector';
import {
  domainTxtRecordName,
  domainTxtRecordValue,
  isValidDomain,
  normalizeDomainInput,
  type SellerVault,
} from '../lib/sellerVault';
import { CopyableHash } from './CopyableHash';

const DnsRecordRow: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex items-start justify-between gap-3">
    <span className="shrink-0 pt-1 text-sm text-[var(--hw-ink-muted)]">{label}</span>
    <code className="min-w-0 flex-1 break-all rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5 font-mono-code text-sm text-[var(--hw-ink)]">
      {value}
    </code>
    <CopyButton value={value} />
  </div>
);

const CopyButton: React.FC<{ value: string; className?: string; label?: string }> = ({
  value,
  className,
  label,
}) => {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard
          .writeText(value)
          .then(() => setCopied(true))
          .catch(() => undefined);
      }}
      className={
        className ??
        'shrink-0 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-2.5 py-1.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer'
      }
      aria-live="polite"
    >
      {copied ? 'Copied' : (label ?? 'Copy')}
    </button>
  );
};

interface SellerVaultCardProps {
  browserVault: SellerVault | null;
  listingCount?: number;
  vaultSettingsOpen: boolean;
  vaultInitBusy: boolean;
  creatorNameDraft: string;
  payoutDraft: string;
  tipAddressDraft: string;
  domainDraft: string;
  nostrNpubDraft: string;
  expectedReplyHoursDraft: number | null;
  manualRefundHoursDraft: number | null;
  nostrBusy: boolean;
  profileSaving: boolean;
  creatorLinkUrlDraft: string;
  domainBusy: boolean;
  domainVerification: CreatorDomainVerification | null;
  connectedWallet: ConnectedWalletState | null;
  chain?: HashwickChain;
  network?: HashwickNetwork;
  /** Receive-path xpub exposed by the connected wallet, when available. */
  walletPayoutXpub: string | null;
  onOpenWalletConnect?: () => void;
  onToggleSettings: () => void;
  onCreateVault: () => void;
  onCreatorNameChange: (value: string) => void;
  onPayoutChange: (value: string) => void;
  onTipAddressChange: (value: string) => void;
  onDomainChange: (value: string) => void;
  onNostrNpubChange: (value: string) => void;
  onExpectedReplyHoursChange: (hours: number | null) => void;
  onManualRefundHoursChange: (hours: number | null) => void;
  onSignNostrNip07: () => void;
  onCreatorLinkUrlChange: (value: string) => void;
  onSaveProfile: (event: React.FormEvent) => void;
  onCheckDomain: () => void;
  onRestoreFromPhrase: (phrase: string) => Promise<boolean>;
  onResetWithNewPhrase: () => void;
  onExportLegacyJson: () => void;
  onImportLegacyJson: (file: File | null) => void;
  /** Highlight & focus the "Create your seller identity" box (e.g. after clicking Add listing without one). */
  highlightIdentitySetup?: boolean;
  /** Monotonic trigger to re-focus/scroll when the user clicks Add listing repeatedly. */
  highlightNonce?: number;
}

export const SellerVaultCard: React.FC<SellerVaultCardProps> = ({
  browserVault,
  listingCount,
  vaultSettingsOpen,
  vaultInitBusy,
  creatorNameDraft,
  payoutDraft,
  tipAddressDraft,
  domainDraft,
  nostrNpubDraft,
  expectedReplyHoursDraft,
  manualRefundHoursDraft,
  nostrBusy,
  profileSaving,
  creatorLinkUrlDraft,
  domainBusy,
  domainVerification,
  connectedWallet,
  chain = 'bch',
  network = 'chipnet',
  walletPayoutXpub,
  onOpenWalletConnect,
  onToggleSettings,
  onCreateVault,
  onCreatorNameChange,
  onPayoutChange,
  onTipAddressChange,
  onDomainChange,
  onNostrNpubChange,
  onExpectedReplyHoursChange,
  onManualRefundHoursChange,
  onSignNostrNip07,
  onCreatorLinkUrlChange,
  onSaveProfile,
  onCheckDomain,
  onRestoreFromPhrase,
  onResetWithNewPhrase,
  onExportLegacyJson,
  onImportLegacyJson,
  highlightIdentitySetup = false,
  highlightNonce = 0,
}) => {
  const [activeDrawer, setActiveDrawer] = React.useState<'phrase' | 'restore' | 'server' | null>(
    null,
  );
  const [restoreOpen, setRestoreOpen] = React.useState(false);
  const [restoreDraft, setRestoreDraft] = React.useState('');
  const [switchPhraseDraft, setSwitchPhraseDraft] = React.useState('');
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const nameInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (!highlightIdentitySetup || browserVault) return;
    cardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    nameInputRef.current?.focus();
  }, [highlightIdentitySetup, highlightNonce, browserVault]);
  const toggleDrawer = (drawer: 'phrase' | 'restore' | 'server') => {
    setActiveDrawer((current) => (current === drawer ? null : drawer));
  };
  const hasNip07 = typeof window !== 'undefined' && Boolean(window.nostr?.signEvent);
  const preferredWalletPayout = walletPayoutXpub || connectedWallet?.address || null;
  const normalizedDomain = normalizeDomainInput(domainDraft);
  const domainOk = isValidDomain(normalizedDomain);
  const domainRecordName = domainOk ? domainTxtRecordName(normalizedDomain) : '';
  const domainRecordValue =
    browserVault && domainOk ? domainTxtRecordValue(browserVault.identity.creator_id) : '';
  const resolvedIndexerUrl =
    INDEXER_URL.trim() ||
    (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4787');
  const payoutEnv = browserVault?.payoutXpub
    ? `HASHWICK_PAYOUT_XPUB=${browserVault.payoutXpub}`
    : browserVault?.payoutAddress
      ? `HASHWICK_PAYOUT_ADDRESS=${browserVault.payoutAddress}`
      : 'HASHWICK_PAYOUT_XPUB="<your xpub or address>"';
  const legacyBackupFileName = `hashwick-seller-backup-${
    browserVault?.identity.creator_id.slice(0, 10) ?? 'seller'
  }.json`;
  const hasRecoveryPhrase = Boolean(browserVault?.recoveryPhrase);
  const chainEnv =
    chain === 'kaspa' ? `HASHWICK_CHAIN=kaspa HASHWICK_NETWORK=${network} ` : '';
  const ticker = chainTicker(chain);
  const refundOptions = chain === 'kaspa' ? KASPA_REFUND_TIMEOUT_OPTIONS : REFUND_TIMEOUT_OPTIONS;
  const refundFallbackLabel =
    manualRefundHoursDraft != null
      ? formatRefundWindow(hoursToRefundBlocks(manualRefundHoursDraft, chain), chain)
      : '';
  const refundBelowReply =
    expectedReplyHoursDraft != null &&
    manualRefundHoursDraft != null &&
    manualRefundHoursDraft < expectedReplyHoursDraft;
  const instantServerCommand = hasRecoveryPhrase
    ? `${chainEnv}HASHWICK_INDEXER_URL=${resolvedIndexerUrl} HASHWICK_SELLER_PHRASE="<your 24-word recovery phrase>" ${payoutEnv} node apps/seller-daemon/dist/cli.js`
    : `${chainEnv}HASHWICK_INDEXER_URL=${resolvedIndexerUrl} node apps/seller-daemon/dist/cli.js --vault ${legacyBackupFileName}`;
  const recoveryWords = browserVault?.recoveryPhrase
    ? browserVault.recoveryPhrase.split(' ')
    : [];
  const restoreWordCount = restoreDraft.trim() ? restoreDraft.trim().split(/\s+/).length : 0;
  const switchWordCount = switchPhraseDraft.trim()
    ? switchPhraseDraft.trim().split(/\s+/).length
    : 0;
  const handleRestoreSubmit = async (phrase: string, onDone?: () => void) => {
    const ok = await onRestoreFromPhrase(phrase);
    if (ok) onDone?.();
  };
  const domainStatusClass =
    domainVerification?.status === 'verified'
      ? 'text-[var(--hw-verified)]'
      : domainVerification?.status === 'unverified'
        ? 'text-[var(--hw-ink-muted)]'
        : 'text-[var(--hw-warning)]';
  const showIdentityHighlight = highlightIdentitySetup && !browserVault;
  return (
      <div
        ref={cardRef}
        className={`rounded-2xl border bg-[var(--hw-surface)] overflow-hidden transition-all ${
          showIdentityHighlight
            ? 'border-[var(--hw-accent)] ring-2 ring-[var(--hw-accent)]/35 shadow-[0_0_0_4px_var(--hw-accent-soft)]'
            : 'border-[var(--hw-border)]'
        }`}
      >
        <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          {browserVault ? (
            <>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)] shrink-0" />
                  <span className="text-base font-bold text-[var(--hw-ink)] truncate">
                    {browserVault.creatorName}
                  </span>
                  <span className="rounded-full px-2.5 py-0.5 font-mono-code text-sm font-medium bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]">
                    {listingCount ?? Object.keys(browserVault.catalog).length} listing
                    {(listingCount ?? Object.keys(browserVault.catalog).length) === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <CopyableHash
                    label="ID:"
                    value={browserVault.identity.creator_id}
                    head={10}
                    tail={6}
                  />
                  {browserVault.payoutXpub ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-sm font-medium bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]">
                      Fresh payout address per sale
                    </span>
                  ) : (
                    browserVault.payoutAddress && (
                      <CopyableHash
                        label="Payout:"
                        value={browserVault.payoutAddress}
                        head={14}
                        tail={6}
                      />
                    )
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={onToggleSettings}
                className={`inline-flex items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-sm font-semibold border transition-colors shrink-0 cursor-pointer ${
                  vaultSettingsOpen
                    ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                    : 'border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
                }`}
              >
                <Settings className="h-3.5 w-3.5" />
                Settings &amp; Backup
                {vaultSettingsOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            </>
          ) : (
            <div className="w-full space-y-4">
              {showIdentityHighlight && (
                <div
                  role="alert"
                  className="rounded-xl border border-[var(--hw-accent)]/35 bg-[var(--hw-accent-soft)] px-3.5 py-2.5 text-sm font-medium text-[var(--hw-ink)]"
                >
                  Create or restore your seller identity below before adding a listing.
                </div>
              )}
              <form
                className="w-full flex flex-col lg:flex-row lg:items-end gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  onCreateVault();
                }}
              >
                <div className="flex-1 space-y-3">
                  <div>
                    <div className="text-sm font-bold text-[var(--hw-ink)]">
                      Create your seller identity
                    </div>
                    <p className="mt-0.5 text-sm text-[var(--hw-ink-muted)]">
                      Choose the public name buyers will see.
                    </p>
                  </div>
                  <div className="max-w-md space-y-1.5">
                    <label
                      htmlFor="seller-name"
                      className="block text-sm font-medium text-[var(--hw-ink-muted)]"
                    >
                      Seller name
                    </label>
                    <input
                      ref={nameInputRef}
                      id="seller-name"
                      type="text"
                      value={creatorNameDraft}
                      onChange={(event) => onCreatorNameChange(event.target.value)}
                      placeholder="Your name or studio"
                      required
                      maxLength={80}
                      autoComplete="nickname"
                      className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="submit"
                    disabled={vaultInitBusy || !creatorNameDraft.trim()}
                    className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                  >
                    {vaultInitBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <KeyRound className="h-3.5 w-3.5" />
                    )}
                    Create identity
                  </button>
                  <button
                    type="button"
                    onClick={() => setRestoreOpen((open) => !open)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                    aria-expanded={restoreOpen}
                  >
                    Restore with phrase
                  </button>
                </div>
              </form>

              {restoreOpen && (
                <form
                  className="space-y-3 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleRestoreSubmit(restoreDraft, () => {
                      setRestoreOpen(false);
                      setRestoreDraft('');
                    });
                  }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <label className="block text-sm font-semibold text-[var(--hw-ink)]">
                      Recovery phrase
                    </label>
                    <span className="text-sm text-[var(--hw-ink-faint)]">
                      {restoreWordCount} / 24 words
                    </span>
                  </div>
                  <textarea
                    rows={3}
                    value={restoreDraft}
                    onChange={(event) => setRestoreDraft(event.target.value)}
                    placeholder="Paste your 24-word recovery phrase…"
                    className="hw-input w-full rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={vaultInitBusy || restoreWordCount !== 24}
                      className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                    >
                      {vaultInitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Restore identity
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRestoreOpen(false);
                        setRestoreDraft('');
                      }}
                      className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <label className="ml-auto text-sm text-[var(--hw-ink-faint)] hover:text-[var(--hw-accent)] cursor-pointer">
                      Or import JSON
                      <input
                        type="file"
                        accept="application/json,.json"
                        className="hidden"
                        onChange={(e) => {
                          onImportLegacyJson(e.target.files?.[0] ?? null);
                          e.target.value = '';
                          setRestoreOpen(false);
                        }}
                      />
                    </label>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>

        {browserVault && vaultSettingsOpen && (
          <div className="border-t border-[var(--hw-border)] bg-[var(--hw-bg)]/50 px-5 py-5 space-y-5">
            <form onSubmit={onSaveProfile} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Seller name
                  </label>
                  <input
                    type="text"
                    value={creatorNameDraft}
                    onChange={(e) => onCreatorNameChange(e.target.value)}
                    required
                    maxLength={80}
                    className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                      {ticker} payout (private)
                    </label>
                    {connectedWallet && payoutDraft !== preferredWalletPayout && preferredWalletPayout && (
                      <button
                        type="button"
                        onClick={() => onPayoutChange(preferredWalletPayout)}
                        className="text-sm text-[var(--hw-accent)] hover:underline cursor-pointer"
                      >
                        Use connected wallet
                      </button>
                    )}
                    {!connectedWallet && onOpenWalletConnect && (
                      <button
                        type="button"
                        onClick={onOpenWalletConnect}
                        className="text-sm text-[var(--hw-accent)] hover:underline cursor-pointer"
                      >
                        Connect wallet
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={payoutDraft}
                    onChange={(e) => onPayoutChange(e.target.value)}
                    placeholder={
                      chain === 'kaspa'
                        ? network === 'mainnet'
                          ? 'kaspa:q... or kpub...'
                          : 'kaspatest:q... or ktub...'
                        : 'xpub... / tpub... (recommended) or bchtest:q...'
                    }
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                  {isValidHdXpub(payoutDraft) && (
                    <p className="text-sm text-[var(--hw-ink-faint)]">
                      A fresh address will be used for every sale.
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                      Expected reply time
                    </label>
                    <select
                      value={expectedReplyHoursDraft ?? ''}
                      onChange={(event) =>
                        onExpectedReplyHoursChange(
                          event.target.value ? Number(event.target.value) : null,
                        )
                      }
                      className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                    >
                      <option value="">Not set</option>
                      {EXPECTED_REPLY_HOUR_OPTIONS.map((opt) => (
                        <option key={opt.hours} value={opt.hours}>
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
                      value={manualRefundHoursDraft != null ? String(manualRefundHoursDraft) : ''}
                      onChange={(event) =>
                        onManualRefundHoursChange(
                          event.target.value ? Number(event.target.value) : null,
                        )
                      }
                      className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                    >
                      <option value="">Not set</option>
                      {manualRefundHoursDraft != null &&
                        !refundOptions.some(
                          (opt) => Number(opt.hours) === manualRefundHoursDraft,
                        ) && <option value={manualRefundHoursDraft}>{refundFallbackLabel}</option>}
                      {refundOptions.map((opt) => (
                        <option key={opt.hours} value={opt.hours}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {refundBelowReply && (
                  <p className="text-sm text-[var(--hw-warning)]">
                    Refund timeout must be at least your expected reply time.
                  </p>
                )}
                <p className="text-sm text-[var(--hw-ink-faint)]">
                  Applies to all listings. Paid listings auto-hide if you're offline for 5x your
                  reply time (max 3 months).
                </p>
              </div>

              <div className="space-y-2">
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                  Verified domain (optional)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={domainDraft}
                    onChange={(event) => onDomainChange(event.target.value)}
                    placeholder="example.com"
                    className="hw-input flex-1 rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                  />
                  <button
                    type="button"
                    onClick={onCheckDomain}
                    disabled={domainBusy || !domainOk}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer shrink-0"
                  >
                    {domainBusy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-4 w-4" />
                    )}
                    Check DNS
                  </button>
                </div>

                {domainOk ? (
                  <div className="space-y-2.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3.5">
                    <p className="text-sm font-semibold text-[var(--hw-ink)]">
                      Add this DNS TXT record
                    </p>
                    <DnsRecordRow label="Name" value={domainRecordName} />
                    <DnsRecordRow label="Value" value={domainRecordValue} />
                    <p className="text-sm text-[var(--hw-ink-faint)]">
                      Add this DNS TXT record, then click Save Changes. Updates all your listings
                      immediately.
                    </p>
                    {domainVerification && (
                      <p className={`text-sm font-medium ${domainStatusClass}`}>
                        {domainVerification.message}
                      </p>
                    )}
                  </div>
                ) : domainDraft.trim() ? (
                  <p className="text-sm text-[var(--hw-warning)]">
                    Enter a valid domain such as example.com (no path or port).
                  </p>
                ) : null}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                      Nostr npub (optional)
                    </label>
                    {browserVault.nostrAttestation && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-verified-soft)] px-2 py-0.5 text-sm font-medium text-[var(--hw-verified)]">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        Verified
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={nostrNpubDraft}
                      onChange={(event) => onNostrNpubChange(event.target.value)}
                      placeholder="npub1..."
                      className="hw-input flex-1 rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                    />
                    <button
                      type="button"
                      onClick={onSignNostrNip07}
                      disabled={nostrBusy}
                      title={
                        hasNip07
                          ? 'Sign mutual BIP-340 Nostr attestation with your NIP-07 extension'
                          : 'Requires a NIP-07 browser extension such as Alby or nos2x'
                      }
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 cursor-pointer shrink-0"
                    >
                      {nostrBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                      )}
                      Sign with extension
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Profile link (optional)
                  </label>
                  <input
                    type="url"
                    value={creatorLinkUrlDraft}
                    onChange={(event) => onCreatorLinkUrlChange(event.target.value)}
                    placeholder="https://github.com/yourhandle"
                    className="hw-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                  Public tip {ticker} address (optional)
                </label>
                <input
                  type="text"
                  value={tipAddressDraft}
                  onChange={(event) => onTipAddressChange(event.target.value)}
                  placeholder={
                    chain === 'kaspa'
                      ? network === 'mainnet'
                        ? 'kaspa:q...'
                        : 'kaspatest:q...'
                      : 'bitcoincash:q... or bchtest:q...'
                  }
                  className="hw-input w-full rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                />
                {tipAddressDraft.trim() && !isValidChainAddress(tipAddressDraft, chain, network) && (
                  <p className="text-sm text-[var(--hw-warning)]">
                    Enter a valid {chain === 'kaspa' ? 'Kaspa' : 'BCH'} tip address.
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--hw-border)]">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => toggleDrawer('phrase')}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border transition-colors cursor-pointer ${
                      activeDrawer === 'phrase'
                        ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                        : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
                    }`}
                    aria-expanded={activeDrawer === 'phrase'}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    View Recovery Phrase
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleDrawer('restore')}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border transition-colors cursor-pointer ${
                      activeDrawer === 'restore'
                        ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                        : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
                    }`}
                    aria-expanded={activeDrawer === 'restore'}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restore phrase
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleDrawer('server')}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-semibold border transition-colors cursor-pointer ${
                      activeDrawer === 'server'
                        ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                        : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)]'
                    }`}
                    aria-expanded={activeDrawer === 'server'}
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    Seller server setup
                    {activeDrawer === 'server' ? (
                      <ChevronUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>

                <button
                  type="submit"
                  disabled={profileSaving}
                  className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  {profileSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {profileSaving ? 'Saving…' : 'Save Changes'}
                </button>
              </div>

              {activeDrawer === 'phrase' && (
                <div className="space-y-3 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3.5">
                  {browserVault.recoveryPhrase ? (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm text-[var(--hw-ink-muted)]">
                          Save these 24 words to restore this identity on any browser or run a
                          seller server.
                        </p>
                        <CopyButton value={browserVault.recoveryPhrase} label="Copy phrase" />
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {recoveryWords.map((word, index) => (
                          <div
                            key={`${index}-${word}`}
                            className="flex items-baseline gap-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5"
                          >
                            <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                              {index + 1}.
                            </span>
                            <span className="font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
                              {word}
                            </span>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="text-sm text-[var(--hw-ink-muted)]">
                        This identity was created before recovery phrases existed.
                      </p>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={onExportLegacyJson}
                          className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                        >
                          Export JSON
                        </button>
                        <button
                          type="button"
                          disabled={vaultInitBusy}
                          onClick={onResetWithNewPhrase}
                          className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                        >
                          {vaultInitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          Create new identity
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {activeDrawer === 'restore' && (
                <div className="space-y-2.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-sm text-[var(--hw-warning)]">
                      Restoring replaces the seller identity stored in this browser.
                    </p>
                    <span className="shrink-0 text-sm text-[var(--hw-ink-faint)]">
                      {switchWordCount} / 24 words
                    </span>
                  </div>
                  <textarea
                    rows={3}
                    value={switchPhraseDraft}
                    onChange={(event) => setSwitchPhraseDraft(event.target.value)}
                    placeholder="Paste your 24-word recovery phrase…"
                    className="hw-input w-full rounded-xl px-3.5 py-2.5 font-mono-code text-sm"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={vaultInitBusy || switchWordCount !== 24}
                      onClick={() => {
                        void handleRestoreSubmit(switchPhraseDraft, () => {
                          setActiveDrawer(null);
                          setSwitchPhraseDraft('');
                        });
                      }}
                      className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                    >
                      {vaultInitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Restore identity
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveDrawer(null);
                        setSwitchPhraseDraft('');
                      }}
                      className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <label className="ml-auto text-sm text-[var(--hw-ink-faint)] hover:text-[var(--hw-accent)] cursor-pointer">
                      Or import JSON
                      <input
                        type="file"
                        accept="application/json,.json"
                        className="hidden"
                        onChange={(e) => {
                          onImportLegacyJson(e.target.files?.[0] ?? null);
                          e.target.value = '';
                          setActiveDrawer(null);
                        }}
                      />
                    </label>
                  </div>
                </div>
              )}

              {activeDrawer === 'server' && (
                <div className="space-y-2.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3.5">
                  <p className="text-sm text-[var(--hw-ink-muted)]">
                    {hasRecoveryPhrase
                      ? 'Run the command below to start the seller server. Replace the placeholder with your recovery phrase.'
                      : 'Run the command below to start the seller server using your exported JSON backup.'}
                  </p>
                  <div className="flex items-start gap-2">
                    <code className="min-w-0 flex-1 break-all rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5 font-mono-code text-sm text-[var(--hw-ink)]">
                      {instantServerCommand}
                    </code>
                    <CopyButton value={instantServerCommand} />
                  </div>
                </div>
              )}
            </form>
          </div>
        )}
      </div>
  );
};
