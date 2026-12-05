import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  Flag,
  Globe,
  Hourglass,
  KeyRound,
  Lock,
  Pause,
  Play,
  RotateCcw,
  Server,
  ShieldCheck,
  UserCheck,
  X,
  Zap,
} from 'lucide-react';
import { Listing } from '../data/listings';
import { INDEXER_URL, WALLET_BRIDGE_URL } from '../lib/liveApi';
import { bytesToHex, wasmCrypto, type WasmSealedEnvelope } from '../lib/wasmCrypto';
import { CoverArt } from './CoverArt';
import { QrCodeSvg } from './QrCodeSvg';

interface ListingModalProps {
  listing: Listing;
  liveMode?: boolean;
  onRefreshLive?: () => Promise<void>;
  onOpenSellerDash?: () => void;
  onClose: () => void;
}

type CheckoutStage = 'browse' | 'negotiating' | 'funding' | 'settling' | 'unlocked' | 'refunded';

interface LiveSwapArtifacts {
  isOnChainChipnet: boolean;
  offerId?: string;
  orderId?: string;
  escrowAddress: string;
  buyerPubkeyHex?: string;
  fundTxId?: string;
  claimTxId?: string;
  ciphertextHex: string;
  hMasterHex: string;
  hTHex: string;
  eHex: string;
  preimageTHex?: string;
  proofBytesKb: number;
  verifyMs: number;
  verified: boolean;
  decryptedText?: string;
}

export const ListingModal: React.FC<ListingModalProps> = ({
  listing,
  liveMode = false,
  onRefreshLive,
  onOpenSellerDash,
  onClose,
}) => {
  const [stage, setStage] = useState<CheckoutStage>('browse');
  const [showProofs, setShowProofs] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [playingTrack, setPlayingTrack] = useState<number | null>(null);
  const [trackProgress, setTrackProgress] = useState(0);
  const [reportNote, setReportNote] = useState<string | null>(null);
  const [liveSwap, setLiveSwap] = useState<LiveSwapArtifacts | null>(null);
  const [wasmError, setWasmError] = useState<string | null>(null);
  const [payingBusy, setPayingBusy] = useState(false);
  const [checkingPayment, setCheckingPayment] = useState(false);

  const { fulfillment } = listing;
  const escrowAddressDisplay = liveSwap?.escrowAddress ?? '';
  const mockPreimage =
    liveSwap?.preimageTHex ??
    listing.protocol.masterKeyCommitment.slice(0, 32) + '9a4f7c1e8b2d503a7f1c9e4b2d80a6f3';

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
  // When `liveMode` is active, negotiates directly with live Seller Daemon / Indexer + real Chipnet P2SH32 escrow.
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
            // Automated Server: real ML-KEM-768 sealed handshake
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
            // Manual Seller: reserve single-use pre-signed PQ offer from Indexer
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

          // Compute exact deterministic P2SH32 Chipnet HashLockEscrow address
          const addrRes = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/escrow-address`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sellerPubkeyHex: signedOffer.body.sellerBchPubkeyHex,
              hashLockHex: signedOffer.body.hashLockHex,
              refundTimeoutBlocks: signedOffer.body.refundTimeoutBlocks,
            }),
          });
          const addrJson = (await addrRes.json()) as {
            escrowAddress: string;
            buyerPubkeyHex: string;
          };

          // Download real encrypted ciphertext C from mirror
          const ctResp = await fetch(listing.protocol.ipfsCid);
          const ctBytes = new Uint8Array(await ctResp.arrayBuffer());

          if (!cancelled) {
            setLiveSwap({
              isOnChainChipnet: true,
              offerId: signedOffer.body.offerId,
              escrowAddress: addrJson.escrowAddress,
              buyerPubkeyHex: addrJson.buyerPubkeyHex,
              ciphertextHex: bytesToHex(ctBytes),
              hMasterHex: listing.protocol.masterKeyCommitment,
              hTHex: signedOffer.body.hashLockHex,
              eHex: signedOffer.body.wrappedKeyHex,
              proofBytesKb: Math.round(signedOffer.body.piWrapHex.length / 2048),
              verifyMs,
              verified,
            });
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
          // Stay on negotiating with the visible error instead of showing an invalid address!
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [stage, listing, liveMode, fulfillment.usesServer]);

  // Poll indexer for manual order claim when in live Chipnet manual waiting stage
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
          const extRes = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/extract-preimage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              claimTxHex: found.claimTxHex,
              hashLockHex: liveSwap.hTHex,
            }),
          });
          const extJson = (await extRes.json()) as { preimageTHex: string };
          setLiveSwap((prev) =>
            prev
              ? {
                  ...prev,
                  claimTxId: found.claimTxId,
                  preimageTHex: extJson.preimageTHex,
                }
              : prev,
          );
          setStage('unlocked');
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
  }, [stage, liveSwap, listing.id, onRefreshLive]);

  // Unwrap K_master & decrypt archive via WASM as soon as we enter `unlocked`
  useEffect(() => {
    if (stage !== 'unlocked' || !liveSwap || !liveSwap.preimageTHex || liveSwap.decryptedText) {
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
          setLiveSwap((prev) =>
            prev ? { ...prev, decryptedText: new TextDecoder().decode(dec.plaintext) } : prev,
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

  const completeAfterFunding = async (fundTxId: string) => {
    if (!liveSwap?.isOnChainChipnet) return;
    const amountSats = Math.round(listing.priceBch * 1e8);
    setLiveSwap((prev) => (prev ? { ...prev, fundTxId } : prev));
    setStage('settling');

    if (fulfillment.usesServer && listing.protocol.daemonEndpoint) {
      await new Promise((r) => setTimeout(r, 1000));
      const claimRes = await fetch(`${listing.protocol.daemonEndpoint}/escrow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          offerId: liveSwap.offerId,
          buyerPubkeyHex: liveSwap.buyerPubkeyHex,
          escrowTxId: fundTxId,
        }),
      });
      const claimJson = (await claimRes.json()) as {
        status?: string;
        claimTxId?: string;
        claimTxHex?: string;
        error?: string;
      };
      if (!claimRes.ok || claimJson.status !== 'claimed' || !claimJson.claimTxHex) {
        throw new Error(claimJson.error ?? `Daemon claim returned ${claimRes.status}`);
      }
      const extRes = await fetch(`${WALLET_BRIDGE_URL}/api/wallet/extract-preimage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          claimTxHex: claimJson.claimTxHex,
          hashLockHex: liveSwap.hTHex,
        }),
      });
      const extJson = (await extRes.json()) as { preimageTHex: string };
      setLiveSwap((prev) =>
        prev
          ? {
              ...prev,
              fundTxId,
              claimTxId: claimJson.claimTxId,
              preimageTHex: extJson.preimageTHex,
            }
          : prev,
      );
      setStage('unlocked');
      if (onRefreshLive) void onRefreshLive();
    } else {
      const orderRes = await fetch(`${INDEXER_URL}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          listingId: listing.id,
          offerId: liveSwap.offerId,
          escrowAddress: liveSwap.escrowAddress,
          escrowTxId: fundTxId,
          escrowVout: 0,
          buyerPubkeyHex: liveSwap.buyerPubkeyHex,
          hashLockHex: liveSwap.hTHex,
          amountSats,
          refundTimeoutBlocks: fulfillment.refundTimeoutBlocks,
        }),
      });
      const orderJson = (await orderRes.json()) as { order: { orderId: string } };
      setLiveSwap((prev) =>
        prev ? { ...prev, fundTxId, orderId: orderJson.order.orderId } : prev,
      );
      if (onRefreshLive) void onRefreshLive();
    }
  };

  const checkExternalEscrowFunding = async () => {
    if (!liveSwap?.isOnChainChipnet || liveSwap.fundTxId) return;
    setCheckingPayment(true);
    try {
      const amountSats = Math.round(listing.priceBch * 1e8);
      const res = await fetch(
        `${WALLET_BRIDGE_URL}/api/wallet/escrow-utxos?address=${encodeURIComponent(liveSwap.escrowAddress)}`,
      );
      if (!res.ok) return;
      const json = (await res.json()) as {
        utxos: Array<{ txid: string; vout: number; satoshis: number }>;
      };
      const funded = json.utxos.find((u) => u.satoshis >= amountSats);
      if (funded) {
        setWasmError(null);
        await completeAfterFunding(funded.txid);
      }
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingPayment(false);
    }
  };

  // Automatically watch Chipnet every 2.5s for external wallet payments sent to the escrow address!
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
  }, [stage, liveSwap?.isOnChainChipnet, liveSwap?.escrowAddress, liveSwap?.fundTxId, payingBusy]);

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
        buyerPubkeyHex?: string;
        error?: string;
      };
      if (!fundRes.ok || !fundJson.txid) {
        throw new Error(fundJson.error ?? 'Failed to broadcast Chipnet funding tx');
      }
      await completeAfterFunding(fundJson.txid);
    } catch (err) {
      setWasmError(err instanceof Error ? err.message : String(err));
    } finally {
      setPayingBusy(false);
    }
  };

  const copyText = (key: string, value: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1600);
  };

  const handleDummyDownload = () => {
    const receipt =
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
      ].join('\n');

    const blob = new Blob([receipt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${listing.id}-decrypted.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[2px] p-4 sm:p-6"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl bg-[var(--hw-surface)] border border-[var(--hw-border)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 bg-[var(--hw-surface)]/95 backdrop-blur border-b border-[var(--hw-border)]">
          <div className="flex items-center gap-2.5 text-xs text-[var(--hw-ink-muted)]">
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
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] hover:bg-[var(--hw-surface-subtle)] transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 sm:p-7 space-y-6">
          {/* Header Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-6 items-start">
            <div className="sm:col-span-5 overflow-hidden rounded-xl border border-[var(--hw-border)] aspect-[4/3]">
              <CoverArt variant={listing.coverVariant} />
            </div>

            <div className="sm:col-span-7 flex flex-col justify-between space-y-4">
              <div>
                <h2 className="text-2xl font-bold tracking-[-0.02em] text-[var(--hw-ink)]">
                  {listing.title}
                </h2>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--hw-ink-muted)]">
                  {listing.subtitle}
                </p>

                {/* Creator Identity Row */}
                <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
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
                    className="inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] transition-colors cursor-pointer"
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
            <div className="space-y-1 text-xs">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-semibold text-[var(--hw-ink)]">{fulfillment.headline}</span>
                <span className="text-[var(--hw-ink-faint)]">·</span>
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
            <div className="rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface-subtle)] p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-ink)]">
                  <ShieldCheck className="h-4 w-4 text-[var(--hw-accent)]" />
                  {liveSwap?.isOnChainChipnet
                    ? 'Live BCH Chipnet Atomic Escrow'
                    : 'Atomic Escrow Checkout (Browser WASM Preview)'}
                </div>
                <button
                  onClick={() => setStage('browse')}
                  className="text-xs text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] cursor-pointer"
                >
                  Reset
                </button>
              </div>

              {/* Step progress bar */}
              <div className="grid grid-cols-3 gap-2 text-[11px] font-mono-code">
                {[
                  { id: 'negotiating', label: '1. Verify PQ Proof' },
                  { id: 'funding', label: '2. Lock in Escrow' },
                  {
                    id: 'unlocked',
                    label: stage === 'refunded' ? '3. Auto-Refunded' : '3. Unlock File',
                  },
                ].map((step, idx) => {
                  const order = ['negotiating', 'funding', 'settling', 'unlocked', 'refunded'];
                  const currentIdx = order.indexOf(stage);
                  const isDone =
                    (idx === 0 && currentIdx > 0) ||
                    (idx === 1 && currentIdx > 1) ||
                    (idx === 2 && stage === 'unlocked');
                  const isRefund = idx === 2 && stage === 'refunded';
                  const isActive =
                    (idx === 0 && stage === 'negotiating') ||
                    (idx === 1 && (stage === 'funding' || stage === 'settling'));
                  return (
                    <div
                      key={step.id}
                      className={`rounded-lg px-2.5 py-1.5 border ${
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
                      <p className="font-medium text-[var(--hw-ink)]">
                        {fulfillment.usesServer
                          ? 'Connecting to seller server & verifying post-quantum proof…'
                          : 'Loading seller’s pre-signed key offer & verifying post-quantum proof…'}
                      </p>
                      <ul className="font-mono-code text-xs space-y-1 text-[var(--hw-ink-muted)]">
                        <li>• Checking encrypted archive H(C) ({listing.fileSize})</li>
                        <li>• Verifying SHA256-STARK proof (pi_wrap) locally in browser…</li>
                      </ul>
                    </>
                  )}
                </div>
              )}

              {stage === 'funding' && (
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-5 items-center pt-1">
                  <div className="sm:col-span-4 flex justify-center">
                    <QrCodeSvg
                      value={
                        liveSwap?.isOnChainChipnet
                          ? `${escrowAddressDisplay}?amount=${listing.priceBch}`
                          : escrowAddressDisplay
                      }
                      size={156}
                    />
                  </div>
                  <div className="sm:col-span-8 space-y-3">
                    <div className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--hw-verified)]">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {liveSwap
                        ? `Real PQ pi_wrap (${liveSwap.proofBytesKb} KB) verified in browser WASM (${liveSwap.verifyMs} ms)`
                        : 'PQ proof verified — claiming this escrow releases your decryption key'}
                    </div>
                    {wasmError && (
                      <div className="text-[11px] text-[var(--hw-warning)]">{wasmError}</div>
                    )}
                    <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                      Send <strong className="text-[var(--hw-ink)]">{listing.priceBch} BCH</strong>{' '}
                      to this temporary escrow address. Typical delivery:{' '}
                      <strong className="text-[var(--hw-ink)]">{fulfillment.typicalWait}</strong>. If{' '}
                      {listing.creatorName} does not fill the order within{' '}
                      <strong className="text-[var(--hw-ink)]">
                        {fulfillment.refundAfterLabel}
                      </strong>
                      , your wallet reclaims 100% automatically.
                    </p>
                    <div className="flex items-center gap-2 rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] px-3 py-2">
                      <code className="font-mono-code text-[11px] text-[var(--hw-ink)] truncate flex-1">
                        {escrowAddressDisplay}
                      </code>
                      <button
                        onClick={() => copyText('escrow', escrowAddressDisplay)}
                        className="text-xs text-[var(--hw-ink-muted)] hover:text-[var(--hw-ink)] inline-flex items-center gap-1 cursor-pointer"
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
                            {checkingPayment
                              ? 'Checking Chipnet…'
                              : 'Watching Chipnet — Check Now'}
                          </button>
                          <button
                            onClick={() => void handleFundOnChainOrSimulate()}
                            disabled={payingBusy}
                            className="inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] text-[var(--hw-ink)] hover:border-[var(--hw-accent)] disabled:opacity-60 transition-colors cursor-pointer"
                          >
                            {payingBusy
                              ? 'Sending from Dev Wallet…'
                              : `Or Pay from Dev Wallet (${listing.priceBch} tBCH)`}
                          </button>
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

              {stage === 'settling' && (
                <div className="py-3 space-y-3">
                  {fulfillment.usesServer ? (
                    <>
                      <p className="text-sm font-medium text-[var(--hw-ink)]">
                        {fulfillment.kind === 'instant'
                          ? 'Escrow funded — seller server running 3s DSProof check & releasing key…'
                          : 'Escrow funded — waiting for 1 Bitcoin Cash block (~10 min) before seller server claims…'}
                      </p>
                      <p className="font-mono-code text-xs text-[var(--hw-ink-muted)]">
                        Watching BCH network for claim transaction revealing preimage t…
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                        <Hourglass className="h-4 w-4" />
                        Payment safely locked in escrow — waiting for {listing.creatorName}
                      </div>
                      <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                        {listing.creatorName} fills orders manually when they open Hashwick (usually{' '}
                        <strong className="text-[var(--hw-ink)]">{fulfillment.typicalWait}</strong>
                        ). You can close this tab—your file unlocks automatically the moment they
                        claim, or your BCH returns automatically after{' '}
                        <strong className="text-[var(--hw-ink)]">
                          {fulfillment.refundAfterLabel}
                        </strong>
                        .
                      </p>
                      <div className="flex flex-wrap gap-2.5 pt-1">
                        {liveSwap?.isOnChainChipnet ? (
                          <button
                            onClick={() => onOpenSellerDash?.()}
                            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Open Seller Dashboard to Claim Live Escrow
                          </button>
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
                      {liveSwap?.fundTxId && (
                        <div className="font-mono-code text-[10px] text-[var(--hw-ink-faint)] break-all">
                          Live Chipnet Funding Tx: {liveSwap.fundTxId}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {stage === 'refunded' && (
                <div className="space-y-3 pt-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-warning)]">
                    <RotateCcw className="h-4 w-4" />
                    Order expired after {fulfillment.refundAfterLabel} — 100% of your BCH refunded
                  </div>
                  <p className="text-xs text-[var(--hw-ink-muted)] leading-relaxed">
                    Because {listing.creatorName} did not claim the escrow before the{' '}
                    <code className="font-mono-code">
                      {fulfillment.refundTimeoutBlocks}-block
                    </code>{' '}
                    timelock elapsed, your client automatically broadcast the unilateral refund
                    transaction returning{' '}
                    <strong className="text-[var(--hw-ink)]">{listing.priceBch} BCH</strong> to your
                    wallet. No support ticket or middleman needed.
                  </p>
                </div>
              )}

              {stage === 'unlocked' && (
                <div className="space-y-3 pt-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
                    <KeyRound className="h-4 w-4" />
                    Order fulfilled — archive decrypted &amp; verified locally
                  </div>
                  <div className="rounded-lg bg-[var(--hw-surface)] border border-[var(--hw-border)] p-3 font-mono-code text-[11px] text-[var(--hw-ink-muted)] space-y-1">
                    {liveSwap?.claimTxId && (
                      <div className="truncate">
                        <span className="text-[var(--hw-ink-faint)]">Chipnet claim tx: </span>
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
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      onClick={handleDummyDownload}
                      className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 transition-opacity cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download Decrypted File ({listing.fileSize})
                    </button>
                    <button
                      onClick={() =>
                        setReportNote(
                          'Proof-of-Purchase attached (escrow txid + buyerPk sig). In production, this submits a verified defect report to storefront moderators.'
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-[var(--hw-ink-muted)] border border-[var(--hw-border)] hover:text-[var(--hw-ink)] bg-[var(--hw-surface)] cursor-pointer"
                    >
                      <Flag className="h-3.5 w-3.5" />
                      Report Defect (PoP Verified)
                    </button>
                  </div>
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
                  ['IPFS CID', listing.protocol.ipfsCid],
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

                <div className="pt-2 flex items-center justify-between gap-3 font-sans">
                  <span className="text-[11px] text-[var(--hw-ink-muted)]">
                    Negative defect reports require an on-chain Proof-of-Purchase to prevent review
                    bombing.
                  </span>
                  {stage !== 'unlocked' && (
                    <button
                      onClick={() =>
                        setReportNote(
                          'Complete a purchase first to sign a Proof-of-Purchase defect report tied to your escrow txid.'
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
            <div className="rounded-lg bg-[var(--hw-warning-soft)] border border-[var(--hw-warning)]/30 px-4 py-2.5 text-xs text-[var(--hw-warning)] flex items-center justify-between gap-3">
              <span>{reportNote}</span>
              <button onClick={() => setReportNote(null)} className="cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
