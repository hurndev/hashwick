import { randomUUID } from 'node:crypto';
import type { NetworkProvider } from 'cashscript';
import {
  canonicalHeartbeatBytes,
  canonicalJson,
  canonicalMailboxOfferSubmissionBytes,
  canonicalOfferBytes,
  INSTANT_REFUND_TIMEOUT_BLOCKS,
  pqCrypto,
  sha256Hex,
  type MailboxOfferSubmissionBody,
  type PurchaseRequestRecord,
  type SellerHeartbeatBody,
  type SignedMailboxOfferSubmission,
  type SignedSellerHeartbeat,
  type SignedWrappedOffer,
  type WrappedOfferBody,
} from '@hashwick/protocol';
import {
  buildClaimEscrowTx,
  checkZeroConfSafety,
  createHashLockEscrow,
  type ZeroConfElectrumClient,
} from '@hashwick/contracts';
import type { DaemonStore } from './store.js';

export interface OutboundSellerWorkerOptions {
  indexerUrl: string;
  store: DaemonStore;
  provider: NetworkProvider;
  electrumClient?: ZeroConfElectrumClient;
  dsProofWaitMs?: number;
  creatorId: string;
  creatorPublicKeyHex: string;
  creatorSecretKeyHex: string;
  sellerBchPrivateKeyHex: string;
  sellerBchPublicKeyHex: string;
  payoutAddress: string;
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

  constructor(private readonly opts: OutboundSellerWorkerOptions) {}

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
   * Generate `(h_t, e, pi_wrap)` locally, sign with ML-DSA-65, seal strictly to the buyer's
   * `ML-KEM-768` encapsulation key, and post the opaque envelope to the blind indexer mailbox.
   */
  async sealOfferForRequest(request: PurchaseRequestRecord): Promise<PurchaseRequestRecord> {
    const item = this.opts.store.getCatalogItem(request.listingId);
    if (!item) {
      throw new Error(`Listing "${request.listingId}" master key not found on this seller device`);
    }

    const purchaseMode = request.purchaseMode;
    const refundTimeoutBlocks =
      purchaseMode === 'instant' ? INSTANT_REFUND_TIMEOUT_BLOCKS : item.refundTimeoutBlocks;
    const proven = await pqCrypto.proveWrap({ kMasterHex: item.kMasterHex });
    const offerId = randomUUID();
    const offerBody: WrappedOfferBody = {
      version: 1,
      offerId,
      listingId: item.listingId,
      revision: item.revision,
      hashLockHex: proven.h_t_hex,
      wrappedKeyHex: proven.e_hex,
      piWrapHex: proven.pi_wrap_hex,
      sellerBchPubkeyHex: this.opts.sellerBchPublicKeyHex,
      priceSats: item.priceSats,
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

    // Save preimage locally BEFORE publishing offer so claim is always recoverable
    this.opts.store.createSession({
      offerId,
      listingId: item.listingId,
      preimageTHex: proven.preimage_t_hex,
      hashLockHex: proven.h_t_hex,
      wrappedKeyHex: proven.e_hex,
      priceSats: item.priceSats,
      refundTimeoutBlocks,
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

  /**
   * Verify on-chain BCH escrow safety (0-conf DSProof or 1-conf), broadcast `claim(t)` directly
   * to the seller's cold payout address, and report `claimTxHex` to the indexer mailbox.
   */
  async claimFundedRequest(
    request: PurchaseRequestRecord,
    options?: { manualBypassZeroConf?: boolean },
  ): Promise<
    | { status: 'claimed'; claimTxId: string; claimTxHex: string; request: PurchaseRequestRecord }
    | { status: 'waiting_confirmation'; message: string }
  > {
    if (!request.buyerPubkeyHex || !request.hashLockHex || !request.escrowTxId) {
      throw new Error(`Request ${request.requestId} is missing funded escrow metadata`);
    }
    const item = this.opts.store.getCatalogItem(request.listingId);
    const session =
      (request.offerId ? this.opts.store.getSession(request.offerId) : null) ??
      this.opts.store.getSessionByHashLock(request.hashLockHex);
    if (!session) {
      throw new Error(`Local preimage session not found for request ${request.requestId}`);
    }

    if (session.status === 'claimed' && session.claimTxId && session.claimTxHex) {
      const res = await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimTxId: session.claimTxId, claimTxHex: session.claimTxHex }),
      });
      const json = (await res.json()) as { request?: PurchaseRequestRecord };
      return {
        status: 'claimed',
        claimTxId: session.claimTxId,
        claimTxHex: session.claimTxHex,
        request: json.request ?? request,
      };
    }

    const escrow = createHashLockEscrow(this.opts.provider, {
      buyerPubkey: request.buyerPubkeyHex,
      sellerPubkey: this.opts.sellerBchPublicKeyHex,
      hashLock: session.hashLockHex,
      refundTimeoutBlocks: session.refundTimeoutBlocks,
    });

    const utxos = await escrow.getUtxos();
    const targetUtxo = utxos.find(
      (u) =>
        u.satoshis >= BigInt(session.priceSats) &&
        (!request.escrowTxId || u.txid === request.escrowTxId),
    );
    if (!targetUtxo) {
      throw new Error(`No funded UTXO >= ${session.priceSats} sats at ${escrow.address}`);
    }

    const mode = request.purchaseMode;
    if (this.opts.electrumClient && !options?.manualBypassZeroConf) {
      if (mode === 'instant') {
        const safety = await checkZeroConfSafety(this.opts.electrumClient, targetUtxo.txid, {
          dsProofWaitMs: this.opts.dsProofWaitMs ?? 3500,
        });
        if (!safety.safe) {
          if (!safety.hasDoubleSpendProof && !safety.allParentInputsConfirmed) {
            const msg =
              'Your wallet spent unconfirmed change — waiting automatically for 1 BCH block confirmation (~10 min) before claiming.';
            await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/waiting-confirm`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ statusNote: msg }),
            }).catch(() => {});
            return { status: 'waiting_confirmation', message: msg };
          }
          throw new Error(`0-conf safety check rejected escrow: ${safety.reason}`);
        }
      } else {
        const txInfo = (await this.opts.electrumClient.request(
          'blockchain.transaction.get',
          targetUtxo.txid,
          true,
        )) as { confirmations?: number };
        if ((txInfo?.confirmations ?? 0) < 1) {
          const msg = 'Waiting for 1 BCH block confirmation (~10 min) before claiming.';
          await fetch(`${this.opts.indexerUrl}/api/requests/${request.requestId}/waiting-confirm`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ statusNote: msg }),
          }).catch(() => {});
          return { status: 'waiting_confirmation', message: msg };
        }
      }
    }

    const claimTx = await buildClaimEscrowTx({
      provider: this.opts.provider,
      escrow,
      escrowUtxo: targetUtxo,
      sellerPrivateKey: this.opts.sellerBchPrivateKeyHex,
      preimage: session.preimageTHex,
      payoutAddress: this.opts.payoutAddress,
    }).send();

    this.opts.store.markClaimed(session.offerId, claimTx.txid, claimTx.hex);

    const reportRes = await fetch(
      `${this.opts.indexerUrl}/api/requests/${request.requestId}/claim`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimTxId: claimTx.txid, claimTxHex: claimTx.hex }),
      },
    );
    const reportJson = (await reportRes.json()) as {
      request?: PurchaseRequestRecord;
      error?: string;
    };
    if (!reportRes.ok || !reportJson.request) {
      throw new Error(reportJson.error ?? `Failed to record claim on indexer (${reportRes.status})`);
    }
    return {
      status: 'claimed',
      claimTxId: claimTx.txid,
      claimTxHex: claimTx.hex,
      request: reportJson.request,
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
