import React, { useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileArchive,
  Hourglass,
  Loader2,
  Shield,
  Upload,
  Zap,
} from 'lucide-react';
import { Category, FulfillmentKind, STOREFRONT_INFO } from '../data/listings';
import { publishListingLive } from '../lib/liveApi';
import { wasmCrypto } from '../lib/wasmCrypto';

interface PublishPageProps {
  liveMode?: boolean;
  onPublished?: () => Promise<void>;
  onOpenListing?: (listingId: string) => void;
  onBack: () => void;
}

const PUBLISH_CATEGORIES: Array<Exclude<Category, 'All'>> = [
  'Music',
  'Books & Zines',
  'Software',
  'Datasets',
  'Audio & Samples',
];

export const PublishPage: React.FC<PublishPageProps> = ({
  liveMode = false,
  onPublished,
  onOpenListing,
  onBack,
}) => {
  const [title, setTitle] = useState('Midnight Circuitry (FLAC Edition)');
  const [category, setCategory] = useState<Exclude<Category, 'All'>>('Music');
  const [subtitle, setSubtitle] = useState('Direct DRM-free master release encrypted locally.');
  const [description, setDescription] = useState(
    'Published directly on Bitcoin Cash with post-quantum ML-DSA-65 creator identity and AES-256-GCM archive encryption.',
  );
  const [priceBch, setPriceBch] = useState('0.00005');
  const [fulfillmentKind, setFulfillmentKind] = useState<FulfillmentKind>('manual');
  const [manualTypicalWait, setManualTypicalWait] = useState('~6 hours');
  const [maxRefundHours, setMaxRefundHours] = useState('72');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [working, setWorking] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [livePublish, setLivePublish] = useState<{
    listingId?: string;
    creatorId: string;
    hMaster: string;
    ciphertextSha256: string;
    sigPreview: string;
    anchorTxId?: string;
  } | null>(null);

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setWorking(true);
    setPublishError(null);
    try {
      const fileBytes = selectedFile
        ? new Uint8Array(await selectedFile.arrayBuffer())
        : new TextEncoder().encode(`Hashwick release package: ${title} (${priceBch} BCH)\n`);
      const fileName = selectedFile?.name ?? 'release-master.txt';

      if (liveMode) {
        const priceSats = Math.max(2000, Math.round(Number(priceBch || '0.00005') * 1e8));
        let bin = '';
        for (let i = 0; i < fileBytes.length; i++) {
          bin += String.fromCharCode(fileBytes[i]);
        }
        const res = await publishListingLive({
          title,
          subtitle: subtitle.trim() || `DRM-free direct release (${fileName})`,
          description:
            description.trim() ||
            `Published live on BCH with post-quantum ML-DSA-65 signature and AES-256-GCM encryption.`,
          category,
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
          listingId: res.listingId,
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
    <div className="space-y-8">
      {/* Page Top Header */}
      <div className="space-y-2 pb-6 border-b border-[var(--hw-border)]">
        <button
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] transition-colors cursor-pointer"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Marketplace
        </button>
        <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
          Publish a Digital Good
        </h1>
        <p className="text-sm text-[var(--hw-ink-muted)]">
          Encrypt locally with AES-256-GCM, sign with your post-quantum ML-DSA-65 identity, and
          anchor directly on Bitcoin Cash.
        </p>
      </div>

      {submitted ? (
        <div className="max-w-2xl rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-8 space-y-5">
          <div className="flex items-center gap-2.5 text-[var(--hw-verified)] font-bold text-base">
            <CheckCircle2 className="h-5 w-5 shrink-0" />
            {livePublish?.anchorTxId
              ? 'Published Live on Bitcoin Cash!'
              : 'Listing Anchor Ready (Browser WASM Preview)'}
          </div>

          {livePublish?.anchorTxId && (
            <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 font-mono-code text-xs text-[var(--hw-verified)] break-all">
              BCH OP_RETURN Anchor Tx: {livePublish.anchorTxId}
            </div>
          )}

          <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-4 font-mono-code text-xs space-y-2 text-[var(--hw-ink-muted)]">
            <div>
              1. Encrypted archive locally with AES-256-GCM → H(C):{' '}
              <span className="text-[var(--hw-ink)]">
                {livePublish ? `${livePublish.ciphertextSha256.slice(0, 22)}…` : 'verified'}
              </span>
            </div>
            <div>
              2. ML-DSA-65 identity:{' '}
              <span className="text-[var(--hw-verified)]">
                {livePublish ? `${livePublish.creatorId.slice(0, 26)}…` : 'hwk1…'}
              </span>
            </div>
            <div>3. Signed listing with ML-DSA-65 ({livePublish?.sigPreview ?? 'verified'})</div>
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
              • Output 1: {STOREFRONT_INFO.listingFeeBch} BCH → {STOREFRONT_INFO.name} fee address
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            {livePublish?.listingId && onOpenListing && (
              <button
                onClick={() => onOpenListing(livePublish.listingId!)}
                className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
              >
                View Live Listing
              </button>
            )}
            <button
              onClick={onBack}
              className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
            >
              Return to Marketplace
            </button>
            <button
              onClick={() => setSubmitted(false)}
              className="rounded-xl px-4 py-2.5 text-xs font-semibold border border-[var(--hw-border)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
            >
              Publish Another
            </button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={(e) => void handlePublish(e)}
          className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start"
        >
          {/* Left Form Column */}
          <div className="lg:col-span-7 space-y-6">
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
              <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                Release Details
              </h2>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-4">
                <div className="sm:col-span-8">
                  <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Release Title
                  </label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
                <div className="sm:col-span-4">
                  <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Category
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as Exclude<Category, 'All'>)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  >
                    {PUBLISH_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1.5">
                  Short Subtitle
                </label>
                <input
                  type="text"
                  value={subtitle}
                  onChange={(e) => setSubtitle(e.target.value)}
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1.5">
                  Description
                </label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)] resize-y"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Price (BCH)
                  </label>
                  <input
                    type="text"
                    required
                    value={priceBch}
                    onChange={(e) => setPriceBch(e.target.value)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Digital Good File
                  </label>
                  <label className="flex items-center gap-2.5 rounded-xl border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)]/60 px-3.5 py-2.5 text-xs text-[var(--hw-ink-muted)] cursor-pointer hover:border-[var(--hw-accent)]">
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
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
              <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                How will you fulfill orders?
              </h2>
              <div className="grid grid-cols-1 gap-2.5">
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
                    desc: 'Run the Hashwick daemon to deliver keys immediately after a 3.5-second DSProof check. Best for lower-priced items.',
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
                      className={`text-left rounded-xl border p-4 transition-colors cursor-pointer ${
                        active
                          ? 'border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]'
                          : 'border-[var(--hw-border)] bg-[var(--hw-bg)] hover:border-[var(--hw-border-strong)]'
                      }`}
                    >
                      <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-[var(--hw-ink)]">
                        <Icon className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                        {opt.title}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-[var(--hw-ink-muted)]">
                        {opt.desc}
                      </p>
                    </button>
                  );
                })}
              </div>

              {fulfillmentKind === 'manual' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                  <div>
                    <label className="block text-xs text-[var(--hw-ink-muted)] mb-1.5">
                      Typical response time
                    </label>
                    <select
                      value={manualTypicalWait}
                      onChange={(e) => setManualTypicalWait(e.target.value)}
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-2 text-xs text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                    >
                      <option value="~2 hours">Usually ~2 hours</option>
                      <option value="~6 hours">Usually ~6 hours</option>
                      <option value="~12 hours">Usually ~12 hours</option>
                      <option value="~24 hours">Usually ~24 hours</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-[var(--hw-ink-muted)] mb-1.5">
                      Buyer auto-refund after
                    </label>
                    <select
                      value={maxRefundHours}
                      onChange={(e) => setMaxRefundHours(e.target.value)}
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-2 text-xs text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                    >
                      <option value="24">24 hours (144 blocks)</option>
                      <option value="48">48 hours (288 blocks)</option>
                      <option value="72">72 hours (432 blocks)</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Summary Sidebar */}
          <div className="lg:col-span-5 space-y-5 lg:sticky lg:top-24">
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
              <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                Publishing Summary
              </h2>

              <div className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Mode</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {liveMode ? 'Live BCH Anchor' : 'Browser WASM Preview'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">
                    Storefront fee ({STOREFRONT_INFO.name})
                  </span>
                  <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {STOREFRONT_INFO.listingFeeBch} BCH (~${STOREFRONT_INFO.listingFeeUsd.toFixed(2)})
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Platform cut on future sales</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-verified)]">
                    0% forever
                  </span>
                </div>
              </div>

              <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-4 space-y-1.5 font-mono-code text-[11px] text-[var(--hw-ink-muted)]">
                <div className="text-[var(--hw-ink)] font-semibold mb-1">
                  Cryptographic Pipeline:
                </div>
                <div>• Chunked AES-256-GCM encryption</div>
                <div>• ML-DSA-65 post-quantum listing signature</div>
                <div>• BCH OP_RETURN &quot;HWK1&quot; anchor commitment</div>
                {fulfillmentKind === 'manual' && <div>• Pre-signs 3 single-use KKW PQ offers</div>}
              </div>

              <p className="text-[11px] text-[var(--hw-ink-faint)] leading-relaxed flex items-start gap-2">
                <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                <span>
                  Non-refundable anti-spam &amp; moderation fee paid in the BCH{' '}
                  <code className="font-mono-code">OP_RETURN</code> anchor transaction. Subsequent
                  listing revisions by the same ML-DSA-65 identity are free.
                </span>
              </p>

              {publishError && (
                <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-xs text-[var(--hw-warning)]">
                  {publishError}
                </div>
              )}

              <button
                type="submit"
                disabled={working}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
              >
                {working ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                {working
                  ? liveMode
                    ? 'Encrypting, Signing & Anchoring…'
                    : 'Running ML-DSA-65 & AES-256-GCM…'
                  : liveMode
                    ? 'Encrypt, Sign & Publish Live'
                    : 'Encrypt, Sign & Preview Anchor Tx'}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
};
