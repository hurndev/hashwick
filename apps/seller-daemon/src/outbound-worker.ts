import { randomUUID } from 'node:crypto';
import type { NetworkProvider } from 'cashscript';
import {
  canonicalDirectInvoiceBytes,
  canonicalHeartbeatBytes,
  canonicalJson,
  canonicalMailboxClaimSubmissionBytes,
  canonicalMailboxOfferSubmissionBytes,
  canonicalOfferBytes,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  pqCrypto,
  sha256Hex,
  type ClaimedEscrowNotice,
  type DirectPaymentInvoiceBody,
  type FiatCurrencyCode,
  type FiatRatesSnapshot,
  type FundedEscrowNotice,
  type MailboxClaimSubmissionBody,
  type MailboxOfferSubmissionBody,
  type PurchaseRequestRecord,
  type SellerHeartbeatBody,
  type SignedDirectPaymentInvoice,
  type SignedMailboxClaimSubmission,
  type SignedMailboxOfferSubmission,
  type SignedSellerHeartbeat,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import {
  buildClaimEscrowTx,
  checkZeroConfSafety,
  createHashLockEscrow,
  derivePayoutAddressFromXpub,
  derivePerOfferSellerKeypair,
  isValidHdXpub,
  MAX_ESCROW_CLAIM_INPUTS,
  type BchNetwork,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import type { DaemonCatalogItem, DaemonStore } from './store.js';

export interface OutboundSellerWorkerOptions {
  indexerUrl: string;
  store: DaemonStore;
  provider: NetworkProvider;
  electrumClient?: ZeroConfElectrumClient;
  dsProofWaitMs?: number;
  creatorId: string;
  creatorPublicKeyHex: string;
  creatorSecretKeyHex: string;
  /** Root 0-balance BCH key used to derive unique per-offer escrow signing keys. */
  sellerBchPrivateKeyHex: string;
  sellerBchPublicKeyHex: string;
  /** Fallback cold payout CashAddress (used when payoutXpub is not configured). */
  payoutAddress: string;
  /** Optional watch-only BIP32 xpub/tpub for deriving a fresh payout address per offer. */
  payoutXpub?: string;
  network?: BchNetwork;
  /** Optional ML-KEM-768 keypair for decrypting buyer-encrypted funding notices. */
  sellerKemEncapsKeyHex?: string;
  sellerKemDecapsKeyHex?: string;
  defaultMode?: 'instant' | 'next-block';
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  /** Optional predicate selecting which local catalog items this worker serves automatically. */
  autoListingFilter?: (listingId: string) => boolean;
}

/**
 * Lightweight outbound-only Hashwick seller worker.
 *
 * - ZERO port forwarding, ZERO public IP, ZERO inbound listening socket required.
 * - Keeps `k_master` and preimage secrets strictly on the seller's device.
 * - Connects outbound to the storefront indexer (SSE + heartbeats) so listings
 *   automatically flip to `Instant` while online and fall back to `Manual` when stopped.
 * - Seals every offer end-to-end with the buyer's `ML-KEM-768` public key so the
 *   indexer can NEVER learn `e`, `k_master`, or the file contents.
 */
export class OutboundSellerWorker {
  private running = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private sseAbort: AbortController | null = null;
  private readonly inFlight = new Set<string>();
  private cachedRates: { bchPerCurrency: Record<FiatCurrencyCode, number>; fetchedAtMs: number } | null =
    null;

  constructor(private readonly opts: OutboundSellerWorkerOptions) {}

  private async resolveLiveUnitSats(
    item: DaemonCatalogItem,
  ): Promise<{ quotedUnitSats: number; minUnitSats: number }> {
    if (!item.pricing) {
      return { quotedUnitSats: item.priceSats, minUnitSats: item.priceSats };
    }
    const now = Date.now();
    let rates = this.cachedRates?.bchPerCurrency ?? null;
    if (!this.cachedRates || now - this.cachedRates.fetchedAtMs > 30_000) {
      try {
        const res = await fetch(`${this.opts.indexerUrl}/api/rates`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const snapshot = (await res.json()) as FiatRatesSnapshot;
          if (snapshot?.bchPerCurrency?.USD > 0) {
            this.cachedRates = { bchPerCurrency: snapshot.bchPerCurrency, fetchedAtMs: now };
            rates = snapshot.bchPerCurrency;
          }
        }
      } catch {
        // Fall back to cached or publish-time static priceSats
      }
    }
    const bchPrice = rates?.[item.pricing.displayCurrency];
    if (!bchPrice || bchPrice <= 0) {
      return { quotedUnitSats: item.priceSats, minUnitSats: item.priceSats };
    }
    const quotedUnitSats = Math.max(
      1000,
      Math.round(((item.pricing.targetCents / 100) / bchPrice) * 1e8),
    );
    return {
      quotedUnitSats,
      minUnitSats: Math.floor(quotedUnitSats * 0.98),
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  private getAutoListingIds(): string[] {
    return this.opts.store
      .listCatalogItems()
      .map((item) => item.listingId)
      .filter((id) => (this.opts.autoListingFilter ? this.opts.autoListingFilter(id) : true));
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await this.sendHeartbeat(false);

    const hbMs = this.opts.heartbeatIntervalMs ?? 15_000;
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat(false).catch(() => {});
    }, hbMs);
    this.heartbeatTimer.unref();

    const pollMs = this.opts.pollIntervalMs ?? 4_000;
    this.pollTimer = setInterval(() => {
      void this.syncPendingRequests().catch(() => {});
    }, pollMs);
    this.pollTimer.unref();

    void this.syncPendingRequests().catch(() => {});
    void this.runSseLoop();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    try {
      await this.sendHeartbeat(true);
    } catch {
      // ignore network error on shutdown
    }
  }

  async sendHeartbeat(offline = false): Promise<void> {
    const listingIds = this.getAutoListingIds();
    const body: SellerHeartbeatBody = {
      version: 1,
      creatorId: this.opts.creatorId,
      listingIds,
      mode: this.opts.defaultMode ?? 'instant',
      ...(offline ? { offline: true } : {}),
      timestampMs: Date.now(),
    };
    const { signature_hex } = await pqCrypto.sign(
      this.opts.creatorPublicKeyHex,
      this.opts.creatorSecretKeyHex,
      canonicalHeartbeatBytes(body),
    );
    const signed: SignedSellerHeartbeat = {
      body,
      creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
      signatureHex: signature_hex,
    };
    await fetch(`${this.opts.indexerUrl}/api/seller/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed),
    });
  }

  /**
   * Build a creator-authenticated waiting-confirm notice. The indexer only accepts status
   * transitions signed by the listing creator's ML-DSA-65 key.
   */
  private async buildWaitingConfirmPayload(
    requestId: string,
    statusNote: string,
  ): Promise<{
    statusNote: string;
    creatorPublicKeyHex: string;
    signatureHex: string;
    timestampMs: number;
  }> {
    const timestampMs = Date.now();
    const message = Buffer.from(
      `hashwick:waiting-confirm:v1:${requestId}:${timestampMs}:${statusNote}`,
      'utf8',
    );
    const { signature_hex } = await pqCrypto.sign(
      this.opts.creatorPublicKeyHex,
      this.opts.creatorSecretKeyHex,
      message,
    );
    return {
      statusNote,
      creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
      signatureHex: signature_hex,
      timestampMs,
    };
  }

  /**
   * Generate `(h_t, e, pi_wrap)` locally, sign with ML-DSA-65, seal strictly to the buyer's
   * `ML-KEM-768` encapsulation key, and post the opaque envelope to the blind indexer mailbox.
   */
  async sealOfferForRequest(request: PurchaseRequestRecord): Promise<PurchaseRequestRecord> {
    const item = this.opts.store.getCatalogItem(request.listingId);
    if (!item) {
      throw new Error(`Listing "${request.listingId}" master key not found on this seller device`);
    }

    const quantity = Math.max(1, Math.min(100, Math.floor(request.quantity ?? 1)));
    const { quotedUnitSats, minUnitSats } = await this.resolveLiveUnitSats(item);
    const minTotalSats = minUnitSats * quantity;
    let totalPriceSats = quotedUnitSats * quantity;
    if (typeof request.offerSats === 'number' && Number.isInteger(request.offerSats)) {
      if (request.offerSats < minTotalSats) {
        throw new Error(
          `Buyer offerSats (${request.offerSats}) is below listing minimum (${minTotalSats} sats)`,
        );
      }
      totalPriceSats = request.offerSats;
    }
    const network: BchNetwork = this.opts.network ?? 'chipnet';
    let offerPayoutAddress = this.opts.payoutAddress;
    let payoutIndex: number | null = null;
    if (this.opts.payoutXpub && isValidHdXpub(this.opts.payoutXpub)) {
      payoutIndex = this.opts.store.allocatePayoutIndex();
      offerPayoutAddress = derivePayoutAddressFromXpub(this.opts.payoutXpub, payoutIndex, network);
    }

    // Direct extra-copy invoice path (existing owners already hold K_master -> skip pi_wrap & escrow!)
    if (request.requestKind === 'direct_invoice') {
      const invoiceId = randomUUID();
      const invoiceBody: DirectPaymentInvoiceBody = {
        version: 1,
        invoiceId,
        listingId: item.listingId,
        revision: item.revision,
        quantity,
        unitPriceSats: Math.floor(totalPriceSats / quantity),
        amountSats: totalPriceSats,
        payoutAddress: offerPayoutAddress,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      };
      const { signature_hex: invSig } = await pqCrypto.sign(
        this.opts.creatorPublicKeyHex,
        this.opts.creatorSecretKeyHex,
        canonicalDirectInvoiceBytes(invoiceBody),
      );
      const signedInvoice: SignedDirectPaymentInvoice = {
        body: invoiceBody,
        creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
        signatureHex: invSig,
      };
      const sealedOfferEnvelope = await pqCrypto.sealEnvelope(
        request.buyerKemPubkeyHex,
        Buffer.from(JSON.stringify(signedInvoice), 'utf8'),
      );
      const subBody: MailboxOfferSubmissionBody = {
        version: 1,
        requestId: request.requestId,
        listingId: request.listingId,
        offerId: invoiceId,
        envelopeSha256: sha256Hex(canonicalJson(sealedOfferEnvelope)),
      };
      const { signature_hex: subSig } = await pqCrypto.sign(
        this.opts.creatorPublicKeyHex,
        this.opts.creatorSecretKeyHex,
        canonicalMailboxOfferSubmissionBytes(subBody),
      );
      const submission: SignedMailboxOfferSubmission = {
        body: subBody,
        sealedOfferEnvelope,
        creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
        signatureHex: subSig,
      };
      const res = await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(submission),
      });
      const data = (await res.json()) as { request?: PurchaseRequestRecord; error?: string };
      if (!res.ok || !data.request) {
        throw new Error(data.error ?? `Failed to submit sealed direct invoice (${res.status})`);
      }
      return data.request;
    }

    const purchaseMode = request.purchaseMode;
    const refundTimeoutBlocks =
      purchaseMode === 'instant' ? INSTANT_REFUND_TIMEOUT_BLOCKS : item.refundTimeoutBlocks;
    const proven = await pqCrypto.proveWrap({ kMasterHex: item.kMasterHex });
    const offerId = randomUUID();
    const perOfferKey = derivePerOfferSellerKeypair(
      this.opts.sellerBchPrivateKeyHex,
      offerId,
      network,
    );
    const offerBody: WrappedOfferBody = {
      version: 1,
      offerId,
      listingId: item.listingId,
      revision: item.revision,
      hashLockHex: proven.h_t_hex,
      wrappedKeyHex: proven.e_hex,
      piWrapHex: proven.pi_wrap_hex,
      sellerBchPubkeyHex: perOfferKey.publicKeyHex,
      payoutAddress: offerPayoutAddress,
      ...(this.opts.sellerKemEncapsKeyHex
        ? { sellerKemPubkeyHex: this.opts.sellerKemEncapsKeyHex }
        : {}),
      ...(quantity > 1 ? { quantity } : {}),
      priceSats: totalPriceSats,
      purchaseMode,
      refundTimeoutBlocks,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };

    const { signature_hex: offerSig } = await pqCrypto.sign(
      this.opts.creatorPublicKeyHex,
      this.opts.creatorSecretKeyHex,
      canonicalOfferBytes(offerBody),
    );

    const signedOffer: SignedWrappedOffer = {
      body: offerBody,
      creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
      signatureHex: offerSig,
    };

    // Seal end-to-end for this buyer's ML-KEM-768 key — indexer NEVER sees `e` or `k_master`!
    const sealedOfferEnvelope = await pqCrypto.sealEnvelope(
      request.buyerKemPubkeyHex,
      Buffer.from(JSON.stringify(signedOffer), 'utf8'),
    );

    // Save preimage & per-offer derived keys locally BEFORE publishing offer so claim is always recoverable
    this.opts.store.createSession({
      offerId,
      listingId: item.listingId,
      preimageTHex: proven.preimage_t_hex,
      hashLockHex: proven.h_t_hex,
      wrappedKeyHex: proven.e_hex,
      priceSats: totalPriceSats,
      refundTimeoutBlocks,
      sellerBchPrivKeyHex: perOfferKey.privateKeyHex,
      sellerBchPubKeyHex: perOfferKey.publicKeyHex,
      payoutAddress: offerPayoutAddress,
      payoutIndex,
    });

    const subBody: MailboxOfferSubmissionBody = {
      version: 1,
      requestId: request.requestId,
      listingId: request.listingId,
      offerId,
      envelopeSha256: sha256Hex(canonicalJson(sealedOfferEnvelope)),
    };
    const { signature_hex: subSig } = await pqCrypto.sign(
      this.opts.creatorPublicKeyHex,
      this.opts.creatorSecretKeyHex,
      canonicalMailboxOfferSubmissionBytes(subBody),
    );

    const submission: SignedMailboxOfferSubmission = {
      body: subBody,
      sealedOfferEnvelope,
      creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
      signatureHex: subSig,
    };

    const res = await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/offer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(submission),
    });
    const data = (await res.json()) as { request?: PurchaseRequestRecord; error?: string };
    if (!res.ok || !data.request) {
      throw new Error(data.error ?? `Failed to submit sealed offer (${res.status})`);
    }
    return data.request;
  }

  private async reportClaimToIndexer(
    request: PurchaseRequestRecord,
    offerId: string,
    claimTxId: string,
    claimTxHex: string,
    useBlindSealedClaim: boolean,
  ): Promise<PurchaseRequestRecord> {
    let payload: unknown;
    if (useBlindSealedClaim) {
      const notice: ClaimedEscrowNotice = {
        version: 1,
        requestId: request.requestId,
        offerId,
        claimTxId,
        claimTxHex,
      };
      const sealedClaimEnvelope = await pqCrypto.sealEnvelope(
        request.buyerKemPubkeyHex,
        Buffer.from(JSON.stringify(notice), 'utf8'),
      );
      const subBody: MailboxClaimSubmissionBody = {
        version: 1,
        requestId: request.requestId,
        listingId: request.listingId,
        envelopeSha256: sha256Hex(canonicalJson(sealedClaimEnvelope)),
      };
      const { signature_hex: subSig } = await pqCrypto.sign(
        this.opts.creatorPublicKeyHex,
        this.opts.creatorSecretKeyHex,
        canonicalMailboxClaimSubmissionBytes(subBody),
      );
      const submission: SignedMailboxClaimSubmission = {
        body: subBody,
        sealedClaimEnvelope,
        creatorPublicKeyHex: this.opts.creatorPublicKeyHex,
        signatureHex: subSig,
      };
      payload = submission;
    } else {
      payload = { claimTxId, claimTxHex };
    }

    const reportRes = await fetch(
      `${this.opts.indexerUrl}/api/requests/${request.requestId}/claim`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    const reportJson = (await reportRes.json()) as {
      request?: PurchaseRequestRecord;
      error?: string;
    };
    if (!reportRes.ok || !reportJson.request) {
      throw new Error(reportJson.error ?? `Failed to record claim on indexer (${reportRes.status})`);
    }
    return reportJson.request;
  }

  /**
   * Verify on-chain BCH escrow safety (0-conf DSProof or 1-conf), broadcast `claim(t)` directly
   * to the seller's per-offer payout address, and report the claim to the indexer mailbox.
   */
  async claimFundedRequest(
    request: PurchaseRequestRecord,
    options?: { manualBypassZeroConf?: boolean },
  ): Promise<
    | { status: 'claimed'; claimTxId: string; claimTxHex: string; request: PurchaseRequestRecord }
    | { status: 'waiting_confirmation'; message: string }
  > {
    const isPrivateFunding = Boolean(request.sealedFundingEnvelope);
    let buyerPubkeyHex = request.buyerPubkeyHex;
    let hashLockHex = request.hashLockHex;
    let escrowTxId = request.escrowTxId;
    let buyerChangePkhHex: string | undefined;

    if (request.sealedFundingEnvelope) {
      if (!this.opts.sellerKemDecapsKeyHex) {
        throw new Error(
          `Request ${request.requestId} used an encrypted funding notice, but sellerKemDecapsKeyHex is not configured`,
        );
      }
      const opened = await pqCrypto.openEnvelope(
        this.opts.sellerKemDecapsKeyHex,
        request.sealedFundingEnvelope,
      );
      const notice = JSON.parse(Buffer.from(opened).toString('utf8')) as FundedEscrowNotice;
      if (notice.requestId !== request.requestId) {
        throw new Error(`Decrypted funding notice requestId mismatch for ${request.requestId}`);
      }
      buyerPubkeyHex = notice.buyerPubkeyHex;
      buyerChangePkhHex = notice.buyerChangePkhHex;
      hashLockHex = notice.hashLockHex;
      escrowTxId = notice.escrowTxId;
    }

    if (!buyerPubkeyHex || !hashLockHex || !escrowTxId) {
      throw new Error(`Request ${request.requestId} is missing funded escrow metadata`);
    }
    const session =
      (request.offerId ? this.opts.store.getSession(request.offerId) : null) ??
      this.opts.store.getSessionByHashLock(hashLockHex);
    if (!session) {
      throw new Error(`Local preimage session not found for request ${request.requestId}`);
    }
    if (session.hashLockHex !== hashLockHex) {
      throw new Error(`Funding notice hashLock mismatch for offer ${session.offerId}`);
    }

    if (session.status === 'claimed' && session.claimTxId && session.claimTxHex) {
      const updated = await this.reportClaimToIndexer(
        request,
        session.offerId,
        session.claimTxId,
        session.claimTxHex,
        isPrivateFunding,
      );
      return {
        status: 'claimed',
        claimTxId: session.claimTxId,
        claimTxHex: session.claimTxHex,
        request: updated,
      };
    }

    const sellerPubkeyHex = session.sellerBchPubKeyHex || this.opts.sellerBchPublicKeyHex;
    const sellerPrivkeyHex = session.sellerBchPrivKeyHex || this.opts.sellerBchPrivateKeyHex;
    const payoutAddress = session.payoutAddress || this.opts.payoutAddress;

    const escrow = createHashLockEscrow(this.opts.provider, {
      buyerPubkey: buyerPubkeyHex,
      sellerPubkey: sellerPubkeyHex,
      hashLock: session.hashLockHex,
      refundTimeoutBlocks: session.refundTimeoutBlocks,
      ...(buyerChangePkhHex
        ? { priceSats: session.priceSats, buyerChangePkh: buyerChangePkhHex }
        : {}),
    });

    const utxos = await escrow.getUtxos();
    const targetPrice = BigInt(session.priceSats);
    const singleUtxo =
      (escrowTxId
        ? utxos.find((u) => u.txid === escrowTxId && u.satoshis >= targetPrice)
        : null) ?? utxos.find((u) => u.satoshis >= targetPrice);
    let claimUtxos = singleUtxo ? [singleUtxo] : [];
    if (claimUtxos.length === 0 && utxos.length > 0) {
      const sorted = [...utxos].sort((a, b) => (b.satoshis > a.satoshis ? 1 : -1));
      let sum = 0n;
      const picked = [];
      for (const u of sorted) {
        if (picked.length >= MAX_ESCROW_CLAIM_INPUTS) break;
        picked.push(u);
        sum += u.satoshis;
        if (sum >= targetPrice) {
          claimUtxos = picked;
          break;
        }
      }
    }
    if (claimUtxos.length === 0) {
      throw new Error(`No funded UTXO(s) >= ${session.priceSats} sats at ${escrow.address}`);
    }

    const mode = request.purchaseMode;
    if (this.opts.electrumClient && !options?.manualBypassZeroConf) {
      const uniqueTxIds = [...new Set(claimUtxos.map((u) => u.txid))];
      for (const txid of uniqueTxIds) {
        if (mode === 'instant') {
          const safety = await checkZeroConfSafety(this.opts.electrumClient, txid, {
            dsProofWaitMs: this.opts.dsProofWaitMs ?? 3500,
          });
          if (!safety.safe) {
            if (!safety.hasDoubleSpendProof && !safety.allParentInputsConfirmed) {
              const msg =
                'Your wallet spent unconfirmed change — waiting automatically for 1 BCH block confirmation (~10 min) before claiming.';
              const payload = await this.buildWaitingConfirmPayload(request.requestId, msg);
              await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/waiting-confirm`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
              }).catch(() => {});
              return { status: 'waiting_confirmation', message: msg };
            }
            throw new Error(`0-conf safety check rejected escrow: ${safety.reason}`);
          }
        } else {
          const txInfo = (await this.opts.electrumClient.request(
            'blockchain.transaction.get',
            txid,
            true,
          )) as { confirmations?: number };
          if ((txInfo?.confirmations ?? 0) < 1) {
            const msg = 'Waiting for 1 BCH block confirmation (~10 min) before claiming.';
            const payload = await this.buildWaitingConfirmPayload(request.requestId, msg);
            await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/waiting-confirm`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }).catch(() => {});
            return { status: 'waiting_confirmation', message: msg };
          }
        }
      }
    }

    const claimTx = await buildClaimEscrowTx({
      provider: this.opts.provider,
      escrow,
      escrowUtxos: claimUtxos,
      sellerPrivateKey: sellerPrivkeyHex,
      preimage: session.preimageTHex,
      payoutAddress,
      ...(buyerChangePkhHex
        ? { priceSats: session.priceSats, buyerChangePkh: buyerChangePkhHex, network: this.opts.network }
        : {}),
    }).send();

    this.opts.store.markClaimed(session.offerId, claimTx.txid, claimTx.hex);

    const updated = await this.reportClaimToIndexer(
      request,
      session.offerId,
      claimTx.txid,
      claimTx.hex,
      isPrivateFunding,
    );
    return {
      status: 'claimed',
      claimTxId: claimTx.txid,
      claimTxHex: claimTx.hex,
      request: updated,
    };
  }

  private async handleRequest(request: PurchaseRequestRecord): Promise<void> {
    if (!this.running) return;
    if (this.opts.autoListingFilter && !this.opts.autoListingFilter(request.listingId)) return;
    if (!this.opts.store.getCatalogItem(request.listingId)) return;
    if (this.inFlight.has(request.requestId)) return;

    this.inFlight.add(request.requestId);
    try {
      if (request.status === 'requested') {
        await this.sealOfferForRequest(request);
      } else if (request.status === 'funded' || request.status === 'waiting_confirm') {
        await this.claimFundedRequest(request);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Avoid noisy logs for expected transient polling states
      if (!msg.includes('already in status')) {
        console.warn(`[outbound-seller] request ${request.requestId}: ${msg}`);
      }
    } finally {
      this.inFlight.delete(request.requestId);
    }
  }

  async syncPendingRequests(): Promise<void> {
    if (!this.running) return;
    const res = await fetch(
      `${this.opts.indexerUrl}/api/requests?creatorId=${encodeURIComponent(this.opts.creatorId)}`,
    );
    if (!res.ok) return;
    const data = (await res.json()) as { requests: PurchaseRequestRecord[] };
    for (const req of data.requests) {
      if (req.status === 'requested' || req.status === 'funded' || req.status === 'waiting_confirm') {
        void this.handleRequest(req);
      }
    }
  }

  private async runSseLoop(): Promise<void> {
    while (this.running) {
      const ac = new AbortController();
      this.sseAbort = ac;
      try {
        const res = await fetch(
          `${this.opts.indexerUrl}/api/seller/events?creatorId=${encodeURIComponent(this.opts.creatorId)}`,
          {
            headers: { accept: 'text/event-stream' },
            signal: ac.signal,
          },
        );
        if (!res.ok || !res.body) {
          throw new Error(`SSE connect failed (${res.status})`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let currentEvent = 'message';
        let currentData = '';

        while (this.running) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '');
            if (line === '') {
              if (currentData) {
                if (currentEvent === 'request_created' || currentEvent === 'request_funded') {
                  try {
                    const parsed = JSON.parse(currentData) as { request?: PurchaseRequestRecord };
                    if (parsed.request) {
                      void this.handleRequest(parsed.request);
                    }
                  } catch {
                    // ignore malformed event payload
                  }
                }
              }
              currentEvent = 'message';
              currentData = '';
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const part = line.slice(5).trim();
              currentData = currentData ? `${currentData}\n${part}` : part;
            }
          }
        }
      } catch {
        // Reconnect cleanly after brief backoff if still running
      }
      if (this.running) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
}
