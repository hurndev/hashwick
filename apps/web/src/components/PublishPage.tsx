import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileArchive,
  FileText,
  Loader2,
  Music,
  Shield,
  Upload,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import { Category, STOREFRONT_INFO } from '../data/listings';
import { publishListingLive, type LiveIndexerInfo } from '../lib/liveApi';
import {
  ensureSellerVault,
  finalizeBrowserListingSubmission,
  loadSellerVault,
  prepareListingFromBrowserVault,
} from '../lib/sellerVault';
import { bchWalletConnector, type ConnectedWalletState } from '../lib/walletConnector';
import { wasmCrypto } from '../lib/wasmCrypto';
import { CopyableHash } from './CopyableHash';
import { CryptoProgressPanel } from './CryptoProgressPanel';

interface PublishPageProps {
  liveMode?: boolean;
  hasDevWallet?: boolean;
  connectedWallet?: ConnectedWalletState | null;
  indexerInfo?: LiveIndexerInfo | null;
  onOpenWalletConnect?: () => void;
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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export const PublishPage: React.FC<PublishPageProps> = ({
  liveMode = false,
  hasDevWallet = false,
  connectedWallet = null,
  indexerInfo = null,
  onOpenWalletConnect,
  onPublished,
  onOpenListing,
  onBack,
}) => {
  const [title, setTitle] = useState('Midnight Circuitry (FLAC Edition)');
  const [creatorName, setCreatorName] = useState(
    () => loadSellerVault()?.creatorName ?? 'Independent Creator',
  );
  const [payoutAddress, setPayoutAddress] = useState(
    () => connectedWallet?.address ?? loadSellerVault()?.payoutAddress ?? '',
  );
  const [category, setCategory] = useState<Exclude<Category, 'All'>>('Music');
  const [subtitle, setSubtitle] = useState('Direct DRM-free master listing.');
  const [description, setDescription] = useState('');
  const [priceBch, setPriceBch] = useState('0.00005');
  const [autoSpeed, setAutoSpeed] = useState<'instant' | 'next-block'>('instant');
  const [manualTypicalWait, setManualTypicalWait] = useState('~6 hours');
  const [maxRefundHours, setMaxRefundHours] = useState('48');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [previewFiles, setPreviewFiles] = useState<File[]>([]);
  const [submitted, setSubmitted] = useState(false);
  const [working, setWorking] = useState(false);
  const [workingLabel, setWorkingLabel] = useState('Adding listing…');
  const [encryptionProgress, setEncryptionProgress] = useState<{
    processedBytes: number;
    totalBytes: number;
  } | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [livePublish, setLivePublish] = useState<{
    listingId?: string;
    creatorId: string;
    hMaster: string;
    ciphertextSha256: string;
    sigPreview: string;
    anchorTxId?: string;
  } | null>(null);

  useEffect(() => {
    if (connectedWallet?.address && !payoutAddress.trim()) {
      setPayoutAddress(connectedWallet.address);
    }
  }, [connectedWallet?.address, payoutAddress]);

  const effectiveRefundTimeoutBlocks =
    autoSpeed === 'instant' ? 2 : Number(maxRefundHours) * 6;
  const submissionFeeBch =
    indexerInfo && indexerInfo.policy === 'fee'
      ? Number((indexerInfo.minFeeSats / 1e8).toFixed(6))
      : indexerInfo && indexerInfo.policy === 'free'
        ? 0
        : STOREFRONT_INFO.listingFeeBch;

  const previewKindFor = (file: File) =>
    file.type.startsWith('audio/')
      ? 'audio'
      : file.type === 'application/pdf'
        ? 'PDF'
        : 'file';

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setWorking(true);
    setPublishError(null);
    try {
      const fileSource = selectedFile
        ? selectedFile
        : new Blob(
            [new TextEncoder().encode(`Hashwick listing package: ${title} (${priceBch} BCH)\n`)],
            { type: 'text/plain' },
          );
      const fileName = selectedFile?.name ?? 'listing-master.txt';
      const priceSats = Math.max(2000, Math.round(Number(priceBch || '0.00005') * 1e8));

      // Path 1: Browser Seller Vault + Connected BCH Wallet (WizardConnect / WalletConnect — zero :4789 bridge!)
      if (liveMode && connectedWallet) {
        setWorkingLabel('Encrypting & signing in WASM…');
        const effectivePayout = payoutAddress.trim() || connectedWallet.address;
        const vault = await ensureSellerVault({
          creatorName,
          payoutAddress: effectivePayout,
        });
        const previewPayloads = await Promise.all(
          previewFiles.map(async (file) => ({
            title: file.name.replace(/\.[^.]+$/, '') || 'Free preview',
            bytes: new Uint8Array(await file.arrayBuffer()),
            mimeType: file.type || 'application/octet-stream',
          })),
        );
        const prepared = await prepareListingFromBrowserVault({
          vault,
          title,
          subtitle: subtitle.trim() || `DRM-free direct listing (${fileName})`,
          description:
            description.trim() || `Direct DRM-free digital listing anchored on Bitcoin Cash.`,
          category,
          priceSats,
          autoSpeed,
          typicalWaitLabel: manualTypicalWait,
          refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          fileName,
          fileSource,
          onEncryptionProgress: setEncryptionProgress,
          cover: coverFile
            ? {
                bytes: new Uint8Array(await coverFile.arrayBuffer()),
                mimeType: coverFile.type || 'image/jpeg',
              }
            : null,
          previews: previewPayloads,
          payoutAddress: effectivePayout,
          creatorName,
        });

        setWorkingLabel(`Confirm OP_RETURN anchor in ${connectedWallet.walletName}…`);
        const anchored = await bchWalletConnector.anchorListingWithConnectedWallet({
          creatorIdPrefixHex: prepared.creatorIdPrefixHex,
          listingSha256Hex: prepared.listingSha256,
          listingTitle: title,
          storefrontFeeAddress:
            indexerInfo?.policy === 'fee' ? indexerInfo.feeAddress : undefined,
          storefrontFeeSats:
            indexerInfo?.policy === 'fee' ? indexerInfo.minFeeSats : 0,
        });

        setWorkingLabel('Submitting listing to storefront…');
        const submittedRes = await finalizeBrowserListingSubmission({
          vault,
          prepared,
          anchorTxHex: anchored.signedTransaction,
          anchorTxId: anchored.txid,
        });

        setLivePublish({
          listingId: submittedRes.listingId,
          creatorId: vault.identity.creator_id,
          hMaster: prepared.catalogEntry.hMasterHex,
          ciphertextSha256: prepared.catalogEntry.ciphertextSha256,
          sigPreview: 'ML-DSA-65 verified (Browser Vault)',
          anchorTxId: submittedRes.anchorTxId,
        });
        setSubmitted(true);
        if (onPublished) await onPublished();
        return;
      }

      // Path 2: Local Dev Wallet Bridge fallback (when running `npm run dev:chipnet`)
      if (liveMode && hasDevWallet) {
        setWorkingLabel('Adding listing via local Chipnet dev wallet…');
        const fileBytes = new Uint8Array(await fileSource.arrayBuffer());
        const bin = bytesToBase64(fileBytes);
        const res = await publishListingLive({
          title,
          subtitle: subtitle.trim() || `DRM-free direct listing (${fileName})`,
          description:
            description.trim() || `Direct DRM-free digital listing anchored on Bitcoin Cash.`,
          category,
          priceSats,
          autoSpeed,
          typicalWaitLabel: manualTypicalWait,
          refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          fileName,
          fileContentBase64: bin,
          cover: coverFile
            ? {
                mimeType: coverFile.type || 'image/jpeg',
                contentBase64: bytesToBase64(new Uint8Array(await coverFile.arrayBuffer())),
              }
            : undefined,
          previews: await Promise.all(
            previewFiles.map(async (file) => ({
              title: file.name.replace(/\.[^.]+$/, '') || 'Free preview',
              mimeType: file.type || 'application/octet-stream',
              contentBase64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
            })),
          ),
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

      if (liveMode && !connectedWallet && !hasDevWallet) {
        onOpenWalletConnect?.();
        setPublishError(
          'Connect a BCH wallet (WizardConnect or WalletConnect) to sign the on-chain listing anchor.',
        );
        return;
      }

      setWorkingLabel('Encrypting & signing preview…');
      const fileBytes = new Uint8Array(await fileSource.arrayBuffer());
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
      setEncryptionProgress(null);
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
            Add listing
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
            {livePublish?.anchorTxId ? 'Listing added to Bitcoin Cash' : 'Preview Anchor Built'}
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

          <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-4 space-y-3 text-sm text-[var(--hw-ink-muted)]">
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
                {autoSpeed === 'instant' ? 'Instant 0-conf' : 'Next block (1-conf)'} when server is
                online · Manual ({manualTypicalWait}) when offline · Refund {maxRefundHours}h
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
              Add another listing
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
              <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Listing Details</h2>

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
                  placeholder="Optional listing notes, tracklist, or license details…"
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)] resize-y"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Creator Name
                  </label>
                  <input
                    type="text"
                    value={creatorName}
                    onChange={(e) => setCreatorName(e.target.value)}
                    placeholder="Your artist, studio, or pen name"
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    BCH Payout Address
                  </label>
                  <input
                    type="text"
                    value={payoutAddress}
                    onChange={(e) => setPayoutAddress(e.target.value)}
                    placeholder={
                      connectedWallet?.address || 'Auto-filled when wallet connected (bchtest:q...)'
                    }
                    className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                  />
                </div>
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

            {/* Cover Art & Free Previews */}
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-5">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-[var(--hw-ink)]">
                  Cover art &amp; free previews
                </h2>
                <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                  Optional public media. It is uploaded unencrypted, referenced by SHA-256 in the
                  signed listing, and served directly by the storefront. Buyers can audition or
                  read it before paying.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Cover image
                  </label>
                  <label className="flex items-center gap-2.5 rounded-xl border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)]/60 px-4 py-2.5 text-sm text-[var(--hw-ink-muted)] cursor-pointer hover:border-[var(--hw-accent)]">
                    <Upload className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                    <span className="truncate">
                      {coverFile ? coverFile.name : 'Choose PNG, JPG, or WebP…'}
                    </span>
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => setCoverFile(e.target.files?.[0] ?? null)}
                    />
                  </label>
                  {coverFile && (
                    <button
                      type="button"
                      onClick={() => setCoverFile(null)}
                      className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-warning)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                      Remove cover
                    </button>
                  )}
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Free preview files
                  </label>
                  <label className="flex items-center gap-2.5 rounded-xl border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)]/60 px-4 py-2.5 text-sm text-[var(--hw-ink-muted)] cursor-pointer hover:border-[var(--hw-accent)]">
                    <Upload className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                    <span className="truncate">
                      {previewFiles.length === 0
                        ? 'Choose audio or PDF files…'
                        : `${previewFiles.length} preview${previewFiles.length === 1 ? '' : 's'} selected`}
                    </span>
                    <input
                      type="file"
                      accept="audio/*,application/pdf"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        const files = Array.from(e.target.files ?? []);
                        setPreviewFiles((current) =>
                          [...current, ...files].slice(0, 8),
                        );
                        e.target.value = '';
                      }}
                    />
                  </label>
                  <p className="text-sm text-[var(--hw-ink-faint)]">
                    Up to 8 files. Audio previews play inline; PDFs open in a new tab.
                  </p>
                </div>
              </div>

              {previewFiles.length > 0 && (
                <div className="space-y-2">
                  {previewFiles.map((file, index) => {
                    const kind = previewKindFor(file);
                    const Icon = kind === 'audio' ? Music : FileText;
                    return (
                      <div
                        key={`${file.name}-${index}`}
                        className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2.5 text-sm text-[var(--hw-ink)]">
                          <Icon className="h-4 w-4 shrink-0 text-[var(--hw-accent)]" />
                          <span className="truncate font-medium">{file.name}</span>
                          <span className="font-mono-code text-[var(--hw-ink-faint)] shrink-0">
                            {formatFileSize(file.size)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewFiles((current) =>
                              current.filter((_, itemIndex) => itemIndex !== index),
                            )
                          }
                          className="rounded-lg p-1 text-[var(--hw-ink-muted)] hover:text-[var(--hw-warning)] cursor-pointer"
                          aria-label={`Remove ${file.name}`}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Unified Outbound Fulfillment Settings */}
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-[var(--hw-ink)]">Order Fulfillment</h2>
                <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                  Buyers can request orders anytime. Your listing switches to{' '}
                  <strong className="text-[var(--hw-ink)]">Instant</strong> while any authenticated
                  seller client is online and unlocked — this dashboard, the optional seller
                  server, or a compatible custom client. If it goes offline, new purchases revert
                  to Manual.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {[
                  {
                    id: 'instant' as const,
                    icon: Zap,
                    title: 'Instant · automatic',
                    desc: 'Fixed 2-block refund timeout. A valid sealed offer must arrive within 30 seconds before the buyer can fund.',
                  },
                  {
                    id: 'next-block' as const,
                    icon: Clock,
                    title: 'Next Block · 1-conf (~10m)',
                    desc: 'An online seller client waits for 1 BCH confirmation before claiming. Uses the longer refund timeout below.',
                  },
                ].map((opt) => {
                  const Icon = opt.icon;
                  const active = autoSpeed === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAutoSpeed(opt.id)}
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

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                <div>
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Offline manual reply time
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
                    Refund timeout
                  </label>
                  {autoSpeed === 'instant' ? (
                    <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)]">
                      2 blocks (~20 min) · fixed for Instant
                    </div>
                  ) : (
                    <select
                      value={maxRefundHours}
                      onChange={(e) => setMaxRefundHours(e.target.value)}
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                    >
                      <option value="24">24 hours (144 blocks)</option>
                      <option value="48">48 hours (288 blocks)</option>
                      <option value="72">72 hours (432 blocks)</option>
                    </select>
                  )}
                  <p className="mt-1.5 text-sm text-[var(--hw-ink-faint)]">
                    Starts when the funded escrow confirms, not when payment is signed.
                  </p>
                </div>
              </div>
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
                    {submissionFeeBch} BCH
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Refund timeout</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-ink)]">
                    {effectiveRefundTimeoutBlocks} blocks
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Sales cut</span>
                  <span className="font-mono-code font-semibold text-[var(--hw-verified)]">
                    0% forever
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-muted)]">Anchor signer</span>
                  <span className="font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
                    {connectedWallet
                      ? connectedWallet.walletName
                      : hasDevWallet
                        ? 'Local Chipnet Dev Wallet'
                        : 'Wallet not connected'}
                  </span>
                </div>
              </div>

              {liveMode && !connectedWallet && !hasDevWallet && onOpenWalletConnect && (
                <button
                  type="button"
                  onClick={onOpenWalletConnect}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-bold border border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] hover:opacity-90 transition-opacity cursor-pointer"
                >
                  <Wallet className="h-4 w-4" />
                  Connect BCH Wallet to Anchor
                </button>
              )}

              <p className="pt-3 border-t border-[var(--hw-border)] text-sm text-[var(--hw-ink-muted)] leading-relaxed flex items-start gap-2">
                <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--hw-verified)]" />
                <span>
                  One-time anti-spam fee paid in the BCH anchor transaction. Your encryption key
                  stays strictly inside your Browser Seller Vault.
                </span>
              </p>

              {publishError && (
                <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-3 text-sm text-[var(--hw-warning)]">
                  {publishError}
                </div>
              )}

              {working && encryptionProgress && (
                <CryptoProgressPanel
                  phase="encrypt"
                  processedBytes={encryptionProgress.processedBytes}
                  totalBytes={encryptionProgress.totalBytes}
                  label="Encrypting your file chunk-by-chunk"
                />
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
                  ? workingLabel
                  : liveMode
                    ? connectedWallet
                      ? 'Encrypt & Anchor via Wallet'
                      : hasDevWallet
                        ? 'Encrypt & Add Listing'
                        : 'Connect Wallet & Add Listing'
                    : 'Encrypt & Preview'}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
};
