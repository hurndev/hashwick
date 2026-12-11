import React, { useEffect, useState } from 'react';
import { CheckCircle2, Copy, Download, Loader2, ShieldCheck, Wallet, X } from 'lucide-react';
import type { Listing } from '../data/catalog';
import { chainTicker, chainUnit, type HashwickChain } from '../lib/chainConfig';
import { kaspaWalletConnector } from '../lib/kaspaWalletConnector';
import {
  exportHashwickReceiptJson,
  upsertBuyerSwap,
  type StoredBuyerSwap,
} from '../lib/buyerVault';
import type { LiveSignedDirectInvoice } from '../lib/checkoutTypes';
import { downloadJsonFile } from '../lib/download';
import {
  INDEXER_URL,
  cancelPurchaseRequestLive,
  createPurchaseRequestLive,
  fetchPurchaseRequestLive,
  type LivePurchaseRequest,
} from '../lib/liveApi';
import { canonicalDirectInvoiceBytesBrowser } from '../lib/sellerVaultStorage';
import { bchWalletConnector, type ConnectedWalletState } from '../lib/walletConnector';
import { bytesToHex, wasmCrypto } from '../lib/wasmCrypto';
import { CopyableHash } from './CopyableHash';
import { QrCodeSvg } from './QrCodeSvg';

interface DirectExtraCopiesPanelProps {
  listing: Listing;
  chain?: HashwickChain;
  ownedSwap: StoredBuyerSwap;
  connectedWallet: ConnectedWalletState | null;
  onVaultChange?: () => void;
  onClose: () => void;
}

export const DirectExtraCopiesPanel: React.FC<DirectExtraCopiesPanelProps> = ({
  listing,
  chain = 'bch',
  ownedSwap,
  connectedWallet,
  onVaultChange,
  onClose,
}) => {
  const ticker = chainTicker(chain);
  const unit = chainUnit(chain);
  const isKaspa = chain === 'kaspa';
  const [quantity, setQuantity] = useState(1);
  const [phase, setPhase] = useState<'pick' | 'waiting_invoice' | 'pay' | 'paid'>('pick');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [cancelToken, setCancelToken] = useState<string | null>(null);
  const [kemDecapsKeyHex, setKemDecapsKeyHex] = useState<string | null>(null);
  const [signedInvoice, setSignedInvoice] = useState<LiveSignedDirectInvoice | null>(null);
  const [paying, setPaying] = useState(false);
  const [paidTxId, setPaidTxId] = useState<string | null>(null);
  const [savedReceiptSwap, setSavedReceiptSwap] = useState<StoredBuyerSwap | null>(null);
  const [error, setError] = useState<string | null>(null);

  const unitPriceSats = Math.round(listing.priceBch * 1e8);
  const totalSats = unitPriceSats * quantity;
  const totalBch = Number((totalSats / 1e8).toFixed(8));

  // Poll/SSE for seller's signed DirectPaymentInvoice once requested
  useEffect(() => {
    if (phase !== 'waiting_invoice' || !requestId || !kemDecapsKeyHex) return;
    let cancelled = false;

    const handleUpdate = async (req: LivePurchaseRequest) => {
      if (cancelled || !req.sealedOfferEnvelope) return;
      try {
        const opened = await wasmCrypto.openEnvelope(kemDecapsKeyHex, req.sealedOfferEnvelope);
        const invoice = JSON.parse(
          new TextDecoder().decode(opened),
        ) as LiveSignedDirectInvoice;
        if (!invoice?.body?.payoutAddress || !invoice.signatureHex || !invoice.creatorPublicKeyHex) {
          throw new Error('Seller returned an invalid direct invoice.');
        }
        const sigCheck = await wasmCrypto.verifySignature(
          invoice.creatorPublicKeyHex,
          canonicalDirectInvoiceBytesBrowser(invoice.body),
          invoice.signatureHex,
        );
        if (!sigCheck.valid || sigCheck.creator_id !== listing.creatorId) {
          throw new Error('Direct invoice ML-DSA-65 signature failed verification.');
        }
        if (invoice.body.listingId !== listing.id || invoice.body.quantity !== quantity) {
          throw new Error('Direct invoice terms do not match your requested quantity.');
        }
        if (invoice.body.amountSats !== unitPriceSats * quantity) {
          throw new Error('Direct invoice amount does not match listing unit price.');
        }
        if (!cancelled) {
          setSignedInvoice(invoice);
          setPhase('pay');
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setPhase('pick');
        }
      }
    };

    const poll = async () => {
      const latest = await fetchPurchaseRequestLive(requestId);
      if (latest?.sealedOfferEnvelope) void handleUpdate(latest);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    let es: EventSource | null = null;
    try {
      es = new EventSource(`${INDEXER_URL}/api/requests/${encodeURIComponent(requestId)}/events`);
      es.addEventListener('request_updated', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as {
            request?: LivePurchaseRequest;
          };
          if (parsed.request?.sealedOfferEnvelope) void handleUpdate(parsed.request);
        } catch {
          // ignore
        }
      });
    } catch {
      // polling fallback
    }
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      es?.close();
    };
  }, [kemDecapsKeyHex, listing.creatorId, listing.id, phase, quantity, requestId, unitPriceSats]);

  const handleRequestInvoice = async () => {
    setError(null);
    setPhase('waiting_invoice');
    try {
      const kem = await wasmCrypto.generateKem();
      const cancelBytes = new Uint8Array(32);
      crypto.getRandomValues(cancelBytes);
      const nextCancelToken = bytesToHex(cancelBytes);
      const mode = listing.fulfillment.kind === 'instant' ? 'instant' : 'manual';
      const { request } = await createPurchaseRequestLive(
        listing.id,
        kem.encaps_key_hex,
        nextCancelToken,
        mode,
        { quantity, requestKind: 'direct_invoice' },
      );
      setRequestId(request.requestId);
      setCancelToken(nextCancelToken);
      setKemDecapsKeyHex(kem.decaps_key_hex);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('pick');
    }
  };

  const handlePayDirect = async () => {
    if (!signedInvoice || !connectedWallet) return;
    setPaying(true);
    setError(null);
    try {
      const txid = isKaspa
        ? await kaspaWalletConnector.sendKaspa(
            signedInvoice.body.payoutAddress,
            signedInvoice.body.amountSats,
          )
        : (
            await bchWalletConnector.sendDirectPaymentWithConnectedWallet({
              recipientAddress: signedInvoice.body.payoutAddress,
              amountSats: signedInvoice.body.amountSats,
              memoLabel: `Buy ${signedInvoice.body.quantity} extra copy${signedInvoice.body.quantity === 1 ? '' : ' copies'} of "${listing.title}"`,
            })
          ).txid;
      const receiptSwap: StoredBuyerSwap = {
        id: txid,
        listingId: listing.id,
        listingTitle: listing.title,
        creatorId: listing.creatorId,
        creatorName: listing.creatorName,
        category: listing.category,
        quantity: signedInvoice.body.quantity,
        settlement: 'direct',
        priceSats: signedInvoice.body.amountSats,
        priceBch: Number((signedInvoice.body.amountSats / 1e8).toFixed(8)),
        fulfillmentKind: 'instant',
        offerId: signedInvoice.body.invoiceId,
        signedInvoice,
        kMasterHex: ownedSwap.kMasterHex,
        daemonEndpoint: null,
        escrowAddress: signedInvoice.body.payoutAddress,
        buyerPrivKeyHex: ownedSwap.buyerPrivKeyHex,
        buyerPubKeyHex: ownedSwap.buyerPubKeyHex,
        sellerPubKeyHex: '',
        hashLockHex: '',
        wrappedKeyHex: ownedSwap.wrappedKeyHex,
        hMasterHex: listing.protocol.masterKeyCommitment,
        refundTimeoutBlocks: 0,
        ciphertextUrl: listing.protocol.ipfsCid,
        ciphertextSha256: listing.protocol.ciphertextHash,
        fileSize: listing.fileSize,
        formatSummary: listing.formatSummary,
        fundTxId: txid,
        fundVout: 0,
        status: 'unlocked',
        lastNote: `Direct extra-copy receipt (${signedInvoice.body.quantity}×)`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      upsertBuyerSwap(receiptSwap);
      onVaultChange?.();
      setSavedReceiptSwap(receiptSwap);
      setPaidTxId(txid);
      setPhase('paid');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPaying(false);
    }
  };

  const handleClose = () => {
    if (requestId && cancelToken && phase !== 'paid') {
      void cancelPurchaseRequestLive(requestId, cancelToken).catch(() => undefined);
    }
    onClose();
  };

  const payUri = signedInvoice
    ? `${signedInvoice.body.payoutAddress}?amount=${(signedInvoice.body.amountSats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')}`
    : '';

  return (
    <div className="rounded-2xl border border-[var(--hw-border-strong)] bg-[var(--hw-surface)] p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--hw-ink)]">
            <Copy className="h-4 w-4 text-[var(--hw-accent)]" />
            Buy extra copies (direct invoice · no escrow)
          </div>
          <p className="mt-0.5 text-sm text-[var(--hw-ink-muted)]">
            You already own the decryption key. Skip escrow and settle additional licenses in 1
            direct {unit} transaction with a creator-signed receipt.
          </p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          className="text-[var(--hw-ink-faint)] hover:text-[var(--hw-ink)] cursor-pointer"
          aria-label="Close extra copies panel"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-[var(--hw-warning)]/40 bg-[var(--hw-warning-soft)] px-3.5 py-2.5 text-sm text-[var(--hw-warning)]">
          {error}
        </div>
      )}

      {phase === 'pick' && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="text-sm font-medium text-[var(--hw-ink-muted)]">Quantity</span>
            <div className="inline-flex items-center rounded-xl border border-[var(--hw-border)] bg-[var(--hw-bg)]">
              <button
                type="button"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                className="px-3 py-1.5 text-sm font-bold text-[var(--hw-ink)] hover:text-[var(--hw-accent)] cursor-pointer"
              >
                -
              </button>
              <span className="px-3 py-1.5 font-mono-code text-sm font-bold text-[var(--hw-ink)]">
                {quantity}
              </span>
              <button
                type="button"
                onClick={() => setQuantity((q) => Math.min(99, q + 1))}
                className="px-3 py-1.5 text-sm font-bold text-[var(--hw-ink)] hover:text-[var(--hw-accent)] cursor-pointer"
              >
                +
              </button>
            </div>
            <span className="font-mono-code text-sm font-semibold text-[var(--hw-ink)]">
              {totalBch} {unit}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void handleRequestInvoice()}
            className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] cursor-pointer"
          >
            Request signed invoice
          </button>
        </div>
      )}

      {phase === 'waiting_invoice' && (
        <div className="flex items-center gap-2.5 text-sm text-[var(--hw-ink-muted)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--hw-accent)]" />
          Waiting for the seller to sign a fresh payout address invoice…
        </div>
      )}

      {phase === 'pay' && signedInvoice && (
        <div className="space-y-4">
          <div className="rounded-xl border border-[var(--hw-verified)]/30 bg-[var(--hw-verified-soft)]/30 px-3.5 py-2.5 flex items-center gap-2 text-sm text-[var(--hw-verified)]">
            <ShieldCheck className="h-4 w-4 shrink-0" />
            Creator ML-DSA-65 invoice verified · {signedInvoice.body.quantity}× ({totalBch} {unit})
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-[auto_1fr] gap-4 items-center">
            <div className="rounded-xl bg-white p-2.5 w-fit">
              <QrCodeSvg value={payUri} size={132} />
            </div>
            <div className="space-y-3 min-w-0">
              <CopyableHash
                label="Fresh payout address:"
                value={signedInvoice.body.payoutAddress}
                defaultExpanded
              />
              {connectedWallet ? (
                <button
                  type="button"
                  disabled={paying}
                  onClick={() => void handlePayDirect()}
                  className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold bg-[var(--hw-accent)] text-[var(--hw-accent-fg)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  {paying ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Wallet className="h-4 w-4" />
                  )}
                  {paying ? 'Sending…' : `Pay ${totalBch} {unit} via ${connectedWallet.walletName}`}
                </button>
              ) : (
                <p className="text-sm text-[var(--hw-ink-muted)]">
                  Scan the QR code with your {ticker} wallet, or connect a wallet to pay in one click.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {phase === 'paid' && paidTxId && savedReceiptSwap && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--hw-verified)]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            Direct payment sent · {quantity} extra {quantity === 1 ? 'copy' : 'copies'} recorded
          </div>
          <CopyableHash label={`${unit} txid:`} value={paidTxId} />
          <button
            type="button"
            onClick={() =>
              downloadJsonFile(
                `${listing.id}-receipt.hashwick-receipt`,
                exportHashwickReceiptJson(savedReceiptSwap),
              )
            }
            className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold bg-[var(--hw-verified)] text-[#09090d] hover:opacity-90 cursor-pointer"
          >
            <Download className="h-4 w-4" />
            Download .hashwick-receipt
          </button>
        </div>
      )}
    </div>
  );
};
