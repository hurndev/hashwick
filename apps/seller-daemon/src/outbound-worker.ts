import { randomUUID } from 'node:crypto';
import type { NetworkProvider } from 'cashscript';
import {
  canonicalDirectInvoiceBytes,
  canonicalHeartbeatBytes,
  canonicalJson,
  canonicalListingBytes,
  canonicalMailboxClaimSubmissionBytes,
  canonicalMailboxOfferSubmissionBytes,
  canonicalOfferBytes,
  deriveListingMasterKeyHex,
  hoursToChainRefundTimeout,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  KASPA_INSTANT_REFUND_TIMEOUT_DAA,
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
  type SignedCreatorProfile,
  type SignedDirectPaymentInvoice,
  type SignedListing,
  type SignedMailboxClaimSubmission,
  type SignedMailboxOfferSubmission,
  type HashwickChain,
  type HashwickNetwork,
  type SignedSellerHeartbeat,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import {
  buildClaimEscrowTx,
  buildKaspaClaimTx,
  checkZeroConfSafety,
  createHashLockEscrow,
  deriveKaspaEscrowAddress,
  deriveKaspaPayoutAddressFromXpub,
  derivePayoutAddressFromXpub,
  derivePerOfferKaspaSellerKeypair,
  derivePerOfferSellerKeypair,
  isValidHdXpub,
  kaspaKeypairFromPrivateKey,
  kaspaTxToRestModel,
  MAX_ESCROW_CLAIM_INPUTS,
  type BchNetwork,
  type KaspaNetwork,
  type KaspaRestClient,
  type KaspaUtxo,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import type { DaemonCatalogItem, DaemonStore, SwapSessionRow } from './store.js';

/** Kaspa runs at 10 BPS (10 DAA scores/sec): 1 hour ≈ 36,000 DAA scores. */
export const KASPA_DEFAULT_REFUND_TIMEOUT_DAA = 36_000;
/** Values at/above this are treated as explicit Kaspa DAA-score timeouts rather than BCH blocks. */
export const KASPA_MIN_REFUND_TIMEOUT_DAA = 300;

/** Resolve a Kaspa HTLC relative timeout in DAA scores from a listing's configured timeout. */
export function resolveKaspaRefundTimeoutDaa(
  configured: number,
  minDaa: number = KASPA_MIN_REFUND_TIMEOUT_DAA,
): number {
  if (
    Number.isInteger(configured) &&
    configured >= minDaa &&
    configured > 0 &&
    configured <= 0xffffffff
  ) {
    return configured;
  }
  return KASPA_DEFAULT_REFUND_TIMEOUT_DAA;
}

export interface OutboundSellerWorkerOptions {
  indexerUrl: string;
  store: DaemonStore;
  /** BCH chain provider. Required for `chain === 'bch'`; unused in Kaspa mode. */
  provider?: NetworkProvider;
  /** Kaspa REST client used when `chain === 'kaspa'`. */
  kaspaClient?: KaspaRestClient;
  /** Settlement chain (default `'bch'`, preserving existing behavior). */
  chain?: HashwickChain;
  electrumClient?: ZeroConfElectrumClient;
  dsProofWaitMs?: number;
  creatorId: string;
  creatorPublicKeyHex: string;
  creatorSecretKeyHex: string;
  /** Root 0-balance BCH key used to derive unique per-offer escrow signing keys. */
  sellerBchPrivateKeyHex: string;
  sellerBchPublicKeyHex: string;
  /**
   * Root Kaspa claim key used to derive unique per-offer BIP-340 Schnorr escrow keys.
   * Falls back to `sellerBchPrivateKeyHex` when omitted.
   */
  sellerKaspaPrivateKeyHex?: string;
  sellerKaspaPublicKeyHex?: string;
  /** Fallback cold payout address (BCH CashAddress or Kaspa address). */
  payoutAddress: string;
  /** Optional watch-only BIP32 xpub/tpub for deriving a fresh payout address per offer. */
  payoutXpub?: string;
  /** `chipnet`/`mainnet` for BCH; `testnet-10`/`mainnet` for Kaspa. */
  network?: HashwickNetwork;
  /** Override the minimum value treated as an explicit Kaspa DAA timeout (default 300). */
  kaspaMinRefundTimeoutDaa?: number;
  /** Short retry loop for Kaspa REST UTXO indexing lag (default 5 attempts). */
  kaspaUtxoRetryAttempts?: number;
  /** Delay between Kaspa UTXO retries (default 1000ms). */
  kaspaUtxoRetryDelayMs?: number;
  /** Optional ML-KEM-768 keypair for decrypting buyer-encrypted funding notices. */
  sellerKemEncapsKeyHex?: string;
  sellerKemDecapsKeyHex?: string;
  defaultMode?: 'instant' | 'next-block';
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  /** How often to reconcile the local catalog with the creator's live indexer listings (default 20s). */
  catalogSyncIntervalMs?: number;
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
  private catalogSyncTimer: ReturnType<typeof setInterval> | null = null;
  private sseAbort: AbortController | null = null;
  private readonly inFlight = new Set<string>();
  private readonly presenceClientId = `daemon-${randomUUID()}`;
  /** Listings this worker discovered from the indexer (safe to prune when they disappear). */
  private readonly autoSyncedIds = new Set<string>();
  private catalogSyncInFlight: Promise<{ added: number; updated: number; removed: number }> | null =
    null;
  private cachedRates: { bchPerCurrency: Record<FiatCurrencyCode, number>; fetchedAtMs: number } | null =
    null;

  constructor(private readonly opts: OutboundSellerWorkerOptions) {}

  private get chain(): HashwickChain {
    return this.opts.chain ?? 'bch';
  }

  private get bchNetwork(): BchNetwork {
    return this.opts.network === 'mainnet' ? 'mainnet' : 'chipnet';
  }

  private get kaspaNetwork(): KaspaNetwork {
    return this.opts.network === 'mainnet' ? 'mainnet' : 'testnet-10';
  }

  /** Root Kaspa claim secret; falls back to the BCH claim secret when only that is configured. */
  private kaspaRootPrivateKeyHex(): string {
    if (this.opts.sellerKaspaPrivateKeyHex) return this.opts.sellerKaspaPrivateKeyHex;
    return kaspaKeypairFromPrivateKey(this.opts.sellerBchPrivateKeyHex, this.kaspaNetwork)
      .privateKeyHex;
  }

  private kaspaRootPublicKeyHex(): string {
    if (this.opts.sellerKaspaPublicKeyHex) return this.opts.sellerKaspaPublicKeyHex;
    if (this.opts.sellerKaspaPrivateKeyHex) {
      return kaspaKeypairFromPrivateKey(
        this.opts.sellerKaspaPrivateKeyHex,
        this.kaspaNetwork,
      ).publicKeyHex;
    }
    return kaspaKeypairFromPrivateKey(this.opts.sellerBchPrivateKeyHex, this.kaspaNetwork)
      .publicKeyHex;
  }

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

  /**
   * Export-once catalog reconciliation.
   *
   * Fetches every listing published by this creator identity and ensures the local
   * `DaemonStore` contains the deterministic `K_master` for it. The indexer is treated as
   * untrusted: every row's ML-DSA-65 creator signature is verified before its contents are
   * allowed anywhere near the local keyring.
   */
  async syncCreatorCatalog(): Promise<{ added: number; updated: number; removed: number }> {
    if (this.catalogSyncInFlight) return this.catalogSyncInFlight;
    const run = this.performCatalogSync().finally(() => {
      if (this.catalogSyncInFlight === run) this.catalogSyncInFlight = null;
    });
    this.catalogSyncInFlight = run;
    return run;
  }

  private async performCatalogSync(): Promise<{
    added: number;
    updated: number;
    removed: number;
  }> {
    const result = { added: 0, updated: 0, removed: 0 };
    interface SyncedListingRow {
      signedListing?: SignedListing;
      creatorProfile?: SignedCreatorProfile | null;
    }
    let rows: SyncedListingRow[];
    try {
      // `includeAutoHidden=true` keeps auto-hidden listings in the local keyring/catalog so
      // already-funded escrows can still be claimed; a live heartbeat restores them publicly.
      const res = await fetch(
        `${this.opts.indexerUrl}/api/listings?creatorId=${encodeURIComponent(this.opts.creatorId)}&includeAutoHidden=true`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!res.ok) return result;
      const data = (await res.json()) as { listings?: SyncedListingRow[] };
      if (!Array.isArray(data.listings)) return result;
      rows = data.listings.filter((row) => Boolean(row.signedListing?.body));
    } catch {
      // Transient network failure: keep the existing catalog untouched.
      return result;
    }

    const seenIds = new Set<string>();
    const fulfillmentMode = this.opts.defaultMode ?? 'instant';

    for (const row of rows) {
      const listing = row.signedListing!;
      const body = listing.body;
      if (!body?.listingId) continue;
      if (listing.creatorPublicKeyHex !== this.opts.creatorPublicKeyHex) continue;

      // Even a compromised indexer cannot trick the daemon into serving an unauthorized listing.
      const sigCheck = await pqCrypto
        .verifySignature(
          listing.creatorPublicKeyHex,
          canonicalListingBytes(body),
          listing.signatureHex,
        )
        .catch(() => null);
      if (!sigCheck?.valid) continue;
      if (sigCheck.creator_id !== this.opts.creatorId) continue;

      if (body.isFreeRelease || body.priceSats === 0) continue;
      if (body.status !== 'active') continue;

      const commitment = String(body.masterKeyCommitment ?? '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(commitment)) continue;

      const existing = this.opts.store.getCatalogItem(body.listingId);
      let kMasterHex: string | null = null;

      // Preserve pre-existing random-key listings already exported to this device.
      if (existing?.kMasterHex) {
        try {
          if (sha256Hex(Buffer.from(existing.kMasterHex, 'hex')) === commitment) {
            kMasterHex = existing.kMasterHex;
          }
        } catch {
          kMasterHex = null;
        }
      }

      // Otherwise derive deterministically from the creator identity + listing ID.
      if (!kMasterHex) {
        let derived: string;
        try {
          derived = deriveListingMasterKeyHex(this.opts.creatorSecretKeyHex, body.listingId);
        } catch {
          continue;
        }
        if (sha256Hex(Buffer.from(derived, 'hex')) === commitment) {
          kMasterHex = derived;
        }
      }
      // Legacy listing encrypted with a key that is neither exported nor derivable.
      if (!kMasterHex) continue;

      // A creator-specified `manualRefundHours` (from the global profile) wins over the
      // per-listing fallback; otherwise keep the listing's own `refundTimeoutBlocks`.
      const manualRefundHours = row.creatorProfile?.body?.manualRefundHours;
      const refundTimeoutBlocks =
        typeof manualRefundHours === 'number' &&
        Number.isInteger(manualRefundHours) &&
        manualRefundHours > 0
          ? hoursToChainRefundTimeout(manualRefundHours, this.chain)
          : Number(body.fulfillment?.refundTimeoutBlocks ?? 144);
      const pricing = body.pricing ?? null;
      const changed =
        !existing ||
        existing.revision !== body.revision ||
        existing.priceSats !== body.priceSats ||
        canonicalJson(existing.pricing ?? null) !== canonicalJson(pricing) ||
        existing.refundTimeoutBlocks !== refundTimeoutBlocks ||
        existing.kMasterHex !== kMasterHex ||
        existing.hMasterHex !== commitment ||
        existing.ciphertextSha256 !== body.archive.sha256 ||
        existing.fulfillmentMode !== fulfillmentMode;

      if (changed) {
        this.opts.store.upsertCatalogItem({
          listingId: body.listingId,
          revision: body.revision,
          priceSats: body.priceSats,
          pricing,
          refundTimeoutBlocks,
          kMasterHex,
          hMasterHex: commitment,
          ciphertextSha256: body.archive.sha256,
          fulfillmentMode,
        });
        if (existing) result.updated += 1;
        else result.added += 1;
      }

      seenIds.add(body.listingId);
      this.autoSyncedIds.add(body.listingId);
    }

    // Only prune items this worker itself discovered. Manually seeded local catalog entries
    // (and listings not yet visible on the indexer) are never deleted implicitly.
    for (const item of this.opts.store.listCatalogItems()) {
      if (seenIds.has(item.listingId)) continue;
      if (!this.autoSyncedIds.has(item.listingId)) continue;
      this.opts.store.removeCatalogItem(item.listingId);
      this.autoSyncedIds.delete(item.listingId);
      result.removed += 1;
    }

    if (result.added > 0 || result.updated > 0 || result.removed > 0) {
      await this.sendHeartbeat(false).catch(() => {});
    }
    return result;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Export-once: pull every existing listing (encrypted with our deterministic keys)
    // before the first heartbeat so already-published catalog items flip to Instant at once.
    await this.syncCreatorCatalog().catch(() => {});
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

    const catalogMs = this.opts.catalogSyncIntervalMs ?? 20_000;
    this.catalogSyncTimer = setInterval(() => {
      void this.syncCreatorCatalog().catch(() => {});
    }, catalogMs);
    this.catalogSyncTimer.unref();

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
    if (this.catalogSyncTimer) {
      clearInterval(this.catalogSyncTimer);
      this.catalogSyncTimer = null;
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
      clientId: this.presenceClientId,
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
      signal: AbortSignal.timeout(10_000),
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
    const isKaspa = this.chain === 'kaspa';
    let offerPayoutAddress = this.opts.payoutAddress;
    let payoutIndex: number | null = null;
    if (this.opts.payoutXpub && isValidHdXpub(this.opts.payoutXpub)) {
      payoutIndex = this.opts.store.allocatePayoutIndex();
      offerPayoutAddress = isKaspa
        ? deriveKaspaPayoutAddressFromXpub(this.opts.payoutXpub, payoutIndex, this.kaspaNetwork)
        : derivePayoutAddressFromXpub(this.opts.payoutXpub, payoutIndex, this.bchNetwork);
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
    // Kaspa timeouts are expressed in DAA scores (10/sec), not BCH blocks.
    const refundTimeoutBlocks = isKaspa
      ? purchaseMode === 'instant'
        ? KASPA_INSTANT_REFUND_TIMEOUT_DAA
        : resolveKaspaRefundTimeoutDaa(
            item.refundTimeoutBlocks,
            this.opts.kaspaMinRefundTimeoutDaa ?? KASPA_MIN_REFUND_TIMEOUT_DAA,
          )
      : purchaseMode === 'instant'
        ? INSTANT_REFUND_TIMEOUT_BLOCKS
        : item.refundTimeoutBlocks;
    const proven = await pqCrypto.proveWrap({ kMasterHex: item.kMasterHex });
    const offerId = randomUUID();
    const perOfferKey = isKaspa
      ? derivePerOfferKaspaSellerKeypair(
          this.kaspaRootPrivateKeyHex(),
          offerId,
          this.kaspaNetwork,
        )
      : derivePerOfferSellerKeypair(this.opts.sellerBchPrivateKeyHex, offerId, this.bchNetwork);
    // Kaspa offers carry the 64-hex x-only Schnorr key both in the legacy field (for existing
    // buyers) and in an explicit `sellerPubkeyHex` field (for chain-aware buyers).
    type ChainAwareOfferBody = WrappedOfferBody & { sellerPubkeyHex?: string };
    const offerBody: ChainAwareOfferBody = {
      version: 1,
      offerId,
      listingId: item.listingId,
      revision: item.revision,
      hashLockHex: proven.h_t_hex,
      wrappedKeyHex: proven.e_hex,
      piWrapHex: proven.pi_wrap_hex,
      sellerBchPubkeyHex: perOfferKey.publicKeyHex,
      ...(isKaspa ? { sellerPubkeyHex: perOfferKey.publicKeyHex } : {}),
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
    preimageTHex?: string,
  ): Promise<PurchaseRequestRecord> {
    let payload: unknown;
    if (useBlindSealedClaim) {
      const notice: ClaimedEscrowNotice & { preimageTHex?: string } = {
        version: 1,
        requestId: request.requestId,
        offerId,
        claimTxId,
        claimTxHex,
        ...(preimageTHex ? { preimageTHex } : {}),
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
      payload = { claimTxId, claimTxHex, ...(preimageTHex ? { preimageTHex } : {}) };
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

    if (this.chain === 'kaspa') {
      return this.claimFundedKaspaRequest({
        request,
        session,
        buyerPubkeyHex,
        escrowTxId,
        isPrivateFunding,
      });
    }

    const provider = this.opts.provider;
    if (!provider) {
      throw new Error('A BCH NetworkProvider is required when chain is "bch"');
    }
    const sellerPubkeyHex = session.sellerBchPubKeyHex || this.opts.sellerBchPublicKeyHex;
    const sellerPrivkeyHex = session.sellerBchPrivKeyHex || this.opts.sellerBchPrivateKeyHex;
    const payoutAddress = session.payoutAddress || this.opts.payoutAddress;

    const escrow = createHashLockEscrow(provider, {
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
      provider,
      escrow,
      escrowUtxos: claimUtxos,
      sellerPrivateKey: sellerPrivkeyHex,
      preimage: session.preimageTHex,
      payoutAddress,
      ...(buyerChangePkhHex
        ? { priceSats: session.priceSats, buyerChangePkh: buyerChangePkhHex, network: this.bchNetwork }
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

  /**
   * Kaspa REST UTXOs can lag the indexer's SSE notification by a few seconds. Poll briefly so a
   * fresh funding transaction is picked up without waiting for the next full sync cycle.
   */
  private async fetchKaspaUtxosWithRetry(
    client: KaspaRestClient,
    address: string,
    minimum = 1,
  ): Promise<KaspaUtxo[]> {
    const attempts = Math.max(1, this.opts.kaspaUtxoRetryAttempts ?? 5);
    const delayMs = Math.max(0, this.opts.kaspaUtxoRetryDelayMs ?? 1000);
    let utxos: KaspaUtxo[] = [];
    for (let attempt = 0; attempt < attempts; attempt++) {
      utxos = await client.getUtxos(address);
      if (utxos.length >= minimum) return utxos;
      if (attempt + 1 < attempts && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return utxos;
  }

  /** Verify every claim input is accepted on-chain; otherwise emit a signed waiting-confirm. */
  private async ensureKaspaEscrowAccepted(
    client: KaspaRestClient,
    requestId: string,
    utxos: KaspaUtxo[],
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const confirmed = new Set<string>();
    const unconfirmed = new Set<string>();
    for (const utxo of utxos) {
      const txid = utxo.outpoint.transactionId;
      const score = utxo.utxoEntry.blockDaaScore;
      if (score !== undefined && score !== null && Number.isFinite(Number(score))) {
        confirmed.add(txid);
      } else if (!confirmed.has(txid)) {
        unconfirmed.add(txid);
      }
    }
    const pending = [...unconfirmed].filter((txid) => !confirmed.has(txid));
    if (pending.length === 0) return { ok: true };

    try {
      const acceptance = await client.getTransactionAcceptance(pending);
      for (const entry of acceptance ?? []) {
        const txid = entry.transactionId;
        if (entry.accepted && txid && pending.includes(txid)) confirmed.add(txid);
      }
    } catch {
      // Treat an unavailable acceptance endpoint as "not yet accepted" and retry next cycle.
    }
    if (pending.every((txid) => confirmed.has(txid))) return { ok: true };

    const message =
      'Kaspa escrow transaction detected — waiting for on-chain acceptance (~1–10s) before claiming.';
    const payload = await this.buildWaitingConfirmPayload(requestId, message);
    await fetch(`${this.opts.indexerUrl}/api/requests/${requestId}/waiting-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
    return { ok: false, message };
  }

  /** Build, fee-estimate, broadcast, and report a Kaspa P2SH HashLockEscrow claim. */
  private async claimFundedKaspaRequest(params: {
    request: PurchaseRequestRecord;
    session: SwapSessionRow;
    buyerPubkeyHex: string;
    escrowTxId?: string | null;
    isPrivateFunding: boolean;
  }): Promise<
    | { status: 'claimed'; claimTxId: string; claimTxHex: string; request: PurchaseRequestRecord }
    | { status: 'waiting_confirmation'; message: string }
  > {
    const { request, session, buyerPubkeyHex, escrowTxId, isPrivateFunding } = params;
    const kaspaClient = this.opts.kaspaClient;
    if (!kaspaClient) {
      throw new Error('A KaspaRestClient is required when chain is "kaspa"');
    }
    const sellerPubkeyHex = session.sellerBchPubKeyHex || this.kaspaRootPublicKeyHex();
    const sellerPrivateKeyHex = session.sellerBchPrivKeyHex || this.kaspaRootPrivateKeyHex();
    const payoutAddress = session.payoutAddress || this.opts.payoutAddress;
    if (!payoutAddress) {
      throw new Error('A Kaspa payout address is required to claim escrow funds');
    }

    const normalizedBuyerPubkeyHex =
      buyerPubkeyHex.length === 66 ? buyerPubkeyHex.slice(2) : buyerPubkeyHex;
    const normalizedSellerPubkeyHex =
      sellerPubkeyHex.length === 66 ? sellerPubkeyHex.slice(2) : sellerPubkeyHex;
    const escrow = deriveKaspaEscrowAddress({
      buyerPubkeyHex: normalizedBuyerPubkeyHex,
      sellerPubkeyHex: normalizedSellerPubkeyHex,
      hashLockHex: session.hashLockHex,
      refundTimeoutDaaScores: session.refundTimeoutBlocks,
      network: this.kaspaNetwork,
    });

    const utxos = await this.fetchKaspaUtxosWithRetry(kaspaClient, escrow.escrowAddress);
    const targetPrice = BigInt(session.priceSats);
    const amountOf = (utxo: KaspaUtxo): bigint => BigInt(utxo.utxoEntry.amount);

    const matchingSingle = escrowTxId
      ? utxos.find(
          (utxo) =>
            utxo.outpoint.transactionId === escrowTxId && amountOf(utxo) >= targetPrice,
        )
      : null;
    let claimUtxos = matchingSingle ? [matchingSingle] : [];
    if (claimUtxos.length === 0) {
      const sorted = [...utxos].sort((a, b) => (amountOf(b) > amountOf(a) ? 1 : -1));
      let sum = 0n;
      const picked: KaspaUtxo[] = [];
      for (const utxo of sorted) {
        if (picked.length >= MAX_ESCROW_CLAIM_INPUTS) break;
        picked.push(utxo);
        sum += amountOf(utxo);
        if (sum >= targetPrice) {
          claimUtxos = picked;
          break;
        }
      }
    }
    if (claimUtxos.length === 0) {
      throw new Error(
        `No funded Kaspa UTXO(s) >= ${session.priceSats} sompi at ${escrow.escrowAddress}`,
      );
    }
    const totalIn = claimUtxos.reduce((sum, utxo) => sum + amountOf(utxo), 0n);
    if (totalIn < targetPrice) {
      throw new Error(
        `Funded Kaspa amount (${totalIn} sompi) is below the offer price (${session.priceSats} sompi)`,
      );
    }

    const acceptance = await this.ensureKaspaEscrowAccepted(
      kaspaClient,
      request.requestId,
      claimUtxos,
    );
    if (!acceptance.ok) {
      return { status: 'waiting_confirmation', message: acceptance.message };
    }

    const buildParams = {
      utxos: claimUtxos,
      redeemScriptHex: escrow.redeemScriptHex,
      sellerPrivateKeyHex,
      preimageHex: session.preimageTHex,
      payoutAddress,
    };
    const draftClaim = buildKaspaClaimTx({ ...buildParams, feeSompi: 50_000n });
    let feeSompi = 50_000n;
    try {
      const estimate = await kaspaClient.estimateFeeForTransaction(draftClaim.transaction);
      if (estimate.feeSompi > 0n) feeSompi = estimate.feeSompi;
    } catch {
      // Offline/mocked REST failures fall back to the conservative 50,000 sompi floor.
    }
    if (totalIn <= feeSompi) {
      throw new Error(
        `Kaspa escrow amount (${totalIn} sompi) cannot cover the estimated ${feeSompi} sompi fee`,
      );
    }

    const builtClaim = buildKaspaClaimTx({ ...buildParams, feeSompi });
    const finalClaim = { ...builtClaim, request: builtClaim.transaction };
    await kaspaClient.submitTransaction(finalClaim.request);
    const claimTxHex = JSON.stringify(kaspaTxToRestModel(finalClaim.transaction));

    this.opts.store.markClaimed(session.offerId, finalClaim.txid, claimTxHex);

    const updated = await this.reportClaimToIndexer(
      request,
      session.offerId,
      finalClaim.txid,
      claimTxHex,
      isPrivateFunding,
      session.preimageTHex,
    );
    return {
      status: 'claimed',
      claimTxId: finalClaim.txid,
      claimTxHex,
      request: updated,
    };
  }

  private async handleRequest(request: PurchaseRequestRecord): Promise<void> {
    if (!this.running) return;
    if (this.opts.autoListingFilter && !this.opts.autoListingFilter(request.listingId)) return;
    if (!this.opts.store.getCatalogItem(request.listingId)) {
      // Brand-new listing requested before the next periodic sync: reconcile immediately.
      await this.syncCreatorCatalog().catch(() => {});
    }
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
                } else if (currentEvent === 'listing_updated') {
                  let removedInEvent = false;
                  try {
                    const parsed = JSON.parse(currentData) as {
                      listingId?: string;
                      status?: string;
                      approvalStatus?: string;
                    };
                    if (
                      parsed.listingId &&
                      (parsed.status === 'delisted' || parsed.approvalStatus === 'rejected')
                    ) {
                      if (this.opts.store.getCatalogItem(parsed.listingId)) {
                        this.opts.store.removeCatalogItem(parsed.listingId);
                        removedInEvent = true;
                      }
                      this.autoSyncedIds.delete(parsed.listingId);
                    }
                  } catch {
                    // ignore malformed event payload
                  }
                  // Reconcile new/approved/re-priced listings immediately, and push a fresh
                  // heartbeat right away when an event explicitly removed a delisted/rejected item.
                  void this.syncCreatorCatalog()
                    .then(async (syncResult) => {
                      if (
                        removedInEvent &&
                        syncResult.added === 0 &&
                        syncResult.updated === 0 &&
                        syncResult.removed === 0
                      ) {
                        await this.sendHeartbeat(false).catch(() => {});
                      }
                    })
                    .catch(() => {});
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
