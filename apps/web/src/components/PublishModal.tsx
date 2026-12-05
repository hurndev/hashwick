import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  FileArchive,
  Hourglass,
  Shield,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { FulfillmentKind, STOREFRONT_INFO } from '../data/listings';
import { publishListingLive } from '../lib/liveApi';
import { wasmCrypto } from '../lib/wasmCrypto';

interface PublishModalProps {
  liveMode?: boolean;
  onPublished?: () => Promise<void>;
  onClose: () => void;
}

export const PublishModal: React.FC<PublishModalProps> = ({
  liveMode = false,
  onPublished,
  onClose,
}) => {
  const [title, setTitle] = useState('Midnight Circuitry (FLAC Edition)');
  const [priceBch, setPriceBch] = useState('0.00005');
  const [fulfillmentKind, setFulfillmentKind] = useState<FulfillmentKind>('manual');
  const [manualTypicalWait, setManualTypicalWait] = useState('~6 hours');
  const [maxRefundHours, setMaxRefundHours] = useState('72');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [working, setWorking] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [livePublish, setLivePublish] = useState<{
    creatorId: string;
    hMaster: string;
    ciphertextSha256: string;
    sigPreview: string;
    anchorTxId?: string;
  } | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleRealPublishPreview = async () => {
    setWorking(true);
    setPublishError(null);
    try {
      const fileBytes = selectedFile
        ? new Uint8Array(await selectedFile.arrayBuffer())
        : new TextEncoder().encode(`Hashwick release package: ${title} (${priceBch} BCH)\n`);
      const fileName = selectedFile?.name ?? 'release-master.txt';

      if (liveMode) {
        const priceSats = Math.max(2000, Math.round(Number(priceBch || '0.00005') * 1e8));
        // Base64-encode file for live publish endpoint
        let bin = '';
        for (let i = 0; i < fileBytes.length; i++) {
          bin += String.fromCharCode(fileBytes[i]);
        }
        const res = await publishListingLive({
          title,
          subtitle: `DRM-free direct release (${fileName})`,
          description: `Published live on BCH Chipnet with post-quantum ML-DSA-65 signature and AES-256-GCM encryption.`,
          category: 'Music',
          priceSats,
          fulfillmentMode: fulfillmentKind,
          typicalWaitLabel:
            fulfillmentKind === 'instant'
              ? '~5 seconds'
              : fulfillmentKind === 'next-block'
                ? '~10 minutes'
                : manualTypicalWait,
          refundTimeoutBlocks:
            fulfillmentKind === 'manual' ? Number(maxRefundHours) * 6 : 144,
          fileName,
          fileContentBase64: btoa(bin),
        });
        setLivePublish({
          creatorId: res.creatorId,
          hMaster: res.hMasterHex,
          ciphertextSha256: res.ciphertextSha256,
          sigPreview: 'ML-DSA-65 verified on indexer',
          anchorTxId: res.anchorTxId,
        });
        setSubmitted(true);
        if (onPublished) await onPublished();
        return;
      }

      const id = await wasmCrypto.generateIdentity();
      const enc = await wasmCrypto.encryptArchive(fileBytes);
      const sig = await wasmCrypto.sign(
        id.public_key_hex,
        id.secret_key_hex,
        new TextEncoder().encode(`${title}|${enc.ciphertext_sha256}|${enc.h_master_hex}`),
      );
      setLivePublish({
        creatorId: id.creator_id,
        hMaster: enc.h_master_hex,
        ciphertextSha256: enc.ciphertext_sha256,
        sigPreview: sig.signature_hex.slice(0, 28) + '…',
      });
      setSubmitted(true);
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 backdrop-blur-[2px] p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[92vh] sm:max-h-[90vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--hw-surface)] border border-[var(--hw-border)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--hw-border)]">
          <div>
            <h2 className="text-base font-semibold text-[var(--hw-ink)]">Publish a Digital Good</h2>
            <p className="text-xs text-[var(--hw-ink-muted)]">
              Sell with an automated server or manually right from your browser
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {submitted ? (
            <div className="py-4 space-y-4">
              <div className="flex items-center gap-2.5 text-[var(--hw-verified)] font-semibold text-sm">
                <CheckCircle2 className="h-5 w-5" />
                {livePublish?.anchorTxId
                  ? 'Published Live on BCH Chipnet!'
                  : 'Listing Anchor Ready (WASM Preview)'}
              </div>
              {livePublish?.anchorTxId && (
                <div className="rounded-lg bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-3.5 py-2 font-mono-code text-[11px] text-[var(--hw-verified)] break-all">
                  Chipnet OP_RETURN Anchor Tx: {livePublish.anchorTxId}
                </div>
              )}
              <div className="rounded-xl bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] p-4 font-mono-code text-[11px] space-y-1.5 text-[var(--hw-ink-muted)]">
                <div>
                  1. Encrypted archive locally with AES-256-GCM → H(C):{' '}
                  <span className="text-[var(--hw-ink)]">
                    {livePublish ? `${livePublish.ciphertextSha256.slice(0, 18)}…` : 'verified'}
                  </span>
                </div>
                <div>
                  2. Generated real ML-DSA-65 identity:{' '}
                  <span className="text-[var(--hw-verified)]">
                    {livePublish ? `${livePublish.creatorId.slice(0, 22)}…` : 'hwk1…'}
                  </span>
                </div>
                <div>
                  3. Signed listing with ML-DSA-65 ({livePublish?.sigPreview ?? 'verified'})
                </div>
                <div>
                  4. Fulfillment:{' '}
                  <span className="text-[var(--hw-ink)]">
                    {fulfillmentKind === 'manual'
                      ? `Manual (usually ${manualTypicalWait}, auto-refund ${maxRefundHours}h)`
                      : fulfillmentKind === 'instant'
                        ? 'Automated server · Instant 0-conf (auto-refund 24h)'
                        : 'Automated server · 1 block ~10m (auto-refund 24h)'}
                  </span>
                </div>
                <div>5. Built BCH anchor tx:</div>
                <div className="pl-3 text-[var(--hw-ink)]">
                  • Output 0: OP_RETURN &quot;HWK1&quot; &lt;creator_id_20B&gt; &lt;listing_sha256&gt;
                </div>
                <div className="pl-3 text-[var(--hw-ink)]">
                  • Output 1: {STOREFRONT_INFO.listingFeeBch} BCH → {STOREFRONT_INFO.name} fee
                  address
                </div>
              </div>
              <button
                onClick={() => {
                  setSubmitted(false);
                  onClose();
                }}
                className="w-full rounded-xl py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
              >
                Done
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1">
                    Release Title
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1">
                      Price (BCH)
                    </label>
                    <input
                      type="text"
                      value={priceBch}
                      onChange={(e) => setPriceBch(e.target.value)}
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1">
                      Digital Good File
                    </label>
                    <label className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)]/60 px-3 py-2 text-xs text-[var(--hw-ink-muted)] cursor-pointer hover:border-[var(--hw-accent)]">
                      <FileArchive className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                      <span className="truncate">
                        {selectedFile ? selectedFile.name : 'Choose file (or default sample)'}
                      </span>
                      <input
                        type="file"
                        className="hidden"
                        onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                      />
                    </label>
                  </div>
                </div>
              </div>

              {/* 3-Way Fulfillment Mode Picker */}
              <div className="space-y-2">
                <label className="block text-xs font-medium text-[var(--hw-ink-muted)]">
                  How will you fulfill orders?
                </label>
                <div className="grid grid-cols-1 gap-2">
                  {[
                    {
                      id: 'manual' as FulfillmentKind,
                      icon: Hourglass,
                      title: 'Manual — No server required',
                      desc: 'Approve & claim pending orders whenever you next open Hashwick. Unfilled orders auto-refund buyers after your max timeout.',
                    },
                    {
                      id: 'instant' as FulfillmentKind,
                      icon: Zap,
                      title: 'Automated Server — Instant (~5 sec, 0-conf)',
                      desc: 'Run the Hashwick daemon to deliver keys immediately after a 3-second DSProof check. Best for lower-priced items.',
                    },
                    {
                      id: 'next-block' as FulfillmentKind,
                      icon: Clock,
                      title: 'Automated Server — Next Block (~10 min, 1-conf)',
                      desc: 'Run the Hashwick daemon and wait for 1 BCH confirmation before releasing keys. Best for higher-value releases.',
                    },
                  ].map((opt) => {
                    const Icon = opt.icon;
                    const active = fulfillmentKind === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setFulfillmentKind(opt.id)}
                        className={`text-left rounded-xl border p-3 transition-colors cursor-pointer ${
                          active
                            ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]'
                            : 'border-[var(--hw-border)] bg-[var(--hw-bg)] hover:border-[var(--hw-border-strong)]'
                        }`}
                      >
                        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--hw-ink)]">
                          <Icon className="h-3.5 w-3.5 text-[var(--hw-accent)] shrink-0" />
                          {opt.title}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-[var(--hw-ink-muted)]">
                          {opt.desc}
                        </p>
                      </button>
                    );
                  })}
                </div>

                {fulfillmentKind === 'manual' && (
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="block text-[11px] text-[var(--hw-ink-muted)] mb-1">
                        Typical response time
                      </label>
                      <select
                        value={manualTypicalWait}
                        onChange={(e) => setManualTypicalWait(e.target.value)}
                        className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5 text-xs text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                      >
                        <option value="~2 hours">Usually ~2 hours</option>
                        <option value="~6 hours">Usually ~6 hours</option>
                        <option value="~12 hours">Usually ~12 hours</option>
                        <option value="~24 hours">Usually ~24 hours</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--hw-ink-muted)] mb-1">
                        Buyer auto-refund after
                      </label>
                      <select
                        value={maxRefundHours}
                        onChange={(e) => setMaxRefundHours(e.target.value)}
                        className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5 text-xs text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                      >
                        <option value="24">24 hours (144 blocks)</option>
                        <option value="48">48 hours (288 blocks)</option>
                        <option value="72">72 hours (432 blocks)</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* Storefront Indexer Fee Summary */}
              <div className="rounded-xl bg-[var(--hw-surface-subtle)] border border-[var(--hw-border)] p-4 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--hw-ink-muted)]">
                    Storefront submission fee ({STOREFRONT_INFO.name})
                  </span>
                  <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {STOREFRONT_INFO.listingFeeBch} BCH (~${STOREFRONT_INFO.listingFeeUsd.toFixed(2)}
                    )
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[var(--hw-ink-muted)]">Platform cut on future sales</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-verified)]">
                    0% forever
                  </span>
                </div>
                <p className="pt-1.5 border-t border-[var(--hw-border)] text-[11px] text-[var(--hw-ink-faint)] leading-relaxed flex items-start gap-1.5">
                  <Shield className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>
                    Non-refundable anti-spam &amp; moderation fee paid in the BCH{' '}
                    <code className="font-mono-code">OP_RETURN</code> anchor transaction.
                  </span>
                </p>
              </div>

              {publishError && (
                <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2 text-xs text-[var(--hw-warning)]">
                  {publishError}
                </div>
              )}

              <button
                onClick={handleRealPublishPreview}
                disabled={working}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
              >
                <Upload className="h-4 w-4" />
                {working
                  ? liveMode
                    ? 'Encrypting, Signing & Anchoring on Chipnet…'
                    : 'Running ML-DSA-65 & AES-256-GCM in WASM…'
                  : liveMode
                    ? 'Encrypt, Sign & Publish Live on Chipnet'
                    : 'Encrypt, Sign & Preview Anchor Tx'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
