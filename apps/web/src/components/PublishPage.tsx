import React, { useEffect, useState } from 'react';
import {
  Check,
  FileArchive,
  Shuffle,
  Upload,
  X,
} from 'lucide-react';
import { LISTING_CATEGORIES, STOREFRONT_INFO, type Category } from '../data/catalog';
import {
  chainName,
  chainTicker,
  getActiveChain,
  getActiveNetwork,
  hoursToRefundBlocks,
  isValidChainAddress,
  refundBlocksToHours,
  type HashwickChain,
  type HashwickNetwork,
} from '../lib/chainConfig';
import {
  formatExpectedReplyHours,
  formatFileSize,
  formatRefundWindow,
  parseTypicalWaitHours,
} from '../lib/format';
import {
  convertFiatCentsToSats,
  fetchCreatorProfileLive,
  fetchFiatRatesLive,
  publishCreatorProfileLive,
  publishListingLive,
  type LiveFiatRates,
  type LiveIndexerInfo,
  type RemoteSignedListingRow,
} from '../lib/liveApi';
import { isValidHdXpub } from '@hashwick/contracts/browser';
import {
  applyRemoteCreatorProfileToVault,
  buildAndSignCreatorProfile,
  ensureSellerVault,
  finalizeBrowserListingSubmission,
  loadSellerVault,
  prepareListingFromBrowserVault,
  prepareListingRevisionFromBrowserVault,
  resolveKaspaClaimKey,
  saveSellerVault,
  sellerPayoutDisplayValue,
  suggestArtifactLabel,
  updateSellerVaultProfile,
  type BrowserPreparedListing,
  type BrowserSignedListing,
  type SellerVault,
} from '../lib/sellerVault';
import {
  bchWalletConnector,
  type ConnectedWalletState,
  type PreparedWalletTransaction,
} from '../lib/walletConnector';
import { kaspaWalletConnector } from '../lib/kaspaWalletConnector';
import {
  planKaspaAnchorFunding,
  runKaspaAnchorFlow,
  type KaspaAnchorCheckpoint,
  type KaspaAnchorProgress,
} from '../lib/kaspaAnchor';
import { resolveKaspaPublishPath } from '../lib/kaspaPublishPath';
import { wasmCrypto } from '../lib/wasmCrypto';
import {
  clampSampleCountForPackage,
  classifyFileForRandomSampling,
  estimateSuggestedSampleCount,
  inspectFileSamplingCompatibility,
  sliceFilesForRandomSampling,
  type FileSamplingClassification,
} from '../lib/randomSampling';
import { BackButton } from './BackButton';
import { OrderFulfillmentFields } from './OrderFulfillmentFields';
import { PublishSuccess } from './PublishSuccess';
import { PublishSummary } from './PublishSummary';
import {
  RandomSamplingGuideAndPreview,
  type SamplePackageAnalysis,
} from './RandomSamplingGuideAndPreview';
import { TransactionBreakdown } from './TransactionBreakdown';

interface PublishPageProps {
  chain?: HashwickChain;
  network?: HashwickNetwork;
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

function publishDraftStorageKey(): string {
  return `${PUBLISH_DRAFT_STORAGE_KEY}:${getActiveChain()}:${getActiveNetwork()}`;
}

/**
 * In-memory checkpoint of a fully encrypted/uploaded/signed listing. Kept when anchoring fails
 * (for example an underfunded wallet) so retrying only needs a new anchor, not a re-encryption.
 */
interface PublishCheckpoint {
  fingerprint: string;
  prepared: BrowserPreparedListing;
  anchor?: { anchorTxHex?: string; anchorTxId?: string };
  /** Resumable Kaspa A′ funding/anchor state (derived address, amount, fund txid, anchor txid). */
  kaspaAnchor?: KaspaAnchorCheckpoint;
}

interface PendingAnchorReview {
  kind: 'publish' | 'revision';
  vault: SellerVault;
  prepared: BrowserPreparedListing;
  preparedTx: PreparedWalletTransaction;
  checkpoint?: PublishCheckpoint;
}

interface PublishDraft {
  title: string;
  subtitle: string;
  description: string;
  priceBch: string;
  payoutAddress: string;
  category: Exclude<Category, 'All'> | '';
  autoSpeed: 'instant' | 'next-block';
  maxRefundHours: string;
  fileName?: string;
}

function loadPublishDraft(): PublishDraft | null {
  try {
    const raw = window.localStorage.getItem(publishDraftStorageKey());
    if (!raw) return null;
    const draft = JSON.parse(raw) as Partial<PublishDraft>;
    const draftCategory =
      typeof draft.category === 'string' &&
      PUBLISH_CATEGORIES.includes(draft.category as Exclude<Category, 'All'>)
        ? draft.category
        : '';
    return {
      title: typeof draft.title === 'string' ? draft.title : '',
      subtitle: typeof draft.subtitle === 'string' ? draft.subtitle : '',
      description: typeof draft.description === 'string' ? draft.description : '',
      priceBch: typeof draft.priceBch === 'string' ? draft.priceBch : '',
      payoutAddress: typeof draft.payoutAddress === 'string' ? draft.payoutAddress : '',
      category: draftCategory,
      autoSpeed: draft.autoSpeed === 'next-block' ? 'next-block' : 'instant',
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
    window.localStorage.removeItem(publishDraftStorageKey());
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
  chain = 'bch',
  network = 'chipnet',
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
  const isKaspa = chain === 'kaspa';
  const ticker = chainTicker(chain);
  const [kaspaFeeTxId, setKaspaFeeTxId] = useState('');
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
  const [payoutMode, setPayoutMode] = useState<'anonymous' | 'transparent'>(() => {
    const initial =
      sellerPayoutDisplayValue(loadSellerVault()) ||
      editBody?.payoutAddress ||
      initialDraft?.payoutAddress ||
      '';
    if (initial) return isValidHdXpub(initial) ? 'anonymous' : 'transparent';
    const xpub =
      !isKaspa && connectedWallet ? bchWalletConnector.getReceiveXpub() : null;
    return xpub && isValidHdXpub(xpub) ? 'anonymous' : 'transparent';
  });
  const [savedXpubDraft, setSavedXpubDraft] = useState(() =>
    isValidHdXpub(payoutAddress) ? payoutAddress : '',
  );
  const [savedAddressDraft, setSavedAddressDraft] = useState(() =>
    payoutAddress && !isValidHdXpub(payoutAddress) ? payoutAddress : '',
  );
  const [category, setCategory] = useState<Exclude<Category, 'All'> | ''>(() => {
    const raw = editBody?.category ?? initialDraft?.category ?? '';
    return PUBLISH_CATEGORIES.includes(raw as Exclude<Category, 'All'>)
      ? (raw as Exclude<Category, 'All'>)
      : '';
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
    editBody?.fulfillment.typicalWaitLabel ?? '',
  );
  const [maxRefundHours, setMaxRefundHours] = useState(() =>
    editBody
      ? String(refundBlocksToHours(editBody.fulfillment.refundTimeoutBlocks, chain))
      : (initialDraft?.maxRefundHours ?? (chain === 'kaspa' ? '24' : '48')),
  );
  const [profileReplyHours, setProfileReplyHours] = useState<number | null>(
    () => loadSellerVault()?.expectedReplyHours ?? null,
  );
  const [profileRefundHours, setProfileRefundHours] = useState<number | null>(
    () => loadSellerVault()?.manualRefundHours ?? null,
  );
  const [selectedFiles, setSelectedFiles] = useState<
    Array<{ file: File; label: string; provableSample: boolean }>
  >([]);
  const [fileCompatMap, setFileCompatMap] = useState<Record<string, FileSamplingClassification>>({});
  const selectedFile = selectedFiles[0]?.file ?? null;
  const [randomSamplingEnabled, setRandomSamplingEnabled] = useState(true);
  const [randomSampleCount, setRandomSampleCount] = useState(1);
  const [sampleCountManuallyEdited, setSampleCountManuallyEdited] = useState(false);
  const [exactSampleAnalysis, setExactSampleAnalysis] = useState<SamplePackageAnalysis | null>(null);
  const [coverFile, setCoverFile] = useState<File | null>(null);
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
  const [publishCheckpoint, setPublishCheckpoint] = useState<PublishCheckpoint | null>(null);
  const [kaspaAnchorProgress, setKaspaAnchorProgress] = useState<KaspaAnchorProgress | null>(null);
  const kaspaAnchorAbortRef = React.useRef<AbortController | null>(null);
  const [pendingAnchorReview, setPendingAnchorReview] = useState<PendingAnchorReview | null>(null);
  const [showAnchorReview, setShowAnchorReview] = useState(false);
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

  // Hydrate creator-profile reply/refund hours from the published Creator Profile when this
  // browser does not have them cached yet (existing seller on a fresh device).
  useEffect(() => {
    const vault = loadSellerVault();
    if (!vault?.identity?.creator_id) return;
    if (vault.expectedReplyHours != null && vault.manualRefundHours != null) return;
    let active = true;
    void fetchCreatorProfileLive(vault.identity.creator_id).then((remoteProfile) => {
      if (!active || !remoteProfile) return;
      const synced = applyRemoteCreatorProfileToVault(vault, remoteProfile);
      setProfileReplyHours(synced.expectedReplyHours ?? null);
      setProfileRefundHours(synced.manualRefundHours ?? null);
    });
    return () => {
      active = false;
    };
  }, []);

  const walletPayoutXpub = (() => {
    if (!connectedWallet || chain === 'kaspa') return null;
    const xpub = bchWalletConnector.getReceiveXpub();
    return xpub && isValidHdXpub(xpub) ? xpub : null;
  })();

  const prevConnectedAddressRef = React.useRef<string | null>(connectedWallet?.address ?? null);
  useEffect(() => {
    const currentAddr = connectedWallet?.address ?? null;
    const justConnected = Boolean(currentAddr && currentAddr !== prevConnectedAddressRef.current);
    prevConnectedAddressRef.current = currentAddr;
    if (!connectedWallet) return;

    const currentPayout = payoutAddress.trim();
    const walletAddress = connectedWallet.address?.trim() ?? '';
    // A wallet that just connected and exposes a receive xpub/tpub should default to
    // Anonymous mode, unless the user already has a different payout destination.
    const canUseWalletKey =
      !currentPayout || (walletAddress.length > 0 && currentPayout === walletAddress);
    if (justConnected && walletPayoutXpub && canUseWalletKey) {
      setPayoutMode('anonymous');
      setPayoutAddress(walletPayoutXpub);
      setSavedXpubDraft(walletPayoutXpub);
      return;
    }

    if (payoutMode === 'anonymous') {
      if (walletPayoutXpub) {
        setPayoutAddress((current) => {
          const trimmed = current.trim();
          return !trimmed || trimmed === connectedWallet.address ? walletPayoutXpub : current;
        });
      } else if (justConnected && !currentPayout && connectedWallet.address) {
        // Wallet just connected without an extended public key (e.g. KasWare, Kastle, WC2):
        // default to Transparent mode with the connected address (while still letting the user
        // manually click Anonymous to paste a kpub / xpub).
        setPayoutMode('transparent');
        setPayoutAddress(connectedWallet.address);
      }
    } else if (connectedWallet.address) {
      setPayoutAddress((current) => (!current.trim() ? connectedWallet.address : current));
    }
  }, [connectedWallet, walletPayoutXpub, payoutMode, payoutAddress]);

  const handleSelectPayoutMode = (nextMode: 'anonymous' | 'transparent') => {
    if (nextMode === payoutMode) return;
    const trimmed = payoutAddress.trim();
    if (payoutMode === 'anonymous' && trimmed) setSavedXpubDraft(trimmed);
    if (payoutMode === 'transparent' && trimmed) setSavedAddressDraft(trimmed);
    setPayoutMode(nextMode);
    if (nextMode === 'anonymous') {
      setPayoutAddress(savedXpubDraft || walletPayoutXpub || '');
    } else {
      setPayoutAddress(savedAddressDraft || connectedWallet?.address || '');
    }
  };

  const handlePayoutInputChange = (value: string) => {
    setPayoutAddress(value);
    const trimmed = value.trim();
    if (isValidHdXpub(trimmed)) {
      setSavedXpubDraft(trimmed);
      if (payoutMode !== 'anonymous') setPayoutMode('anonymous');
    } else if (isValidChainAddress(trimmed, chain, network)) {
      setSavedAddressDraft(trimmed);
      if (payoutMode !== 'transparent') setPayoutMode('transparent');
    }
  };

  const handleManualTypicalWaitChange = (value: string) => {
    setManualTypicalWait(value);
    const replyHours = parseTypicalWaitHours(value);
    if (replyHours != null) {
      const refundHours = Number(maxRefundHours || '0');
      if (refundHours < replyHours) setMaxRefundHours(String(replyHours));
    }
  };

  const handleMaxRefundHoursChange = (value: string) => {
    setMaxRefundHours(value);
  };

  // First-time sellers who publish inline reply/refund times also save them to the Creator
  // Profile and publish the updated signed profile (best-effort after a successful listing).
  const persistProfileFromFirstPublish = async (
    replyHours: number | null,
    refundHours: number | null,
  ) => {
    if (replyHours == null || refundHours == null) return;
    try {
      const updated = updateSellerVaultProfile({
        expectedReplyHours: replyHours,
        manualRefundHours: refundHours,
      });
      const remote = await fetchCreatorProfileLive(updated.identity.creator_id);
      const nextRevision =
        Math.max(updated.profileRevision ?? 0, remote?.body.revision ?? 0) + 1;
      const signed = await buildAndSignCreatorProfile(updated, nextRevision);
      const published = await publishCreatorProfileLive(signed);
      saveSellerVault({ ...updated, profileRevision: published.body.revision });
      setProfileReplyHours(replyHours);
      setProfileRefundHours(refundHours);
    } catch {
      // Best-effort: leave the listing published even if the profile sync fails transiently.
    }
  };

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
      maxRefundHours,
      ...(selectedFile ? { fileName: selectedFile.name } : {}),
    };
    try {
      window.localStorage.setItem(publishDraftStorageKey(), JSON.stringify(draft));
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
    maxRefundHours,
    selectedFile,
    submitted,
    isEditing,
  ]);

  // A global Creator Profile (if configured) is authoritative for reply/refund times on every
  // new listing; a first-time seller edits them inline instead.
  const profileConfigured = profileReplyHours != null && profileRefundHours != null;
  const effectiveTypicalWaitLabel = profileConfigured
    ? formatExpectedReplyHours(profileReplyHours as number)
    : manualTypicalWait;
  const effectiveMaxRefundHours = profileConfigured
    ? String(profileRefundHours)
    : maxRefundHours;

  // Listing always stores the seller's manual/fallback refund timeout; live Instant
  // orders enforce a chain-native fixed timeout automatically while online.
  const manualRefundTimeoutBlocks = hoursToRefundBlocks(
    Number(effectiveMaxRefundHours || (chain === 'kaspa' ? '24' : '48')),
    chain,
  );
  const effectiveRefundTimeoutBlocks = manualRefundTimeoutBlocks;
  const submissionFeeBch =
    indexerInfo && indexerInfo.policy === 'fee'
      ? Number((indexerInfo.minFeeSats / 1e8).toFixed(6))
      : indexerInfo && indexerInfo.policy === 'free'
        ? 0
        : STOREFRONT_INFO.listingFeeBch;

  const fileKeyFor = (file: File) => `${file.name}:${file.size}:${file.lastModified}`;

  useEffect(() => {
    let cancelled = false;
    if (selectedFiles.length === 0) return;
    void Promise.all(
      selectedFiles.map(async ({ file }) => {
        const key = fileKeyFor(file);
        const info = await inspectFileSamplingCompatibility(file);
        return [key, info] as const;
      }),
    ).then((entries) => {
      if (cancelled) return;
      setFileCompatMap((prev) => {
        const next = { ...prev };
        for (const [k, v] of entries) next[k] = v;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [selectedFiles]);

  const getFileCompat = (file: File): FileSamplingClassification =>
    fileCompatMap[fileKeyFor(file)] ??
    classifyFileForRandomSampling(file.name, file.type || '', file.size);

  const eligibleForRandomFiles = selectedFiles.filter(
    (entry) => !entry.provableSample && getFileCompat(entry.file).compatible,
  );
  const eligibleFilesSignature = JSON.stringify(
    eligibleForRandomFiles.map((e) => [e.file.name, e.file.size, e.file.lastModified]),
  );
  const estimatedSampleGuidance = estimateSuggestedSampleCount(
    eligibleForRandomFiles.map((e) => ({
      filename: e.file.name,
      mimeType: e.file.type || 'application/octet-stream',
      sizeBytes: e.file.size,
    })),
  );
  const sampleGuidance = exactSampleAnalysis
    ? {
        suggestedCount: exactSampleAnalysis.suggestedCount,
        maxSafe: exactSampleAnalysis.maxSafe,
      }
    : {
        suggestedCount: estimatedSampleGuidance.suggestedCount,
        maxSafe: estimatedSampleGuidance.maxSafe,
      };

  useEffect(() => {
    setExactSampleAnalysis(null);
    if (eligibleForRandomFiles.length === 0) {
      setSampleCountManuallyEdited(false);
      setRandomSampleCount(1);
      return;
    }
    if (!sampleCountManuallyEdited) {
      setRandomSampleCount(estimatedSampleGuidance.suggestedCount);
    } else {
      setRandomSampleCount((prev) => Math.max(1, Math.min(estimatedSampleGuidance.maxSafe, prev)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligibleFilesSignature]);

  const incompatibleSelectedFiles = selectedFiles.filter(
    (entry) => !entry.provableSample && !getFileCompat(entry.file).compatible,
  );
  const randomSamplingSupported =
    pricingMode !== 'free' && eligibleForRandomFiles.length > 0;
  const effectiveRandomSamplingEnabled = randomSamplingEnabled && randomSamplingSupported;
  /** New storefronts require the content-bound A′ flow for every Kaspa create, sampled or not. */
  const kaspaBoundAnchorsForAll =
    isKaspa &&
    indexerInfo?.kaspaAnchorBinding === true &&
    indexerInfo?.kaspaSyntheticAnchors !== true;

  const runPublishFlow = async (mode: 'publish' | 'review') => {
    setWorking(true);
    setPublishError(null);
    if (mode === 'review') {
      setWorkingLabel('Building transaction review…');
    }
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
          if (!Number.isFinite(priceSats) || priceSats < 2000) {
            throw new Error(
              `Live ${ticker}/${fiatCurrency} exchange rate is unavailable right now. Switch to Fixed ${ticker} pricing or retry shortly.`,
            );
          }
          pricingSpec = { displayCurrency: fiatCurrency, targetCents };
        } else {
          priceSats = Math.round(Number(priceBch) * 1e8);
          if (!Number.isFinite(priceSats) || priceSats < 2000) {
            throw new Error(`Enter a valid price of at least 0.00002 ${ticker}.`);
          }
        }
      }
      if (!cleanTitle) throw new Error('Enter a title for your listing.');
      if (!category) throw new Error('Choose a category for your listing.');
      if (!isFreeRelease && !payoutAddress.trim()) {
        throw new Error(
          `Enter the ${isKaspa ? 'Kaspa xpub or address' : 'BCH xpub, tpub, or address'} where you want to receive sales.`,
        );
      }
      if (!isFreeRelease && !effectiveTypicalWaitLabel.trim()) {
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
          throw new Error(
            'Restore your recovery phrase or create a seller identity in Seller Dashboard to sign revisions.',
          );
        }
        if (!connectedWallet && !isKaspa) {
          onOpenWalletConnect?.();
          throw new Error(`Connect a ${ticker} wallet to sign and broadcast the revision anchor.`);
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
            typicalWaitLabel: isFreeRelease ? 'Free download' : effectiveTypicalWaitLabel,
            refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          },
        });

        let anchored: { signedTransaction: string; txid: string } | null = null;
        if (!isKaspa && connectedWallet) {
          const preparedTx =
            pendingAnchorReview?.kind === 'revision' &&
            pendingAnchorReview.prepared.listingSha256 === prepared.listingSha256
              ? pendingAnchorReview.preparedTx
              : await bchWalletConnector.prepareAnchorWithConnectedWallet({
                  creatorIdPrefixHex: prepared.creatorIdPrefixHex,
                  listingSha256Hex: prepared.listingSha256,
                  listingTitle: prepared.signedListing.body.title,
                });

          if (mode === 'review') {
            setPendingAnchorReview({
              kind: 'revision',
              vault,
              prepared,
              preparedTx,
            });
            setShowAnchorReview(true);
            return;
          }

          setWalletConfirmationPending(true);
          setWorkingLabel(
            `Confirm revision #${prepared.signedListing.body.revision} in ${connectedWallet.walletName}…`,
          );
          anchored = await bchWalletConnector.signPreparedWalletTransaction(preparedTx);
          setWalletConfirmationPending(false);
          setPendingAnchorReview(null);
          setShowAnchorReview(false);
        }

        setWorkingLabel('Submitting revision to storefront…');
        const submittedRes = await finalizeBrowserListingSubmission({
          vault,
          prepared,
          ...(anchored
            ? { anchorTxHex: anchored.signedTransaction, anchorTxId: anchored.txid }
            : {}),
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
      const useRandomSampling = effectiveRandomSamplingEnabled;
      if (useRandomSampling && !liveMode) {
        throw new Error('Storefront is unreachable right now — reconnect to publish a randomly sampled listing.');
      }
      if (useRandomSampling && !connectedWallet && !isKaspa) {
        throw new Error(`Connect a ${ticker} wallet to publish a randomly sampled listing.`);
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
      let randomSamplingSourceFiles:
        | Array<{ filename: string; mimeType: string }>
        | undefined;
      if (useRandomSampling) {
        setWorkingLabel('Slicing files into verifiable partial samples…');
        const sliced = await sliceFilesForRandomSampling(
          await Promise.all(
            selectedFiles.map(async (entry) => ({
              filename: entry.file.name,
              mimeType: entry.file.type || 'application/octet-stream',
              bytes: new Uint8Array(await entry.file.arrayBuffer()),
              manualPreview: entry.provableSample,
            })),
          ),
        );
        publishFiles = [
          ...sliced.slices.map((slice) => ({
            id: slice.id,
            file: new Blob([new Uint8Array(slice.bytes)]),
            fileName: slice.filename,
            label: slice.label,
            mimeType: slice.mimeType,
            provableSample: false,
          })),
          ...sliced.extraArtifacts.map((extra) => ({
            id: extra.id,
            file: new Blob([new Uint8Array(extra.bytes)]),
            fileName: extra.filename,
            label: extra.label,
            mimeType: extra.mimeType,
            provableSample: extra.provableSample,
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
        const effectiveSampleCount = clampSampleCountForPackage(randomSampleCount, sliced);
        randomSamplingSpec = {
          containerFormat: sliced.containerFormat,
          originalFilename: sliced.originalFilename,
          originalMimeType: sliced.originalMimeType,
          sliceArtifactIds: sliced.slices.map((slice) => slice.id),
          containerShellArtifactId: sliced.containerShell.id,
          sampleCount: effectiveSampleCount,
          selectionMode: 'per-file',
          fileStatuses: sliced.fileStatuses,
        };
        randomSamplingSourceFiles = sliced.sourceFiles;
      }

      // Decide how this Kaspa listing is anchored from the storefront's advertised capabilities.
      // BCH never uses these paths.
      const kaspaPublishPath = isKaspa
        ? resolveKaspaPublishPath({
            policy: indexerInfo?.policy,
            kaspaAnchorBinding: indexerInfo?.kaspaAnchorBinding,
            kaspaSyntheticAnchors: indexerInfo?.kaspaSyntheticAnchors,
            randomSampling: Boolean(randomSamplingSpec),
          })
        : null;
      const kaspaNeedsWallet = kaspaPublishPath === 'a-prime';

      // Path 1: Browser Seller Vault (+ a connected wallet, except Kaspa's dev/synthetic/legacy
      // free-policy and pasted-fee paths which do not need one).
      const canPublishFromBrowserVault =
        liveMode &&
        (Boolean(connectedWallet) ||
          (isKaspa &&
            !kaspaNeedsWallet &&
            (indexerInfo?.policy === 'free' || Boolean(kaspaFeeTxId.trim()))));
      if (canPublishFromBrowserVault) {
        const effectivePayout =
          payoutAddress.trim() ||
          (payoutMode === 'anonymous'
            ? (walletPayoutXpub ?? '')
            : (connectedWallet?.address ?? ''));
        if (!isFreeRelease) {
          if (payoutMode === 'anonymous' && !isValidHdXpub(effectivePayout)) {
            throw new Error(
              isKaspa
                ? 'Anonymous payout mode requires a valid kpub, ktub, xpub, or tpub (or switch to Transparent mode to use a standard Kaspa address).'
                : 'Anonymous payout mode requires a valid xpub or tpub (or switch to Transparent mode to use a standard BCH address).',
            );
          }
          if (payoutMode === 'transparent' && !effectivePayout) {
            throw new Error(`Enter a ${isKaspa ? 'Kaspa' : 'BCH'} payout address or connect a wallet.`);
          }
        }
        const vault = await ensureSellerVault({
          creatorName: cleanCreatorName,
          payoutAddress: effectivePayout,
        });

        // Reuse an already encrypted/uploaded/signed listing when nothing that affects the signed
        // body has changed. This makes an underfunded wallet recoverable: top up, publish again,
        // and only the anchor transaction is retried.
        const fingerprint = JSON.stringify({
          creatorId: vault.identity.creator_id,
          creatorName: cleanCreatorName,
          title: cleanTitle,
          subtitle: subtitle.trim(),
          description: description.trim(),
          category,
          isFreeRelease,
          priceSats,
          pricing: pricingSpec,
          payWhatYouWant: !isFreeRelease && allowPayWhatYouWant,
          mirrors: extraMirrors,
          autoSpeed,
          wait: isFreeRelease ? 'Free download' : effectiveTypicalWaitLabel,
          refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          payout: effectivePayout,
          sampling: useRandomSampling
            ? { count: randomSampleCount }
            : null,
          files: selectedFiles.map((entry) => [
            entry.file.name,
            entry.file.size,
            entry.file.lastModified,
            entry.file.type,
            entry.label,
            entry.provableSample,
          ]),
          cover: coverFile
            ? [coverFile.name, coverFile.size, coverFile.lastModified, coverFile.type]
            : null,
        });

        const reusable =
          publishCheckpoint && publishCheckpoint.fingerprint === fingerprint
            ? publishCheckpoint
            : null;

        let prepared: BrowserPreparedListing;
        let checkpoint: PublishCheckpoint;
        if (reusable) {
          prepared = reusable.prepared;
          checkpoint = reusable;
          setEncryptionProgress(null);
          setWorkingLabel('Using the files you already encrypted…');
        } else {
          setWorkingLabel('Encrypting & signing in WASM…');
          prepared = await prepareListingFromBrowserVault({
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
            typicalWaitLabel: isFreeRelease ? 'Free download' : effectiveTypicalWaitLabel,
            refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
            fileName,
            fileSource,
            files: publishFiles,
            randomSampling: randomSamplingSpec,
            sourceFiles: randomSamplingSourceFiles,
            onEncryptionProgress: setEncryptionProgress,
            onUploadRetry: (retry) => {
              const seconds = Math.max(1, Math.ceil(retry.delayMs / 1000));
              setWorkingLabel(
                retry.status === 429
                  ? `Storefront is limiting uploads — retrying in ${seconds}s…`
                  : `Upload interrupted — retrying in ${seconds}s…`,
              );
            },
            cover: coverFile
              ? {
                  bytes: new Uint8Array(await coverFile.arrayBuffer()),
                  mimeType: coverFile.type || 'image/jpeg',
                }
              : null,
            payoutAddress: effectivePayout,
            creatorName: cleanCreatorName,
          });
          checkpoint = { fingerprint, prepared };
          setPublishCheckpoint(checkpoint);
        }

        let anchor = checkpoint.anchor;
        if (!anchor) {
          if (isKaspa) {
            const kaspaFeeAddress = indexerInfo?.feeAddress ?? '';
            if (kaspaPublishPath === 'a-prime') {
              // Parity flow: every Kaspa create (fee or free, sampled or not) binds its content to
              // an on-chain HWK1 anchor. A pasted plain fee txid or a bare wallet fee send cannot
              // commit to the listing, so both legacy shortcuts are refused.
              const pastedTxId = kaspaFeeTxId.trim();
              if (pastedTxId) {
                throw new Error(
                  'Kaspa listings are anchored by this app. Clear the pasted fee transaction id and publish with a connected wallet — a plain fee payment cannot commit to the listing content.',
                );
              }
              if (!connectedWallet) {
                onOpenWalletConnect?.();
                throw new Error(
                  'Connect KasWare or Kastle to fund the content-bound Kaspa anchor. The payment goes to your own derived address first, then Hashwick publishes the bound anchor from it.',
                );
              }
              const storefrontFeeSompi =
                indexerInfo?.policy === 'fee' && indexerInfo.feeAddress
                  ? indexerInfo.minFeeSats
                  : 0;
              if (checkpoint.kaspaAnchor?.anchorTxId) {
                anchor = { anchorTxId: checkpoint.kaspaAnchor.anchorTxId };
              } else {
                const kaspaNetwork = network === 'mainnet' ? 'mainnet' : 'testnet-10';
                const anchorPayload = {
                  creatorIdPrefixHex: prepared.creatorIdPrefixHex,
                  listingSha256Hex: prepared.listingSha256,
                };
                const plan = await planKaspaAnchorFunding({
                  rootSecretHex: resolveKaspaClaimKey(vault).privateKeyHex,
                  creatorId: vault.identity.creator_id,
                  listingId: prepared.listingId,
                  network: kaspaNetwork,
                  // Unused for a zero-fee anchor, which emits no storefront fee output.
                  feeAddress: kaspaFeeAddress,
                  storefrontFeeSompi,
                  anchor: anchorPayload,
                });
                setWorkingLabel(
                  storefrontFeeSompi > 0
                    ? `One wallet approval: send ${plan.fundAmountSompi} sompi to your derived anchor address ${plan.anchorAddress} (${storefrontFeeSompi} sompi fee + relay fee). Hashwick never holds the key or the funds.`
                    : `One wallet approval: send ${plan.fundAmountSompi} sompi to your derived anchor address ${plan.anchorAddress}. This only covers the network relay fee; the dust-threshold change returns to your own derived address, and Hashwick never holds the key or the funds.`,
                );
                const controller = new AbortController();
                kaspaAnchorAbortRef.current = controller;
                try {
                  const anchored = await runKaspaAnchorFlow({
                    plan,
                    anchor: anchorPayload,
                    feeAddress: kaspaFeeAddress,
                    network: kaspaNetwork,
                    ...(checkpoint.kaspaAnchor ? { existing: checkpoint.kaspaAnchor } : {}),
                    signal: controller.signal,
                    sendFunding: async (address, amountSompi) => {
                      setWalletConfirmationPending(true);
                      setWorkingLabel(
                        `Confirm ${amountSompi} sompi to ${address} in ${connectedWallet.walletName}…`,
                      );
                      try {
                        return await kaspaWalletConnector.sendKaspa(address, amountSompi);
                      } finally {
                        setWalletConfirmationPending(false);
                      }
                    },
                    onProgress: (progress) => {
                      setKaspaAnchorProgress(progress);
                      setWorkingLabel(progress.message);
                    },
                    onCheckpoint: (kaspaAnchor) => {
                      checkpoint = { ...checkpoint, kaspaAnchor };
                      setPublishCheckpoint(checkpoint);
                    },
                  });
                  anchor = { anchorTxId: anchored.anchorTxId };
                } finally {
                  kaspaAnchorAbortRef.current = null;
                  setKaspaAnchorProgress(null);
                  setWalletConfirmationPending(false);
                }
              }
            } else if (indexerInfo?.policy === 'fee' && indexerInfo.feeAddress) {
              // Legacy fee flow (old indexer or the synthetic dev override): paste a paid txid or
              // send a bare fee payment. Sampled listings are routed to A′ above.
              const pastedTxId = kaspaFeeTxId.trim();
              if (pastedTxId) {
                if (!/^[0-9a-f]{64}$/i.test(pastedTxId)) {
                  throw new Error('Paste the 64-character Kaspa fee payment transaction id.');
                }
                anchor = { anchorTxId: pastedTxId };
              } else if (connectedWallet) {
                setWalletConfirmationPending(true);
                setWorkingLabel(`Confirm the ${indexerInfo.minFeeSats} sompi listing fee in ${connectedWallet.walletName}…`);
                const feeTxId = await kaspaWalletConnector.sendKaspa(
                  indexerInfo.feeAddress,
                  indexerInfo.minFeeSats,
                );
                setWalletConfirmationPending(false);
                anchor = { anchorTxId: feeTxId };
              } else {
                onOpenWalletConnect?.();
                throw new Error(
                  'Connect KasWare or Kastle to pay the Kaspa listing fee, or paste a paid Kaspa fee transaction id.',
                );
              }
            } else {
              // Dev synthetic override or legacy free Kaspa listing: no on-chain anchor.
              anchor = {};
            }
          } else {
            const preparedTx =
              pendingAnchorReview?.kind === 'publish' &&
              pendingAnchorReview.prepared.listingSha256 === prepared.listingSha256
                ? pendingAnchorReview.preparedTx
                : await bchWalletConnector.prepareAnchorWithConnectedWallet({
                    creatorIdPrefixHex: prepared.creatorIdPrefixHex,
                    listingSha256Hex: prepared.listingSha256,
                    listingTitle: cleanTitle,
                    storefrontFeeAddress:
                      indexerInfo?.policy === 'fee' ? indexerInfo.feeAddress : undefined,
                    storefrontFeeSats:
                      indexerInfo?.policy === 'fee' ? indexerInfo.minFeeSats : 0,
                  });

            if (mode === 'review') {
              setPendingAnchorReview({
                kind: 'publish',
                vault,
                prepared,
                preparedTx,
                checkpoint,
              });
              setShowAnchorReview(true);
              return;
            }

            setWalletConfirmationPending(true);
            setWorkingLabel(`Confirm in ${connectedWallet!.walletName}…`);
            const anchored = await bchWalletConnector.signPreparedWalletTransaction(preparedTx);
            setWalletConfirmationPending(false);
            setPendingAnchorReview(null);
            setShowAnchorReview(false);
            anchor = { anchorTxHex: anchored.signedTransaction, anchorTxId: anchored.txid };
          }
          checkpoint = { ...checkpoint, anchor };
          setPublishCheckpoint(checkpoint);
        } else if (mode === 'review') {
          setPublishError('Listing anchor was already signed. Click Publish listing to finish submitting.');
          return;
        }

        setWorkingLabel('Submitting listing to storefront…');
        const submittedRes = await finalizeBrowserListingSubmission({
          vault,
          prepared,
          ...(anchor.anchorTxHex ? { anchorTxHex: anchor.anchorTxHex } : {}),
          ...(anchor.anchorTxId ? { anchorTxId: anchor.anchorTxId } : {}),
        });
        setPublishCheckpoint(null);

        if (!isFreeRelease && !profileConfigured) {
          await persistProfileFromFirstPublish(
            parseTypicalWaitHours(effectiveTypicalWaitLabel),
            Number(effectiveMaxRefundHours) || null,
          );
        }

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
          typicalWaitLabel: isFreeRelease ? 'Free download' : effectiveTypicalWaitLabel,
          refundTimeoutBlocks: effectiveRefundTimeoutBlocks,
          fileName,
          fileContentBase64: bin,
          cover: coverFile
            ? {
                mimeType: coverFile.type || 'image/jpeg',
                contentBase64: bytesToBase64(new Uint8Array(await coverFile.arrayBuffer())),
              }
            : undefined,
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
          isKaspa
            ? kaspaPublishPath === 'a-prime'
              ? 'Connect KasWare or Kastle to publish a Kaspa listing. Every new Kaspa listing needs a content-bound on-chain anchor, and the payment goes to your own derived address first.'
              : 'Connect KasWare or Kastle to publish a paid Kaspa listing, or choose a free listing.'
            : 'Connect a BCH wallet (WizardConnect or WalletConnect) to sign the on-chain listing anchor.',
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
      const message = err instanceof Error ? err.message : String(err);
      const isFundingError =
        /spendable|not enough|insufficient|exceeds available|fund the connected address/i.test(
          message,
        );
      setPublishError(
        isFundingError ? `${message} Retry once you have enough funds.` : message,
      );
    } finally {
      setWorking(false);
      setWalletConfirmationPending(false);
      setEncryptionProgress(null);
      setKaspaAnchorProgress(null);
    }
  };

  const handleCancelKaspaAnchor = () => {
    kaspaAnchorAbortRef.current?.abort();
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    await runPublishFlow('publish');
  };

  const handleConfirmPendingAnchor = async () => {
    if (!pendingAnchorReview || !connectedWallet) return;
    setWorking(true);
    setPublishError(null);
    setWalletConfirmationPending(true);
    setWorkingLabel(
      pendingAnchorReview.kind === 'revision'
        ? `Confirm revision #${pendingAnchorReview.prepared.signedListing.body.revision} in ${connectedWallet.walletName}…`
        : `Confirm in ${connectedWallet.walletName}…`,
    );
    try {
      const anchored = await bchWalletConnector.signPreparedWalletTransaction(
        pendingAnchorReview.preparedTx,
      );
      setWalletConfirmationPending(false);

      if (pendingAnchorReview.kind === 'publish' && pendingAnchorReview.checkpoint) {
        setPublishCheckpoint({
          ...pendingAnchorReview.checkpoint,
          anchor: { anchorTxHex: anchored.signedTransaction, anchorTxId: anchored.txid },
        });
      }

      setPendingAnchorReview(null);
      setShowAnchorReview(false);
      setWorkingLabel(
        pendingAnchorReview.kind === 'revision'
          ? 'Submitting revision to storefront…'
          : 'Submitting listing to storefront…',
      );
      const submittedRes = await finalizeBrowserListingSubmission({
        vault: pendingAnchorReview.vault,
        prepared: pendingAnchorReview.prepared,
        anchorTxHex: anchored.signedTransaction,
        anchorTxId: anchored.txid,
      });

      if (pendingAnchorReview.kind === 'publish') {
        setPublishCheckpoint(null);
        clearPublishDraft();
        if (pricingMode !== 'free' && !profileConfigured) {
          await persistProfileFromFirstPublish(
            parseTypicalWaitHours(effectiveTypicalWaitLabel),
            Number(effectiveMaxRefundHours) || null,
          );
        }
      }
      setLivePublish({
        listingId: submittedRes.listingId,
        revision:
          pendingAnchorReview.kind === 'revision'
            ? pendingAnchorReview.prepared.signedListing.body.revision
            : undefined,
        creatorId: pendingAnchorReview.vault.identity.creator_id,
        hMaster: pendingAnchorReview.prepared.catalogEntry.hMasterHex,
        ciphertextSha256: pendingAnchorReview.prepared.catalogEntry.ciphertextSha256,
        sigPreview: 'ML-DSA-65 verified (Browser Vault)',
        anchorTxId: submittedRes.anchorTxId,
      });
      setSubmitted(true);
      if (onPublished) await onPublished();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const needsFunding =
        /spendable|not enough|insufficient|exceeds available|fund the connected/i.test(msg);
      setPublishError(needsFunding ? `${msg} Retry once you have enough funds.` : msg);
      setPendingAnchorReview(null);
      setShowAnchorReview(false);
    } finally {
      setWalletConfirmationPending(false);
      setWorking(false);
    }
  };

  const handleAddAnother = () => {
    setPendingAnchorReview(null);
    setShowAnchorReview(false);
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
    setRandomSamplingEnabled(true);
    setRandomSampleCount(1);
    setSampleCountManuallyEdited(false);
    setExactSampleAnalysis(null);
    setCoverFile(null);
    setPublishCheckpoint(null);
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
              ? submitted && livePublish?.revision
                ? `Revision #${livePublish.revision} saved.`
                : `Update the details, price, or delivery settings for revision #${editingListing.revision + 1}.`
              : 'Describe your work, choose what buyers receive, and set your price. Files are encrypted in your browser before publishing.'}
          </p>
        </div>
      </div>

      {submitted ? (
        <PublishSuccess
          chain={chain}
          isEditing={isEditing}
          revision={livePublish?.revision}
          livePublish={livePublish}
          randomSamplingEnabled={!isEditing && effectiveRandomSamplingEnabled}
          onRandomSamplesPublished={onPublished}
          approvalRequired={Boolean(indexerInfo?.approvalRequired)}
          autoSpeed={autoSpeed}
          manualTypicalWait={effectiveTypicalWaitLabel}
          maxRefundHours={effectiveMaxRefundHours}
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
                    Category <span className="font-normal text-[var(--hw-ink-faint)]">(required)</span>
                  </label>
                  <select
                    value={category}
                    onChange={(e) =>
                      setCategory(e.target.value === '' ? '' : (e.target.value as Exclude<Category, 'All'>))
                    }
                    className={`w-full rounded-xl border bg-[var(--hw-bg)] px-3.5 py-2.5 text-sm focus:outline-none focus:border-[var(--hw-accent)] ${
                      category
                        ? 'border-[var(--hw-border)] text-[var(--hw-ink)]'
                        : 'border-[var(--hw-accent)]/45 text-[var(--hw-ink-muted)]'
                    }`}
                  >
                    <option value="" disabled>
                      Select a category…
                    </option>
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
                <p className="text-sm text-[var(--hw-ink-muted)]">Buyers pay you directly in {chainName(chain)}.</p>
              </div>

              {(() => {
                const trimmedPayout = payoutAddress.trim();
                const isUsingConnectedWallet = Boolean(
                  connectedWallet &&
                    ((payoutMode === 'anonymous' &&
                      walletPayoutXpub &&
                      trimmedPayout === walletPayoutXpub) ||
                      (payoutMode === 'transparent' &&
                        connectedWallet.address &&
                        trimmedPayout === connectedWallet.address)),
                );
                const canFillFromWallet = Boolean(
                  connectedWallet &&
                    (payoutMode === 'transparent' || Boolean(walletPayoutXpub)),
                );
                return (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Payout mode{' '}
                    <span className="font-normal text-[var(--hw-ink-faint)]">
                      ({pricingMode !== 'free' ? 'required' : 'optional for free releases'})
                    </span>
                  </label>
                  {isUsingConnectedWallet && connectedWallet ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/40 px-2.5 py-0.5 text-xs font-semibold text-[var(--hw-verified)] shrink-0">
                      <Check className="h-3.5 w-3.5" />
                      Your {connectedWallet.walletName} wallet
                    </span>
                  ) : (
                    canFillFromWallet &&
                    connectedWallet && (
                      <button
                        type="button"
                        onClick={() =>
                          setPayoutAddress(
                            payoutMode === 'anonymous'
                              ? (walletPayoutXpub ?? '')
                              : connectedWallet.address,
                          )
                        }
                        className="text-sm font-medium text-[var(--hw-accent)] hover:underline cursor-pointer shrink-0"
                      >
                        Use connected wallet
                      </button>
                    )
                  )}
                </div>

                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-1 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-1">
                  <button
                    type="button"
                    onClick={() => handleSelectPayoutMode('anonymous')}
                    className={`rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                      payoutMode === 'anonymous'
                        ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                        : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
                    }`}
                  >
                    {isKaspa ? 'Anonymous (kpub / xpub)' : 'Anonymous (xpub / tpub)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSelectPayoutMode('transparent')}
                    className={`rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors cursor-pointer ${
                      payoutMode === 'transparent'
                        ? 'bg-[var(--hw-accent)] text-[var(--hw-accent-fg)]'
                        : 'text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)]'
                    }`}
                  >
                    Transparent ({ticker} address)
                  </button>
                </div>

                <input
                  type="text"
                  required={pricingMode !== 'free'}
                  value={payoutAddress}
                  onChange={(e) => handlePayoutInputChange(e.target.value)}
                  placeholder={
                    payoutMode === 'anonymous'
                      ? walletPayoutXpub ||
                        (isKaspa
                          ? 'Paste a kpub / ktub (e.g. from Kaspium) or xpub'
                          : 'Paste an xpub or tpub from your wallet')
                      : connectedWallet?.address ||
                        (isKaspa
                          ? network === 'mainnet'
                            ? 'kaspa:q...'
                            : 'kaspatest:q...'
                          : 'bchtest:q... or bitcoincash:q...')
                  }
                  className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-4 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)]"
                />
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  {payoutMode === 'anonymous'
                    ? isValidHdXpub(payoutAddress) || walletPayoutXpub
                      ? 'Fresh payout address for every purchase.'
                      : isKaspa
                        ? 'Fresh payout address for every purchase — paste a kpub / ktub (e.g. from Kaspium) or xpub.'
                        : 'Fresh payout address for every purchase — paste an xpub or tpub from your wallet.'
                    : 'Same payout address for every purchase.'}
                </p>
              </div>
                );
              })()}

              <div className="space-y-4">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                    Pricing model
                  </label>
                  <div className={`grid gap-1 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-1 ${isEditing ? 'grid-cols-1 min-[420px]:grid-cols-2' : 'grid-cols-1 min-[420px]:grid-cols-3'}`}>
                    {(
                      [
                        ['bch', `Fixed ${ticker}`],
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
                        {allowPayWhatYouWant ? `Minimum price (${ticker})` : `Price (${ticker})`} <span className="font-normal text-[var(--hw-ink-faint)]">(required)</span>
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
                      {fiatRates &&
                        fiatRates.bchPerCurrency[fiatCurrency] > 0 &&
                        Number(fiatAmount) > 0 && (
                        <p className="text-sm font-mono-code text-[var(--hw-ink-faint)]">
                          Live quote: ≈{' '}
                          {(
                            convertFiatCentsToSats(
                              Math.round(Number(fiatAmount) * 100),
                              fiatCurrency,
                              fiatRates,
                            ) / 1e8
                          ).toFixed(6)}{' '}
                          {ticker} at the current rate
                        </p>
                      )}
                    </div>
                  )}

                  {pricingMode === 'free' && (
                    <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)] px-4 py-3 text-sm text-[var(--hw-verified)]">
                      Anyone can download this release for free and optionally send you a {ticker} tip.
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

                {isKaspa && indexerInfo?.policy === 'fee' && (
                  <div className="space-y-1.5 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-4">
                    <label className="block text-sm font-medium text-[var(--hw-ink-muted)]">
                      Kaspa listing fee payment (required)
                    </label>
                    <p className="text-sm text-[var(--hw-ink-muted)]">
                      {kaspaBoundAnchorsForAll || effectiveRandomSamplingEnabled
                        ? `One wallet approval sends the ${indexerInfo.minFeeSats} sompi fee plus the anchor relay fee to your own derived address; Hashwick then publishes the content-bound anchor from it. The storefront never holds the key or the funds.`
                        : connectedWallet
                          ? `Pay the ${indexerInfo.minFeeSats} sompi fee with ${connectedWallet.walletName} when you publish, or paste an already-paid transaction id.`
                          : `Connect KasWare or Kastle to pay the ${indexerInfo.minFeeSats} sompi fee, or paste an already-paid Kaspa transaction id.`}
                    </p>
                    <input
                      type="text"
                      value={kaspaFeeTxId}
                      onChange={(event) => setKaspaFeeTxId(event.target.value)}
                      disabled={kaspaBoundAnchorsForAll || effectiveRandomSamplingEnabled}
                      placeholder={
                        kaspaBoundAnchorsForAll || effectiveRandomSamplingEnabled
                          ? 'Kaspa listings are anchored by this app'
                          : 'Paste a 64-character paid Kaspa fee txid (optional)'
                      }
                      className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink)] placeholder:text-[var(--hw-ink-faint)] focus:outline-none focus:border-[var(--hw-accent)] disabled:opacity-60"
                    />
                    {kaspaAnchorProgress && (
                      <div className="space-y-2 rounded-lg border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)]/40 px-3 py-2 text-sm text-[var(--hw-ink-muted)]">
                        <p className="break-all">{kaspaAnchorProgress.message}</p>
                        {working && (
                          <button
                            type="button"
                            onClick={handleCancelKaspaAnchor}
                            className="rounded-lg border border-[var(--hw-border-strong)] px-3 py-1 text-xs font-medium text-[var(--hw-ink)] hover:bg-[var(--hw-surface)]"
                          >
                            Cancel waiting
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

              </div>
            </section>

            {!isEditing && (
              <section className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-[var(--hw-ink)]">Files buyers receive <span className="text-sm font-normal text-[var(--hw-ink-faint)]">(required)</span></h2>
                  <p className="text-sm text-[var(--hw-ink-muted)]">
                    Choose one or more files. They cannot be changed after publishing.
                  </p>
                </div>

                <label className="group flex min-h-36 w-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-accent-soft)]/35 px-5 py-7 text-center cursor-pointer transition-colors hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)]/60">
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]">
                    <FileArchive className="h-6 w-6" />
                  </span>
                  <span className="space-y-1">
                    <span className="block text-base font-semibold text-[var(--hw-ink)]">
                      {selectedFiles.length > 0 ? 'Add more files' : 'Choose your files'}
                    </span>
                    <span className="block max-w-md text-sm text-[var(--hw-ink-muted)]">
                      {selectedFiles.length > 0
                        ? 'Pick additional files to include in this listing.'
                        : initialDraft?.fileName
                          ? `Your draft remembers ${initialDraft.fileName}. Choose it again to continue.`
                          : 'Select one or more — music, books, comics, software, artwork, and more'}
                    </span>
                  </span>
                  <span className="rounded-lg bg-[var(--hw-accent)] px-4 py-2 text-sm font-semibold text-[var(--hw-accent-fg)]">
                    Browse files
                  </span>
                  <input
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files ?? []);
                      if (picked.length > 0) {
                        setSelectedFiles((prev) => {
                          const seen = new Set(
                            prev.map(
                              (entry) =>
                                `${entry.file.name}:${entry.file.size}:${entry.file.lastModified}`,
                            ),
                          );
                          const additions = picked
                            .filter((file) => {
                              const key = `${file.name}:${file.size}:${file.lastModified}`;
                              if (seen.has(key)) return false;
                              seen.add(key);
                              return true;
                            })
                            .map((file) => ({
                              file,
                              label: suggestArtifactLabel(file.name),
                              provableSample: false,
                            }));
                          return [...prev, ...additions].sort((a, b) =>
                            a.file.name.localeCompare(b.file.name, undefined, {
                              numeric: true,
                              sensitivity: 'base',
                            }),
                          );
                        });
                      }
                      e.target.value = '';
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
                <div className="space-y-2">
                  <span className="text-sm font-semibold text-[var(--hw-ink)]">
                    Selected files ({selectedFiles.length})
                  </span>
                  <div className="divide-y divide-[var(--hw-border)] rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)]">
                    {selectedFiles.map((entry, idx) => {
                      const compat = getFileCompat(entry.file);
                      return (
                        <div
                          key={`${entry.file.name}-${idx}`}
                          className="flex flex-col gap-1 px-4 py-3"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                            <div className="min-w-0 flex-1 flex flex-wrap items-center justify-between gap-2">
                              <span className="truncate font-mono-code text-sm text-[var(--hw-ink-muted)]">
                                {entry.file.name}
                              </span>
                              <div className="flex items-center gap-2 shrink-0">
                                {pricingMode !== 'free' &&
                                  effectiveRandomSamplingEnabled &&
                                  !entry.provableSample &&
                                  !compat.compatible && (
                                    <span className="rounded-full px-2 py-0.5 text-[11px] font-medium border border-[var(--hw-warning)]/35 bg-[var(--hw-warning)]/10 text-[var(--hw-warning)]">
                                      Not compatible
                                    </span>
                                  )}
                                <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                                  {formatFileSize(entry.file.size)}
                                </span>
                              </div>
                            </div>
                            {selectedFiles.length > 1 && pricingMode !== 'free' && (
                              <label
                                className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--hw-ink-muted)] cursor-pointer shrink-0"
                                title="Publish this whole file for free as a preview"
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
                                Free preview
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
                        </div>
                      );
                    })}
                  </div>
                  <p className="text-sm text-[var(--hw-ink-faint)]">
                    {pricingMode === 'free'
                      ? 'Anyone can download these files for free.'
                      : 'Encrypted in your browser. Buyers pay once and receive every file in full.'}
                  </p>
                </div>
              )}

              {pricingMode !== 'free' && (
                <div className="space-y-5 border-t border-[var(--hw-border)] pt-5">
                  <label
                    className={`flex items-start gap-3 ${
                      randomSamplingSupported ? 'cursor-pointer' : 'opacity-70 cursor-not-allowed'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={
                        selectedFiles.length === 0
                          ? randomSamplingEnabled
                          : effectiveRandomSamplingEnabled
                      }
                      disabled={!randomSamplingSupported}
                      onChange={(event) => setRandomSamplingEnabled(event.target.checked)}
                      className="mt-0.5 rounded border-[var(--hw-border-strong)] accent-[var(--hw-accent)]"
                    />
                    <span className="space-y-1">
                      <span className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                        <Shuffle className="h-4 w-4 text-[var(--hw-verified)]" />
                        Random free samples
                      </span>
                      <span className="block text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                        Share random partial previews chosen by the confirmed {ticker === 'KAS' ? 'Kaspa' : 'BCH'} block—whole files are never revealed.
                      </span>
                    </span>
                  </label>

                  {selectedFiles.length > 0 && !randomSamplingSupported && (
                    <p className="text-sm text-[var(--hw-warning)]">
                      None of your files can be partially sampled. Add an audio, video, image, PDF, EPUB, CBZ, or text file to turn this on.
                    </p>
                  )}

                  {selectedFiles.length > 0 &&
                    randomSamplingSupported &&
                    incompatibleSelectedFiles.length > 0 && (
                      <p className="text-sm text-[var(--hw-ink-faint)]">
                        {incompatibleSelectedFiles.length === 1 ? '1 file is' : `${incompatibleSelectedFiles.length} files are`}{' '}
                        skipped for sampling and only delivered on purchase.
                      </p>
                    )}

                  {effectiveRandomSamplingEnabled && (
                    <div className="max-w-xs space-y-1.5">
                      <label className="block text-sm text-[var(--hw-ink-muted)]">
                        Number of samples
                        <input
                          type="number"
                          min={1}
                          max={sampleGuidance.maxSafe}
                          value={randomSampleCount}
                          onChange={(event) => {
                            const next = Number(event.target.value);
                            if (!Number.isFinite(next)) return;
                            setSampleCountManuallyEdited(true);
                            setRandomSampleCount(
                              Math.max(1, Math.min(sampleGuidance.maxSafe, Math.floor(next))),
                            );
                          }}
                          className="mt-1.5 w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 text-sm text-[var(--hw-ink)]"
                        />
                      </label>
                      {eligibleForRandomFiles.length > 0 && (
                        <p className="text-xs text-[var(--hw-ink-faint)]">
                          Suggested: {sampleGuidance.suggestedCount}
                          {sampleGuidance.maxSafe > 1 ? ` · max ${sampleGuidance.maxSafe}` : ''}
                          {sampleCountManuallyEdited &&
                            randomSampleCount !== sampleGuidance.suggestedCount && (
                              <>
                                {' · '}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSampleCountManuallyEdited(false);
                                    setRandomSampleCount(sampleGuidance.suggestedCount);
                                  }}
                                  className="text-[var(--hw-accent)] hover:underline cursor-pointer"
                                >
                                  Use suggested
                                </button>
                              </>
                            )}
                        </p>
                      )}
                    </div>
                  )}

                  {effectiveRandomSamplingEnabled && (
                    <div>
                      <RandomSamplingGuideAndPreview
                        enabled={effectiveRandomSamplingEnabled}
                        files={eligibleForRandomFiles.length > 0 ? selectedFiles : []}
                        sampleCount={randomSampleCount}
                        onPackageAnalyzed={(analysis) => {
                          setExactSampleAnalysis(analysis);
                          if (!sampleCountManuallyEdited) {
                            setRandomSampleCount(analysis.suggestedCount);
                          } else {
                            setRandomSampleCount((prev) =>
                              Math.max(1, Math.min(analysis.maxSafe, prev)),
                            );
                          }
                        }}
                      />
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
                  Cover art
                </h2>
                <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                  Optional image buyers see in the catalog.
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
              </div>

            </div>
            )}

            {/* Shared Order Fulfillment Settings */}
            {pricingMode !== 'free' && (
              <OrderFulfillmentFields
                autoSpeed={autoSpeed}
                manualTypicalWait={manualTypicalWait}
                maxRefundHours={maxRefundHours}
                chain={chain}
                profileSummary={
                  profileConfigured
                    ? {
                        expectedReplyLabel: formatExpectedReplyHours(profileReplyHours as number),
                        refundLabel: formatRefundWindow(
                          hoursToRefundBlocks(profileRefundHours as number, chain),
                          chain,
                        ),
                      }
                    : null
                }
                onAutoSpeedChange={setAutoSpeed}
                onManualTypicalWaitChange={handleManualTypicalWaitChange}
                onMaxRefundHoursChange={handleMaxRefundHoursChange}
              />
            )}
          </div>

          <PublishSummary
            isEditing={isEditing}
            isFreeRelease={pricingMode === 'free'}
            chain={chain}
            nextRevision={editingListing ? editingListing.revision + 1 : undefined}
            submissionFeeBch={submissionFeeBch}
            effectiveRefundTimeoutBlocks={effectiveRefundTimeoutBlocks}
            connectedWallet={connectedWallet}
            hasDevWallet={hasDevWallet}
            liveMode={liveMode}
            onOpenWalletConnect={onOpenWalletConnect}
            onReviewTransaction={() => void runPublishFlow('review')}
            walletConfirmationPending={walletConfirmationPending}
            publishError={publishError}
            working={working}
            workingLabel={workingLabel}
            encryptionProgress={encryptionProgress}
          />
        </form>
      )}

      {showAnchorReview && pendingAnchorReview && (
        <TransactionBreakdown
          review={pendingAnchorReview.preparedTx.review}
          confirmLabel={
            walletConfirmationPending && connectedWallet
              ? `Confirm in ${connectedWallet.walletName}…`
              : connectedWallet
                ? `Sign in ${connectedWallet.walletName}`
                : 'Sign in wallet'
          }
          confirmBusy={working}
          onConfirm={() => void handleConfirmPendingAnchor()}
          onClose={() => {
            if (!working) setShowAnchorReview(false);
          }}
        />
      )}
    </div>
  );
};
