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
import { CopyableHash } from './CopyableHash';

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
  const [subtitle, setSubtitle] = useState('Direct DRM-free master release.');
  const [description, setDescription] = useState('');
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
            `Direct DRM-free digital release anchored on Bitcoin Cash.`,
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
          sigPreview: 'ML-DSA-65 verified',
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
      <div className="space-y-3 pb-6 border-b border-[var(--hw-border)]">
        <button
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>
        <div>
          <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
            Publish a Release
          </h1>
          <p className="mt-1 text-sm sm:text-base text-[var(--hw-ink-muted)]">
            Encrypt locally, sign with your creator key, and anchor on Bitcoin Cash.
          </p>
        </div>
      </div>

      {submitted ? (
        <div className="max-w-2xl rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-8 space-y-5">
          <div className="flex items-center gap-2.5 text-[var(--hw-verified)] font-bold text-lg">
            <CheckCircle2 className="h-5 w-5 shrink-0" />
            {livePublish?.anchorTxId ? 'Published on Bitcoin Cash' : 'Preview Anchor Built'}
          </div>

          {livePublish?.anchorTxId && (
            <CopyableHash
              variant="box"
              label="Anchor tx"
              value={livePublish.anchorTxId}
              defaultExpanded
              expandable={false}
              valueClassName="text-[var(--hw-verified)]"
            />
          )}

          <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-4 space-y-3 text-xs text-[var(--hw-ink-muted)]">
            {livePublish && (
              <div className="space-y-1">
                <div className="text-[var(--hw-ink-faint)]">Archive SHA-256</div>
                <CopyableHash
                  value={livePublish.ciphertextSha256}
                  defaultExpanded
                  expandable={false}
                  valueClassName="text-[var(--hw-ink)]"
                />
              </div>
            )}
            {livePublish && (
              <div className="space-y-1">
                <div className="text-[var(--hw-ink-faint)]">Creator ID</div>
                <CopyableHash
                  value={livePublish.creatorId}
                  defaultExpanded
                  expandable={false}
                  valueClassName="text-[var(--hw-verified)]"
                />
              </div>
            )}
            <div className="font-mono-code">
              <span className="text-[var(--hw-ink-faint)]">Delivery: </span>
              <span className="text-[var(--hw-ink)]">
                {fulfillmentKind === 'manual'
                  ? `Manual (${manualTypicalWait}, refund ${maxRefundHours}h)`
                  : fulfillmentKind === 'instant'
                    ? 'Instant 0-conf'
                    : 'Next block (1-conf)'}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            {livePublish?.listingId && onOpenListing && (
              <button
                onClick={() => onOpenListing(livePublish.listingId!)}
                className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
              >
                View Listing
              </button>
            )}
            <button
              onClick={onBack}
              className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
            >
              Back to Marketplace
            </button>
            <button
              onClick={() => setSubmitted(false)}
              className="rounded-xl px-4 py-2.5 text-sm font-medium border border-[var(--hw-border)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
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
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-5">
              <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Release Details</h2>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-4">
                <div className="sm:col-span-8">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Title
                  </label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
                <div className="sm:col-span-4">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Category
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as Exclude<Category, 'All'>)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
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
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                  Subtitle
                </label>
                <input
                  type="text"
                  value={subtitle}
                  onChange={(e) => setSubtitle(e.target.value)}
                  placeholder="One-line summary shown on the catalog card"
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                  Description
                </label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Optional release notes, tracklist, or license details…"
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)] resize-y"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Price (BCH)
                  </label>
                  <input
                    type="text"
                    required
                    value={priceBch}
                    onChange={(e) => setPriceBch(e.target.value)}
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    File
                  </label>
                  <label className="flex items-center gap-2.5 rounded-xl border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)]/60 px-4 py-2.5 text-sm text-[var(--hw-ink-muted)] cursor-pointer hover:border-[var(--hw-accent)]">
                    <FileArchive className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                    <span className="truncate">
                      {selectedFile ? selectedFile.name : 'Choose file…'}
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
              <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Order Fulfillment</h2>
              <div className="grid grid-cols-1 gap-3">
                {[
                  {
                    id: 'manual' as FulfillmentKind,
                    icon: Hourglass,
                    title: 'Manual (No server)',
                    desc: 'Claim orders when you open Hashwick. Unfilled orders auto-refund buyers after the timeout.',
                  },
                  {
                    id: 'instant' as FulfillmentKind,
                    icon: Zap,
                    title: 'Automated · Instant (~5s)',
                    desc: 'Seller daemon delivers immediately after a 3.5s 0-conf DSProof check.',
                  },
                  {
                    id: 'next-block' as FulfillmentKind,
                    icon: Clock,
                    title: 'Automated · Next Block (~10m)',
                    desc: 'Seller daemon waits for 1 BCH confirmation before releasing the decryption key.',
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
                      <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                        <Icon className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                        {opt.title}
                      </div>
                      <p className="mt-1 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                        {opt.desc}
                      </p>
                    </button>
                  );
                })}
              </div>

              {fulfillmentKind === 'manual' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                  <div>
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                      Typical response
                    </label>
                    <select
                      value={manualTypicalWait}
                      onChange={(e) => setManualTypicalWait(e.target.value)}
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                    >
                      <option value="~2 hours">Usually ~2 hours</option>
                      <option value="~6 hours">Usually ~6 hours</option>
                      <option value="~12 hours">Usually ~12 hours</option>
                      <option value="~24 hours">Usually ~24 hours</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                      Auto-refund after
                    </label>
                    <select
                      value={maxRefundHours}
                      onChange={(e) => setMaxRefundHours(e.target.value)}
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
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
          <div className="lg:col-span-5 lg:sticky lg:top-24">
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-5">
              <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Summary</h2>

              <div className="space-y-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Submission fee</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {STOREFRONT_INFO.listingFeeBch} BCH
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Sales cut</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-verified)]">
                    0% forever
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Encryption</span>
                  <span className="font-mono-code text-[var(--hw-ink)]">AES-256-GCM + ML-DSA</span>
                </div>
              </div>

              <p className="pt-3 border-t border-[var(--hw-border)] text-xs text-[var(--hw-ink-muted)] leading-relaxed flex items-start gap-2">
                <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                <span>
                  One-time anti-spam fee paid in the BCH anchor transaction. Updates by the same
                  creator key are free.
                </span>
              </p>

              {publishError && (
                <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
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
                    ? 'Publishing…'
                    : 'Encrypting & Signing…'
                  : liveMode
                    ? 'Encrypt & Publish Live'
                    : 'Encrypt & Preview'}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
};
