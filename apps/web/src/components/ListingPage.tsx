import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  FileKey2,
  FileSearch,
  Flag,
  Globe,
  Hourglass,
  KeyRound,
  Loader2,
  Lock,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import { Listing } from '../data/listings';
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
  createPurchaseRequestLive,
  INSTANT_OFFER_TIMEOUT_MS,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  extractPreimageLive,
  fetchEscrowStatusLive,
  fetchEscrowUtxosLive,
  fetchPurchaseRequestLive,
  markRequestFundedLive,
  submitDefectReportLive,
  type LiveEscrowStatus,
  type LivePurchaseRequest,
} from '../lib/liveApi';
import { bytesToHex, hexToBytes, wasmCrypto } from '../lib/wasmCrypto';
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
import { CoverArt } from './CoverArt';
import { CopyableHash } from './CopyableHash';
import { CryptoProgressPanel } from './CryptoProgressPanel';
import { QrCodeSvg } from './QrCodeSvg';
import { TransactionBreakdown } from './TransactionBreakdown';

interface ListingPageProps {
  listing: Listing;
  liveMode?: boolean;
  hasDevWallet?: boolean;
  connectedWallet?: ConnectedWalletState | null;
  defaultRefundAddress?: string;
  resumeSwap?: StoredBuyerSwap | null;
  onRefreshLive?: () => Promise<void>;
  onVaultChange?: () => void;
  onOpenSellerDash?: () => void;
  onOpenCreator?: (creatorId: string) => void;
  onBack: () => void;
}

function formatPreviewBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type CheckoutStage =
  | 'browse'
  | 'negotiating'
  | 'offer-expired'
  | 'requested'
  | 'funding'
  | 'waiting_confirm'
  | 'settling'
  | 'unlocked'
  | 'refunded';

interface LiveSwapArtifacts {
  isOnChainChipnet: boolean;
  requestId?: string;
  buyerKemEncapsKeyHex?: string;
  buyerKemDecapsKeyHex?: string;
  cancelTokenHex?: string;
  purchaseMode?: 'instant' | 'next-block' | 'manual';
  refundTimeoutBlocks?: number;
  offerId?: string;
  escrowAddress: string;
  buyerPrivkeyHex?: string;
  buyerPubkeyHex?: string;
  sellerPubkeyHex?: string;
  fundTxId?: string;
  fundVout?: number;
  claimTxId?: string;
  refundTxId?: string;
  ciphertextHex?: string;
  ciphertextBlob?: Blob;
  ciphertextUrl?: string;
  hMasterHex: string;
  hTHex: string;
  eHex: string;
  preimageTHex?: string;
  proofBytesKb: number;
  verifyMs: number;
  verified: boolean;
  decryptedBytes?: Blob;
  decryptedDispose?: () => Promise<void>;
  decryptedText?: string;
}

export const ListingPage: React.FC<ListingPageProps> = ({
  listing,
  liveMode = false,
  hasDevWallet = false,
  connectedWallet = null,
  defaultRefundAddress = '',
  resumeSwap = null,
  onRefreshLive,
  onVaultChange,
  onOpenSellerDash,
  onOpenCreator,
  onBack,
}) => {
  const [stage, setStage] = useState<CheckoutStage>(resumeSwap ? resumeSwap.status : 'browse');
  const [selectedPurchaseMode, setSelectedPurchaseMode] = useState<
    'instant' | 'next-block' | 'manual'
  >(resumeSwap?.fulfillmentKind ?? listing.fulfillment.kind);
  const [showProofs, setShowProofs] = useState(false);
  const [playingTrack, setPlayingTrack] = useState<number | null>(null);
  const [trackProgress, setTrackProgress] = useState(0);
  const [liveSwap, setLiveSwap] = useState<LiveSwapArtifacts | null>(null);
  const [negotiationStatus, setNegotiationStatus] = useState('Preparing secure checkout…');
  const [wasmError, setWasmError] = useState<string | null>(null);
  const [payingBusy, setPayingBusy] = useState(false);
  const [paymentPhase, setPaymentPhase] = useState<'idle' | 'confirm' | 'submitting'>('idle');
  const [pendingBroadcast, setPendingBroadcast] = useState<{
    signedTransaction: string;
    txid: string;
  } | null>(null);
  const [transactionReview, setTransactionReview] = useState<WalletTransactionReview | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [waitingConfirmReason, setWaitingConfirmReason] = useState<string | null>(
    resumeSwap?.lastNote ?? null,
  );
  const [escrowStatus, setEscrowStatus] = useState<LiveEscrowStatus | null>(null);
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundAddressInput, setRefundAddressInput] = useState(defaultRefundAddress);
  const [decryptProgress, setDecryptProgress] = useState<{
    processedBytes: number;
    totalBytes: number;
  } | null>(null);

  // Proof-of-Purchase Defect Report form state
  const [showReportForm, setShowReportForm] = useState(false);
  const [reportReason, setReportReason] = useState<
    'corrupted' | 'misrepresented' | 'empty' | 'other'
  >('corrupted');
  const [reportDetails, setReportDetails] = useState('');
  const [reportBusy, setReportBusy] = useState(false);
  const [reportNote, setReportNote] = useState<string | null>(null);
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermission>(() =>
    notificationsSupported() ? Notification.permission : 'denied',
  );

  const unsealInFlightRef = useRef(false);
  const instantExpiryInFlightRef = useRef(false);
  const checkoutActiveRef = useRef(true);
  const preparedFundingRef = useRef<PreparedWalletTransaction | null>(null);

  const { fulfillment } = listing;
  const purchaseMode =
    liveSwap?.purchaseMode ?? resumeSwap?.fulfillmentKind ?? selectedPurchaseMode;
  const refundTimeoutBlocks =
    liveSwap?.refundTimeoutBlocks ??
    resumeSwap?.refundTimeoutBlocks ??
    (purchaseMode === 'instant'
      ? INSTANT_REFUND_TIMEOUT_BLOCKS
      : fulfillment.refundTimeoutBlocks);
  const refundAfterLabel =
    refundTimeoutBlocks === 2
      ? '2 blocks (~20 min)'
      : refundTimeoutBlocks % 6 === 0
        ? `${refundTimeoutBlocks / 6} hours`
        : `${refundTimeoutBlocks} blocks`;
  const escrowAddressDisplay = liveSwap?.escrowAddress ?? resumeSwap?.escrowAddress ?? '';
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
        creatorName: listing.creatorName,
        category: listing.category,
        priceSats: Math.round(listing.priceBch * 1e8),
        priceBch: listing.priceBch,
        fulfillmentKind: swap.purchaseMode ?? fulfillment.kind,
        requestId: swap.requestId,
        buyerKemEncapsKeyHex: swap.buyerKemEncapsKeyHex,
        buyerKemDecapsKeyHex: swap.buyerKemDecapsKeyHex,
        cancelTokenHex: swap.cancelTokenHex,
        offerId: swap.offerId ?? '',
        daemonEndpoint: null,
        escrowAddress: swap.escrowAddress,
        buyerPrivKeyHex: swap.buyerPrivkeyHex ?? '',
        buyerPubKeyHex: swap.buyerPubkeyHex ?? '',
        sellerPubKeyHex: swap.sellerPubkeyHex ?? '',
        hashLockHex: swap.hTHex,
        wrappedKeyHex: swap.eHex,
        hMasterHex: swap.hMasterHex,
        refundTimeoutBlocks:
          swap.refundTimeoutBlocks ??
          (swap.purchaseMode === 'instant'
            ? INSTANT_REFUND_TIMEOUT_BLOCKS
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
    [fulfillment.kind, fulfillment.refundTimeoutBlocks, listing, onVaultChange],
  );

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
          offerId: string;
          hashLockHex: string;
          wrappedKeyHex: string;
          piWrapHex: string;
          sellerBchPubkeyHex: string;
          priceSats: number;
          purchaseMode?: 'instant' | 'next-block' | 'manual';
          refundTimeoutBlocks: number;
        };
      };

      if (signedOffer.body.purchaseMode && signedOffer.body.purchaseMode !== req.purchaseMode) {
        throw new Error(
          `Seller offered ${signedOffer.body.purchaseMode} terms for this ${req.purchaseMode} purchase.`,
        );
      }
      if (
        req.purchaseMode === 'instant' &&
        signedOffer.body.refundTimeoutBlocks !== INSTANT_REFUND_TIMEOUT_BLOCKS
      ) {
        throw new Error('Instant offer did not use the required 2-block refund timeout.');
      }
      if (signedOffer.body.priceSats !== Math.round(listing.priceBch * 1e8)) {
        throw new Error('Seller offer price does not match the listing.');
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

      const addrJson = await computeEscrowAddressLive({
        buyerPubkeyHex: buyerKp.publicKeyHex,
        sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
        hashLockHex: signedOffer.body.hashLockHex,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
      });

      // Do not preload the full encrypted archive before payment. The content-addressed
      // mirror is fetched chunk-by-chunk only after the seller's claim reveals the key.
      return {
        isOnChainChipnet: true,
        requestId: req.requestId,
        buyerKemEncapsKeyHex,
        buyerKemDecapsKeyHex,
        cancelTokenHex,
        purchaseMode: req.purchaseMode,
        refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
        offerId: signedOffer.body.offerId,
        escrowAddress: addrJson.escrowAddress,
        buyerPrivkeyHex: buyerKp.privateKeyHex,
        buyerPubkeyHex: buyerKp.publicKeyHex,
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
    [listing.priceBch, listing.protocol.ipfsCid, listing.protocol.masterKeyCommitment],
  );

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
          cancelTokenHex: resumeSwap.cancelTokenHex,
          purchaseMode: resumeSwap.fulfillmentKind,
          refundTimeoutBlocks: resumeSwap.refundTimeoutBlocks,
          offerId: resumeSwap.offerId || undefined,
          escrowAddress: resumeSwap.escrowAddress,
          buyerPrivkeyHex: resumeSwap.buyerPrivKeyHex || undefined,
          buyerPubkeyHex: resumeSwap.buyerPubKeyHex || undefined,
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
        setStage(resumeSwap.status);
      } catch (err) {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [resumeSwap]);

  useEffect(() => {
    if (playingTrack === null) return;
    const timer = window.setInterval(() => {
      setTrackProgress((prev) => (prev >= 100 ? 0 : prev + 2));
    }, 180);
    return () => window.clearInterval(timer);
  }, [playingTrack]);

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
            refundTimeoutBlocks:
              request.purchaseMode === 'instant'
                ? INSTANT_REFUND_TIMEOUT_BLOCKS
                : fulfillment.refundTimeoutBlocks,
            escrowAddress: '',
            ciphertextHex: '',
            hMasterHex: listing.protocol.masterKeyCommitment,
            hTHex: '',
            eHex: '',
            proofBytesKb: 0,
            verifyMs: 0,
            verified: false,
          };
          setLiveSwap(pendingSwap);
          persistSwap(pendingSwap, 'requested', 'Waiting for seller to seal PQ offer');
          if (onRefreshLive) void onRefreshLive();

          if (request.purchaseMode === 'manual' || !sellerOnline) {
            setStage('requested');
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
              const verifiedSwap = await unsealAndVerifyOffer(
                latest,
                kem.decaps_key_hex,
                kem.encaps_key_hex,
                cancelTokenHex,
              );
              if (!cancelled) {
                setLiveSwap(verifiedSwap);
                persistSwap(verifiedSwap, 'funding');
                setStage('funding');
              }
              return;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          if (cancelled) return;

          // One final fetch closes the race where an offer landed at the deadline.
          const finalCheck = await fetchPurchaseRequestLive(request.requestId);
          if (finalCheck?.status === 'offered' && finalCheck.sealedOfferEnvelope) {
            const verifiedSwap = await unsealAndVerifyOffer(
              finalCheck,
              kem.decaps_key_hex,
              kem.encaps_key_hex,
              cancelTokenHex,
            );
            if (!cancelled) {
              setLiveSwap(verifiedSwap);
              persistSwap(verifiedSwap, 'funding');
              setStage('funding');
            }
            return;
          }

          await cancelPurchaseRequestLive(request.requestId, cancelTokenHex).catch(() => {});
          removeBuyerSwap(request.requestId);
          onVaultChange?.();
          if (!cancelled) {
            setWasmError(null);
            setStage('offer-expired');
          }
          return;
        }

        // Standalone browser-WASM preview mode
        const samplePayload = new TextEncoder().encode(
          [
            `Hashwick Verified Digital Good — ${listing.title}`,
            `Creator: ${listing.creatorName} (${listing.creatorId})`,
            `Format: ${listing.formatSummary} (${listing.fileSize})`,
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
          setStage('funding');
        }
      } catch (err) {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : String(err));
          if (liveMode && selectedPurchaseMode === 'instant') {
            setStage('offer-expired');
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    stage,
    listing,
    liveMode,
    onRefreshLive,
    persistSwap,
    selectedPurchaseMode,
    unsealAndVerifyOffer,
  ]);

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
      if (cancelled || unsealInFlightRef.current) return;
      if (req.status !== 'offered' || !req.sealedOfferEnvelope) return;
      unsealInFlightRef.current = true;
      try {
        const verifiedSwap = await unsealAndVerifyOffer(req, decapsHex, encapsHex, cancelTokenHex);
        if (!cancelled) {
          notifyOnce({
            key: `buyer-offer:${req.requestId}`,
            title: 'Your Hashwick offer is ready',
            body: `"${listing.title}" is sealed and waiting for your BCH payment.`,
            tag: `hashwick-buyer-${req.requestId}`,
          });
          setLiveSwap(verifiedSwap);
          persistSwap(verifiedSwap, 'funding');
          setStage('funding');
        }
      } catch (err) {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        unsealInFlightRef.current = false;
      }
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
        if (instantExpiryInFlightRef.current) return;
        instantExpiryInFlightRef.current = true;
        try {
          if (cancelTokenHex) {
            await cancelPurchaseRequestLive(reqId, cancelTokenHex).catch(() => {});
          }
          removeBuyerSwap(reqId);
          onVaultChange?.();
          if (!cancelled) {
            setWasmError(null);
            setStage('offer-expired');
          }
        } finally {
          instantExpiryInFlightRef.current = false;
        }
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
    onVaultChange,
    persistSwap,
    unsealAndVerifyOffer,
  ]);

  const completeAfterFunding = useCallback(
    async (fundTxId: string, fundVout = 0) => {
      if (!liveSwap?.isOnChainChipnet || !liveSwap.requestId || !liveSwap.buyerPubkeyHex) return;
      const amountSats = Math.round(listing.priceBch * 1e8);
      const fundedSwap: LiveSwapArtifacts = { ...liveSwap, fundTxId, fundVout };
      setLiveSwap(fundedSwap);
      if (checkoutActiveRef.current) {
        setStage('settling');
      }
      persistSwap(fundedSwap, 'settling');

      try {
        await markRequestFundedLive(liveSwap.requestId, {
          escrowAddress: liveSwap.escrowAddress,
          escrowTxId: fundTxId,
          escrowVout: fundVout,
          buyerPubkeyHex: liveSwap.buyerPubkeyHex,
          hashLockHex: liveSwap.hTHex,
          amountSats,
          refundTimeoutBlocks,
        });
        if (onRefreshLive) void onRefreshLive();
      } catch (err) {
        setWasmError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      refundTimeoutBlocks,
      listing.priceBch,
      liveSwap,
      onRefreshLive,
      persistSwap,
    ],
  );

  // Poll on-chain escrow confirmation depth for CSV refund timer
  useEffect(() => {
    if (
      (stage !== 'settling' && stage !== 'waiting_confirm') ||
      !liveSwap?.isOnChainChipnet ||
      !liveSwap.escrowAddress
    ) {
      return;
    }
    let cancelled = false;
    const pollStatus = async () => {
      const st = await fetchEscrowStatusLive({
        escrowAddress: liveSwap.escrowAddress,
        fundTxId: liveSwap.fundTxId,
        refundTimeoutBlocks,
      });
      if (!cancelled && st) setEscrowStatus(st);
    };
    void pollStatus();
    const timer = window.setInterval(() => void pollStatus(), 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    stage,
    liveSwap?.isOnChainChipnet,
    liveSwap?.escrowAddress,
    liveSwap?.fundTxId,
    refundTimeoutBlocks,
  ]);

  // Unified settlement watcher (SSE + polling): works identically whether the seller's outbound
  // server claims automatically in ~4s OR the seller claims manually in Seller Dashboard!
  useEffect(() => {
    if (
      (stage !== 'settling' && stage !== 'waiting_confirm') ||
      !liveSwap?.isOnChainChipnet ||
      !liveSwap.requestId
    ) {
      return;
    }
    let cancelled = false;
    const reqId = liveSwap.requestId;

    const applyUpdate = async (found: LivePurchaseRequest) => {
      if (cancelled) return;
      if (found.status === 'waiting_confirm') {
        const note =
          found.statusNote ??
          'Waiting for 1 BCH block confirmation (~10 min) before seller claims escrow…';
        setWaitingConfirmReason(note);
        setStage('waiting_confirm');
        persistSwap(liveSwap, 'waiting_confirm', note);
        return;
      }
      if (found.status === 'claimed' && found.claimTxHex) {
        try {
          const preimageTHex = await extractPreimageLive({
            claimTxHex: found.claimTxHex,
            hashLockHex: liveSwap.hTHex,
          });
          if (cancelled) return;
          const nextSwap: LiveSwapArtifacts = {
            ...liveSwap,
            claimTxId: found.claimTxId ?? undefined,
            preimageTHex,
          };
          setLiveSwap(nextSwap);
          setWaitingConfirmReason(null);
          setWasmError(null);
          setStage('unlocked');
          persistSwap(nextSwap, 'unlocked');
          if (onRefreshLive) void onRefreshLive();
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
  }, [stage, liveSwap, onRefreshLive, persistSwap]);

  useEffect(() => {
    if (
      stage !== 'unlocked' ||
      !liveSwap ||
      !liveSwap.preimageTHex ||
      (!liveSwap.ciphertextBlob && !liveSwap.ciphertextHex && !liveSwap.ciphertextUrl) ||
      liveSwap.decryptedBytes
    ) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        setDecryptProgress({ processedBytes: 0, totalBytes: 0 });
        const kMasterHex = await wasmCrypto.unwrapKey(
          liveSwap.eHex,
          liveSwap.preimageTHex!,
          liveSwap.hMasterHex,
        );

        let ciphertext = liveSwap.ciphertextBlob;
        if (!ciphertext && liveSwap.ciphertextHex) {
          ciphertext = new Blob([hexToBytes(liveSwap.ciphertextHex)], {
            type: 'application/octet-stream',
          });
        } else if (!ciphertext && liveSwap.ciphertextUrl) {
          const ctResp = await fetch(liveSwap.ciphertextUrl);
          if (!ctResp.ok) {
            throw new Error(`Could not download encrypted archive (${ctResp.status})`);
          }
          ciphertext = await ctResp.blob();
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
  }, [stage, liveSwap]);

  useEffect(() => {
    return () => {
      void liveSwap?.decryptedDispose?.();
    };
  }, [liveSwap?.decryptedDispose]);

  useEffect(() => {
    if (stage !== 'settling' || liveSwap?.isOnChainChipnet || !fulfillment.usesServer) return;
    const delay = fulfillment.kind === 'instant' ? 1600 : 2200;
    const timer = window.setTimeout(() => setStage('unlocked'), delay);
    return () => window.clearTimeout(timer);
  }, [stage, fulfillment.kind, fulfillment.usesServer, liveSwap?.isOnChainChipnet]);

  const checkExternalEscrowFunding = useCallback(async () => {
    if (!liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    try {
      const amountSats = Math.round(listing.priceBch * 1e8);
      const utxos = await fetchEscrowUtxosLive(liveSwap.escrowAddress);
      const funded = utxos.find((u) => u.satoshis >= amountSats);
      if (funded) {
        setWasmError(null);
        await completeAfterFunding(funded.txid, funded.vout);
      }
    } catch {
      // ignore transient background poll errors
    }
  }, [completeAfterFunding, listing.priceBch, liveSwap]);

  useEffect(() => {
    if (stage !== 'funding' || !liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    let active = true;
    const check = async () => {
      // Once signed, the wallet may broadcast before its request promise settles. Keep polling so
      // a visible escrow payment advances checkout instead of waiting on the wallet connection.
      if (!active || (payingBusy && paymentPhase === 'confirm')) return;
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
    payingBusy,
    paymentPhase,
    checkExternalEscrowFunding,
  ]);

  const handleFundOnChainOrSimulate = async () => {
    if (!liveSwap?.isOnChainChipnet) {
      setStage('settling');
      return;
    }
    setPayingBusy(true);
    setWasmError(null);
    try {
      const amountSats = Math.round(listing.priceBch * 1e8);
      const fundRes = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/fund-escrow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          escrowAddress: liveSwap.escrowAddress,
          amountSats,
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
      const prepared = await bchWalletConnector.prepareEscrowFundingWithConnectedWallet({
        escrowAddress: liveSwap.escrowAddress,
        amountSats: Math.round(listing.priceBch * 1e8),
        listingTitle: listing.title,
        refundTimeoutBlocks,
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
    setTransactionReview(null);
  }, [connectedWallet?.address, liveSwap?.escrowAddress]);

  const handleFundWithConnectedWallet = async () => {
    if (!liveSwap?.isOnChainChipnet || !connectedWallet) return;
    setPayingBusy(true);
    setPaymentPhase('confirm');
    setWasmError(null);
    setPendingBroadcast(null);
    try {
      const prepared =
        preparedFundingRef.current ??
        (await bchWalletConnector.prepareEscrowFundingWithConnectedWallet({
          escrowAddress: liveSwap.escrowAddress,
          amountSats: Math.round(listing.priceBch * 1e8),
          listingTitle: listing.title,
          refundTimeoutBlocks,
        }));
      preparedFundingRef.current = prepared;
      const res = await bchWalletConnector.signPreparedWalletTransaction(prepared, () =>
        setPaymentPhase('submitting'),
      );
      setPendingBroadcast(null);
      await completeAfterFunding(res.txid, 0);
    } catch (err) {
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
    setRefundBusy(true);
    setWasmError(null);
    try {
      const res = await claimRefundLive({
        buyerPrivateKeyHex: liveSwap.buyerPrivkeyHex,
        sellerPubkeyHex: liveSwap.sellerPubkeyHex,
        hashLockHex: liveSwap.hTHex,
        refundTimeoutBlocks,
        refundAddress: refundAddressInput.trim() || connectedWallet?.address || undefined,
        fundTxId: liveSwap.fundTxId,
        requestId: liveSwap.requestId,
      });
      const refundedSwap: LiveSwapArtifacts = {
        ...liveSwap,
        refundTxId: res.refundTxId,
      };
      setLiveSwap(refundedSwap);
      if (checkoutActiveRef.current) {
        setStage('refunded');
      }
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
    const json = exportRecoveryReceiptJson(saved);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `hashwick-recovery-${listing.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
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
        'Offline preview mode: Proof-of-Purchase report simulated (complete a live purchase to submit to the storefront indexer).',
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
      });
      setReportNote(
        'Proof-of-Purchase defect report signed with your ephemeral buyer key and recorded on the storefront indexer.',
      );
      setShowReportForm(false);
      setReportDetails('');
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

  const handleStartCheckout = (
    mode: 'instant' | 'next-block' | 'manual' = selectedPurchaseMode,
  ) => {
    checkoutActiveRef.current = true;
    setSelectedPurchaseMode(mode);
    setLiveSwap(null);
    setWasmError(null);
    setWaitingConfirmReason(null);
    setStage('negotiating');
  };

  const handleCloseCheckout = () => {
    checkoutActiveRef.current = false;

    // An unfunded checkout has no on-chain obligations, so do not leave it in Purchases.
    if (!liveSwap?.fundTxId && liveSwap?.isOnChainChipnet) {
      const swapKey = liveSwap.requestId ?? liveSwap.offerId;
      if (swapKey && liveSwap.requestId && liveSwap.cancelTokenHex) {
        void cancelPurchaseRequestLive(liveSwap.requestId, liveSwap.cancelTokenHex)
          .then(() => {
            removeBuyerSwap(swapKey);
            onVaultChange?.();
            onRefreshLive?.();
          })
          .catch(() => {
            // Keep the recovery record if cancellation fails or funding wins the race.
            if (onRefreshLive) void onRefreshLive();
          });
      } else if (swapKey && stage === 'requested') {
        // Legacy requests have no cancellation token, but no payment key exists at this stage.
        removeBuyerSwap(swapKey);
        onVaultChange?.();
      }
    }

    setStage('browse');
    setLiveSwap(null);
    setEscrowStatus(null);
    setWasmError(null);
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

    const url = URL.createObjectURL(fileBlob);
    const a = document.createElement('a');
    a.href = url;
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
    a.download = suggestedName;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-7">
      {/* Clean Breadcrumb Bar */}
      <div className="flex items-center justify-between gap-3">
        <button
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>

        {(listing.defectReportCount ?? 0) > 0 && (
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] font-mono-code text-sm font-semibold"
            title="Verified Proof-of-Purchase defect reports filed by buyers"
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            {listing.defectReportCount} buyer defect report
            {listing.defectReportCount === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {/* Main 2-Column Full Page Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left Column: Artwork + Contents + Specs */}
        <div className="lg:col-span-5 space-y-5 lg:sticky lg:top-24">
          <div className="overflow-hidden rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] aspect-[4/3] shadow-sm">
            <CoverArt
              variant={listing.coverVariant}
              imageUrl={listing.cover?.url ?? null}
              altText={`${listing.title} cover art`}
            />
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
              Included files
            </h3>
            <ul className="space-y-2.5 text-sm text-[var(--hw-ink-muted)]">
              {listing.contents.map((item) => (
                <li key={item} className="flex items-start gap-2.5">
                  <span className="mt-2 h-1.5 w-1.5 rounded-full bg-[var(--hw-accent)] shrink-0" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-5 space-y-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--hw-ink-muted)]">Category</span>
              <span className="font-medium text-[var(--hw-ink)]">{listing.category}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--hw-ink-muted)]">Size</span>
              <span className="font-mono-code text-[var(--hw-ink)]">{listing.fileSize}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--hw-ink-muted)]">Added</span>
              <span className="font-mono-code text-[var(--hw-ink)]">{listing.publishedAt}</span>
            </div>
          </div>
        </div>

        {/* Right Column: Title, Price/CTA, Atomic Checkout, Description, Previews, Proofs */}
        <div className="lg:col-span-7 space-y-6">
          {/* Header & Price Card */}
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 sm:p-7 space-y-5">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {fulfillment.kind === 'instant' && (
                  <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-sm font-semibold">
                    <Zap className="h-3.5 w-3.5" />
                    Instant delivery
                  </span>
                )}
                {fulfillment.kind === 'next-block' && (
                  <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)] text-sm font-semibold">
                    <Clock className="h-3.5 w-3.5" />
                    Automated · 1 block
                  </span>
                )}
                {fulfillment.kind === 'manual' && (
                  <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] text-sm font-semibold">
                    <Hourglass className="h-3.5 w-3.5" />
                    Manual · {fulfillment.typicalWait}
                  </span>
                )}
                <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)] text-sm">
                  <RotateCcw className="h-3 w-3 text-[var(--hw-verified)]" />
                  Refund after {refundAfterLabel}
                </span>
              </div>

              <h1 className="font-wordmark text-2xl sm:text-3xl font-bold tracking-[-0.025em] leading-tight text-[var(--hw-ink)]">
                {listing.title}
              </h1>
              <p className="text-base leading-relaxed text-[var(--hw-ink-muted)]">
                {listing.subtitle}
              </p>

              <div className="pt-1 flex flex-wrap items-center gap-2.5 text-sm">
                <button
                  type="button"
                  onClick={() => onOpenCreator?.(listing.creatorId)}
                  className="font-semibold text-[var(--hw-ink)] hover:text-[var(--hw-accent)] hover:underline cursor-pointer"
                >
                  {listing.creatorName}
                </button>
                {listing.verifiedDomain && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] text-sm font-medium"
                    title="Verified via /.well-known/hashwick.json signed by ML-DSA-65"
                  >
                    <Globe className="h-3.5 w-3.5" />
                    {listing.verifiedDomain}
                  </span>
                )}
              </div>
            </div>

            <div className="pt-5 border-t border-[var(--hw-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <span className="inline-flex items-center rounded-full px-3.5 py-1.5 font-mono-code text-base font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                  {listing.priceBch} BCH
                </span>
                <span className="text-sm text-[var(--hw-ink-muted)]">
                  ≈ ${listing.priceUsd.toFixed(2)}
                </span>
              </div>

              {stage === 'browse' && (
                <div className="flex w-full flex-col gap-2 sm:w-auto sm:items-end">
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <button
                      onClick={() =>
                        handleStartCheckout(fulfillment.kind === 'manual' ? 'manual' : fulfillment.kind)
                      }
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                    >
                      {fulfillment.kind === 'instant' ? (
                        <Zap className="h-4 w-4" />
                      ) : (
                        <Lock className="h-4 w-4" />
                      )}
                      {fulfillment.kind === 'instant'
                        ? 'Buy instantly'
                        : fulfillment.kind === 'next-block'
                          ? 'Buy · 1-block wait'
                          : 'Request purchase'}
                    </button>
                    {fulfillment.kind !== 'manual' && (
                      <button
                        onClick={() => handleStartCheckout('manual')}
                        className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] transition-colors cursor-pointer"
                      >
                        <Hourglass className="h-4 w-4" />
                        Manual instead
                      </button>
                    )}
                  </div>
                  {fulfillment.kind === 'instant' && (
                    <span className="text-sm text-[var(--hw-ink-muted)] sm:text-right">
                      Automatic offer within 30 seconds · 2-block refund if unfulfilled
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Interactive Atomic Checkout Box */}
          {stage !== 'browse' && (
            <div className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 sm:p-6 space-y-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                  <ShieldCheck className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                  <span>
                    {liveMode || liveSwap?.isOnChainChipnet || resumeSwap
                      ? 'Checkout'
                      : 'Checkout (Preview)'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {liveSwap?.isOnChainChipnet && liveSwap.buyerPrivkeyHex && (
                    <button
                      onClick={handleDownloadRecoveryReceipt}
                      className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
                      title="Download a JSON backup of your browser refund key so you can still claim a refund or decrypt your file if you clear browser data"
                    >
                      <FileKey2 className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                      Backup Key
                    </button>
                  )}
                  <button
                    onClick={handleCloseCheckout}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium border border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:border-[var(--hw-border-strong)] transition-colors cursor-pointer"
                    title={
                      liveSwap?.fundTxId ||
                      stage === 'settling' ||
                      stage === 'waiting_confirm' ||
                      stage === 'unlocked' ||
                      stage === 'refunded'
                        ? 'Close checkout; your escrow remains available in Purchases'
                        : 'Cancel checkout'
                    }
                  >
                    <X className="h-3.5 w-3.5" />
                    {liveSwap?.fundTxId ||
                    stage === 'settling' ||
                    stage === 'waiting_confirm' ||
                    stage === 'unlocked' ||
                    stage === 'refunded'
                      ? 'Close'
                      : 'Cancel'}
                  </button>
                </div>
              </div>

              {/* Step progress bar */}
              <div className="grid grid-cols-3 gap-2 text-sm font-mono-code">
                {[
                  { id: 'negotiating', label: '1. Verify Proof' },
                  { id: 'funding', label: '2. Lock Escrow' },
                  {
                    id: 'unlocked',
                    label: stage === 'refunded' ? '3. Refunded' : '3. Unlock File',
                  },
                ].map((step, idx) => {
                  const order: CheckoutStage[] = [
                    'negotiating',
                    'offer-expired',
                    'requested',
                    'funding',
                    'waiting_confirm',
                    'settling',
                    'unlocked',
                    'refunded',
                  ];
                  const currentIdx = order.indexOf(stage);
                  const isDone =
                    (idx === 0 && currentIdx > 1) ||
                    (idx === 1 && currentIdx > 4) ||
                    (idx === 2 && stage === 'unlocked');
                  const isRefund = idx === 2 && stage === 'refunded';
                  const isActive =
                    (idx === 0 &&
                      (stage === 'negotiating' ||
                        stage === 'offer-expired' ||
                        stage === 'requested')) ||
                    (idx === 1 &&
                      (stage === 'funding' ||
                        stage === 'waiting_confirm' ||
                        stage === 'settling'));
                  return (
                    <div
                      key={step.id}
                      className={`rounded-xl px-3 py-2 border truncate ${
                        isRefund
                          ? 'border-[var(--hw-warning)]/50 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                          : isDone
                            ? 'border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                            : isActive
                              ? 'border-[var(--hw-accent)]/50 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                              : 'border-[var(--hw-border)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-faint)]'
                      }`}
                    >
                      {isDone ? '✓ ' : ''}
                      {step.label}
                    </div>
                  );
                })}
              </div>

              {stage === 'negotiating' && (
                <div className="py-3 text-sm text-[var(--hw-ink-muted)] space-y-2.5">
                  {wasmError ? (
                    <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 p-4 text-sm text-[var(--hw-warning)] space-y-2.5">
                      <div className="font-semibold">Checkout negotiation failed:</div>
                      <div>{wasmError}</div>
                      <button
                        onClick={() => setStage('browse')}
                        className="rounded-lg px-3.5 py-1.5 bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink)] font-semibold cursor-pointer"
                      >
                        Try Again
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2" role="status" aria-live="polite">
                      <p className="flex items-center gap-2 font-medium text-[var(--hw-ink)]">
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--hw-accent)]" />
                        {negotiationStatus}
                      </p>
                      <p className="pl-6 text-sm text-[var(--hw-ink-muted)]">
                        No BCH has been sent. You can cancel anytime.
                      </p>
                    </div>
                  )}
                </div>
              )}

              {stage === 'offer-expired' && (
                <div className="space-y-3.5 py-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                    <Clock className="h-4 w-4 shrink-0" />
                    Instant offer did not arrive
                  </div>
                  <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    The 30-second window closed before the seller returned a valid sealed offer.
                    <strong className="text-[var(--hw-ink)]"> No BCH was sent or locked.</strong>{' '}
                    You can retry in Manual mode, where the seller can respond whenever any of
                    their clients is next online.
                  </p>
                  {wasmError && (
                    <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                      {wasmError}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2.5">
                    <button
                      type="button"
                      onClick={() => handleStartCheckout('manual')}
                      className="inline-flex items-center gap-2 rounded-xl bg-[var(--hw-accent)] px-4 py-2.5 text-sm font-bold text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
                    >
                      <Hourglass className="h-4 w-4" />
                      Retry with Manual fulfilment
                    </button>
                    <button
                      type="button"
                      onClick={handleCloseCheckout}
                      className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                </div>
              )}

              {stage === 'requested' && (
                <div className="py-2 space-y-3.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                    <Hourglass className="h-4 w-4 shrink-0" />
                    Waiting for seller to approve &amp; seal offer
                  </div>
                  <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                    <strong className="text-[var(--hw-ink)]">No BCH is locked yet.</strong> Once the
                    seller approves (usually{' '}
                    <strong className="text-[var(--hw-ink)]">{fulfillment.typicalWait}</strong>),
                    your payment QR will appear here and in{' '}
                    <strong className="text-[var(--hw-ink)]">Purchases</strong>.
                  </p>
                  {wasmError && (
                    <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                      {wasmError}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-3 pt-0.5">
                    <div className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 text-[var(--hw-warning)]">
                      <span className="h-2 w-2 rounded-full bg-[var(--hw-warning)] animate-pulse shrink-0" />
                      Listening for sealed offer…
                    </div>
                    {notificationsSupported() && (
                      <button
                        type="button"
                        onClick={() => void handleToggleBuyerNotifications()}
                        disabled={notifyPermission === 'denied' && notificationsEnabled()}
                        className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-sm font-semibold border transition-colors cursor-pointer disabled:opacity-60 ${
                          notificationsEnabled()
                            ? 'border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                            : 'border-[var(--hw-border)] bg-[var(--hw-bg)] text-[var(--hw-ink-muted)] hover:border-[var(--hw-accent)]'
                        }`}
                        title="Notify this device when the seller seals your offer"
                      >
                        <Bell className="h-4 w-4" />
                        {notificationsEnabled() ? 'Alerts on' : 'Notify me'}
                      </button>
                    )}
                    {hasDevWallet && (
                      <button
                        onClick={() => onOpenSellerDash?.()}
                        className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Approve in Seller Dashboard
                      </button>
                    )}
                  </div>
                </div>
              )}

              {stage === 'funding' && (
                <div className="space-y-4 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-6 items-center">
                  <div className="sm:col-span-4 flex justify-center">
                    <QrCodeSvg
                      value={
                        liveSwap?.isOnChainChipnet
                          ? `${escrowAddressDisplay}?amount=${listing.priceBch}`
                          : escrowAddressDisplay
                      }
                      size={172}
                    />
                  </div>
                  <div className="sm:col-span-8 space-y-3.5">
                    <div className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--hw-verified)]">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>
                        {liveSwap ? `Proof verified (${liveSwap.verifyMs} ms)` : 'Proof verified'}
                      </span>
                    </div>
                    {wasmError && (
                      <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3 py-2 text-sm text-[var(--hw-warning)]">
                        {wasmError}
                      </div>
                    )}
                    <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                      Send <strong className="text-[var(--hw-ink)]">{listing.priceBch} BCH</strong>{' '}
                      from any wallet to this escrow address. If unclaimed, you can reclaim it
                      unilaterally after{' '}
                      <strong className="text-[var(--hw-ink)]">{refundAfterLabel}</strong>
                      {purchaseMode === 'instant'
                        ? ' from the funding confirmation — the exact 2-block Instant term is checked by the contract.'
                        : '.'}
                    </p>
                    <CopyableHash
                      variant="box"
                      value={escrowAddressDisplay}
                      defaultExpanded
                      expandable={false}
                      valueClassName="text-[var(--hw-ink)]"
                    />
                    <div className="flex flex-wrap items-center gap-3 pt-0.5">
                      {liveSwap?.isOnChainChipnet ? (
                        <>
                          <div className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 text-[var(--hw-verified)]">
                            <span className="h-2 w-2 rounded-full bg-[var(--hw-verified)] animate-pulse shrink-0" />
                            Waiting for your payment…
                          </div>
                          {connectedWallet && (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleReviewTransaction()}
                                disabled={payingBusy || reviewBusy}
                                className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] px-4 py-2.5 text-sm font-semibold text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
                              >
                                {reviewBusy ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <FileSearch className="h-3.5 w-3.5" />
                                )}
                                {reviewBusy
                                  ? 'Building review…'
                                  : transactionReview
                                    ? 'Hide review'
                                    : 'Review transaction'}
                              </button>
                            <button
                              onClick={() => void handleFundWithConnectedWallet()}
                              disabled={payingBusy || reviewBusy}
                              className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                            >
                              <Wallet className="h-3.5 w-3.5" />
                              {payingBusy && paymentPhase !== 'idle'
                                ? paymentPhase === 'submitting'
                                  ? 'Submitting payment…'
                                  : `Confirm in ${connectedWallet.walletName}…`
                                : `Pay with ${connectedWallet.walletName}`}
                            </button>
                            {pendingBroadcast && (
                              <button
                                type="button"
                                onClick={() => void handleRetryWalletBroadcast()}
                                disabled={payingBusy}
                                className="inline-flex items-center gap-2 rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-4 py-2.5 text-sm font-bold text-[var(--hw-warning)] hover:opacity-90 disabled:opacity-60 transition-colors cursor-pointer"
                              >
                                {payingBusy ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <RotateCcw className="h-3.5 w-3.5" />
                                )}
                                Retry signed payment broadcast
                              </button>
                            )}
                            </>
                          )}
                          {hasDevWallet && (
                            <button
                              onClick={() => void handleFundOnChainOrSimulate()}
                              disabled={payingBusy}
                              className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
                            >
                              {payingBusy
                                ? 'Sending from Dev Wallet…'
                                : `Pay from Dev Wallet (${listing.priceBch} BCH)`}
                            </button>
                          )}
                        </>
                      ) : (
                        <button
                          onClick={() => void handleFundOnChainOrSimulate()}
                          disabled={payingBusy}
                          className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                        >
                          Simulate BCH Payment
                        </button>
                      )}
                    </div>
                    {payingBusy && paymentPhase !== 'idle' && connectedWallet && (
                      <div
                        className="flex items-start gap-2 text-sm text-[var(--hw-ink-muted)]"
                        role="status"
                        aria-live="polite"
                      >
                        <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--hw-accent)]" />
                        <span>
                          {paymentPhase === 'submitting'
                            ? 'Payment signed. Submitting it to the BCH network and waiting for it to appear…'
                            : `Confirm the payment in ${connectedWallet.walletName}.`}
                        </span>
                      </div>
                    )}
                  </div>
                  </div>
                  {transactionReview && (
                    <TransactionBreakdown
                      review={transactionReview}
                      onClose={() => setTransactionReview(null)}
                    />
                  )}
                </div>
              )}

              {stage === 'waiting_confirm' && (
                <div className="py-2 space-y-3.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-accent)]">
                    <Clock className="h-4 w-4 shrink-0" />
                    Waiting for 1 confirmation
                  </div>
                  <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                    {waitingConfirmReason ??
                      'Payment received. Your file will unlock automatically after the next block (~10 min). Track it anytime in Purchases.'}
                  </p>
                  {liveSwap?.fundTxId && (
                    <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] px-3.5 py-2.5 space-y-2">
                      <CopyableHash
                        label="Funding tx:"
                        value={liveSwap.fundTxId}
                        valueClassName="text-[var(--hw-ink)]"
                      />
                      <div className="flex items-center justify-between gap-2 font-mono-code text-sm">
                        <span className="text-[var(--hw-ink-faint)]">Confirmations</span>
                        <span className="text-[var(--hw-verified)]">
                          {escrowStatus?.confirmations ?? 0} / 1
                        </span>
                      </div>
                    </div>
                  )}
                  <div className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold bg-[var(--hw-accent-soft)] border border-[var(--hw-accent)]/30 text-[var(--hw-accent)]">
                    <span className="h-2 w-2 rounded-full bg-[var(--hw-accent)] animate-pulse shrink-0" />
                    Watching for 1 confirmation…
                  </div>
                </div>
              )}

              {stage === 'settling' && (
                <div className="py-2 space-y-3.5">
                  <p className="flex items-center gap-2 text-sm font-medium text-[var(--hw-ink)]">
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--hw-verified)]" />
                    {purchaseMode === 'instant'
                      ? 'Payment received — automatic fulfilment in progress…'
                      : purchaseMode === 'next-block'
                        ? 'Payment received — waiting for 1 block confirmation…'
                        : 'Payment received — waiting for the seller to claim…'}
                  </p>
                  <p className="text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                    Your file unlocks as soon as the seller claims the escrow. If they do not claim,
                    you can reclaim the full amount unilaterally after{' '}
                    <strong className="text-[var(--hw-ink)]">{refundAfterLabel}</strong> from the
                    funding confirmation. Saved in{' '}
                    <strong className="text-[var(--hw-ink)]">Purchases</strong>.
                  </p>

                  {liveSwap?.isOnChainChipnet && escrowStatus && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2.5 font-mono-code text-sm text-[var(--hw-ink-muted)]">
                      <span>
                        Refund timer: {escrowStatus.confirmations} / {refundTimeoutBlocks} blocks
                      </span>
                      <span
                        className={
                          escrowStatus.canRefund
                            ? 'text-[var(--hw-verified)] font-semibold'
                            : 'text-[var(--hw-ink-faint)]'
                        }
                      >
                        {escrowStatus.canRefund
                          ? 'Refund ready'
                          : `${escrowStatus.blocksRemaining} block${
                              escrowStatus.blocksRemaining === 1 ? '' : 's'
                            } left`}
                      </span>
                    </div>
                  )}

                  {wasmError && (
                    <div className="rounded-xl border border-[var(--hw-warning)]/30 bg-[var(--hw-warning-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                      {wasmError}
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2.5 pt-1">
                    {liveSwap?.isOnChainChipnet ? (
                      <>
                        {hasDevWallet && (
                          <button
                            onClick={() => onOpenSellerDash?.()}
                            className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Claim in Seller Dashboard
                          </button>
                        )}
                        <button
                          onClick={() => void handleClaimRefund()}
                          disabled={
                            refundBusy || (escrowStatus ? !escrowStatus.canRefund : false)
                          }
                          className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] disabled:opacity-50 cursor-pointer"
                        >
                          <RotateCcw className="h-3.5 w-3.5 text-[var(--hw-warning)]" />
                          {refundBusy
                            ? 'Signing & Refunding…'
                            : escrowStatus?.canRefund
                              ? 'Claim Refund'
                              : `Refund (${escrowStatus?.blocksRemaining ?? refundTimeoutBlocks} blocks)`}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          onClick={() => setStage('unlocked')}
                          className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Simulate Seller Filling Order
                        </button>
                        <button
                          onClick={() => setStage('refunded')}
                          className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] cursor-pointer"
                        >
                          <RotateCcw className="h-3.5 w-3.5 text-[var(--hw-warning)]" />
                          Simulate {refundAfterLabel} Timeout Refund
                        </button>
                      </>
                    )}
                  </div>

                  {liveSwap?.isOnChainChipnet && escrowStatus?.canRefund && (
                    <div className="pt-1">
                      <label className="mb-1 block text-sm text-[var(--hw-ink-muted)]">
                        Refund destination address (optional — defaults to local wallet)
                      </label>
                      <input
                        type="text"
                        value={refundAddressInput}
                        onChange={(e) => setRefundAddressInput(e.target.value)}
                        placeholder="bchtest:q... or bitcoincash:q..."
                        className="w-full rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3.5 py-2 font-mono-code text-sm text-[var(--hw-ink)]"
                      />
                    </div>
                  )}

                  {liveSwap?.fundTxId && (
                    <CopyableHash label="Funding tx:" value={liveSwap.fundTxId} />
                  )}
                </div>
              )}

              {stage === 'refunded' && (
                <div className="space-y-3 pt-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                    <RotateCcw className="h-4 w-4 shrink-0" />
                    Escrow refunded — 100% of your BCH returned unilaterally
                  </div>
                  <p className="text-sm text-[var(--hw-ink-muted)] leading-relaxed">
                    Because {listing.creatorName} did not claim the escrow before the{' '}
                    <code className="font-mono-code">
                      {refundTimeoutBlocks}-block
                    </code>{' '}
                    timelock elapsed, your client broadcast the unilateral BIP68 CSV refund
                    transaction returning{' '}
                    <strong className="text-[var(--hw-ink)]">{listing.priceBch} BCH</strong>.
                  </p>
                  {liveSwap?.refundTxId && (
                    <CopyableHash
                      variant="box"
                      label="Refund tx:"
                      value={liveSwap.refundTxId}
                      valueClassName="text-[var(--hw-warning)]"
                    />
                  )}
                </div>
              )}

              {stage === 'unlocked' && (
                <div className="space-y-4 pt-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
                    <KeyRound className="h-4 w-4 shrink-0" />
                    {decryptProgress
                      ? 'Order fulfilled — decrypting your archive locally…'
                      : liveSwap?.decryptedBytes
                        ? 'Order fulfilled — archive decrypted & verified locally'
                        : 'Order fulfilled — preparing your local decryption…'}
                  </div>
                  <div className="rounded-xl bg-[var(--hw-bg)] border border-[var(--hw-border)] p-3.5 space-y-2">
                    {liveSwap?.claimTxId && (
                      <CopyableHash
                        label="Claim tx:"
                        value={liveSwap.claimTxId}
                        valueClassName="text-[var(--hw-verified)]"
                      />
                    )}
                    <CopyableHash
                      label="Preimage t:"
                      value={mockPreimage}
                      valueClassName="text-[var(--hw-ink)]"
                    />
                    <div className="font-mono-code text-sm text-[var(--hw-ink-muted)]">
                      <span className="text-[var(--hw-ink-faint)]">K_master: </span>
                      Verified against h_master ✓
                    </div>
                  </div>
                  {wasmError && (
                    <div className="rounded-xl bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
                      {wasmError}
                    </div>
                  )}
                  {decryptProgress && (
                    <CryptoProgressPanel
                      phase="decrypt"
                      processedBytes={decryptProgress.processedBytes}
                      totalBytes={decryptProgress.totalBytes}
                      label="Verifying and decrypting chunk-by-chunk"
                    />
                  )}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      onClick={handleDownloadDecrypted}
                      disabled={Boolean(decryptProgress) && !liveSwap?.decryptedBytes}
                      className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 transition-opacity cursor-pointer"
                    >
                      <Download className="h-4 w-4" />
                      Download Decrypted File ({listing.fileSize})
                    </button>
                    <button
                      onClick={() => setShowReportForm(!showReportForm)}
                      className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--hw-ink-muted)] border border-[var(--hw-border)] hover:text-[var(--hw-ink)] bg-[var(--hw-surface-subtle)] cursor-pointer"
                    >
                      <Flag className="h-3.5 w-3.5" />
                      Report Defect · PoP Verified
                    </button>
                  </div>

                  {showReportForm && (
                    <form
                      onSubmit={(e) => void handleSubmitDefectReport(e)}
                      className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-bg)] p-4 space-y-3"
                    >
                      <div className="text-sm font-semibold text-[var(--hw-ink)]">
                        Submit Proof-of-Purchase Defect Report
                      </div>
                      <div className="space-y-3">
                        <div>
                          <label className="block text-sm text-[var(--hw-ink-muted)] mb-1">
                            Defect type
                          </label>
                          <select
                            value={reportReason}
                            onChange={(e) =>
                              setReportReason(
                                e.target.value as 'corrupted' | 'misrepresented' | 'empty' | 'other',
                              )
                            }
                            className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-2 text-sm text-[var(--hw-ink)]"
                          >
                            <option value="corrupted">Corrupted / unreadable file</option>
                            <option value="misrepresented">Misrepresented contents</option>
                            <option value="empty">Empty / junk payload</option>
                            <option value="other">Other issue</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-sm text-[var(--hw-ink-muted)] mb-1">
                            Details for storefront moderators
                          </label>
                          <input
                            type="text"
                            value={reportDetails}
                            onChange={(e) => setReportDetails(e.target.value)}
                            placeholder="Describe what was wrong with the decrypted archive…"
                            className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-2 text-sm text-[var(--hw-ink)]"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowReportForm(false)}
                          className="rounded-lg px-3 py-1.5 text-sm text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={reportBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-sm font-bold bg-[var(--hw-warning)] text-[#09090d] hover:opacity-90 disabled:opacity-60 cursor-pointer"
                        >
                          <Flag className="h-3.5 w-3.5" />
                          {reportBusy ? 'Signing & Submitting…' : 'Sign & Submit Report'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}
            </div>
          )}

          {reportNote && (
            <div className="rounded-xl bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-3 text-sm text-[var(--hw-verified)] flex items-center justify-between gap-3">
              <span>{reportNote}</span>
              <button onClick={() => setReportNote(null)} className="cursor-pointer shrink-0">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* About This Release */}
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] p-6 space-y-4">
            <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
              About
            </h3>
            <p className="text-sm sm:text-[15px] leading-relaxed text-[var(--hw-ink-muted)]">
              {listing.description}
            </p>

            {listing.previewMedia && listing.previewMedia.length > 0 && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Free previews
                  </span>
                  <span className="text-sm text-[var(--hw-ink-faint)]">
                    Included in the signed listing · SHA-256 verified
                  </span>
                </div>
                {listing.previewMedia.map((preview) => (
                  <div
                    key={`${preview.title}-${preview.source.sha256}`}
                    className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)] p-3.5 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-[var(--hw-ink)]">
                        {preview.title}
                      </span>
                      <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                        {formatPreviewBytes(preview.source.sizeBytes)} ·{' '}
                        {preview.source.mimeType}
                      </span>
                    </div>
                    {preview.kind === 'audio' && preview.source.url && (
                      <audio controls preload="metadata" src={preview.source.url} className="w-full">
                        <track kind="captions" />
                      </audio>
                    )}
                    {preview.kind === 'pdf' && preview.source.url && (
                      <a
                        href={preview.source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)]"
                      >
                        <Download className="h-4 w-4 text-[var(--hw-accent)]" />
                        Open free PDF preview
                      </a>
                    )}
                    {preview.kind === 'other' && preview.source.url && (
                      <a
                        href={preview.source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-2 text-sm font-medium text-[var(--hw-accent)] hover:underline"
                      >
                        <Download className="h-4 w-4" />
                        Open preview
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}

            {listing.previewTracks && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Unencrypted Track Previews
                  </span>
                  <span className="text-sm text-[var(--hw-ink-faint)]">
                    Free to audition before paying
                  </span>
                </div>
                <div className="divide-y divide-[var(--hw-border)]">
                  {listing.previewTracks.map((track, idx) => {
                    const isPlaying = playingTrack === idx;
                    return (
                      <div
                        key={track.title}
                        className="py-2.5 flex items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          {track.freePreview ? (
                            <button
                              onClick={() => {
                                setPlayingTrack(isPlaying ? null : idx);
                                setTrackProgress(0);
                              }}
                              className="h-7 w-7 rounded-full flex items-center justify-center bg-[var(--hw-ink)] text-[var(--hw-bg)] hover:bg-[var(--hw-accent)] hover:text-white transition-colors shrink-0 cursor-pointer"
                              aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
                            >
                              {isPlaying ? (
                                <Pause className="h-3 w-3" />
                              ) : (
                                <Play className="h-3 w-3 ml-0.5" />
                              )}
                            </button>
                          ) : (
                            <span className="h-7 w-7 rounded-full flex items-center justify-center bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink-faint)] shrink-0">
                              <Lock className="h-3 w-3" />
                            </span>
                          )}
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-[var(--hw-ink)] truncate">
                              {track.title}
                            </div>
                            {isPlaying && (
                              <div className="mt-1 h-1 w-36 rounded-full bg-[var(--hw-border)] overflow-hidden">
                                <div
                                  className="h-full bg-[var(--hw-accent)] transition-all duration-150"
                                  style={{ width: `${trackProgress}%` }}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                        <span className="font-mono-code text-sm text-[var(--hw-ink-faint)]">
                          {track.duration}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {listing.previewExcerpt && (
              <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-2">
                <span className="text-sm font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                  Unencrypted Sample Preview
                </span>
                <pre className="whitespace-pre-wrap font-mono-code text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                  {listing.previewExcerpt}
                </pre>
              </div>
            )}
          </div>

          {/* Expandable Cryptographic Verification Drawer */}
          <div className="rounded-2xl border border-[var(--hw-border)] bg-[var(--hw-surface)] overflow-hidden">
            <button
              onClick={() => setShowProofs(!showProofs)}
              className="w-full px-5 py-4 flex items-center justify-between text-sm font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]/50 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)]" />
                Cryptographic Metadata
              </span>
              {showProofs ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>

            {showProofs && (
              <div className="px-5 pb-5 pt-2 border-t border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/40 space-y-2.5 text-sm">
                {[
                  ['Creator ID (ML-DSA-65)', listing.creatorId, true],
                  ['Ciphertext Hash H(C)', listing.protocol.ciphertextHash, true],
                  ['Key Commitment h_master', listing.protocol.masterKeyCommitment, true],
                  ['Archive Mirror', listing.protocol.ipfsCid, true],
                  ['BCH OP_RETURN Anchor', listing.protocol.anchorTxId, true],
                  [
                    'Seller Endpoint',
                    listing.protocol.daemonEndpoint ?? 'Manual fulfillment',
                    Boolean(listing.protocol.daemonEndpoint),
                  ],
                  [
                    'ZK / Escrow Stack',
                    `${listing.protocol.zkProofSystem} · ${listing.protocol.escrowScript}`,
                    false,
                  ],
                ].map(([label, val, isCopyable]) => (
                  <div
                    key={String(label)}
                    className="space-y-1 py-2 border-b border-[var(--hw-border)]/60 last:border-b-0"
                  >
                    <div className="text-[var(--hw-ink-faint)] font-medium">{String(label)}</div>
                    {isCopyable ? (
                      <CopyableHash
                        value={String(val)}
                        defaultExpanded
                        expandable={false}
                        valueClassName="text-[var(--hw-ink)]"
                      />
                    ) : (
                      <span className="font-mono-code text-[var(--hw-ink)]">{String(val)}</span>
                    )}
                  </div>
                ))}

                <div className="pt-2 flex flex-wrap items-center justify-between gap-3 font-sans">
                  <span className="text-sm text-[var(--hw-ink-muted)]">
                    Negative defect reports require an on-chain Proof-of-Purchase to prevent review
                    bombing.
                  </span>
                  {stage !== 'unlocked' && (
                    <button
                      onClick={() =>
                        setReportNote(
                          'Complete a purchase first to sign a Proof-of-Purchase defect report tied to your escrow txid.',
                        )
                      }
                      className="inline-flex items-center gap-1 text-sm font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] shrink-0 cursor-pointer"
                    >
                      <Flag className="h-3 w-3" />
                      Report defect
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
