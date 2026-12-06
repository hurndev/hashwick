import React, { useEffect, useState } from 'react';
import {
  FileArchive,
  FileText,
  Music,
  Plus,
  Shuffle,
  Upload,
  X,
} from 'lucide-react';
import { LISTING_CATEGORIES, STOREFRONT_INFO, type Category } from '../data/catalog';
import { formatFileSize } from '../lib/format';
import {
  convertFiatCentsToSats,
  fetchFiatRatesLive,
  publishListingLive,
  type LiveFiatRates,
  type LiveIndexerInfo,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import { isValidHdXpub } from '@hashwick/contracts/browser';
import {
  ensureSellerVault,
  finalizeBrowserListingSubmission,
  loadSellerVault,
  prepareListingFromBrowserVault,
  prepareListingRevisionFromBrowserVault,
  sellerPayoutDisplayValue,
  suggestArtifactLabel,
  type BrowserSignedListing,
} from '../lib/sellerVault';
import { bchWalletConnector, type ConnectedWalletState } from '../lib/walletConnector';
import { wasmCrypto } from '../lib/wasmCrypto';
import {
  sliceCbzForRandomSampling,
  sliceEpubForRandomSampling,
} from '../lib/randomSampling';
import { BackButton } from './BackButton';
import { OrderFulfillmentFields } from './OrderFulfillmentFields';
import { PublishSuccess } from './PublishSuccess';
import { PublishSummary } from './PublishSummary';

interface PublishPageProps {
  liveMode?: boolean;
  hasDevWallet?: boolean;
  connectedWallet?: ConnectedWalletState | null;
  indexerInfo?: LiveIndexerInfo | null;
  editingListing?: RemoteSignedListingRow | null;
  onOpenWalletConnect?: () => void;
  onPublished?: () => Promise<void>;
  onOpenListing?: (listingId: string) => void;
  onBack: () => void;
}

const PUBLISH_CATEGORIES = LISTING_CATEGORIES;

const PUBLISH_DRAFT_STORAGE_KEY = 'hashwick.publish-draft.v1';

interface PublishDraft {
  title: string;
  subtitle: string;
  description: string;
  priceBch: string;
  payoutAddress: string;
  category: Exclude<Category, 'All'>;
  autoSpeed: 'instant' | 'next-block';
  manualTypicalWait: string;
  maxRefundHours: string;
  fileName?: string;
}

function loadPublishDraft(): PublishDraft | null {
  try {
    const raw = window.localStorage.getItem(PUBLISH_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw) as Partial<PublishDraft>;
    if (!PUBLISH_CATEGORIES.includes(draft.category as Exclude<Category, 'All'>)) return null;
    return {
      title: typeof draft.title === 'string' ? draft.title : '',
      subtitle: typeof draft.subtitle === 'string' ? draft.subtitle : '',
      description: typeof draft.description === 'string' ? draft.description : '',
      priceBch: typeof draft.priceBch === 'string' ? draft.priceBch : '',
      payoutAddress: typeof draft.payoutAddress === 'string' ? draft.payoutAddress : '',
      category: draft.category as Exclude<Category, 'All'>,
      autoSpeed: draft.autoSpeed === 'next-block' ? 'next-block' : 'instant',
      manualTypicalWait:
        typeof draft.manualTypicalWait === 'string' ? draft.manualTypicalWait : '',
      maxRefundHours:
        typeof draft.maxRefundHours === 'string' ? draft.maxRefundHours : '48',
      ...(typeof draft.fileName === 'string' ? { fileName: draft.fileName } : {}),
    };
  } catch {
    return null;
  }
}

function clearPublishDraft(): void {
  try {
    window.localStorage.removeItem(PUBLISH_DRAFT_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in private browsing; in-memory state still works.
  }
}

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
  editingListing = null,
  onOpenWalletConnect,
  onPublished,
  onOpenListing,
  onBack,
}) => {
  const isEditing = Boolean(editingListing);
  const editBody = editingListing?.signedListing.body ?? null;
  const [initialDraft] = useState(() => (editingListing ? null : loadPublishDraft()));
  const [title, setTitle] = useState(editBody?.title ?? initialDraft?.title ?? '');
  const [payoutAddress, setPayoutAddress] = useState(
    () =>
      sellerPayoutDisplayValue(loadSellerVault()) ||
      editBody?.payoutAddress ||
      initialDraft?.payoutAddress ||
      connectedWallet?.address ||
      '',
  );
  const [category, setCategory] = useState<Exclude<Category, 'All'>>(() => {
    const raw = editBody?.category ?? initialDraft?.category ?? 'Music';
    return PUBLISH_CATEGORIES.includes(raw as Exclude<Category, 'All'>)
      ? (raw as Exclude<Category, 'All'>)
      : 'Music';
  });
  const [subtitle, setSubtitle] = useState(editBody?.subtitle ?? initialDraft?.subtitle ?? '');
  const [description, setDescription] = useState(
    editBody?.description ?? initialDraft?.description ?? '',
  );
  const [priceBch, setPriceBch] = useState(() =>
    editBody
      ? (editBody.priceSats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')
      : (initialDraft?.priceBch ?? ''),
  );
  const [pricingMode, setPricingMode] = useState<'bch' | 'fiat' | 'free'>(() => {
    if (editBody?.isFreeRelease || editBody?.priceSats === 0) return 'free';
    if (editBody?.pricing) return 'fiat';
    return 'bch';
  });
  const [fiatCurrency, setFiatCurrency] = useState<'USD' | 'EUR' | 'GBP'>(
    () => editBody?.pricing?.displayCurrency ?? 'USD',
  );
  const [fiatAmount, setFiatAmount] = useState(() =>
    editBody?.pricing ? (editBody.pricing.targetCents / 100).toFixed(2) : '',
  );
  const [allowPayWhatYouWant, setAllowPayWhatYouWant] = useState(
    () => Boolean(editBody?.allowPayWhatYouWant),
  );
  const [fiatRates, setFiatRates] = useState<LiveFiatRates | null>(null);
  const [extraMirrorsText, setExtraMirrorsText] = useState('');
  const [autoSpeed, setAutoSpeed] = useState<'instant' | 'next-block'>(() =>
    editBody
      ? editBody.fulfillment.mode === 'next-block'
        ? 'next-block'
        : 'instant'
      : (initialDraft?.autoSpeed ?? 'instant'),
  );
  const [manualTypicalWait, setManualTypicalWait] = useState(
    editBody?.fulfillment.typicalWaitLabel ?? initialDraft?.manualTypicalWait ?? '',
  );
  const [maxRefundHours, setMaxRefundHours] = useState(() =>
    editBody
      ? String(Math.max(1, Math.round(editBody.fulfillment.refundTimeoutBlocks / 6)))
      : (initialDraft?.maxRefundHours ?? '48'),
  );
  const [selectedFiles, setSelectedFiles] = useState<
    Array<{ file: File; label: string; provableSample: boolean }>
  >([]);
  const selectedFile = selectedFiles[0]?.file ?? null;
  const [randomSamplingEnabled, setRandomSamplingEnabled] = useState(false);
  const [randomSampleCount, setRandomSampleCount] = useState(3);
  const [spoilerWindowPercent, setSpoilerWindowPercent] = useState(85);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [previewFiles, setPreviewFiles] = useState<File[]>([]);
  const [submitted, setSubmitted] = useState(false);
  const [working, setWorking] = useState(false);
  const [workingLabel, setWorkingLabel] = useState(
    editingListing ? 'Saving revision…' : 'Adding listing…',
  );
  const [walletConfirmationPending, setWalletConfirmationPending] = useState(false);
  const [encryptionProgress, setEncryptionProgress] = useState<{
    processedBytes: number;
    totalBytes: number;
  } | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [livePublish, setLivePublish] = useState<{
    listingId?: string;
    revision?: number;
    creatorId: string;
    hMaster: string;
    ciphertextSha256: string;
    sigPreview: string;
    anchorTxId?: string;
  } | null>(null);

  useEffect(() => {
    if (pricingMode !== 'fiat') return;
    let cancelled = false;
    void fetchFiatRatesLive().then((rates) => {
      if (!cancelled) setFiatRates(rates);
    });
    return () => {
      cancelled = true;
    };
  }, [pricingMode]);

  useEffect(() => {
    if (connectedWallet?.address && !payoutAddress.trim()) {
      setPayoutAddress(connectedWallet.address);
    }
  }, [connectedWallet?.address, payoutAddress]);

  useEffect(() => {
    if (submitted || isEditing) return;
    const draft: PublishDraft = {
      title,
      subtitle,
      description,
      priceBch,
      payoutAddress,
      category,
      autoSpeed,
      manualTypicalWait,
      maxRefundHours,
      ...(selectedFile ? { fileName: selectedFile.name } : {}),
    };
    try {
      window.localStorage.setItem(PUBLISH_DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch {
      // Storage may be unavailable in private browsing; in-memory state still works.
    }
  }, [
    title,
    subtitle,
    description,
    priceBch,
    payoutAddress,
    category,
    autoSpeed,
    manualTypicalWait,
    maxRefundHours,
    selectedFile,
    submitted,
    isEditing,
  ]);

  // Listing always stores the seller's manual/fallback refund timeout; live Instant
  // orders enforce a fixed 2-block (~20 min) timeout automatically while online.
  const manualRefundTimeoutBlocks = Math.max(6, Math.round(Number(maxRefundHours || '48') * 6));
  const effectiveRefundTimeoutBlocks = manualRefundTimeoutBlocks;
  const submissionFeeBch =
    indexerInfo && indexerInfo.policy === 'fee'
      ? Number((indexerInfo.minFeeSats / 1e8).toFixed(6))
      : indexerInfo && indexerInfo.policy === 'free'
        ? 0
        : STOREFRONT_INFO.listingFeeBch;

  const randomSamplingSupported =
    selectedFiles.length === 1 &&
    pricingMode !== 'free' &&
    Boolean(selectedFile && /\.(epub|cbz)$/i.test(selectedFile.name));

  useEffect(() => {
    if (!randomSamplingSupported) setRandomSamplingEnabled(false);
  }, [randomSamplingSupported]);

  const previewKindFor = (file: File) =>
    file.type.startsWith('audio/')
      ? 'audio'
      : file.type === 'application/pdf'
        ? 'PDF'
        : 'file';

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setWorking(true);
    setPublishError(null);
    try {
      const cleanTitle = title.trim();
      const isFreeRelease = pricingMode === 'free';
      let priceSats = 0;
      let pricingSpec: { displayCurrency: 'USD' | 'EUR' | 'GBP'; targetCents: number } | null = null;

      if (!isFreeRelease) {
        if (pricingMode === 'fiat') {
          const parsedFiat = Number(fiatAmount);
          const targetCents = Math.round(parsedFiat * 100);
          if (!Number.isFinite(targetCents) || targetCents < 50) {
            throw new Error(`Enter a valid ${fiatCurrency} price of at least 0.50.`);
          }
          const activeRates = fiatRates ?? (await fetchFiatRatesLive());
          priceSats = convertFiatCentsToSats(targetCents, fiatCurrency, activeRates);
          pricingSpec = { displayCurrency: fiatCurrency, targetCents };
        } else {
          priceSats = Math.round(Number(priceBch) * 1e8);
          if (!Number.isFinite(priceSats) || priceSats < 2000) {
            throw new Error('Enter a valid price of at least 0.00002 BCH.');
          }
        }
      }
      if (!cleanTitle) throw new Error('Enter a title for your listing.');
      if (!isFreeRelease && !payoutAddress.trim()) {
        throw new Error('Enter the BCH xpub, tpub, or address where you want to receive sales.');
      }
      if (!isFreeRelease && !manualTypicalWait.trim()) {
        throw new Error('Choose an expected reply time for Manual delivery.');
      }

      const extraMirrors = extraMirrorsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^https?:\/\/.+/i.test(line));

      // Edit Revision flow (reuses the same UI without file upload or storefront fee)
      if (editingListing) {
        const vault = loadSellerVault();
        if (!vault) {
          throw new Error('Import or create a Seller Vault in Seller Dashboard to sign revisions.');
        }
        if (!connectedWallet) {
          onOpenWalletConnect?.();
          throw new Error('Connect a BCH wallet to sign and broadcast the revision anchor.');
        }

        setWorkingLabel('Signing revision in WASM…');
        const prepared = await prepareListingRevisionFromBrowserVault({
          vault,
          current: editingListing.signedListing as unknown as BrowserSignedListing,
          status: 'active',
          updates: {
            title: cleanTitle,
            subtitle: subtitle.trim(),
            description: description.trim(),
            category,
            payoutAddress: payoutAddress.trim() || undefined,
            priceSats,
            allowPayWhatYouWant: !isFreeRelease && allowPayWhatYouWant,
            pricing: pricingSpec,
            autoSpeed,
            typicalWaitLabel: manualTypicalWait,
            refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          },
        });

        setWalletConfirmationPending(true);
        setWorkingLabel(
          `Confirm revision #${prepared.signedListing.body.revision} in ${connectedWallet.walletName}…`,
        );
        const anchored = await bchWalletConnector.anchorListingWithConnectedWallet({
          creatorIdPrefixHex: prepared.creatorIdPrefixHex,
          listingSha256Hex: prepared.listingSha256,
          listingTitle: prepared.signedListing.body.title,
        });
        setWalletConfirmationPending(false);

        setWorkingLabel('Submitting revision to storefront…');
        const submittedRes = await finalizeBrowserListingSubmission({
          vault,
          prepared,
          anchorTxHex: anchored.signedTransaction,
          anchorTxId: anchored.txid,
        });

        setLivePublish({
          listingId: submittedRes.listingId,
          revision: prepared.signedListing.body.revision,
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

      const cleanCreatorName = loadSellerVault()?.creatorName.trim() ?? '';
      if (!cleanCreatorName) {
        throw new Error('Set your creator name in the Seller Dashboard before adding a listing.');
      }
      if (!selectedFile) {
        throw new Error('Choose the digital file buyers will receive.');
      }

      const fileSource = selectedFile;
      const fileName = selectedFile.name;
      const useRandomSampling = randomSamplingEnabled && randomSamplingSupported;
      if (randomSamplingEnabled && !randomSamplingSupported) {
        throw new Error('Block-hash random sampling supports one paid EPUB or CBZ file per listing.');
      }
      if (useRandomSampling && (!liveMode || !connectedWallet)) {
        throw new Error('Connect a BCH wallet to publish a randomly sampled EPUB or CBZ.');
      }

      let publishFiles = selectedFiles.map((entry) => ({
        id: undefined as string | undefined,
        file: entry.file as Blob,
        fileName: entry.file.name,
        label: entry.label,
        mimeType: entry.file.type || 'application/octet-stream',
        provableSample: entry.provableSample,
      }));
      let randomSamplingSpec: Parameters<typeof prepareListingFromBrowserVault>[0]['randomSampling'] = null;
      if (useRandomSampling) {
        setWorkingLabel('Slicing container into verifiable pages…');
        const bytes = new Uint8Array(await selectedFile.arrayBuffer());
        const sliced = selectedFile.name.toLowerCase().endsWith('.epub')
          ? await sliceEpubForRandomSampling(bytes, selectedFile.name)
          : await sliceCbzForRandomSampling(bytes, selectedFile.name);
        publishFiles = [
          ...sliced.slices.map((slice) => ({
            id: slice.id,
            file: new Blob([new Uint8Array(slice.bytes)]),
            fileName: slice.filename,
            label: slice.label,
            mimeType: slice.mimeType,
            provableSample: false,
          })),
          {
            id: sliced.containerShell.id,
            file: new Blob([new Uint8Array(sliced.containerShell.bytes)]),
            fileName: sliced.containerShell.filename,
            label: sliced.containerShell.label,
            mimeType: sliced.containerShell.mimeType,
            provableSample: false,
          },
        ];
        randomSamplingSpec = {
          containerFormat: sliced.containerFormat,
          originalFilename: sliced.originalFilename,
          originalMimeType: sliced.originalMimeType,
          sliceArtifactIds: sliced.slices.map((slice) => slice.id),
          containerShellArtifactId: sliced.containerShell.id,
          sampleCount: randomSampleCount,
          spoilerWindowPercent,
        };
      }

      // Path 1: Browser Seller Vault + Connected BCH Wallet (WizardConnect / WalletConnect — zero :4789 bridge!)
      if (liveMode && connectedWallet) {
        setWorkingLabel('Encrypting & signing in WASM…');
        const effectivePayout = payoutAddress.trim() || connectedWallet.address;
        const vault = await ensureSellerVault({
          creatorName: cleanCreatorName,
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
          title: cleanTitle,
          subtitle: subtitle.trim(),
          description: description.trim(),
          category,
          priceSats,
          allowPayWhatYouWant: !isFreeRelease && allowPayWhatYouWant,
          isFreeRelease,
          pricing: pricingSpec,
          extraMirrors,
          autoSpeed,
          typicalWaitLabel: manualTypicalWait,
          refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          fileName,
          fileSource,
          files: publishFiles,
          randomSampling: randomSamplingSpec,
          onEncryptionProgress: setEncryptionProgress,
          cover: coverFile
            ? {
                bytes: new Uint8Array(await coverFile.arrayBuffer()),
                mimeType: coverFile.type || 'image/jpeg',
              }
            : null,
          previews: previewPayloads,
          payoutAddress: effectivePayout,
          creatorName: cleanCreatorName,
        });

        setWalletConfirmationPending(true);
        setWorkingLabel(`Confirm in ${connectedWallet.walletName}…`);
        const anchored = await bchWalletConnector.anchorListingWithConnectedWallet({
          creatorIdPrefixHex: prepared.creatorIdPrefixHex,
          listingSha256Hex: prepared.listingSha256,
          listingTitle: cleanTitle,
          storefrontFeeAddress:
            indexerInfo?.policy === 'fee' ? indexerInfo.feeAddress : undefined,
          storefrontFeeSats:
            indexerInfo?.policy === 'fee' ? indexerInfo.minFeeSats : 0,
        });
        setWalletConfirmationPending(false);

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
        clearPublishDraft();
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
          title: cleanTitle,
          subtitle: subtitle.trim(),
          description: description.trim(),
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
        clearPublishDraft();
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
      clearPublishDraft();
      setSubmitted(true);
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
      setWalletConfirmationPending(false);
      setEncryptionProgress(null);
    }
  };

  const handleAddAnother = () => {
    clearPublishDraft();
    setTitle('');
    setSubtitle('');
    setDescription('');
    setPriceBch('');
    setPricingMode('bch');
    setFiatAmount('');
    setAllowPayWhatYouWant(false);
    setExtraMirrorsText('');
    setCategory('Music');
    setAutoSpeed('instant');
    setManualTypicalWait('');
    setMaxRefundHours('48');
    setSelectedFiles([]);
    setRandomSamplingEnabled(false);
    setRandomSampleCount(3);
    setSpoilerWindowPercent(85);
    setCoverFile(null);
    setPreviewFiles([]);
    setLivePublish(null);
    setPublishError(null);
    setSubmitted(false);
  };

  return (
    <div className="space-y-8">
      {/* Page Top Header */}
      <div className="space-y-3 pb-6 border-b border-[var(--hw-border)]">
        <BackButton onClick={onBack} label={isEditing ? 'Back to Seller Dashboard' : 'Back'} />
        <div>
          <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[var(--hw-ink)]">
            {isEditing ? 'Edit listing' : 'Add listing'}
          </h1>
          <p className="mt-1 text-sm sm:text-base text-[var(--hw-ink-muted)]">
            {isEditing && editingListing
              ? `Update the details, price, or delivery settings for revision #${editingListing.revision + 1}.`
              : 'Describe your work, choose what buyers receive, and set your price. Files are encrypted in your browser before publishing.'}
          </p>
        </div>
      </div>

      {submitted ? (
        <PublishSuccess
          isEditing={isEditing}
          revision={livePublish?.revision}
          livePublish={livePublish}
          autoSpeed={autoSpeed}
          manualTypicalWait={manualTypicalWait}
          maxRefundHours={maxRefundHours}
          onOpenListing={onOpenListing}
          onBack={onBack}
          onAddAnother={isEditing ? undefined : handleAddAnother}
        />
      ) : (
        <form
          onSubmit={(e) => void handlePublish(e)}
          className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start"
        >
          {/* Left Form Column */}
          <div className="lg:col-span-7 space-y-6">
            <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-[var(--hw-ink)]">Listing details</h2>
                <p className="text-sm text-[var(--hw-ink-muted)]">The public information buyers will see.</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-4">
                <div className="sm:col-span-8">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                    Title <span className="font-normal text-[var(--hw-ink-faint)]">(required)</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Midnight Circuitry (FLAC Edition)"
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
                  placeholder="e.g. Nine analog synth and tape-loop studies"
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
                  placeholder="e.g. Includes 24-bit FLAC, MP3, liner notes, and full stems…"
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)] resize-y"
                />
              </div>

            </section>

            <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-[var(--hw-ink)]">Price &amp; payout</h2>
                <p className="text-sm text-[var(--hw-ink-muted)]">Buyers pay you directly in Bitcoin Cash.</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                  Your BCH payout <span className="font-normal text-[var(--hw-ink-faint)]">(xpub, tpub, or address{pricingMode !== 'free' ? '; required' : ''})</span>
                </label>
                <input
                  type="text"
                  required={pricingMode !== 'free'}
                  value={payoutAddress}
                  onChange={(e) => setPayoutAddress(e.target.value)}
                  placeholder={
                    connectedWallet?.address ||
                    'xpub... / tpub... (recommended) or bchtest:q...'
                  }
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
                <p className="mt-1.5 text-sm text-[var(--hw-ink-faint)]">
                  {isValidHdXpub(payoutAddress)
                    ? 'A fresh payout address will be used for every sale. This is never shown publicly.'
                    : 'Use an xpub or tpub for a fresh address per sale, or paste a BCH address. Never shown publicly.'}
                </p>
              </div>

              <div className="space-y-4">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Pricing model
                  </label>
                  <div className={`grid gap-1 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-1 ${isEditing ? 'grid-cols-1 min-[420px]:grid-cols-2' : 'grid-cols-1 min-[420px]:grid-cols-3'}`}>
                    {(
                      [
                        ['bch', 'Fixed BCH'],
                        ['fiat', 'Fiat-pegged'],
                        ...(isEditing ? [] : [['free', 'Free ($0)']]),
                      ] as Array<['bch' | 'fiat' | 'free', string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setPricingMode(mode)}
                        className={`rounded-lg px-3.5 py-1.5 text-sm font-semibold transition-colors cursor-pointer ${
                          pricingMode === mode
                            ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                            : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="min-w-0">
                  {pricingMode === 'bch' && (
                    <div>
                      <label className="block text-sm font-medium text-[var(--hw-ink-muted)] mb-1.5">
                        {allowPayWhatYouWant ? 'Minimum price (BCH)' : 'Price (BCH)'} <span className="font-normal text-[var(--hw-ink-faint)]">(required)</span>
                      </label>
                      <input
                        type="text"
                        required
                        value={priceBch}
                        onChange={(e) => setPriceBch(e.target.value)}
                        placeholder="e.g. 0.022"
                        inputMode="decimal"
                        className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                      />
                    </div>
                  )}

                  {pricingMode === 'fiat' && (
                    <div className="space-y-1.5">
                      <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                        {allowPayWhatYouWant ? 'Minimum price' : 'Price'} <span className="font-normal text-[var(--hw-ink-faint)]">(required)</span>
                      </label>
                      <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
                        <select
                          value={fiatCurrency}
                          onChange={(e) =>
                            setFiatCurrency(e.target.value as 'USD' | 'EUR' | 'GBP')
                          }
                          className="min-w-0 w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-2.5 text-sm font-semibold text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                        >
                          <option value="USD">USD</option>
                          <option value="EUR">EUR</option>
                          <option value="GBP">GBP</option>
                        </select>
                        <input
                          type="text"
                          required
                          value={fiatAmount}
                          onChange={(e) => setFiatAmount(e.target.value)}
                          placeholder="e.g. 12.00"
                          inputMode="decimal"
                          className="min-w-0 w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                        />
                      </div>
                      {fiatRates && Number(fiatAmount) > 0 && (
                        <p className="text-sm font-mono-code text-[var(--hw-ink-faint)]">
                          Live quote: ≈{' '}
                          {(
                            convertFiatCentsToSats(
                              Math.round(Number(fiatAmount) * 100),
                              fiatCurrency,
                              fiatRates,
                            ) / 1e8
                          ).toFixed(6)}{' '}
                          BCH at the current rate
                        </p>
                      )}
                    </div>
                  )}

                  {pricingMode === 'free' && (
                    <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)] px-4 py-3 text-sm text-[var(--hw-verified)]">
                      Anyone can download this release for free and optionally send you a BCH tip.
                    </div>
                  )}

                </div>

                {pricingMode !== 'free' && (
                  <label className="inline-flex items-center gap-2 text-sm text-[var(--hw-ink-muted)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={allowPayWhatYouWant}
                      onChange={(e) => setAllowPayWhatYouWant(e.target.checked)}
                      className="rounded border-[var(--hw-border-strong)] accent-[var(--hw-accent)]"
                    />
                    Let buyers pay more than the minimum
                  </label>
                )}

              </div>
            </section>

            {!isEditing && (
              <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-[var(--hw-ink)]">Files buyers receive <span className="text-sm font-normal text-[var(--hw-ink-faint)]">(required)</span></h2>
                  <p className="text-sm text-[var(--hw-ink-muted)]">
                    Add one file or several formats. Files cannot be changed after publishing.
                  </p>
                </div>

                <label className="group flex min-h-36 w-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-accent-soft)]/35 px-5 py-7 text-center cursor-pointer transition-colors hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)]/60">
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]">
                    <FileArchive className="h-6 w-6" />
                  </span>
                  <span className="space-y-1">
                    <span className="block text-base font-semibold text-[var(--hw-ink)]">
                      {selectedFiles.length > 0 ? 'Replace the first file' : 'Choose your digital file'}
                    </span>
                    <span className="block max-w-md text-sm text-[var(--hw-ink-muted)]">
                      {selectedFiles.length > 0
                        ? 'Or use “Add files” below to include another format.'
                        : initialDraft?.fileName
                          ? `Your draft remembers ${initialDraft.fileName}. Choose it again to continue.`
                          : 'Music, books, comics, software, artwork, and more'}
                    </span>
                  </span>
                  <span className="rounded-lg bg-[var(--hw-accent)] px-4 py-2 text-sm font-semibold text-[var(--hw-accent-fg)]">
                    Browse files
                  </span>
                  <input
                    type="file"
                    className="hidden"
                    onChange={(e) => {
                      const picked = e.target.files?.[0] ?? null;
                      if (!picked) return;
                      setSelectedFiles((prev) => {
                        const nextEntry = {
                          file: picked,
                          label: suggestArtifactLabel(picked.name),
                          provableSample: false,
                        };
                        return prev.length > 1 ? [nextEntry, ...prev.slice(1)] : [nextEntry];
                      });
                    }}
                  />
                </label>

                <details className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-3">
                  <summary className="cursor-pointer text-sm font-medium text-[var(--hw-ink-muted)]">
                    Add hosting mirrors <span className="font-normal text-[var(--hw-ink-faint)]">(optional)</span>
                  </summary>
                  <div className="space-y-2 pt-3">
                    <textarea
                      rows={2}
                      value={extraMirrorsText}
                      onChange={(e) => setExtraMirrorsText(e.target.value)}
                      placeholder={'https://your-site.com/file\nhttps://arweave.net/<txid>'}
                      aria-label="Hosting mirror URLs"
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2 font-mono-code text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)] resize-y"
                    />
                    <p className="text-sm text-[var(--hw-ink-faint)]">
                      One HTTPS or Arweave URL per line.
                    </p>
                  </div>
                </details>

              {!isEditing && selectedFiles.length > 0 && (
                <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-[var(--hw-ink)]">
                      Selected files ({selectedFiles.length})
                    </span>
                    <label className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-3 py-1.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer">
                      <Plus className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                      Add files
                      <input
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          const picked = Array.from(e.target.files ?? []);
                          if (picked.length > 0) {
                            setSelectedFiles((prev) => [
                              ...prev,
                              ...picked.map((file) => ({
                                file,
                                label: suggestArtifactLabel(file.name),
                                provableSample: false,
                              })),
                            ]);
                          }
                          e.target.value = '';
                        }}
                      />
                    </label>
                  </div>
                  <div className="space-y-2">
                    {selectedFiles.map((entry, idx) => (
                      <div
                        key={`${entry.file.name}-${idx}`}
                        className="flex flex-col sm:flex-row sm:items-center gap-2.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-3"
                      >
                        <label className="block sm:w-48 shrink-0">
                          <span className="mb-1 block text-sm font-medium text-[var(--hw-ink-muted)]">
                            Label shown to buyers
                          </span>
                          <input
                            type="text"
                            value={entry.label}
                            onChange={(e) => {
                              const nextLabel = e.target.value;
                              setSelectedFiles((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, label: nextLabel } : item,
                                ),
                              );
                            }}
                            placeholder="e.g. FLAC or Windows"
                            maxLength={48}
                            className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-1.5 text-sm font-medium text-[var(--hw-ink)] focus:outline-none focus:border-[var(--hw-accent)]"
                          />
                        </label>
                        <div className="min-w-0 flex-1 flex items-center justify-between gap-2">
                          <span className="truncate font-mono-code text-sm text-[var(--hw-ink-muted)]">
                            {entry.file.name}
                          </span>
                          <span className="shrink-0 font-mono-code text-sm text-[var(--hw-ink-faint)]">
                            {formatFileSize(entry.file.size)}
                          </span>
                        </div>
                        {selectedFiles.length > 1 && pricingMode !== 'free' && (
                          <label
                            className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--hw-ink-muted)] cursor-pointer shrink-0"
                            title="Let buyers verify and open this file as a free preview before paying"
                          >
                            <input
                              type="checkbox"
                              checked={entry.provableSample}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setSelectedFiles((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, provableSample: checked } : item,
                                  ),
                                );
                              }}
                              className="rounded border-[var(--hw-border-strong)] accent-[var(--hw-accent)]"
                            />
                            Free verified preview
                          </label>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="self-end sm:self-center text-[var(--hw-ink-faint)] hover:text-[var(--hw-warning)] cursor-pointer"
                          aria-label={`Remove ${entry.file.name}`}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                  <p className="text-sm text-[var(--hw-ink-faint)]">
                    {pricingMode === 'free'
                      ? 'Anyone can download these files for free.'
                      : 'Encrypted in your browser. Buyers pay once and can download each format separately.'}
                  </p>
                </div>
              )}

              {randomSamplingSupported && (
                <div className="rounded-2xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/20 p-5 space-y-4">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={randomSamplingEnabled}
                      onChange={(event) => setRandomSamplingEnabled(event.target.checked)}
                      className="mt-0.5 rounded border-[var(--hw-border-strong)] accent-[var(--hw-accent)]"
                    />
                    <span className="space-y-1">
                      <span className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                        <Shuffle className="h-4 w-4 text-[var(--hw-verified)]" />
                        Random free previews
                      </span>
                      <span className="block text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                        A confirmed Bitcoin Cash block chooses {selectedFile?.name.toLowerCase().endsWith('.epub') ? 'book excerpts' : 'comic pages'} for buyers to preview, so they cannot be cherry-picked.
                      </span>
                    </span>
                  </label>
                  {randomSamplingEnabled && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pl-7">
                      <label className="text-sm text-[var(--hw-ink-muted)]">
                        Random samples (1–15)
                        <input
                          type="number"
                          min={1}
                          max={15}
                          value={randomSampleCount}
                          onChange={(event) => setRandomSampleCount(Math.max(1, Math.min(15, Number(event.target.value))))}
                          className="mt-1.5 w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm text-[var(--hw-ink)]"
                        />
                      </label>
                      <label className="text-sm text-[var(--hw-ink-muted)]">
                        Sample from first (%)
                        <input
                          type="number"
                          min={10}
                          max={100}
                          value={spoilerWindowPercent}
                          onChange={(event) => setSpoilerWindowPercent(Math.max(10, Math.min(100, Number(event.target.value))))}
                          className="mt-1.5 w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm text-[var(--hw-ink)]"
                        />
                      </label>
                      <p className="sm:col-span-2 text-sm text-[var(--hw-ink-faint)]">
                        Use 100% to include the whole work, or a lower amount to avoid spoilers. Keep the Seller Dashboard open after publishing to finish the previews.
                      </p>
                    </div>
                  )}
                </div>
              )}
              </section>
            )}

            {/* Cover Art & Free Previews (new listings only) */}
            {!isEditing && (
            <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-5">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-[var(--hw-ink)]">
                  Cover art &amp; previews
                </h2>
                <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                  Optional images, audio, or PDFs that buyers can see before purchasing.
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
            )}

            {/* Shared Order Fulfillment Settings */}
            {pricingMode !== 'free' && (
              <OrderFulfillmentFields
                autoSpeed={autoSpeed}
                manualTypicalWait={manualTypicalWait}
                maxRefundHours={maxRefundHours}
                onAutoSpeedChange={setAutoSpeed}
                onManualTypicalWaitChange={setManualTypicalWait}
                onMaxRefundHoursChange={setMaxRefundHours}
              />
            )}
          </div>

          <PublishSummary
            isEditing={isEditing}
            isFreeRelease={pricingMode === 'free'}
            nextRevision={editingListing ? editingListing.revision + 1 : undefined}
            submissionFeeBch={submissionFeeBch}
            effectiveRefundTimeoutBlocks={effectiveRefundTimeoutBlocks}
            connectedWallet={connectedWallet}
            hasDevWallet={hasDevWallet}
            liveMode={liveMode}
            onOpenWalletConnect={onOpenWalletConnect}
            walletConfirmationPending={walletConfirmationPending}
            publishError={publishError}
            working={working}
            workingLabel={workingLabel}
            encryptionProgress={encryptionProgress}
          />
        </form>
      )}
    </div>
  );
};
