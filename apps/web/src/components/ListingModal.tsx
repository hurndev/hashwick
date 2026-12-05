import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FileKey2,
  Flag,
  Globe,
  Hourglass,
  KeyRound,
  Loader2,
  Lock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  UserCheck,
  X,
  Zap,
} from 'lucide-react';
import { Listing } from '../data/listings';
import {
  deriveBuyerSwapKeypair,
  exportRecoveryReceiptJson,
  loadBuyerVault,
  signProofOfPurchaseMessage,
  upsertBuyerSwap,
  type StoredBuyerSwap,
} from '../lib/buyerVault';
import {
  INDEXER_URL,
  WALLET_BRIDGE_URL,
  claimRefundLive,
  computeEscrowAddressLive,
  extractPreimageLive,
  fetchEscrowStatusLive,
  fetchEscrowUtxosLive,
  submitDefectReportLive,
  type LiveEscrowStatus,
} from '../lib/liveApi';
import { bytesToHex, wasmCrypto, type WasmSealedEnvelope } from '../lib/wasmCrypto';
import { CoverArt } from './CoverArt';
import { QrCodeSvg } from './QrCodeSvg';

interface ListingModalProps {
  listing: Listing;
  liveMode?: boolean;
  hasDevWallet?: boolean;
  defaultRefundAddress?: string;
  resumeSwap?: StoredBuyerSwap | null;
  onRefreshLive?: () => Promise<void>;
  onVaultChange?: () => void;
  onOpenSellerDash?: () => void;
  onClose: () => void;
}

type CheckoutStage =
  | 'browse'
  | 'negotiating'
  | 'funding'
  | 'waiting_confirm'
  | 'settling'
  | 'unlocked'
  | 'refunded';

interface LiveSwapArtifacts {
  isOnChainChipnet: boolean;
  offerId?: string;
  orderId?: string;
  escrowAddress: string;
  buyerPrivkeyHex?: string;
  buyerPubkeyHex?: string;
  sellerPubkeyHex?: string;
  fundTxId?: string;
  fundVout?: number;
  claimTxId?: string;
  refundTxId?: string;
  ciphertextHex: string;
  hMasterHex: string;
  hTHex: string;
  eHex: string;
  preimageTHex?: string;
  proofBytesKb: number;
  verifyMs: number;
  verified: boolean;
  decryptedBytes?: Uint8Array;
  decryptedText?: string;
}

export const ListingModal: React.FC<ListingModalProps> = ({
  listing,
  liveMode = false,
  hasDevWallet = false,
  defaultRefundAddress = '',
  resumeSwap = null,
  onRefreshLive,
  onVaultChange,
  onOpenSellerDash,
  onClose,
}) => {
  const [stage, setStage] = useState<CheckoutStage>(resumeSwap ? resumeSwap.status : 'browse');
  const [showProofs, setShowProofs] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [playingTrack, setPlayingTrack] = useState<number | null>(null);
  const [trackProgress, setTrackProgress] = useState(0);
  const [liveSwap, setLiveSwap] = useState<LiveSwapArtifacts | null>(null);
  const [wasmError, setWasmError] = useState<string | null>(null);
  const [payingBusy, setPayingBusy] = useState(false);
  const [checkingPayment, setCheckingPayment] = useState(false);
  const [waitingConfirmReason, setWaitingConfirmReason] = useState<string | null>(
    resumeSwap?.lastNote ?? null,
  );
  const [retryingClaim, setRetryingClaim] = useState(false);
  const [escrowStatus, setEscrowStatus] = useState<LiveEscrowStatus | null>(null);
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundAddressInput, setRefundAddressInput] = useState(defaultRefundAddress);

  // Proof-of-Purchase Defect Report form state
  const [showReportForm, setShowReportForm] = useState(false);
  const [reportReason, setReportReason] = useState<
    'corrupted' | 'misrepresented' | 'empty' | 'other'
  >('corrupted');
  const [reportDetails, setReportDetails] = useState('');
  const [reportBusy, setReportBusy] = useState(false);
  const [reportNote, setReportNote] = useState<string | null>(null);

  const claimInFlightRef = useRef(false);

  const { fulfillment } = listing;
  const escrowAddressDisplay = liveSwap?.escrowAddress ?? resumeSwap?.escrowAddress ?? '';
  const mockPreimage =
    liveSwap?.preimageTHex ??
    listing.protocol.masterKeyCommitment.slice(0, 32) + '9a4f7c1e8b2d503a7f1c9e4b2d80a6f3';

  const persistSwap = useCallback(
    (swap: LiveSwapArtifacts, nextStatus: StoredBuyerSwap['status'], lastNote?: string) => {
      if (!swap.isOnChainChipnet || !swap.offerId || !swap.buyerPrivkeyHex || !swap.buyerPubkeyHex) {
        return;
      }
      const existing = loadBuyerVault().swaps.find((s) => s.id === swap.offerId);
      upsertBuyerSwap({
        id: swap.offerId,
        listingId: listing.id,
        listingTitle: listing.title,
        creatorName: listing.creatorName,
        category: listing.category,
        priceSats: Math.round(listing.priceBch * 1e8),
        priceBch: listing.priceBch,
        fulfillmentKind: fulfillment.kind,
        offerId: swap.offerId,
        orderId: swap.orderId,
        daemonEndpoint: listing.protocol.daemonEndpoint,
        escrowAddress: swap.escrowAddress,
        buyerPrivKeyHex: swap.buyerPrivkeyHex,
        buyerPubKeyHex: swap.buyerPubkeyHex,
        sellerPubKeyHex: swap.sellerPubkeyHex ?? '',
        hashLockHex: swap.hTHex,
        wrappedKeyHex: swap.eHex,
        hMasterHex: swap.hMasterHex,
        refundTimeoutBlocks: fulfillment.refundTimeoutBlocks,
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

  // Hydrate resumed swap from browser vault (including downloading ciphertext if needed)
  useEffect(() => {
    if (!resumeSwap) return;
    let cancelled = false;
    (async () => {
      try {
        let ctHex = '';
        if (resumeSwap.ciphertextUrl) {
          const ctResp = await fetch(resumeSwap.ciphertextUrl);
          if (ctResp.ok) {
            ctHex = bytesToHex(new Uint8Array(await ctResp.arrayBuffer()));
          }
        }
        if (cancelled) return;
        setLiveSwap({
          isOnChainChipnet: true,
          offerId: resumeSwap.offerId,
          orderId: resumeSwap.orderId,
          escrowAddress: resumeSwap.escrowAddress,
          buyerPrivkeyHex: resumeSwap.buyerPrivKeyHex,
          buyerPubkeyHex: resumeSwap.buyerPubKeyHex,
          sellerPubkeyHex: resumeSwap.sellerPubKeyHex,
          fundTxId: resumeSwap.fundTxId,
          fundVout: resumeSwap.fundVout,
          claimTxId: resumeSwap.claimTxId,
          refundTxId: resumeSwap.refundTxId,
          ciphertextHex: ctHex,
          hMasterHex: resumeSwap.hMasterHex,
          hTHex: resumeSwap.hashLockHex,
          eHex: resumeSwap.wrappedKeyHex,
          preimageTHex: resumeSwap.preimageTHex,
          proofBytesKb: 82,
          verifyMs: 0,
          verified: true,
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (playingTrack === null) return;
    const timer = window.setInterval(() => {
      setTrackProgress((prev) => (prev >= 100 ? 0 : prev + 2));
    }, 180);
    return () => window.clearInterval(timer);
  }, [playingTrack]);

  // Run REAL in-browser WebAssembly PQ crypto (ML-KEM-768 + AES-256-GCM + 128-bit KKW pi_wrap)!
  useEffect(() => {
    if (stage !== 'negotiating') return;
    let cancelled = false;
    setWasmError(null);

    (async () => {
      try {
        if (liveMode) {
          let signedOffer: {
            body: {
              offerId: string;
              hashLockHex: string;
              wrappedKeyHex: string;
              piWrapHex: string;
              sellerBchPubkeyHex: string;
              priceSats: number;
              refundTimeoutBlocks: number;
            };
          };

          if (fulfillment.usesServer && listing.protocol.daemonEndpoint) {
            const kem = await wasmCrypto.generateKem();
            const res = await fetch(`${listing.protocol.daemonEndpoint}/purchase`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                listingId: listing.id,
                buyerKemEncapsKeyHex: kem.encaps_key_hex,
              }),
            });
            const data = (await res.json()) as {
              sealed?: boolean;
              envelope?: WasmSealedEnvelope;
              error?: string;
            };
            if (!res.ok || !data.envelope) {
              throw new Error(data.error ?? `Daemon /purchase failed (${res.status})`);
            }
            const openedBytes = await wasmCrypto.openEnvelope(kem.decaps_key_hex, data.envelope);
            signedOffer = JSON.parse(new TextDecoder().decode(openedBytes));
          } else {
            const res = await fetch(`${INDEXER_URL}/api/listings/${listing.id}/offers/reserve`, {
              method: 'POST',
            });
            const data = (await res.json()) as { offer?: typeof signedOffer; error?: string };
            if (!res.ok || !data.offer) {
              throw new Error(data.error ?? `No manual offers left (${res.status})`);
            }
            signedOffer = data.offer;
          }

          // Verify real 128-bit PQ KKW pi_wrap proof locally in browser WASM!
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

          // Derive self-custodial per-swap buyer keypair directly in the browser!
          const vault = loadBuyerVault();
          const buyerKp = await deriveBuyerSwapKeypair(vault.seedHex, signedOffer.body.offerId);

          // Compute exact deterministic P2SH32 HashLockEscrow address using browser buyer pubkey
          const addrJson = await computeEscrowAddressLive({
            buyerPubkeyHex: buyerKp.publicKeyHex,
            sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
            hashLockHex: signedOffer.body.hashLockHex,
            refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
          });

          // Download real encrypted ciphertext C from mirror
          const ctResp = await fetch(listing.protocol.ipfsCid);
          if (!ctResp.ok) {
            throw new Error(`Could not download encrypted archive from mirror (${ctResp.status})`);
          }
          const ctBytes = new Uint8Array(await ctResp.arrayBuffer());

          if (!cancelled) {
            const swapObj: LiveSwapArtifacts = {
              isOnChainChipnet: true,
              offerId: signedOffer.body.offerId,
              escrowAddress: addrJson.escrowAddress,
              buyerPrivkeyHex: buyerKp.privateKeyHex,
              buyerPubkeyHex: buyerKp.publicKeyHex,
              sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
              ciphertextHex: bytesToHex(ctBytes),
              hMasterHex: listing.protocol.masterKeyCommitment,
              hTHex: signedOffer.body.hashLockHex,
              eHex: signedOffer.body.wrappedKeyHex,
              proofBytesKb: Math.round(signedOffer.body.piWrapHex.length / 2048),
              verifyMs,
              verified,
            };
            setLiveSwap(swapObj);
            persistSwap(swapObj, 'funding');
            setStage('funding');
          }
          return;
        }

        // Standalone browser-WASM preview mode (when backend isn't running)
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
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [stage, listing, liveMode, fulfillment.usesServer, persistSwap]);

  // Attempt automated seller daemon claim (handles HTTP 202 unconfirmed-parent / 1-conf waiting cleanly!)
  const requestAutomatedClaim = useCallback(
    async (swap: LiveSwapArtifacts, fundTxId: string, fundVout = 0) => {
      if (!swap.isOnChainChipnet || !listing.protocol.daemonEndpoint) return;
      if (claimInFlightRef.current) return;
      claimInFlightRef.current = true;
      setRetryingClaim(true);
      try {
        const claimRes = await fetch(`${listing.protocol.daemonEndpoint}/escrow`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            offerId: swap.offerId,
            buyerPubkeyHex: swap.buyerPubkeyHex,
            escrowTxId: fundTxId,
          }),
        });
        const claimJson = (await claimRes.json()) as {
          status?: string;
          claimTxId?: string;
          claimTxHex?: string;
          message?: string;
          reason?: string;
          retryable?: boolean;
          error?: string;
        };

        if (claimRes.status === 202 || claimJson.status === 'waiting_confirmation') {
          const note =
            claimJson.message ??
            claimJson.reason ??
            'Waiting for 1 BCH block confirmation before seller claims escrow…';
          const updatedSwap: LiveSwapArtifacts = { ...swap, fundTxId, fundVout };
          setLiveSwap(updatedSwap);
          setWaitingConfirmReason(note);
          setWasmError(null);
          setStage('waiting_confirm');
          persistSwap(updatedSwap, 'waiting_confirm', note);
          return;
        }

        if (!claimRes.ok || claimJson.status !== 'claimed' || !claimJson.claimTxHex) {
          throw new Error(claimJson.error ?? `Daemon claim returned ${claimRes.status}`);
        }

        const preimageTHex = await extractPreimageLive({
          claimTxHex: claimJson.claimTxHex,
          hashLockHex: swap.hTHex,
        });
        const unlockedSwap: LiveSwapArtifacts = {
          ...swap,
          fundTxId,
          fundVout,
          claimTxId: claimJson.claimTxId,
          preimageTHex,
        };
        setLiveSwap(unlockedSwap);
        setWaitingConfirmReason(null);
        setWasmError(null);
        setStage('unlocked');
        persistSwap(unlockedSwap, 'unlocked');
        if (onRefreshLive) void onRefreshLive();
      } catch (err) {
        setWasmError(err instanceof Error ? err.message : String(err));
      } finally {
        claimInFlightRef.current = false;
        setRetryingClaim(false);
      }
    },
    [listing.protocol.daemonEndpoint, onRefreshLive, persistSwap],
  );

  const completeAfterFunding = useCallback(
    async (fundTxId: string, fundVout = 0) => {
      if (!liveSwap?.isOnChainChipnet) return;
      const amountSats = Math.round(listing.priceBch * 1e8);
      const fundedSwap: LiveSwapArtifacts = { ...liveSwap, fundTxId, fundVout };
      setLiveSwap(fundedSwap);
      setStage('settling');
      persistSwap(fundedSwap, 'settling');

      if (fulfillment.usesServer && listing.protocol.daemonEndpoint) {
        await new Promise((r) => setTimeout(r, 900));
        await requestAutomatedClaim(fundedSwap, fundTxId, fundVout);
      } else {
        const orderRes = await fetch(`${INDEXER_URL}/api/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            listingId: listing.id,
            offerId: liveSwap.offerId,
            escrowAddress: liveSwap.escrowAddress,
            escrowTxId: fundTxId,
            escrowVout: fundVout,
            buyerPubkeyHex: liveSwap.buyerPubkeyHex,
            hashLockHex: liveSwap.hTHex,
            amountSats,
            refundTimeoutBlocks: fulfillment.refundTimeoutBlocks,
          }),
        });
        const orderJson = (await orderRes.json()) as { order: { orderId: string } };
        const manualSwap: LiveSwapArtifacts = {
          ...fundedSwap,
          orderId: orderJson.order.orderId,
        };
        setLiveSwap(manualSwap);
        persistSwap(manualSwap, 'settling');
        if (onRefreshLive) void onRefreshLive();
      }
    },
    [
      fulfillment.refundTimeoutBlocks,
      fulfillment.usesServer,
      listing.id,
      listing.priceBch,
      listing.protocol.daemonEndpoint,
      liveSwap,
      onRefreshLive,
      persistSwap,
      requestAutomatedClaim,
    ],
  );

  // Auto-retry daemon claim every 10s when waiting for 1 block confirmation (e.g. unconfirmed parent input!)
  useEffect(() => {
    if (
      stage !== 'waiting_confirm' ||
      !liveSwap?.isOnChainChipnet ||
      !liveSwap.fundTxId ||
      !fulfillment.usesServer
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void requestAutomatedClaim(liveSwap, liveSwap.fundTxId!, liveSwap.fundVout ?? 0);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [stage, liveSwap, fulfillment.usesServer, requestAutomatedClaim]);

  // Poll escrow confirmation depth & refund eligibility during waiting_confirm / settling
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
        refundTimeoutBlocks: fulfillment.refundTimeoutBlocks,
      });
      if (!cancelled && st) setEscrowStatus(st);
    };
    void pollStatus();
    const timer = window.setInterval(() => void pollStatus(), 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [stage, liveSwap?.isOnChainChipnet, liveSwap?.escrowAddress, liveSwap?.fundTxId, fulfillment.refundTimeoutBlocks]);

  // Poll indexer for manual order claim when in live manual waiting stage
  useEffect(() => {
    if (stage !== 'settling' || !liveSwap?.isOnChainChipnet || !liveSwap.orderId) return;
    let cancelled = false;
    const interval = window.setInterval(async () => {
      try {
        const res = await fetch(`${INDEXER_URL}/api/orders?listingId=${listing.id}`);
        if (!res.ok) return;
        const json = (await res.json()) as {
          orders: Array<{ orderId: string; status: string; claimTxId?: string; claimTxHex?: string }>;
        };
        const found = json.orders.find((o) => o.orderId === liveSwap.orderId);
        if (found?.status === 'claimed' && found.claimTxHex && !cancelled) {
          const preimageTHex = await extractPreimageLive({
            claimTxHex: found.claimTxHex,
            hashLockHex: liveSwap.hTHex,
          });
          const nextSwap: LiveSwapArtifacts = {
            ...liveSwap,
            claimTxId: found.claimTxId,
            preimageTHex,
          };
          setLiveSwap(nextSwap);
          setStage('unlocked');
          persistSwap(nextSwap, 'unlocked');
          if (onRefreshLive) void onRefreshLive();
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [stage, liveSwap, listing.id, onRefreshLive, persistSwap]);

  // Unwrap K_master & decrypt archive via WASM as soon as we enter `unlocked`
  useEffect(() => {
    if (
      stage !== 'unlocked' ||
      !liveSwap ||
      !liveSwap.preimageTHex ||
      !liveSwap.ciphertextHex ||
      liveSwap.decryptedBytes
    ) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const kMasterHex = await wasmCrypto.unwrapKey(
          liveSwap.eHex,
          liveSwap.preimageTHex!,
          liveSwap.hMasterHex,
        );
        const dec = await wasmCrypto.decryptArchive(liveSwap.ciphertextHex, kMasterHex);
        if (!cancelled) {
          let previewText: string | undefined;
          try {
            previewText = new TextDecoder('utf-8', { fatal: false }).decode(dec.plaintext);
          } catch {
            previewText = undefined;
          }
          setLiveSwap((prev) =>
            prev
              ? {
                  ...prev,
                  decryptedBytes: dec.plaintext,
                  decryptedText: previewText,
                }
              : prev,
          );
        }
      } catch (err) {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [stage, liveSwap]);

  // Auto-advance settling ONLY in standalone preview mode for automated servers
  useEffect(() => {
    if (stage !== 'settling' || liveSwap?.isOnChainChipnet || !fulfillment.usesServer) return;
    const delay = fulfillment.kind === 'instant' ? 1600 : 2200;
    const timer = window.setTimeout(() => setStage('unlocked'), delay);
    return () => window.clearTimeout(timer);
  }, [stage, fulfillment.kind, fulfillment.usesServer, liveSwap?.isOnChainChipnet]);

  const checkExternalEscrowFunding = useCallback(async () => {
    if (!liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    setCheckingPayment(true);
    try {
      const amountSats = Math.round(listing.priceBch * 1e8);
      const utxos = await fetchEscrowUtxosLive(liveSwap.escrowAddress);
      const funded = utxos.find((u) => u.satoshis >= amountSats);
      if (funded) {
        setWasmError(null);
        await completeAfterFunding(funded.txid, funded.vout);
      }
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingPayment(false);
    }
  }, [completeAfterFunding, listing.priceBch, liveSwap]);

  // Automatically watch BCH network every 2.5s for external wallet payments sent to the escrow address!
  useEffect(() => {
    if (stage !== 'funding' || !liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    let active = true;
    const check = async () => {
      if (!active || payingBusy) return;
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

  const handleClaimRefund = async () => {
    if (!liveSwap?.isOnChainChipnet || !liveSwap.sellerPubkeyHex) return;
    setRefundBusy(true);
    setWasmError(null);
    try {
      const res = await claimRefundLive({
        buyerPrivateKeyHex: liveSwap.buyerPrivkeyHex,
        sellerPubkeyHex: liveSwap.sellerPubkeyHex,
        hashLockHex: liveSwap.hTHex,
        refundTimeoutBlocks: fulfillment.refundTimeoutBlocks,
        refundAddress: refundAddressInput.trim() || undefined,
        fundTxId: liveSwap.fundTxId,
        orderId: liveSwap.orderId,
      });
      const refundedSwap: LiveSwapArtifacts = {
        ...liveSwap,
        refundTxId: res.refundTxId,
      };
      setLiveSwap(refundedSwap);
      setStage('refunded');
      persistSwap(refundedSwap, 'refunded', `Refunded to ${res.refundAddress}`);
      if (onRefreshLive) void onRefreshLive();
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefundBusy(false);
    }
  };

  const handleDownloadRecoveryReceipt = () => {
    if (!liveSwap?.isOnChainChipnet || !liveSwap.offerId || !liveSwap.buyerPrivkeyHex) return;
    const saved = loadBuyerVault().swaps.find((s) => s.id === liveSwap.offerId);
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
    if (!liveSwap?.isOnChainChipnet || !liveSwap.fundTxId || !liveSwap.buyerPrivkeyHex || !liveSwap.buyerPubkeyHex) {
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

  const copyText = (key: string, value: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1600);
  };

  const handleDownloadDecrypted = () => {
    const fileBlob = liveSwap?.decryptedBytes
      ? new Blob([new Uint8Array(liveSwap.decryptedBytes)], { type: 'application/octet-stream' })
      : new Blob(
          [
            liveSwap?.decryptedText ??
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
    const suggestedName =
      listing.formatSummary.includes('.') && !listing.formatSummary.includes(' ')
        ? listing.formatSummary
        : `${listing.id}-decrypted.txt`;
    a.download = suggestedName;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 backdrop-blur-[2px] p-0 sm:p-6"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-3xl max-h-[94vh] sm:max-h-[90vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[var(--hw-surface)] border border-[var(--hw-border)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 px-4 sm:px-6 py-3.5 sm:py-4 bg-[var(--hw-surface)]/95 backdrop-blur border-b border-[var(--hw-border)]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--hw-ink-muted)] min-w-0">
            <span className="font-medium text-[var(--hw-ink)]">{listing.category}</span>
            <span>·</span>
            <span className="font-mono-code">{listing.fileSize}</span>
            <span>·</span>
            {fulfillment.kind === 'instant' && (
              <span className="inline-flex items-center gap-1 text-[var(--hw-verified)] font-semibold">
                <Zap className="h-3.5 w-3.5" />
                {fulfillment.badgeLabel} (~5s)
              </span>
            )}
            {fulfillment.kind === 'next-block' && (
              <span className="inline-flex items-center gap-1 text-[var(--hw-accent)] font-semibold">
                <Clock className="h-3.5 w-3.5" />
                Automated ({fulfillment.badgeLabel})
              </span>
            )}
            {fulfillment.kind === 'manual' && (
              <span className="inline-flex items-center gap-1 text-[var(--hw-warning)] font-semibold">
                <Hourglass className="h-3.5 w-3.5" />
                Manual · {fulfillment.badgeLabel}
              </span>
            )}
            {(listing.defectReportCount ?? 0) > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)] font-mono-code text-[10px] font-semibold"
                title="Verified Proof-of-Purchase defect reports filed by buyers"
              >
                <AlertTriangle className="h-3 w-3" />
                {listing.defectReportCount} PoP report{listing.defectReportCount === 1 ? '' : 's'}
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer shrink-0"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-4 sm:p-7 space-y-6">
          {/* Header Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-5 sm:gap-6 items-start">
            <div className="sm:col-span-5 overflow-hidden rounded-xl border border-[var(--hw-border)] aspect-[4/3]">
              <CoverArt variant={listing.coverVariant} />
            </div>

            <div className="sm:col-span-7 flex flex-col justify-between space-y-4">
              <div>
                <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">
                  {listing.title}
                </h2>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                  {listing.subtitle}
                </p>

                {/* Creator Identity Row */}
                <div className="mt-3.5 flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold text-[var(--hw-ink)]">{listing.creatorName}</span>
                  {listing.verifiedDomain ? (
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)] font-medium"
                      title="Verified via /.well-known/hashwick.json signed by ML-DSA-65"
                    >
                      <Globe className="h-3 w-3" />
                      {listing.verifiedDomain}
                    </span>
                  ) : (
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 bg-[var(--hw-surface-subtle)] text-[var(--hw-ink-muted)]"
                      title="No external domain linked — native post-quantum key only"
                    >
                      PQ Key Only
                    </span>
                  )}
                  <span className="font-mono-code text-[11px] text-[var(--hw-ink-faint)]">
                    {listing.creatorId.slice(0, 14)}…{listing.creatorId.slice(-6)}
                  </span>
                </div>
              </div>

              {/* Price + Primary CTA */}
              <div className="pt-3 border-t border-[var(--hw-border)] flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center rounded-full px-3 py-1 font-mono-code text-sm font-bold leading-none bg-[var(--hw-lime)] text-[var(--hw-lime-fg)]">
                      {listing.priceBch} BCH
                    </span>
                    <span className="text-sm text-[var(--hw-ink-muted)]">
                      ≈ ${listing.priceUsd.toFixed(2)}
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--hw-ink-faint)] mt-1.5">
                    100% goes to creator · 0% platform cut · {listing.formatSummary}
                  </p>
                </div>

                {stage === 'browse' && (
                  <button
                    onClick={() => setStage('negotiating')}
                    className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
                  >
                    <Lock className="h-4 w-4" />
                    Buy with BCH
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Plain-English Delivery & Auto-Refund Explainer Banner */}
          <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/70 p-4 flex items-start gap-3.5">
            <div
              className={`mt-0.5 h-8 w-8 rounded-lg flex items-center justify-center shrink-0 ${
                fulfillment.kind === 'instant'
                  ? 'bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                  : fulfillment.kind === 'next-block'
                    ? 'bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                    : 'bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
              }`}
            >
              {fulfillment.usesServer ? (
                <Server className="h-4 w-4" />
              ) : (
                <UserCheck className="h-4 w-4" />
              )}
            </div>
            <div className="space-y-1 text-xs min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-semibold text-[var(--hw-ink)]">{fulfillment.headline}</span>
                <span className="text-[var(--hw-ink-faint)] hidden sm:inline">·</span>
                <span className="inline-flex items-center gap-1 font-mono-code text-[11px] text-[var(--hw-verified)]">
                  <RotateCcw className="h-3 w-3" />
                  Auto-refund if unfilled after {fulfillment.refundAfterLabel}
                </span>
              </div>
              <p className="text-[var(--hw-ink-muted)] leading-relaxed">
                {fulfillment.explanation}
              </p>
            </div>
          </div>

          {/* Interactive Atomic Checkout Box */}
          {stage !== 'browse' && (
            <div className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] p-4 sm:p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                  <ShieldCheck className="h-4 w-4 text-[var(--hw-accent)] shrink-0" />
                  <span>
                    {liveSwap?.isOnChainChipnet
                      ? 'Live BCH Atomic Escrow'
                      : 'Atomic Escrow Checkout (Browser WASM Preview)'}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  {liveSwap?.isOnChainChipnet && liveSwap.buyerPrivkeyHex && (
                    <button
                      onClick={handleDownloadRecoveryReceipt}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                      title="Save a JSON backup containing your ephemeral buyer refund key and swap parameters"
                    >
                      <FileKey2 className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                      Save Recovery Key
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setStage('browse');
                      setWasmError(null);
                      setWaitingConfirmReason(null);
                    }}
                    className="text-xs text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                  >
                    Reset
                  </button>
                </div>
              </div>

              {/* Step progress bar */}
              <div className="grid grid-cols-3 gap-1.5 sm:gap-2 text-[10px] sm:text-[11px] font-mono-code">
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
                    'funding',
                    'waiting_confirm',
                    'settling',
                    'unlocked',
                    'refunded',
                  ];
                  const currentIdx = order.indexOf(stage);
                  const isDone =
                    (idx === 0 && currentIdx > 0) ||
                    (idx === 1 && currentIdx > 3) ||
                    (idx === 2 && stage === 'unlocked');
                  const isRefund = idx === 2 && stage === 'refunded';
                  const isActive =
                    (idx === 0 && stage === 'negotiating') ||
                    (idx === 1 &&
                      (stage === 'funding' ||
                        stage === 'waiting_confirm' ||
                        stage === 'settling'));
                  return (
                    <div
                      key={step.id}
                      className={`rounded-lg px-2 sm:px-2.5 py-1.5 border truncate ${
                        isRefund
                          ? 'border-[var(--hw-warning)]/50 bg-[var(--hw-warning-soft)] text-[var(--hw-warning)]'
                          : isDone
                            ? 'border-[var(--hw-verified)]/40 bg-[var(--hw-verified-soft)] text-[var(--hw-verified)]'
                            : isActive
                              ? 'border-[var(--hw-accent)]/50 bg-[var(--hw-accent-soft)] text-[var(--hw-accent)]'
                              : 'border-[var(--hw-border)] bg-[var(--hw-surface)] text-[var(--hw-ink-faint)]'
                      }`}
                    >
                      {isDone ? '✓ ' : ''}
                      {step.label}
                    </div>
                  );
                })}
              </div>

              {stage === 'negotiating' && (
                <div className="py-3 text-sm text-[var(--hw-ink-muted)] space-y-2">
                  {wasmError ? (
                    <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 p-3 text-xs text-[var(--hw-warning)] space-y-2">
                      <div className="font-semibold">Checkout negotiation failed:</div>
                      <div>{wasmError}</div>
                      <button
                        onClick={() => setStage('browse')}
                        className="rounded-md px-3 py-1 bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink)] font-semibold cursor-pointer"
                      >
                        Try Again
                      </button>
                    </div>
                  ) : (
                    <>
                      <p className="font-medium text-[var(--hw-ink)] flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin text-[var(--hw-accent)] shrink-0" />
                        {fulfillment.usesServer
                          ? 'Connecting to seller server & verifying post-quantum proof…'
                          : 'Loading seller’s pre-signed key offer & verifying post-quantum proof…'}
                      </p>
                      <ul className="font-mono-code text-xs space-y-1 text-[var(--hw-ink-muted)] pl-6">
                        <li>• Deriving browser-only ephemeral buyer refund key</li>
                        <li>• Verifying 128-bit PQ KKW proof (pi_wrap) locally in WASM…</li>
                        <li>• Downloading encrypted archive H(C) ({listing.fileSize})</li>
                      </ul>
                    </>
                  )}
                </div>
              )}

              {stage === 'funding' && (
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-5 items-center pt-1">
                  <div className="sm:col-span-4 flex flex-col items-center gap-2">
                    <QrCodeSvg
                      value={
                        liveSwap?.isOnChainChipnet
                          ? `${escrowAddressDisplay}?amount=${listing.priceBch}`
                          : escrowAddressDisplay
                      }
                      size={160}
                    />
                    {liveSwap?.isOnChainChipnet && (
                      <span className="inline-flex items-center gap-1.5 font-mono-code text-[10px] text-[var(--hw-verified)]">
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--hw-verified)] animate-pulse" />
                        Auto-watching BCH mempool
                      </span>
                    )}
                  </div>
                  <div className="sm:col-span-8 space-y-3">
                    <div className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--hw-verified)]">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {liveSwap
                          ? `Real PQ pi_wrap (${liveSwap.proofBytesKb} KB) verified in browser WASM (${liveSwap.verifyMs} ms)`
                          : 'PQ proof verified — claiming this escrow releases your decryption key'}
                      </span>
                    </div>
                    {wasmError && (
                      <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3 py-2 text-[11px] text-[var(--hw-warning)]">
                        {wasmError}
                      </div>
                    )}
                    <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                      Send <strong className="text-[var(--hw-ink)]">{listing.priceBch} BCH</strong>{' '}
                      from any BCH wallet to this temporary P2SH32 escrow. Your refund key is saved
                      locally in your browser vault—if {listing.creatorName} does not claim within{' '}
                      <strong className="text-[var(--hw-ink)]">
                        {fulfillment.refundAfterLabel}
                      </strong>
                      , you can reclaim 100% unilaterally.
                    </p>
                    <div className="flex items-center gap-2 rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] px-3 py-2">
                      <code className="font-mono-code text-[11px] text-[var(--hw-ink)] truncate flex-1">
                        {escrowAddressDisplay}
                      </code>
                      <button
                        onClick={() => copyText('escrow', escrowAddressDisplay)}
                        className="text-xs text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] inline-flex items-center gap-1 cursor-pointer shrink-0"
                        title="Copy escrow address"
                      >
                        {copiedKey === 'escrow' ? (
                          <Check className="h-3.5 w-3.5 text-[var(--hw-verified)]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      {liveSwap?.isOnChainChipnet ? (
                        <>
                          <button
                            onClick={() => void checkExternalEscrowFunding()}
                            disabled={checkingPayment || payingBusy}
                            className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 disabled:opacity-60 transition-opacity cursor-pointer"
                          >
                            {checkingPayment ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                            {checkingPayment ? 'Checking Network…' : 'Check Payment Now'}
                          </button>
                          {hasDevWallet && (
                            <button
                              onClick={() => void handleFundOnChainOrSimulate()}
                              disabled={payingBusy}
                              className="inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
                            >
                              {payingBusy
                                ? 'Sending from Dev Wallet…'
                                : `Or Pay from Dev Wallet (${listing.priceBch} BCH)`}
                            </button>
                          )}
                        </>
                      ) : (
                        <button
                          onClick={() => void handleFundOnChainOrSimulate()}
                          disabled={payingBusy}
                          className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 transition-colors cursor-pointer"
                        >
                          Simulate BCH Payment
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {stage === 'waiting_confirm' && (
                <div className="py-2 space-y-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-accent)]">
                    <Clock className="h-4 w-4 shrink-0" />
                    Escrow funded — waiting for 1 BCH confirmation (auto-retrying every 10s)
                  </div>
                  <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                    {waitingConfirmReason ??
                      'Your wallet spent an unconfirmed input or this listing requires 1 confirmation. Your funds are safely locked in the P2SH32 escrow—as soon as the next block mines (~10 min), Hashwick will automatically claim the key and unlock your download.'}
                  </p>
                  {liveSwap?.fundTxId && (
                    <div className="rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] px-3 py-2 font-mono-code text-[11px] text-[var(--hw-ink-muted)] space-y-1">
                      <div className="truncate">
                        <span className="text-[var(--hw-ink-faint)]">Funding tx: </span>
                        <span className="text-[var(--hw-ink)]">{liveSwap.fundTxId}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[var(--hw-ink-faint)]">Confirmations:</span>
                        <span className="text-[var(--hw-verified)]">
                          {escrowStatus?.confirmations ?? 0} / 1 needed
                        </span>
                      </div>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      onClick={() =>
                        liveSwap?.fundTxId &&
                        void requestAutomatedClaim(liveSwap, liveSwap.fundTxId, liveSwap.fundVout ?? 0)
                      }
                      disabled={retryingClaim}
                      className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                    >
                      {retryingClaim ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      {retryingClaim ? 'Checking Seller…' : 'Retry Claim Now'}
                    </button>
                    <button
                      onClick={handleDownloadRecoveryReceipt}
                      className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] cursor-pointer"
                    >
                      <FileKey2 className="h-3.5 w-3.5 text-[var(--hw-accent)]" />
                      Save Recovery Receipt
                    </button>
                  </div>
                  <p className="text-[11px] text-[var(--hw-ink-faint)]">
                    You can safely close this modal—this swap is saved under{' '}
                    <strong className="text-[var(--hw-ink-muted)]">My Purchases</strong> in the top
                    bar.
                  </p>
                </div>
              )}

              {stage === 'settling' && (
                <div className="py-2 space-y-3">
                  {fulfillment.usesServer ? (
                    <>
                      <p className="text-sm font-medium text-[var(--hw-ink)] flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin text-[var(--hw-verified)] shrink-0" />
                        {fulfillment.kind === 'instant'
                          ? 'Escrow funded — seller server running 3.5s DSProof check & releasing key…'
                          : 'Escrow funded — waiting for 1 Bitcoin Cash block (~10 min) before seller server claims…'}
                      </p>
                      <p className="font-mono-code text-xs text-[var(--hw-ink-muted)] pl-6">
                        Watching BCH network for claim transaction revealing preimage t…
                      </p>
                      {wasmError && (
                        <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 p-3 text-xs text-[var(--hw-warning)] space-y-2">
                          <div>{wasmError}</div>
                          {liveSwap?.fundTxId && (
                            <button
                              onClick={() =>
                                void requestAutomatedClaim(
                                  liveSwap,
                                  liveSwap.fundTxId!,
                                  liveSwap.fundVout ?? 0,
                                )
                              }
                              className="rounded-md px-3 py-1 bg-[var(--hw-surface)] border border-[var(--hw-border)] text-[var(--hw-ink)] font-semibold cursor-pointer"
                            >
                              Retry Seller Claim
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                        <Hourglass className="h-4 w-4 shrink-0" />
                        Payment safely locked in escrow — waiting for {listing.creatorName}
                      </div>
                      <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                        {listing.creatorName} fills orders manually when they open Hashwick (usually{' '}
                        <strong className="text-[var(--hw-ink)]">{fulfillment.typicalWait}</strong>
                        ). This swap is saved in{' '}
                        <strong className="text-[var(--hw-ink)]">My Purchases</strong>—your file
                        unlocks automatically the moment they claim, or you can claim a unilateral
                        refund after{' '}
                        <strong className="text-[var(--hw-ink)]">
                          {fulfillment.refundAfterLabel}
                        </strong>
                        .
                      </p>

                      {liveSwap?.isOnChainChipnet && escrowStatus && (
                        <div className="rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] px-3 py-2 font-mono-code text-[11px] flex flex-wrap items-center justify-between gap-2 text-[var(--hw-ink-muted)]">
                          <span>
                            CSV Refund Timelock: {escrowStatus.confirmations} /{' '}
                            {fulfillment.refundTimeoutBlocks} blocks
                          </span>
                          <span
                            className={
                              escrowStatus.canRefund
                                ? 'text-[var(--hw-verified)] font-semibold'
                                : 'text-[var(--hw-ink-faint)]'
                            }
                          >
                            {escrowStatus.canRefund
                              ? 'Refund Unlocked'
                              : `${escrowStatus.blocksRemaining} blocks left`}
                          </span>
                        </div>
                      )}

                      {wasmError && (
                        <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3 py-2 text-xs text-[var(--hw-warning)]">
                          {wasmError}
                        </div>
                      )}

                      <div className="flex flex-wrap gap-2.5 pt-1">
                        {liveSwap?.isOnChainChipnet ? (
                          <>
                            {hasDevWallet && (
                              <button
                                onClick={() => onOpenSellerDash?.()}
                                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                Open Seller Dashboard to Claim
                              </button>
                            )}
                            {hasDevWallet && (
                              <button
                                onClick={() => void handleClaimRefund()}
                                disabled={refundBusy || (escrowStatus ? !escrowStatus.canRefund : false)}
                                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] disabled:opacity-50 cursor-pointer"
                                title={
                                  escrowStatus && !escrowStatus.canRefund
                                    ? `Refund unlocks in ${escrowStatus.blocksRemaining} blocks`
                                    : 'Broadcast unilateral BIP68 CSV refund transaction'
                                }
                              >
                                <RotateCcw className="h-3.5 w-3.5 text-[var(--hw-warning)]" />
                                {refundBusy
                                  ? 'Broadcasting Refund…'
                                  : escrowStatus?.canRefund
                                    ? 'Claim Unilateral Refund'
                                    : `Refund (${escrowStatus?.blocksRemaining ?? fulfillment.refundTimeoutBlocks} blks left)`}
                              </button>
                            )}
                          </>
                        ) : (
                          <>
                            <button
                              onClick={() => setStage('unlocked')}
                              className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Simulate Seller Filling Order
                            </button>
                            <button
                              onClick={() => setStage('refunded')}
                              className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-warning)] cursor-pointer"
                            >
                              <RotateCcw className="h-3.5 w-3.5 text-[var(--hw-warning)]" />
                              Simulate {fulfillment.refundAfterLabel} Timeout Refund
                            </button>
                          </>
                        )}
                      </div>

                      {liveSwap?.isOnChainChipnet && escrowStatus?.canRefund && hasDevWallet && (
                        <div className="pt-1">
                          <label className="block text-[11px] text-[var(--hw-ink-muted)] mb-1">
                            Refund destination address (optional — defaults to local wallet)
                          </label>
                          <input
                            type="text"
                            value={refundAddressInput}
                            onChange={(e) => setRefundAddressInput(e.target.value)}
                            placeholder="bchtest:q... or bitcoincash:q..."
                            className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-surface)] px-3 py-1.5 font-mono-code text-xs text-[var(--hw-ink)]"
                          />
                        </div>
                      )}

                      {liveSwap?.fundTxId && (
                        <div className="font-mono-code text-[10px] text-[var(--hw-ink-faint)] break-all">
                          Funding Tx: {liveSwap.fundTxId}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {stage === 'refunded' && (
                <div className="space-y-3 pt-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                    <RotateCcw className="h-4 w-4 shrink-0" />
                    Escrow refunded — 100% of your BCH returned unilaterally
                  </div>
                  <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                    Because {listing.creatorName} did not claim the escrow before the{' '}
                    <code className="font-mono-code">
                      {fulfillment.refundTimeoutBlocks}-block
                    </code>{' '}
                    timelock elapsed, your client broadcast the unilateral BIP68 CSV refund
                    transaction returning{' '}
                    <strong className="text-[var(--hw-ink)]">{listing.priceBch} BCH</strong>.
                  </p>
                  {liveSwap?.refundTxId && (
                    <div className="rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] px-3 py-2 font-mono-code text-[11px] text-[var(--hw-warning)] break-all">
                      Refund tx: {liveSwap.refundTxId}
                    </div>
                  )}
                </div>
              )}

              {stage === 'unlocked' && (
                <div className="space-y-3 pt-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
                    <KeyRound className="h-4 w-4 shrink-0" />
                    Order fulfilled — archive decrypted &amp; verified locally
                  </div>
                  <div className="rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] p-3 font-mono-code text-[11px] text-[var(--hw-ink-muted)] space-y-1">
                    {liveSwap?.claimTxId && (
                      <div className="truncate">
                        <span className="text-[var(--hw-ink-faint)]">Claim tx:   </span>
                        <span className="text-[var(--hw-verified)]">{liveSwap.claimTxId}</span>
                      </div>
                    )}
                    <div className="truncate">
                      <span className="text-[var(--hw-ink-faint)]">preimage t: </span>
                      {mockPreimage}
                    </div>
                    <div className="truncate">
                      <span className="text-[var(--hw-ink-faint)]">K_master:   </span>
                      SHA256(&quot;wrap&quot; || t) XOR e → verified against h_master ✓
                    </div>
                  </div>
                  {wasmError && (
                    <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-3 py-2 text-xs text-[var(--hw-warning)]">
                      {wasmError}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      onClick={handleDownloadDecrypted}
                      className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 transition-opacity cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download Decrypted File ({listing.fileSize})
                    </button>
                    <button
                      onClick={() => setShowReportForm(!showReportForm)}
                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-[var(--hw-ink-muted)] border border-[var(--hw-border)] hover:text-[var(--hw-ink)] bg-[var(--hw-surface)] cursor-pointer"
                    >
                      <Flag className="h-3.5 w-3.5" />
                      Report Defect (PoP Verified)
                    </button>
                  </div>

                  {/* Real Proof-of-Purchase Defect Report Form */}
                  {showReportForm && (
                    <form
                      onSubmit={(e) => void handleSubmitDefectReport(e)}
                      className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-4 space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--hw-ink)]">
                          Submit Proof-of-Purchase Defect Report
                        </span>
                        <span className="font-mono-code text-[10px] text-[var(--hw-ink-faint)]">
                          1 report per funded escrow
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] text-[var(--hw-ink-muted)] mb-1">
                            Defect type
                          </label>
                          <select
                            value={reportReason}
                            onChange={(e) =>
                              setReportReason(
                                e.target.value as 'corrupted' | 'misrepresented' | 'empty' | 'other',
                              )
                            }
                            className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-2.5 py-1.5 text-xs text-[var(--hw-ink)]"
                          >
                            <option value="corrupted">Corrupted / unreadable file</option>
                            <option value="misrepresented">Misrepresented contents</option>
                            <option value="empty">Empty / junk payload</option>
                            <option value="other">Other issue</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] text-[var(--hw-ink-muted)] mb-1">
                            Details for storefront moderators
                          </label>
                          <input
                            type="text"
                            value={reportDetails}
                            onChange={(e) => setReportDetails(e.target.value)}
                            placeholder="Describe what was wrong with the decrypted archive…"
                            className="w-full rounded-lg border border-[var(--hw-border)] bg-[var(--hw-bg)] px-3 py-1.5 text-xs text-[var(--hw-ink)]"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowReportForm(false)}
                          className="rounded-lg px-3 py-1.5 text-xs text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={reportBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold bg-[var(--hw-warning)] text-[#09090d] hover:opacity-90 disabled:opacity-60 cursor-pointer"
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

          {/* Description & Contents */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-6">
            <div className="sm:col-span-7 space-y-4">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                  About this release
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                  {listing.description}
                </p>
              </div>

              {listing.previewTracks && (
                <div className="rounded-xl border border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/60 p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                      Unencrypted Track Previews
                    </span>
                    <span className="text-[11px] text-[var(--hw-ink-faint)]">
                      Free to audition before paying
                    </span>
                  </div>
                  <div className="divide-y divide-[var(--hw-border)]">
                    {listing.previewTracks.map((track, idx) => {
                      const isPlaying = playingTrack === idx;
                      return (
                        <div
                          key={track.title}
                          className="py-2 flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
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
                              <div className="text-xs font-medium text-[var(--hw-ink)] truncate">
                                {track.title}
                              </div>
                              {isPlaying && (
                                <div className="mt-1 h-1 w-32 rounded-full bg-[var(--hw-border)] overflow-hidden">
                                  <div
                                    className="h-full bg-[var(--hw-accent)] transition-all duration-150"
                                    style={{ width: `${trackProgress}%` }}
                                  />
                                </div>
                              )}
                            </div>
                          </div>
                          <span className="font-mono-code text-[11px] text-[var(--hw-ink-faint)]">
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
                  <span className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                    Unencrypted Sample Preview
                  </span>
                  <pre className="whitespace-pre-wrap font-mono-code text-[12px] leading-relaxed text-[var(--hw-ink-muted)]">
                    {listing.previewExcerpt}
                  </pre>
                </div>
              )}
            </div>

            <div className="sm:col-span-5 space-y-4">
              <div className="rounded-xl border border-[var(--hw-border)] p-4 space-y-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--hw-ink-faint)]">
                  What&apos;s inside
                </h3>
                <ul className="space-y-2 text-xs text-[var(--hw-ink-muted)]">
                  {listing.contents.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <span className="mt-1 h-1.5 w-1.5 rounded-full bg-[var(--hw-accent)] shrink-0" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl border border-[var(--hw-border)] p-4 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-faint)]">Fulfillment</span>
                  <span className="font-medium text-[var(--hw-ink)] text-right">
                    {fulfillment.usesServer ? 'Automated server' : 'Manual (when online)'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-faint)]">Typical wait</span>
                  <span className="font-mono-code text-[var(--hw-ink)]">
                    {fulfillment.typicalWait}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-faint)]">Auto-refund max</span>
                  <span className="font-mono-code text-[var(--hw-verified)]">
                    {fulfillment.refundAfterLabel} ({fulfillment.refundTimeoutBlocks} blks)
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--hw-ink-faint)]">Published</span>
                  <span className="font-mono-code text-[var(--hw-ink)]">{listing.publishedAt}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Expandable Cryptographic Verification Drawer */}
          <div className="rounded-xl border border-[var(--hw-border)] overflow-hidden">
            <button
              onClick={() => setShowProofs(!showProofs)}
              className="w-full px-4 py-3 flex items-center justify-between text-xs font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)]/50 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[var(--hw-verified)]" />
                Cryptographic Commitments &amp; Post-Quantum Metadata
              </span>
              {showProofs ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>

            {showProofs && (
              <div className="px-4 pb-4 pt-2 border-t border-[var(--hw-border)] bg-[var(--hw-surface-subtle)]/40 space-y-2 font-mono-code text-[11px]">
                {[
                  ['Creator ID (ML-DSA-65)', listing.creatorId],
                  ['Ciphertext Hash H(C)', listing.protocol.ciphertextHash],
                  ['Key Commitment h_master', listing.protocol.masterKeyCommitment],
                  ['Archive Mirror', listing.protocol.ipfsCid],
                  ['BCH OP_RETURN Anchor', listing.protocol.anchorTxId],
                  [
                    'Seller Endpoint',
                    listing.protocol.daemonEndpoint ?? 'Manual fulfillment (no always-on server)',
                  ],
                  [
                    'ZK / Escrow Stack',
                    `${listing.protocol.zkProofSystem} · ${listing.protocol.escrowScript}`,
                  ],
                ].map(([label, val]) => (
                  <div
                    key={label}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 py-1 border-b border-[var(--hw-border)]/60 last:border-b-0"
                  >
                    <span className="text-[var(--hw-ink-faint)] shrink-0">{label}</span>
                    <span className="text-[var(--hw-ink)] truncate max-w-md">{val}</span>
                  </div>
                ))}

                <div className="pt-2 flex flex-wrap items-center justify-between gap-3 font-sans">
                  <span className="text-[11px] text-[var(--hw-ink-muted)]">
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
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] shrink-0 cursor-pointer"
                    >
                      <Flag className="h-3 w-3" />
                      Report defect
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {reportNote && (
            <div className="rounded-lg bg-[var(--hw-verified-soft)] border border-[var(--hw-verified)]/30 px-4 py-2.5 text-xs text-[var(--hw-verified)] flex items-center justify-between gap-3">
              <span>{reportNote}</span>
              <button onClick={() => setReportNote(null)} className="cursor-pointer shrink-0">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
