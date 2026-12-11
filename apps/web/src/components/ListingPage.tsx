import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  MAX_ESCROW_CLAIM_INPUTS,
  addressToPkhHex,
  pubkeyToPkhHex,
  selectEscrowClaimUtxos,
} from '@hashwick/contracts/browser';
import type { Listing, ListingArtifactItem } from '../data/catalog';
import {
  canTransitionCheckout,
  isEscrowCheckoutStage,
  isFundedCheckoutStage,
  type CheckoutStage,
} from '../lib/checkoutMachine';
import {
  type CheckoutPaymentPhase,
  type InstantFailureReason,
  type LiveSwapArtifacts,
  type PurchaseMode,
} from '../lib/checkoutTypes';
import { formatRefundWindow } from '../lib/format';
import {
  chainTicker, chainUnit,
  getInstantRefundTimeoutBlocks,
  isValidChainAddress,
  type HashwickChain,
  type HashwickNetwork,
} from '../lib/chainConfig';
import { useSingleFlight } from '../lib/useSingleFlight';
import {
  deriveBuyerSwapKeypair,
  exportRecoveryReceiptJson,
  loadBuyerVault,
  removeBuyerSwap,
  signProofOfPurchaseMessage,
  upsertBuyerSwap,
  type StoredBuyerSwap,
} from '../lib/buyerVault';
import {
  INDEXER_URL,
  WALLET_BRIDGE_URL,
  cancelPurchaseRequestLive,
  claimRefundLive,
  computeEscrowAddressLive,
  convertFiatCentsToSats,
  createPurchaseRequestLive,
  INSTANT_OFFER_TIMEOUT_MS,
  extractPreimageLive,
  fetchBlobWithMirrorsAndResume,
  fetchEscrowStatusLive,
  fetchEscrowUtxosLive,
  fetchFiatRatesLive,
  fetchIndexerInfoLive,
  fetchListingAvailabilityLive,
  fetchPurchaseRequestLive,
  markRequestFundedLive,
  submitDefectReportLive,
  type LiveEscrowStatus,
  type LivePurchaseRequest,
} from '../lib/liveApi';
import { bytesToHex, hexToBytes, wasmCrypto } from '../lib/wasmCrypto';
import { canonicalOfferBytesBrowser, loadSellerVault, sha256HexBrowser } from '../lib/sellerVaultStorage';
import {
  notificationsEnabled,
  notificationsSupported,
  notifyOnce,
  requestNotificationPermission,
  setNotificationsEnabled,
} from '../lib/browserNotifications';
import {
  bchWalletConnector,
  WalletBroadcastError,
  type ConnectedWalletState,
  type PreparedWalletTransaction,
  type WalletTransactionReview,
} from '../lib/walletConnector';
import { kaspaWalletConnector } from '../lib/kaspaWalletConnector';
import { ListingOverview } from './ListingOverview';
import { ListingAbout } from './ListingAbout';
import { ListingCheckoutPanel } from './ListingCheckoutPanel';
import { DirectExtraCopiesPanel } from './DirectExtraCopiesPanel';
import { DirectSupportPanel } from './DirectSupportPanel';
import { downloadBlob, downloadJsonFile } from '../lib/download';

/** Bounded automatic attempts to recover the key from a freshly-detected seller claim. */
const MAX_CLAIM_RECOVERY_ATTEMPTS = 8;

interface ListingPageProps {
  listing: Listing;
  chain?: HashwickChain;
  network?: HashwickNetwork;
  liveMode?: boolean;
  hasDevWallet?: boolean;
  connectedWallet?: ConnectedWalletState | null;
  defaultRefundAddress?: string;
  resumeSwap?: StoredBuyerSwap | null;
  onRefreshLive?: () => Promise<void>;
  onVaultChange?: () => void;
  onOpenSellerDash?: () => void;
  onOpenWalletConnect?: () => void;
  onOpenCreator?: (creatorId: string) => void;
  onBack: () => void;
}

export const ListingPage: React.FC<ListingPageProps> = ({
  listing,
  chain = 'bch',
  network = 'chipnet',
  liveMode = false,
  hasDevWallet = false,
  connectedWallet = null,
  defaultRefundAddress = '',
  resumeSwap = null,
  onRefreshLive,
  onVaultChange,
  onOpenSellerDash,
  onOpenWalletConnect,
  onOpenCreator,
  onBack,
}) => {
  const [stage, setStageState] = useState<CheckoutStage>(
    resumeSwap ? resumeSwap.status : 'browse',
  );
  const transitionTo = useCallback((next: CheckoutStage) => {
    setStageState((previous) =>
      canTransitionCheckout(previous, next) ? next : previous,
    );
  }, []);
  const [selectedPurchaseMode, setSelectedPurchaseMode] = useState<PurchaseMode>(
    resumeSwap?.fulfillmentKind ?? listing.fulfillment.kind,
  );
  const [liveSwap, setLiveSwap] = useState<LiveSwapArtifacts | null>(null);
  const [negotiationStatus, setNegotiationStatus] = useState('Preparing secure checkout…');
  const [wasmError, setWasmError] = useState<string | null>(null);
  const [payingBusy, setPayingBusy] = useState(false);
  const [paymentPhase, setPaymentPhase] = useState<CheckoutPaymentPhase>('idle');
  const [pendingBroadcast, setPendingBroadcast] = useState<{
    signedTransaction: string;
    txid: string;
  } | null>(null);
  const [instantFailureReason, setInstantFailureReason] =
    useState<InstantFailureReason>(null);
  const [showSupportPanel, setShowSupportPanel] = useState(false);
  const [showExtraCopiesPanel, setShowExtraCopiesPanel] = useState(false);
  // Buyers purchase one copy first; extra copies are bought retroactively from the receipt.
  const purchaseQuantity = 1;
  const [pwywBchInput, setPwywBchInput] = useState('');
  const [liveQuotedUnitSats, setLiveQuotedUnitSats] = useState<number | null>(null);
  const [freeDownloadBusy, setFreeDownloadBusy] = useState(false);
  const [freeDownloadError, setFreeDownloadError] = useState<string | null>(null);
  const [transactionReview, setTransactionReview] = useState<WalletTransactionReview | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [waitingConfirmReason, setWaitingConfirmReason] = useState<string | null>(
    resumeSwap?.lastNote ?? null,
  );
  const [escrowStatus, setEscrowStatus] = useState<LiveEscrowStatus | null>(null);
  const [claimRecoveryError, setClaimRecoveryError] = useState<string | null>(null);
  const [claimRecoveryBusy, setClaimRecoveryBusy] = useState(false);
  const claimRecoveryRef = useRef<{ key: string; attempts: number }>({ key: '', attempts: 0 });
  const claimRecoveryInFlightRef = useRef(false);
  const [underpaidUtxos, setUnderpaidUtxos] = useState<
    Array<{ txid: string; vout: number; satoshis: number }>
  >([]);
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundAddressInput, setRefundAddressInput] = useState(defaultRefundAddress);
  const [decryptProgress, setDecryptProgress] = useState<{
    processedBytes: number;
    totalBytes: number;
  } | null>(null);
  const [downloadingArtifactId, setDownloadingArtifactId] = useState<string | null>(null);
  const [downloadedArtifactIds, setDownloadedArtifactIds] = useState<Record<string, boolean>>({});

  // Buyer-verified defect report form state
  const [showReportForm, setShowReportForm] = useState(false);
  const [reportReason, setReportReason] = useState<
    'corrupted' | 'misrepresented' | 'empty' | 'other'
  >('corrupted');
  const [reportDetails, setReportDetails] = useState('');
  const [shareKeyWithModerator, setShareKeyWithModerator] = useState(false);
  const [reportBusy, setReportBusy] = useState(false);
  const [reportNote, setReportNote] = useState<string | null>(null);
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermission>(() =>
    notificationsSupported() ? Notification.permission : 'denied',
  );

  const runUnsealOnce = useSingleFlight();
  const runExpiryOnce = useSingleFlight();
  const preparedFundingRef = useRef<PreparedWalletTransaction | null>(null);
  const completedFundingRef = useRef<string | null>(null);

  const { fulfillment } = listing;
  const isKaspa = chain === 'kaspa';
  const ticker = chainTicker(chain);
  const unit = chainUnit(chain);
  // Auto-hidden listings remain readable and resumable, but new orders are disabled.
  const isPaused = Boolean(listing.autoHidden && !listing.isFreeRelease);
  const instantRefundTimeout = getInstantRefundTimeoutBlocks(chain);
  useEffect(() => {
    if (!listing.pricing) {
      setLiveQuotedUnitSats(null);
      return;
    }
    let cancelled = false;
    void fetchFiatRatesLive().then((rates) => {
      if (cancelled || !listing.pricing) return;
      const quoted = convertFiatCentsToSats(
        listing.pricing.targetCents,
        listing.pricing.displayCurrency,
        rates,
      );
      if (quoted > 0) setLiveQuotedUnitSats(quoted);
    });
    return () => {
      cancelled = true;
    };
  }, [listing.pricing]);

  const effectiveUnitSats = liveQuotedUnitSats ?? Math.round(listing.priceBch * 1e8);
  const liveQuotedUnitBch = liveQuotedUnitSats
    ? Number((liveQuotedUnitSats / 1e8).toFixed(6))
    : null;
  const computedOfferSats = useMemo(() => {
    const minTotalSats = effectiveUnitSats * purchaseQuantity;
    if (listing.allowPayWhatYouWant && pwywBchInput.trim()) {
      const parsed = Math.round(Number(pwywBchInput.trim()) * 1e8);
      if (Number.isFinite(parsed) && parsed >= minTotalSats) {
        return parsed;
      }
    }
    if (liveQuotedUnitSats) return minTotalSats;
    return undefined;
  }, [effectiveUnitSats, listing.allowPayWhatYouWant, liveQuotedUnitSats, purchaseQuantity, pwywBchInput]);

  const handleDownloadFreeRelease = useCallback(
    async (artifact?: ListingArtifactItem) => {
      setFreeDownloadBusy(true);
      setFreeDownloadError(null);
      try {
        const mirrors = artifact?.mirrors?.length
          ? artifact.mirrors
          : listing.protocol.mirrors?.length
            ? listing.protocol.mirrors
            : [listing.protocol.ipfsCid];
        const expectedSha = artifact?.plaintextSha256 || listing.protocol.ciphertextHash;
        const filename = artifact?.filename || listing.contents[0] || `${listing.id}.bin`;
        const { blob } = await fetchBlobWithMirrorsAndResume(mirrors, expectedSha);
        downloadBlob(blob, filename);
      } catch (err) {
        setFreeDownloadError(err instanceof Error ? err.message : String(err));
      } finally {
        setFreeDownloadBusy(false);
      }
    },
    [listing],
  );
  const purchaseMode =
    liveSwap?.purchaseMode ?? resumeSwap?.fulfillmentKind ?? selectedPurchaseMode;
  const refundTimeoutBlocks =
    liveSwap?.refundTimeoutBlocks ??
    resumeSwap?.refundTimeoutBlocks ??
    (purchaseMode === 'instant'
      ? instantRefundTimeout
      : fulfillment.refundTimeoutBlocks);
  const refundAfterLabel = formatRefundWindow(refundTimeoutBlocks, chain);
  const manualRefundLabel = formatRefundWindow(fulfillment.refundTimeoutBlocks, chain);
  const checkoutIsFunded = Boolean(liveSwap?.fundTxId) || isFundedCheckoutStage(stage);
  const instantFailureCopy =
    instantFailureReason === 'offline'
      ? {
          title: 'Seller went offline',
          body: `The seller went offline, so this Instant purchase was cancelled before any ${unit} was sent. You can still buy it with Manual delivery, which usually takes ${fulfillment.typicalWait}. If it's never delivered, you can reclaim your ${unit} after ${manualRefundLabel}.`,
        }
      : instantFailureReason === 'error'
        ? {
            title: 'Instant checkout failed',
            body: `Instant checkout couldn't start, and no ${unit} was sent. You can still buy it with Manual delivery, which usually takes ${fulfillment.typicalWait}. If it's never delivered, you can reclaim your ${unit} after ${manualRefundLabel}.`,
          }
        : instantFailureReason === 'unconfirmed'
          ? {
              title: 'Seller availability unconfirmed',
              body: `We couldn't confirm the seller is still online, so no ${unit} was sent. Try again, or use Manual delivery, which usually takes ${fulfillment.typicalWait}. If it's never delivered, you can reclaim your ${unit} after ${manualRefundLabel}.`,
            }
          : {
              title: 'Instant offer expired',
              body: `The seller didn't respond within 30 seconds, so this Instant purchase was cancelled before any ${unit} was sent. You can still buy it with Manual delivery, which usually takes ${fulfillment.typicalWait}. If it's never delivered, you can reclaim your ${unit} after ${manualRefundLabel}.`,
            };
  const ownedSwap =
    loadBuyerVault().swaps.find(
      (swap) => swap.listingId === listing.id && swap.status === 'unlocked',
    ) ?? null;
  const isOwnListing = useMemo(() => {
    const seller = loadSellerVault();
    return seller?.identity.creator_id === listing.creatorId;
  }, [listing.creatorId]);
  const escrowAddressDisplay = liveSwap?.escrowAddress ?? resumeSwap?.escrowAddress ?? '';
  const expectedAmountSats =
    liveSwap?.signedOffer?.body.priceSats ??
    resumeSwap?.priceSats ??
    computedOfferSats ??
    Math.round(listing.priceBch * 1e8) * Math.max(1, liveSwap?.quantity ?? purchaseQuantity);
  const expectedAmountBch = Number((expectedAmountSats / 1e8).toFixed(8));
  const receivedEscrowSats = underpaidUtxos.reduce((sum, u) => sum + u.satoshis, 0);
  const remainingAmountSats = Math.max(0, expectedAmountSats - receivedEscrowSats);
  const canTopUpEscrow =
    underpaidUtxos.length > 0 &&
    underpaidUtxos.length < MAX_ESCROW_CLAIM_INPUTS &&
    remainingAmountSats > 0;
  const payNowSats = canTopUpEscrow ? remainingAmountSats : expectedAmountSats;
  const payNowBch = Number((payNowSats / 1e8).toFixed(8));
  const mockPreimage =
    liveSwap?.preimageTHex ??
    listing.protocol.masterKeyCommitment.slice(0, 32) + '9a4f7c1e8b2d503a7f1c9e4b2d80a6f3';

  const persistSwap = useCallback(
    (swap: LiveSwapArtifacts, nextStatus: StoredBuyerSwap['status'], lastNote?: string) => {
      const swapKey = swap.requestId ?? swap.offerId;
      if (!swap.isOnChainChipnet || !swapKey) {
        return;
      }
      const existing = loadBuyerVault().swaps.find((s) => s.id === swapKey);
      upsertBuyerSwap({
        id: swapKey,
        listingId: listing.id,
        listingTitle: listing.title,
        creatorId: listing.creatorId,
        creatorName: listing.creatorName,
        category: listing.category,
        quantity: swap.quantity ?? 1,
        settlement: 'escrow',
        priceSats:
          swap.signedOffer?.body.priceSats ??
          Math.round(listing.priceBch * 1e8) * Math.max(1, swap.quantity ?? 1),
        priceBch: Number(
          (
            (swap.signedOffer?.body.priceSats ??
              Math.round(listing.priceBch * 1e8) * Math.max(1, swap.quantity ?? 1)) / 1e8
          ).toFixed(8),
        ),
        fulfillmentKind: swap.purchaseMode ?? fulfillment.kind,
        requestId: swap.requestId,
        buyerKemEncapsKeyHex: swap.buyerKemEncapsKeyHex,
        buyerKemDecapsKeyHex: swap.buyerKemDecapsKeyHex,
        sellerKemPubkeyHex: swap.sellerKemPubkeyHex,
        cancelTokenHex: swap.cancelTokenHex,
        offerId: swap.offerId ?? '',
        signedOffer: swap.signedOffer ?? existing?.signedOffer,
        kMasterHex: swap.kMasterHex ?? existing?.kMasterHex,
        daemonEndpoint: null,
        escrowAddress: swap.escrowAddress,
        buyerPrivKeyHex: swap.buyerPrivkeyHex ?? '',
        buyerPubKeyHex: swap.buyerPubkeyHex ?? '',
        ...(swap.buyerChangePkhHex ? { buyerChangePkhHex: swap.buyerChangePkhHex } : {}),
        sellerPubKeyHex: swap.sellerPubkeyHex ?? '',
        hashLockHex: swap.hTHex,
        wrappedKeyHex: swap.eHex,
        hMasterHex: swap.hMasterHex,
        refundTimeoutBlocks:
          swap.refundTimeoutBlocks ??
          (swap.purchaseMode === 'instant'
            ? instantRefundTimeout
            : fulfillment.refundTimeoutBlocks),
        ciphertextUrl: listing.protocol.ipfsCid,
        ciphertextSha256: listing.protocol.ciphertextHash,
        fileSize: listing.fileSize,
        formatSummary: listing.formatSummary,
        fundTxId: swap.fundTxId,
        fundVout: swap.fundVout ?? 0,
        claimTxId: swap.claimTxId,
        preimageTHex: swap.preimageTHex,
        refundTxId: swap.refundTxId,
        status: nextStatus,
        lastNote,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      onVaultChange?.();
    },
    [fulfillment.kind, fulfillment.refundTimeoutBlocks, instantRefundTimeout, listing, onVaultChange],
  );

  /**
   * Seller-side claim detected (mempool or confirmed): stop any refund path and recover the
   * decryption key. Prefers the indexer-provided preimage, otherwise extracts it from the claim
   * tx and retries on later polls. Bounded so a broken provider cannot spin forever.
   */
  const attemptClaimRecovery = useCallback(
    async (status: LiveEscrowStatus) => {
      const swap = liveSwap;
      if (!swap || swap.kMasterHex || claimRecoveryInFlightRef.current) return;
      const claimTxId = status.claimTxId ?? swap.claimTxId ?? null;
      const claimKey = claimTxId ?? '';
      if (!claimKey) return;
      if (claimRecoveryRef.current.key !== claimKey) {
        claimRecoveryRef.current = { key: claimKey, attempts: 0 };
      }
      if (claimRecoveryRef.current.attempts >= MAX_CLAIM_RECOVERY_ATTEMPTS) return;
      claimRecoveryRef.current.attempts += 1;
      claimRecoveryInFlightRef.current = true;
      setClaimRecoveryBusy(true);
      try {
        let preimageHex =
          status.preimageHex && /^[0-9a-f]{64}$/i.test(status.preimageHex)
            ? status.preimageHex.toLowerCase()
            : (swap.preimageTHex ?? null);
        if (
          preimageHex &&
          (await sha256HexBrowser(hexToBytes(preimageHex))) !== swap.hTHex.toLowerCase()
        ) {
          preimageHex = null;
        }
        if (!preimageHex) {
          preimageHex = await extractPreimageLive({
            ...(claimTxId ? { claimTxId } : {}),
            hashLockHex: swap.hTHex,
          });
        }
        const kMasterHex = await wasmCrypto.unwrapKey(swap.eHex, preimageHex, swap.hMasterHex);
        const nextSwap: LiveSwapArtifacts = {
          ...swap,
          claimTxId: claimKey,
          preimageTHex: preimageHex,
          kMasterHex,
        };
        setLiveSwap(nextSwap);
        setWaitingConfirmReason(null);
        setWasmError(null);
        setClaimRecoveryError(null);
        transitionTo('unlocked');
        persistSwap(nextSwap, 'unlocked', 'Seller claimed — decryption key recovered');
        if (onRefreshLive) void onRefreshLive();
        notifyOnce({
          key: `claim-recovered-${claimKey}`,
          title: 'Seller claimed — key recovered',
          body: 'Your decryption key was recovered automatically. Open this purchase to download your file.',
        });
      } catch (err) {
        setClaimRecoveryError(err instanceof Error ? err.message : String(err));
      } finally {
        claimRecoveryInFlightRef.current = false;
        setClaimRecoveryBusy(false);
      }
    },
    [liveSwap, onRefreshLive, persistSwap, transitionTo],
  );

  const handleRetryClaimRecovery = useCallback(() => {
    claimRecoveryRef.current = { key: claimRecoveryRef.current.key, attempts: 0 };
    setClaimRecoveryError(null);
    if (escrowStatus) {
      void attemptClaimRecovery(escrowStatus);
      return;
    }
    if (!liveSwap?.escrowAddress) return;
    void fetchEscrowStatusLive({
      escrowAddress: liveSwap.escrowAddress,
      fundTxId: liveSwap.fundTxId,
      refundTimeoutBlocks,
      hashLockHex: liveSwap.hTHex,
    }).then((status) => {
      if (status) {
        setEscrowStatus(status);
        if (status.claimPending || status.claimTxId) void attemptClaimRecovery(status);
      }
    });
  }, [attemptClaimRecovery, escrowStatus, liveSwap, refundTimeoutBlocks]);

  // Unseal a blind ML-KEM-768 offer envelope from the indexer mailbox, verify PQ pi_wrap in WASM,
  // download encrypted C before paying, and compute deterministic P2SH32 escrow address.
  const unsealAndVerifyOffer = useCallback(
    async (
      req: LivePurchaseRequest,
      buyerKemDecapsKeyHex: string,
      buyerKemEncapsKeyHex?: string,
      cancelTokenHex?: string,
    ): Promise<LiveSwapArtifacts> => {
      if (!req.sealedOfferEnvelope) {
        throw new Error('Sealed offer envelope not attached yet');
      }
      const openedBytes = await wasmCrypto.openEnvelope(
        buyerKemDecapsKeyHex,
        req.sealedOfferEnvelope,
      );
      const signedOffer = JSON.parse(new TextDecoder().decode(openedBytes)) as {
        body: {
          version: 1;
          offerId: string;
          listingId: string;
          revision: number;
          hashLockHex: string;
          wrappedKeyHex: string;
          piWrapHex: string;
          sellerBchPubkeyHex: string;
          payoutAddress?: string;
          sellerKemPubkeyHex?: string;
          quantity?: number;
          priceSats: number;
          purchaseMode?: PurchaseMode;
          refundTimeoutBlocks: number;
          expiresAt: string;
        };
        creatorPublicKeyHex: string;
        signatureHex: string;
      };

      if (signedOffer.body.purchaseMode && signedOffer.body.purchaseMode !== req.purchaseMode) {
        throw new Error(
          `Seller offered ${signedOffer.body.purchaseMode} terms for this ${req.purchaseMode} purchase.`,
        );
      }
      if (
        req.purchaseMode === 'instant' &&
        signedOffer.body.refundTimeoutBlocks !== instantRefundTimeout
      ) {
        throw new Error(
          `Instant offer did not use the required ${formatRefundWindow(instantRefundTimeout, chain)} refund timeout.`,
        );
      }
      const expectedQty = Math.max(1, req.quantity ?? 1);
      const offeredQty = Math.max(1, signedOffer.body.quantity ?? 1);
      if (offeredQty !== expectedQty) {
        throw new Error(`Seller offered ${offeredQty} copies instead of requested ${expectedQty}.`);
      }
      const expectedTotalSats = req.offerSats ?? Math.round(listing.priceBch * 1e8) * expectedQty;
      if (signedOffer.body.priceSats !== expectedTotalSats) {
        throw new Error('Seller offer price does not match the requested total.');
      }

      // Verify the offer's ML-DSA-65 creator signature locally — never trust the indexer's gate
      // alone. This binds the per-sale claim key to the listing's creator identity; without it,
      // anyone holding a prior K_master (e.g. an earlier buyer) could re-wrap the key into an
      // offer with their own claim key and pocket later payments. The signature must be valid AND
      // derive the exact creator id of the listing being purchased.
      const sigCheck = await wasmCrypto.verifySignature(
        signedOffer.creatorPublicKeyHex,
        canonicalOfferBytesBrowser(signedOffer.body),
        signedOffer.signatureHex,
      );
      if (!sigCheck.valid || sigCheck.creator_id !== listing.creatorId) {
        throw new Error('Seller offer is not validly signed by this listing creator.');
      }

      const t0 = performance.now();
      const verified = await wasmCrypto.verifyWrap({
        hTHex: signedOffer.body.hashLockHex,
        hMasterHex: listing.protocol.masterKeyCommitment,
        eHex: signedOffer.body.wrappedKeyHex,
        piWrapHex: signedOffer.body.piWrapHex,
      });
      const verifyMs = Math.round(performance.now() - t0);
      if (!verified) {
        throw new Error('Seller PQ pi_wrap proof failed verification!');
      }

      const vault = loadBuyerVault();
      const buyerKp = await deriveBuyerSwapKeypair(vault.seedHex, signedOffer.body.offerId);
      // BCH escrows use a P2PKH change destination for HashLockEscrowV2 surplus refunds.
      // Kaspa's HTLC has no surplus-change branch, so use a 32-byte x-only buyer key instead.
      const buyerChangePkhHex = isKaspa
        ? undefined
        : ((connectedWallet?.address ? addressToPkhHex(connectedWallet.address) : null) ??
          (vault.defaultRefundAddress ? addressToPkhHex(vault.defaultRefundAddress) : null) ??
          pubkeyToPkhHex(buyerKp.publicKeyHex));
      const buyerPubkeyHex = isKaspa ? buyerKp.publicKeyHex.slice(2) : buyerKp.publicKeyHex;

      const addrJson = await computeEscrowAddressLive({
        buyerPubkeyHex,
        sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
        hashLockHex: signedOffer.body.hashLockHex,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
        ...(buyerChangePkhHex
          ? { priceSats: signedOffer.body.priceSats, buyerChangePkhHex }
          : {}),
      });

      // Do not preload the full encrypted archive before payment. The content-addressed
      // mirror is fetched chunk-by-chunk only after the seller's claim reveals the key.
      return {
        isOnChainChipnet: true,
        requestId: req.requestId,
        buyerKemEncapsKeyHex,
        buyerKemDecapsKeyHex,
        sellerKemPubkeyHex: signedOffer.body.sellerKemPubkeyHex ?? listing.sellerKemPubkeyHex,
        cancelTokenHex,
        purchaseMode: req.purchaseMode,
        quantity: expectedQty,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
        offerId: signedOffer.body.offerId,
        signedOffer,
        escrowAddress: addrJson.escrowAddress,
        buyerPrivkeyHex: buyerKp.privateKeyHex,
        buyerPubkeyHex,
        buyerChangePkhHex,
        sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
        ciphertextUrl: listing.protocol.ipfsCid,
        hMasterHex: listing.protocol.masterKeyCommitment,
        hTHex: signedOffer.body.hashLockHex,
        eHex: signedOffer.body.wrappedKeyHex,
        proofBytesKb: Math.round(signedOffer.body.piWrapHex.length / 2048),
        verifyMs,
        verified,
      };
    },
    [
      chain,
      isKaspa,
      instantRefundTimeout,
      connectedWallet?.address,
      listing.creatorId,
      listing.priceBch,
      listing.protocol.ipfsCid,
      listing.protocol.masterKeyCommitment,
      listing.sellerKemPubkeyHex,
    ],
  );

  // Long-lived checkout effects read callbacks and listing data through a ref. This keeps their
  // dependency lists to stable primitives, so a routine catalog refresh cannot restart a
  // negotiation or create a duplicate purchase request.
  const checkoutRuntimeRef = useRef({
    listing,
    liveSwap,
    persistSwap,
    unsealAndVerifyOffer,
    onRefreshLive,
    onVaultChange,
  });
  useEffect(() => {
    checkoutRuntimeRef.current = {
      listing,
      liveSwap,
      persistSwap,
      unsealAndVerifyOffer,
      onRefreshLive,
      onVaultChange,
    };
  });

  // Hydrate resumed swap from browser vault
  useEffect(() => {
    if (!resumeSwap) return;
    let cancelled = false;
    (async () => {
      try {
        if (cancelled) return;
        setLiveSwap({
          isOnChainChipnet: true,
          requestId: resumeSwap.requestId ?? resumeSwap.id,
          buyerKemEncapsKeyHex: resumeSwap.buyerKemEncapsKeyHex,
          buyerKemDecapsKeyHex: resumeSwap.buyerKemDecapsKeyHex,
          sellerKemPubkeyHex: resumeSwap.sellerKemPubkeyHex ?? listing.sellerKemPubkeyHex,
          cancelTokenHex: resumeSwap.cancelTokenHex,
          purchaseMode: resumeSwap.fulfillmentKind,
          quantity: resumeSwap.quantity ?? 1,
          refundTimeoutBlocks: resumeSwap.refundTimeoutBlocks,
          offerId: resumeSwap.offerId || undefined,
          signedOffer: resumeSwap.signedOffer,
          kMasterHex: resumeSwap.kMasterHex,
          escrowAddress: resumeSwap.escrowAddress,
          buyerPrivkeyHex: resumeSwap.buyerPrivKeyHex || undefined,
          buyerPubkeyHex: resumeSwap.buyerPubKeyHex || undefined,
          buyerChangePkhHex: resumeSwap.buyerChangePkhHex,
          sellerPubkeyHex: resumeSwap.sellerPubKeyHex || undefined,
          fundTxId: resumeSwap.fundTxId,
          fundVout: resumeSwap.fundVout,
          claimTxId: resumeSwap.claimTxId,
          refundTxId: resumeSwap.refundTxId,
          ciphertextUrl: resumeSwap.ciphertextUrl,
          hMasterHex: resumeSwap.hMasterHex,
          hTHex: resumeSwap.hashLockHex,
          eHex: resumeSwap.wrappedKeyHex,
          preimageTHex: resumeSwap.preimageTHex,
          proofBytesKb: 82,
          verifyMs: 0,
          verified: resumeSwap.status !== 'requested',
        });
        transitionTo(resumeSwap.status);
      } catch (err) {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [listing.sellerKemPubkeyHex, resumeSwap, transitionTo]);

  // Unified Blind PQ-Sealed Mailbox negotiation:
  //   1) Generate ephemeral ML-KEM-768 keypair in WASM
  //   2) Post public key to blind indexer mailbox (0 BCH locked)
  //   3) Instant: a seller client must seal a valid offer within 30 seconds, then the buyer reviews terms
  //   4) Manual: wait for any seller client; nothing is funded until the buyer sees a verified offer
  useEffect(() => {
    if (stage !== 'negotiating') return;
    let cancelled = false;
    setWasmError(null);
    setNegotiationStatus(
      liveMode ? 'Creating your secure purchase request…' : 'Preparing encrypted preview…',
    );

    (async () => {
      const runtime = checkoutRuntimeRef.current;
      const activeListing = runtime.listing;
      try {
        if (liveMode) {
          const kem = await wasmCrypto.generateKem();
          if (cancelled) return;
          setNegotiationStatus('Contacting the seller…');
          const cancelTokenBytes = new Uint8Array(32);
          crypto.getRandomValues(cancelTokenBytes);
          const cancelTokenHex = bytesToHex(cancelTokenBytes);
          const { request, sellerOnline } = await createPurchaseRequestLive(
            listing.id,
            kem.encaps_key_hex,
            cancelTokenHex,
            selectedPurchaseMode,
            {
              quantity: purchaseQuantity,
              ...(computedOfferSats ? { offerSats: computedOfferSats } : {}),
            },
          );
          if (cancelled) return;
          setNegotiationStatus(
            request.purchaseMode === 'instant'
              ? 'Seller contacted. Waiting up to 30 seconds for an Instant offer…'
              : 'Seller contacted. Waiting for a sealed offer…',
          );

          const pendingSwap: LiveSwapArtifacts = {
            isOnChainChipnet: true,
            requestId: request.requestId,
            buyerKemEncapsKeyHex: kem.encaps_key_hex,
            buyerKemDecapsKeyHex: kem.decaps_key_hex,
            cancelTokenHex,
            purchaseMode: request.purchaseMode,
            quantity: request.quantity ?? purchaseQuantity,
            refundTimeoutBlocks:
              request.purchaseMode === 'instant'
                ? instantRefundTimeout
                : activeListing.fulfillment.refundTimeoutBlocks,
            escrowAddress: '',
            ciphertextHex: '',
            hMasterHex: activeListing.protocol.masterKeyCommitment,
            hTHex: '',
            eHex: '',
            proofBytesKb: 0,
            verifyMs: 0,
            verified: false,
          };
          setLiveSwap(pendingSwap);
          runtime.persistSwap(pendingSwap, 'requested', 'Waiting for seller to seal PQ offer');
          if (runtime.onRefreshLive) void runtime.onRefreshLive();

          if (request.purchaseMode === 'manual' || !sellerOnline) {
            transitionTo('requested');
            return;
          }

          // Instant is a purchase-specific deadline; failure happens before any BCH is funded.
          const parsedDeadline = request.offerDeadlineAt
            ? Date.parse(request.offerDeadlineAt)
            : Number.NaN;
          const deadline = Number.isFinite(parsedDeadline)
            ? parsedDeadline
            : Date.now() + INSTANT_OFFER_TIMEOUT_MS;
          while (!cancelled && Date.now() < deadline) {
            const latest = await fetchPurchaseRequestLive(request.requestId);
            if (latest?.status === 'offered' && latest.sealedOfferEnvelope) {
              setNegotiationStatus('Offer received. Verifying proof and preparing escrow…');
              const verifiedSwap = await runtime.unsealAndVerifyOffer(
                latest,
                kem.decaps_key_hex,
                kem.encaps_key_hex,
                cancelTokenHex,
              );
              if (!cancelled) {
                setLiveSwap(verifiedSwap);
                runtime.persistSwap(verifiedSwap, 'funding');
                transitionTo('funding');
              }
              return;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          if (cancelled) return;

          // One final fetch closes the race where an offer landed at the deadline.
          const finalCheck = await fetchPurchaseRequestLive(request.requestId);
          if (finalCheck?.status === 'offered' && finalCheck.sealedOfferEnvelope) {
            const verifiedSwap = await runtime.unsealAndVerifyOffer(
              finalCheck,
              kem.decaps_key_hex,
              kem.encaps_key_hex,
              cancelTokenHex,
            );
            if (!cancelled) {
              setLiveSwap(verifiedSwap);
              runtime.persistSwap(verifiedSwap, 'funding');
              transitionTo('funding');
            }
            return;
          }

          await cancelPurchaseRequestLive(request.requestId, cancelTokenHex).catch(() => {});
          removeBuyerSwap(request.requestId);
          runtime.onVaultChange?.();
          if (!cancelled) {
            setWasmError(null);
            setInstantFailureReason('timeout');
            transitionTo('offer-expired');
          }
          return;
        }

        // Standalone browser-WASM preview mode
        const samplePayload = new TextEncoder().encode(
          [
            `Hashwick Verified Digital Good — ${activeListing.title}`,
            `Creator: ${activeListing.creatorName} (${activeListing.creatorId})`,
            `Format: ${activeListing.formatSummary} (${activeListing.fileSize})`,
            ``,
            `Encrypted with chunked AES-256-GCM, sealed with ML-KEM-768,`,
            `proved & verified via Hashwick's 128-bit post-quantum KKW SHA-256 ZK circuit`,
            `(hashwick.wasm), and decrypted locally after preimage extraction.`,
          ].join('\n'),
        );

        const enc = await wasmCrypto.encryptArchive(samplePayload);
        const kem = await wasmCrypto.generateKem();
        const proven = await wasmCrypto.proveWrap(enc.k_master_hex);

        const offerJson = JSON.stringify({
          h_t: proven.h_t_hex,
          e: proven.e_hex,
          pi_wrap: proven.pi_wrap_hex,
        });
        const env = await wasmCrypto.sealEnvelope(
          kem.encaps_key_hex,
          new TextEncoder().encode(offerJson),
        );
        const openedBytes = await wasmCrypto.openEnvelope(kem.decaps_key_hex, env);
        const opened = JSON.parse(new TextDecoder().decode(openedBytes)) as {
          h_t: string;
          e: string;
          pi_wrap: string;
        };

        setNegotiationStatus('Verifying proof and preparing preview checkout…');
        const t0 = performance.now();
        const verified = await wasmCrypto.verifyWrap({
          hTHex: opened.h_t,
          hMasterHex: enc.h_master_hex,
          eHex: opened.e,
          piWrapHex: opened.pi_wrap,
        });
        const verifyMs = Math.round(performance.now() - t0);

        if (!cancelled) {
          setLiveSwap({
            isOnChainChipnet: false,
            escrowAddress: 'OFFLINE-PREVIEW-DO-NOT-SEND-REAL-BCH',
            ciphertextHex: enc.ciphertext_hex,
            hMasterHex: enc.h_master_hex,
            hTHex: opened.h_t,
            eHex: opened.e,
            preimageTHex: proven.preimage_t_hex,
            proofBytesKb: Math.round(opened.pi_wrap.length / 2048),
            verifyMs,
            verified,
          });
          transitionTo('funding');
        }
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : String(err);
          setWasmError(message);
          if (liveMode && selectedPurchaseMode === 'instant') {
            // A 409 means the seller already went offline; don't imply a 30-second wait happened.
            setInstantFailureReason(/no longer available/i.test(message) ? 'offline' : 'error');
            transitionTo('offer-expired');
            if (runtime.onRefreshLive) void runtime.onRefreshLive();
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Keyed only to the stable checkout inputs. Callbacks are read through checkoutRuntimeRef,
    // so parent re-renders cannot restart a live negotiation.
  }, [computedOfferSats, stage, listing.id, liveMode, purchaseQuantity, selectedPurchaseMode, transitionTo, instantRefundTimeout]);

  // While waiting in 'requested' (seller offline), listen via SSE + polling for sealed offer arrival!
  useEffect(() => {
    if (
      stage !== 'requested' ||
      !liveSwap?.isOnChainChipnet ||
      !liveSwap.requestId ||
      !liveSwap.buyerKemDecapsKeyHex
    ) {
      return;
    }
    let cancelled = false;
    const reqId = liveSwap.requestId;
    const decapsHex = liveSwap.buyerKemDecapsKeyHex;
    const encapsHex = liveSwap.buyerKemEncapsKeyHex;
    const cancelTokenHex = liveSwap.cancelTokenHex;

    const handleOffered = async (req: LivePurchaseRequest) => {
      if (cancelled) return;
      if (req.status !== 'offered' || !req.sealedOfferEnvelope) return;
      await runUnsealOnce(async () => {
        try {
          const runtime = checkoutRuntimeRef.current;
          const verifiedSwap = await runtime.unsealAndVerifyOffer(
            req,
            decapsHex,
            encapsHex,
            cancelTokenHex,
          );
          if (!cancelled) {
            notifyOnce({
              key: `buyer-offer:${req.requestId}`,
              title: 'Your Hashwick offer is ready',
              body: `"${runtime.listing.title}" is sealed and waiting for your ${unit} payment.`,
              tag: `hashwick-buyer-${req.requestId}`,
            });
            setLiveSwap(verifiedSwap);
            runtime.persistSwap(verifiedSwap, 'funding');
            transitionTo('funding');
          }
        } catch (err) {
          if (!cancelled) {
            setWasmError(err instanceof Error ? err.message : String(err));
          }
        }
      });
    };

    const pollOnce = async () => {
      const latest = await fetchPurchaseRequestLive(reqId);
      if (!latest) return;
      if (
        latest.status === 'requested' &&
        latest.purchaseMode === 'instant' &&
        latest.offerDeadlineAt &&
        Date.now() >= Date.parse(latest.offerDeadlineAt)
      ) {
        await runExpiryOnce(async () => {
          if (cancelTokenHex) {
            await cancelPurchaseRequestLive(reqId, cancelTokenHex).catch(() => {});
          }
          removeBuyerSwap(reqId);
          checkoutRuntimeRef.current.onVaultChange?.();
          if (!cancelled) {
            setWasmError(null);
            setInstantFailureReason('timeout');
            transitionTo('offer-expired');
          }
        });
        return;
      }
      void handleOffered(latest);
    };
    void pollOnce();
    const timer = window.setInterval(() => void pollOnce(), 2500);

    let es: EventSource | null = null;
    try {
      es = new EventSource(`${INDEXER_URL}/api/requests/${encodeURIComponent(reqId)}/events`);
      es.addEventListener('request_updated', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as {
            request?: LivePurchaseRequest;
          };
          if (parsed.request) void handleOffered(parsed.request);
        } catch {
          // ignore malformed SSE payload
        }
      });
    } catch {
      // fallback to polling
    }

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      es?.close();
    };
  }, [
    stage,
    liveSwap?.isOnChainChipnet,
    liveSwap?.requestId,
    liveSwap?.buyerKemDecapsKeyHex,
    liveSwap?.buyerKemEncapsKeyHex,
    liveSwap?.cancelTokenHex,
    runExpiryOnce,
    runUnsealOnce,
    ticker,
    unit,
    transitionTo,
  ]);

  const completeAfterFunding = useCallback(
    async (fundTxId: string, fundVout = 0) => {
      if (!liveSwap?.isOnChainChipnet || !liveSwap.requestId || !liveSwap.buyerPubkeyHex) return;
      // Both the escrow watcher and the wallet response can report the same payment. Only the
      // first result should advance checkout and notify the seller.
      if (completedFundingRef.current === `${liveSwap.requestId}:${fundTxId}`) return;
      completedFundingRef.current = `${liveSwap.requestId}:${fundTxId}`;
      const amountSats =
        liveSwap.signedOffer?.body.priceSats ??
        Math.round(listing.priceBch * 1e8) * Math.max(1, liveSwap.quantity ?? purchaseQuantity);
      const fundedSwap: LiveSwapArtifacts = { ...liveSwap, fundTxId, fundVout };
      setLiveSwap(fundedSwap);
      setPayingBusy(false);
      setPaymentPhase('idle');
      setPendingBroadcast(null);
      transitionTo('settling');
      persistSwap(fundedSwap, 'settling');

      try {
        const sellerKemKey = liveSwap.sellerKemPubkeyHex ?? listing.sellerKemPubkeyHex;
        if (sellerKemKey) {
          // End-to-end encrypt funding notice to seller's ML-KEM-768 key — storefront never learns on-chain txid!
          const fundingNotice = {
            version: 1 as const,
            requestId: liveSwap.requestId,
            offerId: liveSwap.offerId ?? '',
            escrowAddress: liveSwap.escrowAddress,
            escrowTxId: fundTxId,
            escrowVout: fundVout,
            buyerPubkeyHex: liveSwap.buyerPubkeyHex,
            ...(liveSwap.buyerChangePkhHex ? { buyerChangePkhHex: liveSwap.buyerChangePkhHex } : {}),
            hashLockHex: liveSwap.hTHex,
            amountSats,
            refundTimeoutBlocks,
          };
          const sealedFundingEnvelope = await wasmCrypto.sealEnvelope(
            sellerKemKey,
            new TextEncoder().encode(JSON.stringify(fundingNotice)),
          );
          await markRequestFundedLive(liveSwap.requestId, {
            sealedFundingEnvelope,
            refundTimeoutBlocks,
            ...(liveSwap.cancelTokenHex ? { cancelToken: liveSwap.cancelTokenHex } : {}),
          });
        } else {
          await markRequestFundedLive(liveSwap.requestId, {
            escrowAddress: liveSwap.escrowAddress,
            escrowTxId: fundTxId,
            escrowVout: fundVout,
            buyerPubkeyHex: liveSwap.buyerPubkeyHex,
            ...(liveSwap.buyerChangePkhHex ? { buyerChangePkhHex: liveSwap.buyerChangePkhHex } : {}),
            hashLockHex: liveSwap.hTHex,
            amountSats,
            refundTimeoutBlocks,
            ...(liveSwap.cancelTokenHex ? { cancelToken: liveSwap.cancelTokenHex } : {}),
          });
        }
        if (onRefreshLive) void onRefreshLive();
      } catch (err) {
        setWasmError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      refundTimeoutBlocks,
      listing.priceBch,
      listing.sellerKemPubkeyHex,
      liveSwap,
      onRefreshLive,
      persistSwap,
      purchaseQuantity,
      transitionTo,
    ],
  );

  // Poll on-chain escrow confirmation depth for CSV refund timer (including underpaid funding-stage escrows!)
  useEffect(() => {
    const shouldPollEscrowStatus =
      (isEscrowCheckoutStage(stage) || (stage === 'funding' && underpaidUtxos.length > 0)) &&
      Boolean(liveSwap?.isOnChainChipnet) &&
      Boolean(liveSwap?.escrowAddress);
    if (!shouldPollEscrowStatus || !liveSwap) {
      return;
    }
    let cancelled = false;
    const pollStatus = async () => {
      const st = await fetchEscrowStatusLive({
        escrowAddress: liveSwap.escrowAddress,
        fundTxId: liveSwap.fundTxId ?? underpaidUtxos[0]?.txid,
        refundTimeoutBlocks,
        hashLockHex: liveSwap.hTHex,
      });
      if (!cancelled && st) {
        setEscrowStatus(st);
        if (st.claimPending || st.claimTxId) {
          void attemptClaimRecovery(st);
        }
      }
    };
    void pollStatus();
    const timer = window.setInterval(() => void pollStatus(), 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    attemptClaimRecovery,
    stage,
    underpaidUtxos,
    liveSwap,
    refundTimeoutBlocks,
  ]);

  // Unified settlement watcher (SSE + polling): works identically whether the seller's outbound
  // server claims automatically in ~4s OR the seller claims manually in Seller Dashboard!
  useEffect(() => {
    if (!isEscrowCheckoutStage(stage) || !liveSwap?.isOnChainChipnet || !liveSwap.requestId) {
      return;
    }
    let cancelled = false;
    const reqId = liveSwap.requestId;

    const applyUpdate = async (found: LivePurchaseRequest) => {
      if (cancelled) return;
      const runtime = checkoutRuntimeRef.current;
      const current = runtime.liveSwap;
      if (!current) return;
      if (found.status === 'waiting_confirm') {
        const note =
          found.statusNote ??
          'Waiting for Kaspa block confirmation before seller claims escrow…';
        setWaitingConfirmReason(note);
        transitionTo('waiting_confirm');
        runtime.persistSwap(current, 'waiting_confirm', note);
        return;
      }
      if (
        found.status === 'claimed' &&
        (found.sealedClaimEnvelope || found.claimTxHex || found.claimTxId)
      ) {
        try {
          let claimTxId = found.claimTxId ?? undefined;
          let claimTxHex = found.claimTxHex ?? undefined;
          if (found.sealedClaimEnvelope) {
            if (!current.buyerKemDecapsKeyHex) {
              throw new Error('Missing buyer ML-KEM-768 key to unseal seller claim notice.');
            }
            const opened = await wasmCrypto.openEnvelope(
              current.buyerKemDecapsKeyHex,
              found.sealedClaimEnvelope,
            );
            const claimNotice = JSON.parse(new TextDecoder().decode(opened)) as {
              claimTxId: string;
              claimTxHex: string;
              preimageTHex?: string;
            };
            claimTxId = claimNotice.claimTxId;
            claimTxHex = claimNotice.claimTxHex;
            if (
              claimNotice.preimageTHex &&
              /^[0-9a-f]{64}$/i.test(claimNotice.preimageTHex) &&
              (await sha256HexBrowser(hexToBytes(claimNotice.preimageTHex))) ===
                current.hTHex.toLowerCase()
            ) {
              const nextSwap: LiveSwapArtifacts = {
                ...current,
                claimTxId,
                preimageTHex: claimNotice.preimageTHex,
              };
              setLiveSwap(nextSwap);
              setWaitingConfirmReason(null);
              setWasmError(null);
              transitionTo('unlocked');
              runtime.persistSwap(nextSwap, 'unlocked');
              if (runtime.onRefreshLive) void runtime.onRefreshLive();
              return;
            }
          }
          if (!claimTxHex && !claimTxId) {
            throw new Error('Claim notification missing claim transaction id and raw claim transaction.');
          }
          const preimageTHex = await extractPreimageLive({
            ...(claimTxHex ? { claimTxHex } : {}),
            ...(claimTxId ? { claimTxId } : {}),
            hashLockHex: current.hTHex,
          });
          if (cancelled) return;
          const nextSwap: LiveSwapArtifacts = {
            ...current,
            claimTxId,
            preimageTHex,
          };
          setLiveSwap(nextSwap);
          setWaitingConfirmReason(null);
          setWasmError(null);
          transitionTo('unlocked');
          runtime.persistSwap(nextSwap, 'unlocked');
          if (runtime.onRefreshLive) void runtime.onRefreshLive();
        } catch (err) {
          if (!cancelled) {
            setWasmError(err instanceof Error ? err.message : String(err));
          }
        }
      }
    };

    const pollOnce = async () => {
      const latest = await fetchPurchaseRequestLive(reqId);
      if (latest) void applyUpdate(latest);
    };
    void pollOnce();
    const interval = window.setInterval(() => void pollOnce(), 2500);

    let es: EventSource | null = null;
    try {
      es = new EventSource(`${INDEXER_URL}/api/requests/${encodeURIComponent(reqId)}/events`);
      es.addEventListener('request_updated', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as {
            request?: LivePurchaseRequest;
          };
          if (parsed.request) void applyUpdate(parsed.request);
        } catch {
          // ignore
        }
      });
    } catch {
      // fallback to polling
    }

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      es?.close();
    };
  }, [stage, liveSwap?.isOnChainChipnet, liveSwap?.requestId, transitionTo]);

  useEffect(() => {
    if (
      stage !== 'unlocked' ||
      !liveSwap ||
      !liveSwap.preimageTHex ||
      liveSwap.decryptedBytes ||
      (listing.artifacts && listing.artifacts.length > 0 && liveSwap.kMasterHex)
    ) {
      return;
    }
    const hasArtifacts = Boolean(listing.artifacts && listing.artifacts.length > 0);
    if (!hasArtifacts && !liveSwap.ciphertextBlob && !liveSwap.ciphertextHex && !liveSwap.ciphertextUrl) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const kMasterHex =
          liveSwap.kMasterHex ??
          (await wasmCrypto.unwrapKey(
            liveSwap.eHex,
            liveSwap.preimageTHex!,
            liveSwap.hMasterHex,
          ));
        if (cancelled) return;

        // Multi-artifact (v1.2+) listings derive independent K_item keys on demand so buyers
        // can download individual formats/platforms selectively without fetching every blob upfront.
        if (hasArtifacts) {
          setLiveSwap((prev) => (prev ? { ...prev, kMasterHex } : prev));
          return;
        }

        setDecryptProgress({ processedBytes: 0, totalBytes: 0 });
        let ciphertext = liveSwap.ciphertextBlob;
        if (!ciphertext && liveSwap.ciphertextHex) {
          ciphertext = new Blob([hexToBytes(liveSwap.ciphertextHex)], {
            type: 'application/octet-stream',
          });
        } else if (!ciphertext && liveSwap.ciphertextUrl) {
          const mirrors =
            listing.protocol.mirrors && listing.protocol.mirrors.length > 0
              ? listing.protocol.mirrors
              : [liveSwap.ciphertextUrl];
          const fetched = await fetchBlobWithMirrorsAndResume(
            mirrors,
            listing.protocol.ciphertextHash,
            {
              onProgress: (p) => {
                if (!cancelled) {
                  setDecryptProgress({
                    processedBytes: p.loadedBytes,
                    totalBytes: p.totalBytes,
                  });
                }
              },
            },
          );
          ciphertext = fetched.blob;
        }
        if (!ciphertext) throw new Error('Encrypted archive is unavailable.');

        const decrypted = await wasmCrypto.decryptArchiveStream(
          ciphertext,
          kMasterHex,
          (progress) => {
            if (!cancelled) {
              setDecryptProgress({
                processedBytes: progress.processedBytes,
                totalBytes: progress.totalBytes,
              });
            }
          },
        );
        if (!cancelled) {
          setLiveSwap((prev) =>
            prev
              ? {
                  ...prev,
                  kMasterHex,
                  ciphertextBlob: ciphertext ?? undefined,
                  decryptedBytes: decrypted.blob,
                  decryptedDispose: decrypted.dispose,
                  decryptedText: undefined,
                }
              : prev,
          );
        } else {
          await decrypted.dispose();
        }
      } catch (err) {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setDecryptProgress(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [stage, liveSwap, listing.artifacts, listing.protocol.ciphertextHash, listing.protocol.mirrors]);

  const handleDownloadArtifact = useCallback(
    async (artifact: ListingArtifactItem) => {
      if (!liveSwap?.preimageTHex) return;
      setDownloadingArtifactId(artifact.id);
      setWasmError(null);
      setDecryptProgress({ processedBytes: 0, totalBytes: artifact.ciphertextSizeBytes });
      try {
        const kMasterHex =
          liveSwap.kMasterHex ??
          (await wasmCrypto.unwrapKey(liveSwap.eHex, liveSwap.preimageTHex, liveSwap.hMasterHex));
        const { k_item_hex } = await wasmCrypto.deriveItemKey(
          kMasterHex,
          artifact.id,
          artifact.keySaltHex,
        );
        const { blob: ctBlob } = await fetchBlobWithMirrorsAndResume(
          artifact.mirrors,
          artifact.ciphertextSha256,
          {
            onProgress: (p) => {
              setDecryptProgress({
                processedBytes: p.loadedBytes,
                totalBytes: p.totalBytes,
              });
            },
          },
        );
        const decrypted = await wasmCrypto.decryptArchiveStream(
          ctBlob,
          k_item_hex,
          (progress) => {
            setDecryptProgress({
              processedBytes: progress.processedBytes,
              totalBytes: progress.totalBytes,
            });
          },
          artifact.plaintextSha256,
        );
        try {
          downloadBlob(decrypted.blob, artifact.filename);
          setDownloadedArtifactIds((prev) => ({ ...prev, [artifact.id]: true }));
        } finally {
          window.setTimeout(() => void decrypted.dispose().catch(() => undefined), 5_000);
        }
      } catch (err) {
        setWasmError(err instanceof Error ? err.message : String(err));
      } finally {
        setDownloadingArtifactId(null);
        setDecryptProgress(null);
      }
    },
    [liveSwap],
  );

  const handleDownloadContainer = useCallback(async () => {
    const spec = listing.randomSampling;
    if (!liveSwap?.preimageTHex || !spec?.containerShellArtifactId) return;
    setDownloadingArtifactId('container');
    setWasmError(null);
    try {
      const shell = listing.artifacts?.find((item) => item.id === spec.containerShellArtifactId);
      const nonShellArtifacts = (listing.artifacts ?? []).filter(
        (item) => item.id !== spec.containerShellArtifactId,
      );
      for (const id of spec.sliceArtifactIds) {
        if (!nonShellArtifacts.some((item) => item.id === id)) {
          throw new Error(`Committed container slice ${id} is missing.`);
        }
      }
      if (!shell) throw new Error('The encrypted container shell is missing.');
      const kMasterHex =
        liveSwap.kMasterHex ??
        (await wasmCrypto.unwrapKey(liveSwap.eHex, liveSwap.preimageTHex, liveSwap.hMasterHex));
      const decryptArtifact = async (artifact: ListingArtifactItem): Promise<Uint8Array> => {
        const { k_item_hex } = await wasmCrypto.deriveItemKey(
          kMasterHex,
          artifact.id,
          artifact.keySaltHex,
        );
        const encrypted = await fetchBlobWithMirrorsAndResume(
          artifact.mirrors,
          artifact.ciphertextSha256,
        );
        const decrypted = await wasmCrypto.decryptArchiveStream(
          encrypted.blob,
          k_item_hex,
          undefined,
          artifact.plaintextSha256,
        );
        try {
          return new Uint8Array(await decrypted.blob.arrayBuffer());
        } finally {
          await decrypted.dispose();
        }
      };

      const ordered = [...nonShellArtifacts, shell];
      const totalBytes = ordered.reduce((sum, item) => sum + item.plaintextSizeBytes, 0);
      let completedBytes = 0;
      setDecryptProgress({ processedBytes: 0, totalBytes });
      const shellBytes = await decryptArtifact(shell);
      completedBytes += shell.plaintextSizeBytes;
      setDecryptProgress({ processedBytes: completedBytes, totalBytes });
      const decryptedSlices = new Map<string, Uint8Array>();
      for (const artifact of nonShellArtifacts) {
        decryptedSlices.set(artifact.id, await decryptArtifact(artifact));
        completedBytes += artifact.plaintextSizeBytes;
        setDecryptProgress({ processedBytes: completedBytes, totalBytes });
      }
      const { reassembleRandomSampling } = await import('../lib/randomSampling');
      const rebuilt = await reassembleRandomSampling(shellBytes, decryptedSlices);
      downloadBlob(
        new Blob([new Uint8Array(rebuilt.bytes)], { type: rebuilt.mimeType }),
        rebuilt.filename,
      );
      setDownloadedArtifactIds((previous) => ({ ...previous, container: true }));
    } catch (error) {
      setWasmError(error instanceof Error ? error.message : String(error));
    } finally {
      setDownloadingArtifactId(null);
      setDecryptProgress(null);
    }
  }, [listing.artifacts, listing.randomSampling, liveSwap]);

  const decryptedDispose = liveSwap?.decryptedDispose;
  useEffect(() => {
    return () => {
      void decryptedDispose?.();
    };
  }, [decryptedDispose]);

  useEffect(() => {
    if (stage !== 'settling' || liveSwap?.isOnChainChipnet || !fulfillment.usesServer) return;
    const delay = fulfillment.kind === 'instant' ? 1600 : 2200;
    const timer = window.setTimeout(() => transitionTo('unlocked'), delay);
    return () => window.clearTimeout(timer);
  }, [stage, fulfillment.kind, fulfillment.usesServer, liveSwap?.isOnChainChipnet, transitionTo]);

  const checkExternalEscrowFunding = useCallback(async () => {
    if (!liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    try {
      const amountSats =
        liveSwap.signedOffer?.body.priceSats ??
        Math.round(listing.priceBch * 1e8) * Math.max(1, liveSwap.quantity ?? purchaseQuantity);
      const utxos = await fetchEscrowUtxosLive(liveSwap.escrowAddress);
      const selected = selectEscrowClaimUtxos(utxos, amountSats);
      if (selected && selected.length > 0) {
        setUnderpaidUtxos([]);
        setWasmError(null);
        await completeAfterFunding(selected[0].txid, selected[0].vout);
      } else if (utxos.length > 0) {
        setUnderpaidUtxos(utxos);
        const first = utxos[0];
        const totalReceived = utxos.reduce((sum, u) => sum + u.satoshis, 0);
        const receivedBch = Number((totalReceived / 1e8).toFixed(8));
        const remainingBch = Number((Math.max(0, amountSats - totalReceived) / 1e8).toFixed(8));
        // Persist fundTxId in the Buyer Vault immediately so the buyer can ALWAYS reclaim it in Purchases.
        persistSwap(
          { ...liveSwap, fundTxId: first.txid, fundVout: first.vout },
          'funding',
          `Partial escrow payment (${receivedBch} ${unit} received; ${remainingBch} ${unit} remaining)`,
        );
      } else {
        setUnderpaidUtxos([]);
      }
    } catch {
      // ignore transient background poll errors
    }
  }, [completeAfterFunding, listing.priceBch, liveSwap, persistSwap, purchaseQuantity, unit]);

  useEffect(() => {
    if (stage !== 'funding' || !liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    let active = true;
    const check = async () => {
      // Cashonize and other WC wallets can broadcast before their request promise settles (or
      // occasionally never deliver that response promptly). The escrow is authoritative, so keep
      // watching it even while the wallet confirmation prompt is open.
      if (!active) return;
      await checkExternalEscrowFunding();
    };
    void check();
    const timer = window.setInterval(() => {
      void check();
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [
    stage,
    liveSwap?.isOnChainChipnet,
    liveSwap?.escrowAddress,
    liveSwap?.fundTxId,
    checkExternalEscrowFunding,
  ]);

  const handleFundOnChainOrSimulate = async () => {
    if (!liveSwap?.isOnChainChipnet) {
      transitionTo('settling');
      return;
    }
    setPayingBusy(true);
    setWasmError(null);
    try {
      if (!(await confirmInstantSellerOnline())) return;
      if (!WALLET_BRIDGE_URL) {
        throw new Error(
          `Local dev wallet funding is unavailable in public deployments. Connect a ${ticker} wallet or scan the payment QR instead.`,
        );
      }
      const fundRes = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/fund-escrow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          escrowAddress: liveSwap.escrowAddress,
          amountSats: payNowSats,
        }),
      });
      const fundJson = (await fundRes.json()) as {
        txid?: string;
        error?: string;
      };
      if (!fundRes.ok || !fundJson.txid) {
        throw new Error(fundJson.error ?? 'Failed to broadcast funding tx');
      }
      await completeAfterFunding(fundJson.txid, 0);
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setPayingBusy(false);
    }
  };

  const handleReviewTransaction = async () => {
    if (transactionReview) {
      setTransactionReview(null);
      return;
    }
    if (!liveSwap?.isOnChainChipnet || !connectedWallet) return;
    setReviewBusy(true);
    setWasmError(null);
    try {
      const escrowParams =
        liveSwap.buyerPubkeyHex && liveSwap.sellerPubkeyHex && liveSwap.hTHex
          ? {
              buyerPubkeyHex: liveSwap.buyerPubkeyHex,
              sellerPubkeyHex: liveSwap.sellerPubkeyHex,
              hashLockHex: liveSwap.hTHex,
              refundTimeoutBlocks,
              ...(liveSwap.buyerChangePkhHex
                ? {
                    priceSats: expectedAmountSats,
                    buyerChangePkhHex: liveSwap.buyerChangePkhHex,
                  }
                : {}),
            }
          : undefined;
      const prepared = await bchWalletConnector.prepareEscrowFundingWithConnectedWallet({
        escrowAddress: liveSwap.escrowAddress,
        amountSats: payNowSats,
        listingTitle: listing.title,
        refundTimeoutBlocks,
        escrowParams,
      });
      preparedFundingRef.current = prepared;
      setTransactionReview(prepared.review);
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setReviewBusy(false);
    }
  };

  useEffect(() => {
    preparedFundingRef.current = null;
    completedFundingRef.current = null;
    setTransactionReview(null);
  }, [connectedWallet?.address, liveSwap?.escrowAddress, payNowSats]);

  // Final Instant safety check: presence is a signed 45-second lease. Re-read it immediately
  // before signing/broadcasting, and cancel the unfunded request if the seller is already gone.
  const confirmInstantSellerOnline = useCallback(async (): Promise<boolean> => {
    if ((liveSwap?.purchaseMode ?? selectedPurchaseMode) !== 'instant') return true;
    const availability = await fetchListingAvailabilityLive(listing.id);
    if (availability?.sellerOnline && availability.mode === 'instant') return true;

    if (liveSwap?.requestId && underpaidUtxos.length === 0) {
      if (liveSwap.cancelTokenHex) {
        await cancelPurchaseRequestLive(liveSwap.requestId, liveSwap.cancelTokenHex).catch(
          () => undefined,
        );
      }
      removeBuyerSwap(liveSwap.requestId);
      onVaultChange?.();
    }
    preparedFundingRef.current = null;
    setTransactionReview(null);
    setPendingBroadcast(null);
    setWasmError(null);
    setPaymentPhase('idle');
    setPayingBusy(false);
    setInstantFailureReason(availability ? 'offline' : 'unconfirmed');
    transitionTo('offer-expired');
    if (onRefreshLive) void onRefreshLive();
    return false;
  }, [
    listing.id,
    liveSwap,
    onRefreshLive,
    onVaultChange,
    selectedPurchaseMode,
    transitionTo,
    underpaidUtxos.length,
  ]);

  const handleFundWithConnectedWallet = async () => {
    if (!liveSwap?.isOnChainChipnet || !connectedWallet) return;
    setPayingBusy(true);
    setPaymentPhase('confirm');
    setWasmError(null);
    setPendingBroadcast(null);
    try {
      if (isKaspa) {
        if (!(await confirmInstantSellerOnline())) return;
        setPaymentPhase('confirm');
        const txid = await kaspaWalletConnector.sendKaspa(liveSwap.escrowAddress, payNowSats);
        setPaymentPhase('submitting');
        await completeAfterFunding(txid, 0);
        return;
      }
      const escrowParams =
        liveSwap.buyerPubkeyHex && liveSwap.sellerPubkeyHex && liveSwap.hTHex
          ? {
              buyerPubkeyHex: liveSwap.buyerPubkeyHex,
              sellerPubkeyHex: liveSwap.sellerPubkeyHex,
              hashLockHex: liveSwap.hTHex,
              refundTimeoutBlocks,
              ...(liveSwap.buyerChangePkhHex
                ? {
                    priceSats: expectedAmountSats,
                    buyerChangePkhHex: liveSwap.buyerChangePkhHex,
                  }
                : {}),
            }
          : undefined;
      const prepared =
        preparedFundingRef.current ??
        (await bchWalletConnector.prepareEscrowFundingWithConnectedWallet({
          escrowAddress: liveSwap.escrowAddress,
          amountSats: payNowSats,
          listingTitle: listing.title,
          refundTimeoutBlocks,
          escrowParams,
        }));
      preparedFundingRef.current = prepared;
      if (!(await confirmInstantSellerOnline())) return;
      const res = await bchWalletConnector.signPreparedWalletTransaction(prepared, () =>
        setPaymentPhase('submitting'),
      );
      setPendingBroadcast(null);
      await completeAfterFunding(res.txid, 0);
    } catch (err) {
      // A delayed WC rejection/timeout is irrelevant once the funding UTXO is visible.
      if (liveSwap.fundTxId) return;
      if (err instanceof WalletBroadcastError) {
        setPendingBroadcast({
          signedTransaction: err.signedTransaction,
          txid: err.txid,
        });
        setWasmError(
          `${err.message} Keep this checkout open and retry broadcasting — your wallet signature is saved locally and will not be requested again.`,
        );
      } else {
        setWasmError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPayingBusy(false);
      setPaymentPhase('idle');
    }
  };

  const handleRetryWalletBroadcast = async () => {
    if (!pendingBroadcast) return;
    setPayingBusy(true);
    setWasmError(null);
    try {
      // Still pre-broadcast: never lock BCH for an Instant order whose seller has gone away.
      if (!(await confirmInstantSellerOnline())) return;
      await bchWalletConnector.broadcastSignedTransaction(pendingBroadcast.signedTransaction);
      const txid = pendingBroadcast.txid;
      setPendingBroadcast(null);
      await completeAfterFunding(txid, 0);
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setPayingBusy(false);
      setPaymentPhase('idle');
    }
  };

  const handleClaimRefund = async () => {
    if (!liveSwap?.isOnChainChipnet || !liveSwap.sellerPubkeyHex) return;
    const cleanRefundAddress = refundAddressInput.trim() || connectedWallet?.address || '';
    if (cleanRefundAddress && !isValidChainAddress(cleanRefundAddress, chain, network)) {
      setWasmError(`Enter a valid ${isKaspa ? 'Kaspa' : 'BCH'} refund address.`);
      return;
    }
    setRefundBusy(true);
    setWasmError(null);
    try {
      // Re-fetch immediately before building: a stale UI must never race a seller claim.
      const preflight = await fetchEscrowStatusLive({
        escrowAddress: liveSwap.escrowAddress,
        fundTxId: liveSwap.fundTxId ?? underpaidUtxos[0]?.txid,
        refundTimeoutBlocks,
        hashLockHex: liveSwap.hTHex,
      });
      if (preflight) {
        setEscrowStatus(preflight);
        if (preflight.claimPending || preflight.claimTxId) {
          void attemptClaimRecovery(preflight);
          setWasmError(
            'The seller has already claimed this escrow — a refund was not broadcast. Recovering your decryption key instead.',
          );
          return;
        }
      }
      const res = await claimRefundLive({
        buyerPrivateKeyHex: liveSwap.buyerPrivkeyHex,
        sellerPubkeyHex: liveSwap.sellerPubkeyHex,
        hashLockHex: liveSwap.hTHex,
        refundTimeoutBlocks,
        priceSats: liveSwap.signedOffer?.body.priceSats ?? resumeSwap?.priceSats,
        buyerChangePkhHex: liveSwap.buyerChangePkhHex,
        refundAddress: refundAddressInput.trim() || connectedWallet?.address || undefined,
        fundTxId: liveSwap.fundTxId ?? underpaidUtxos[0]?.txid,
        requestId: liveSwap.requestId,
        ...(liveSwap.cancelTokenHex ? { cancelToken: liveSwap.cancelTokenHex } : {}),
      });
      // Check if additional UTXOs remain at this escrow (e.g. accidental double-send).
      const remainingUtxos = liveSwap.escrowAddress
        ? await fetchEscrowUtxosLive(liveSwap.escrowAddress).catch(() => [])
        : [];
      const stillUnspent = remainingUtxos.filter((u) => u.txid !== res.refundTxId);
      if (stillUnspent.length > 0) {
        setUnderpaidUtxos(stillUnspent);
        setWasmError(
          `Refund broadcast (${res.refundTxId.slice(0, 12)}…), but ${stillUnspent.length} more output${stillUnspent.length === 1 ? '' : 's'} remain at this escrow. Click Reclaim again once eligible.`,
        );
        if (onRefreshLive) void onRefreshLive();
        return;
      }
      const refundedSwap: LiveSwapArtifacts = {
        ...liveSwap,
        refundTxId: res.refundTxId,
      };
      setUnderpaidUtxos([]);
      setLiveSwap(refundedSwap);
      transitionTo('refunded');
      persistSwap(refundedSwap, 'refunded', `Refunded to ${res.refundAddress}`);
      if (onRefreshLive) void onRefreshLive();
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefundBusy(false);
    }
  };

  const handleDownloadRecoveryReceipt = () => {
    const key = liveSwap?.requestId ?? liveSwap?.offerId;
    if (!liveSwap?.isOnChainChipnet || !key) return;
    const saved = loadBuyerVault().swaps.find((s) => s.id === key);
    if (!saved) return;
    downloadJsonFile(
      `hashwick-recovery-${listing.id}.json`,
      exportRecoveryReceiptJson(saved),
    );
  };

  const handleSubmitDefectReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !liveSwap?.isOnChainChipnet ||
      !liveSwap.fundTxId ||
      !liveSwap.buyerPrivkeyHex ||
      !liveSwap.buyerPubkeyHex
    ) {
      setReportNote(
        'Offline preview: report simulated. Complete a live purchase to submit it to the storefront.',
      );
      setShowReportForm(false);
      return;
    }
    setReportBusy(true);
    setWasmError(null);
    try {
      const createdAt = new Date().toISOString();
      const canonicalPayload = `${listing.id}|${liveSwap.fundTxId}|${liveSwap.fundVout ?? 0}|${reportReason}|${reportDetails.trim()}|${createdAt}`;
      const sigHex = await signProofOfPurchaseMessage(liveSwap.buyerPrivkeyHex, canonicalPayload);

      let moderatorSealedKeyEnvelope:
        | { kem_ciphertext_hex: string; nonce_hex: string; ciphertext_hex: string }
        | undefined;
      if (shareKeyWithModerator && (liveSwap.kMasterHex || liveSwap.preimageTHex)) {
        const info = await fetchIndexerInfoLive();
        if (info?.moderatorKemPubkeyHex) {
          const kMasterHex =
            liveSwap.kMasterHex ??
            (await wasmCrypto.unwrapKey(liveSwap.eHex, liveSwap.preimageTHex!, liveSwap.hMasterHex));
          moderatorSealedKeyEnvelope = await wasmCrypto.sealEnvelope(
            info.moderatorKemPubkeyHex,
            new TextEncoder().encode(
              JSON.stringify({
                listingId: listing.id,
                escrowTxId: liveSwap.fundTxId,
                kMasterHex,
              }),
            ),
          );
        }
      }

      const attachFraudProof =
        reportReason === 'corrupted' && Boolean(liveSwap.preimageTHex && liveSwap.signedOffer);

      await submitDefectReportLive({
        version: 1,
        listingId: listing.id,
        escrowTxId: liveSwap.fundTxId,
        escrowVout: liveSwap.fundVout ?? 0,
        buyerBchPubkeyHex: liveSwap.buyerPubkeyHex,
        reason: reportReason,
        details: reportDetails.trim() || `Buyer reported ${reportReason} digital good.`,
        buyerSignatureHex: sigHex,
        createdAt,
        ...(liveSwap.signedOffer ? { signedOffer: liveSwap.signedOffer } : {}),
        ...(attachFraudProof
          ? {
              fraudProof: {
                preimageTHex: liveSwap.preimageTHex!,
                failureKind: 'gcm_auth_failed' as const,
              },
            }
          : {}),
        ...(moderatorSealedKeyEnvelope ? { moderatorSealedKeyEnvelope } : {}),
      });
      setReportNote(
        moderatorSealedKeyEnvelope
          ? 'Defect report signed and recorded with an encrypted key attached for private moderator review.'
          : 'Defect report signed with your buyer key and recorded on the storefront.',
      );
      setShowReportForm(false);
      setReportDetails('');
      setShareKeyWithModerator(false);
      if (onRefreshLive) void onRefreshLive();
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setReportBusy(false);
    }
  };

  const handleToggleBuyerNotifications = async () => {
    const nextEnabled = !notificationsEnabled();
    if (nextEnabled) {
      const permission = await requestNotificationPermission();
      setNotifyPermission(permission);
      if (permission !== 'granted') {
        setWasmError('Browser notifications were not enabled. Check site permissions.');
        return;
      }
    }
    setNotificationsEnabled(nextEnabled);
    setWasmError(null);
  };

  const handleStartCheckout = (mode: PurchaseMode = selectedPurchaseMode) => {
    if (isPaused) return; // New orders are disabled while the listing is auto-hidden.
    setSelectedPurchaseMode(mode);
    setLiveSwap(null);
    setWasmError(null);
    setInstantFailureReason(null);
    setWaitingConfirmReason(null);
    transitionTo('negotiating');
  };

  const handleCloseCheckout = () => {
    // Only clean up a truly unfunded checkout. NEVER delete a Buyer Vault swap record if ANY
    // UTXO exists at its escrow address (even an underpaid UTXO!) so the buyer keeps their refund key.
    const hasKnownFunds =
      Boolean(liveSwap?.fundTxId) ||
      underpaidUtxos.length > 0 ||
      (escrowStatus?.utxos?.length ?? 0) > 0;
    if (!hasKnownFunds && liveSwap?.isOnChainChipnet) {
      const swapKey = liveSwap.requestId ?? liveSwap.offerId;
      const escrowAddr = liveSwap.escrowAddress;
      if (swapKey && liveSwap.requestId && liveSwap.cancelTokenHex) {
        const reqId = liveSwap.requestId;
        const cancelToken = liveSwap.cancelTokenHex;
        void (async () => {
          try {
            if (escrowAddr) {
              const liveUtxos = await fetchEscrowUtxosLive(escrowAddr);
              if (liveUtxos.length > 0) {
                // Funds arrived on-chain! Keep the recovery record safely in Buyer Vault.
                if (onRefreshLive) void onRefreshLive();
                return;
              }
            }
            await cancelPurchaseRequestLive(reqId, cancelToken);
            removeBuyerSwap(swapKey);
            onVaultChange?.();
            onRefreshLive?.();
          } catch {
            // Keep the recovery record if cancellation fails or chain check fails.
            if (onRefreshLive) void onRefreshLive();
          }
        })();
      } else if (swapKey && stage === 'requested') {
        // Legacy requests have no cancellation token, but no payment key exists at this stage.
        removeBuyerSwap(swapKey);
        onVaultChange?.();
      }
    }

    transitionTo('browse');
    setLiveSwap(null);
    setEscrowStatus(null);
    setUnderpaidUtxos([]);
    setWasmError(null);
    setInstantFailureReason(null);
    setWaitingConfirmReason(null);
    setPayingBusy(false);
    setPaymentPhase('idle');
    setPendingBroadcast(null);
    setDecryptProgress(null);
    preparedFundingRef.current = null;
    setTransactionReview(null);
  };

  const handleDownloadDecrypted = () => {
    const fileBlob = liveSwap?.decryptedBytes ?? new Blob(
      [
        [
          `Hashwick Decrypted Receipt (UI Preview)`,
          `=======================================`,
          `Title: ${listing.title}`,
          `Creator: ${listing.creatorName} (${listing.creatorId})`,
          `Delivery: ${fulfillment.headline}`,
          `Ciphertext Hash H(C): ${listing.protocol.ciphertextHash}`,
          `Master Key Commitment: ${listing.protocol.masterKeyCommitment}`,
          `Extracted Preimage t: ${mockPreimage}`,
        ].join('\n'),
      ],
      { type: 'text/plain;charset=utf-8' },
    );

    const originalName = listing.contents[0]?.split(/[\\/]/).pop()?.trim();
    const formatExtension = /^[a-z0-9]{1,10}$/i.test(listing.formatSummary)
      ? listing.formatSummary.toLowerCase()
      : null;
    const suggestedName = liveSwap?.decryptedBytes
      ? originalName && /\.[^.]+$/.test(originalName)
        ? originalName
        : formatExtension
          ? `${listing.id}-decrypted.${formatExtension}`
          : `${listing.id}-decrypted.bin`
      : `${listing.id}-decrypted.txt`;
    downloadBlob(fileBlob, suggestedName);
  };

  return (
    <ListingOverview
      listing={listing}
      chain={chain}
      refundAfterLabel={refundAfterLabel}
      stage={stage}
      isOwnListing={isOwnListing}
      ownedSwapId={ownedSwap?.id ?? null}
      liveQuotedUnitBch={liveQuotedUnitBch}
      pwywBchInput={pwywBchInput}
      onPwywBchInputChange={setPwywBchInput}
      freeDownloadBusy={freeDownloadBusy}
      freeDownloadError={freeDownloadError}
      onDownloadFreeRelease={(artifact) => void handleDownloadFreeRelease(artifact)}
      showSupportPanel={showSupportPanel}
      onToggleSupportPanel={() => {
        setShowExtraCopiesPanel(false);
        setShowSupportPanel((open) => !open);
      }}
      showExtraCopiesPanel={showExtraCopiesPanel}
      onToggleExtraCopiesPanel={() => {
        setShowSupportPanel(false);
        setShowExtraCopiesPanel((open) => !open);
      }}
      onStartCheckout={handleStartCheckout}
      checkoutDisabled={isPaused}
      onOpenSellerDash={onOpenSellerDash}
      onOpenCreator={onOpenCreator}
      onBack={onBack}
    >
          {isPaused && stage === 'browse' && (
            <div
              role="alert"
              className="rounded-xl border border-[var(--hw-warning)]/35 bg-[var(--hw-warning-soft)] px-4 py-3 text-sm text-[var(--hw-warning)] leading-relaxed"
            >
              Listing paused: the seller hasn't been online recently. New orders are disabled until
              they return.
            </div>
          )}

          {showExtraCopiesPanel && ownedSwap && (
            <DirectExtraCopiesPanel
              listing={listing}
              chain={chain}
              ownedSwap={ownedSwap}
              connectedWallet={connectedWallet}
              onVaultChange={onVaultChange}
              onClose={() => setShowExtraCopiesPanel(false)}
            />
          )}

          {stage === 'browse' &&
            listing.isFreeRelease &&
            showSupportPanel &&
            (listing.tipAddress || listing.payoutAddress) && (
              <DirectSupportPanel
                creatorName={listing.creatorName}
                listingTitle={listing.title}
                chain={chain}
                payoutAddress={(listing.tipAddress || listing.payoutAddress)!}
                defaultAmountBch={listing.priceBch}
                connectedWallet={connectedWallet}
                onClose={() => setShowSupportPanel(false)}
              />
            )}

          <ListingCheckoutPanel
            listing={listing}
            chain={chain}
            stage={stage}
            paused={isPaused}
            liveMode={liveMode}
            liveSwap={liveSwap}
            resumeSwap={resumeSwap}
            purchaseMode={purchaseMode}
            refundTimeoutBlocks={refundTimeoutBlocks}
            refundAfterLabel={refundAfterLabel}
            manualRefundLabel={manualRefundLabel}
            escrowAddressDisplay={escrowAddressDisplay}
            expectedAmountBch={expectedAmountBch}
            expectedAmountSats={expectedAmountSats}
            payNowBch={payNowBch}
            underpaidUtxos={underpaidUtxos}
            canTopUpEscrow={canTopUpEscrow}
            instantFailureCopy={instantFailureCopy}
            instantFailureReason={instantFailureReason}
            wasmError={wasmError}
            negotiationStatus={negotiationStatus}
            payingBusy={payingBusy}
            paymentPhase={paymentPhase}
            pendingBroadcast={pendingBroadcast}
            transactionReview={transactionReview}
            reviewBusy={reviewBusy}
            waitingConfirmReason={waitingConfirmReason}
            escrowStatus={escrowStatus}
            claimRecoveryError={claimRecoveryError}
            claimRecoveryBusy={claimRecoveryBusy}
            refundBusy={refundBusy}
            refundAddressInput={refundAddressInput}
            decryptProgress={decryptProgress}
            downloadingArtifactId={downloadingArtifactId}
            downloadedArtifactIds={downloadedArtifactIds}
            showReportForm={showReportForm}
            reportReason={reportReason}
            reportDetails={reportDetails}
            shareKeyWithModerator={shareKeyWithModerator}
            reportBusy={reportBusy}
            notifyPermission={notifyPermission}
            mockPreimage={mockPreimage}
            checkoutIsFunded={checkoutIsFunded}
            connectedWallet={connectedWallet}
            hasDevWallet={hasDevWallet}
            onOpenSellerDash={onOpenSellerDash}
            onOpenWalletConnect={onOpenWalletConnect}
            onClose={handleCloseCheckout}
            onDownloadRecoveryReceipt={handleDownloadRecoveryReceipt}
            onReviewTransaction={() => void handleReviewTransaction()}
            onFundWithConnectedWallet={() => void handleFundWithConnectedWallet()}
            onFundOnChainOrSimulate={() => void handleFundOnChainOrSimulate()}
            onRetryWalletBroadcast={() => void handleRetryWalletBroadcast()}
            onClaimRefund={() => void handleClaimRefund()}
            onRetryClaimRecovery={handleRetryClaimRecovery}
            onDownloadDecrypted={handleDownloadDecrypted}
            onDownloadArtifact={(artifact) => void handleDownloadArtifact(artifact)}
            onDownloadContainer={() => void handleDownloadContainer()}
            onSubmitDefectReport={(event) => void handleSubmitDefectReport(event)}
            onToggleBuyerNotifications={() => void handleToggleBuyerNotifications()}
            onStartCheckout={handleStartCheckout}
            onSimulateUnlocked={() => transitionTo('unlocked')}
            onSimulateRefunded={() => transitionTo('refunded')}
            onCloseTransactionReview={() => setTransactionReview(null)}
            onRefundAddressChange={setRefundAddressInput}
            onShowReportFormChange={setShowReportForm}
            onReportReasonChange={setReportReason}
            onReportDetailsChange={setReportDetails}
            onShareKeyWithModeratorChange={setShareKeyWithModerator}
          />

          {reportNote && (
            <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 text-sm text-[var(--hw-verified)] flex items-center justify-between gap-3">
              <span>{reportNote}</span>
              <button onClick={() => setReportNote(null)} className="cursor-pointer shrink-0">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          <ListingAbout listing={listing} />
    </ListingOverview>
  );
};
