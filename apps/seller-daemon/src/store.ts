import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FiatPricingSpec } from '@hashwick/protocol';

export interface DaemonCatalogItem {
  listingId: string;
  revision: number;
  priceSats: number;
  pricing?: FiatPricingSpec | null;
  fulfillmentMode: 'instant' | 'next-block';
  refundTimeoutBlocks: number;
  kMasterHex: string;
  hMasterHex: string;
  ciphertextSha256: string;
}

export interface SwapSessionRow {
  offerId: string;
  listingId: string;
  /** Storefront base URL this swap session belongs to (null on legacy single-storefront rows). */
  storefrontUrl?: string | null;
  /** Purchase request this session belongs to (persisted so claim tracking can resume). */
  requestId?: string | null;
  preimageTHex: string;
  hashLockHex: string;
  wrappedKeyHex: string;
  priceSats: number;
  refundTimeoutBlocks: number;
  /** Per-offer derived seller BCH keypair (null on legacy sessions using static key). */
  sellerBchPrivKeyHex?: string | null;
  sellerBchPubKeyHex?: string | null;
  /** Per-offer derived payout address (null on legacy sessions using static payoutAddress). */
  payoutAddress?: string | null;
  payoutIndex?: number | null;
  status: 'offered' | 'claimed' | 'failed';
  claimTxId: string | null;
  claimTxHex: string | null;
  /** Escrow address + funding outpoint captured when the claim was broadcast. */
  escrowAddress?: string | null;
  escrowTxId?: string | null;
  /** True once the claim was reported to the indexer exactly once. */
  claimReported?: boolean;
  claimLastBroadcastMs?: number | null;
  claimAttemptCount?: number;
  claimNextAttemptMs?: number | null;
  /** BCH: funding confirmations at claim build time. Kaspa: funding DAA score at claim build time. */
  claimFundingConfirmations?: number | null;
  claimFundingDaaScore?: number | null;
  createdAt: string;
}

export class DaemonStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS catalog (
        listing_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        price_sats INTEGER NOT NULL,
        pricing_json TEXT,
        fulfillment_mode TEXT NOT NULL,
        refund_timeout_blocks INTEGER NOT NULL,
        k_master_hex TEXT NOT NULL,
        h_master_hex TEXT NOT NULL,
        ciphertext_sha256 TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        offer_id TEXT PRIMARY KEY,
        listing_id TEXT NOT NULL,
        preimage_t_hex TEXT NOT NULL,
        hash_lock_hex TEXT NOT NULL,
        wrapped_key_hex TEXT NOT NULL,
        price_sats INTEGER NOT NULL,
        refund_timeout_blocks INTEGER NOT NULL,
        seller_bch_privkey_hex TEXT,
        seller_bch_pubkey_hex TEXT,
        payout_address TEXT,
        payout_index INTEGER,
        request_id TEXT,
        escrow_address TEXT,
        escrow_txid TEXT,
        claim_reported INTEGER NOT NULL DEFAULT 0,
        claim_last_broadcast_ms INTEGER,
        claim_attempt_count INTEGER NOT NULL DEFAULT 0,
        claim_next_attempt_ms INTEGER,
        claim_funding_confirmations INTEGER,
        claim_funding_daa_score INTEGER,
        claim_confirmed INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        claim_txid TEXT,
        claim_tx_hex TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daemon_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const catalogColumns = this.db.prepare(`PRAGMA table_info(catalog)`).all() as Array<{
      name: string;
    }>;
    if (!catalogColumns.some((c) => c.name === 'pricing_json')) {
      this.db.exec(`ALTER TABLE catalog ADD COLUMN pricing_json TEXT`);
    }

    const sessionColumns = this.db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{
      name: string;
    }>;
    const addSessionColumn = (name: string, definition: string): void => {
      if (!sessionColumns.some((c) => c.name === name)) {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`);
      }
    };
    addSessionColumn('seller_bch_privkey_hex', 'TEXT');
    addSessionColumn('seller_bch_pubkey_hex', 'TEXT');
    addSessionColumn('payout_address', 'TEXT');
    addSessionColumn('payout_index', 'INTEGER');
    addSessionColumn('request_id', 'TEXT');
    addSessionColumn('escrow_address', 'TEXT');
    addSessionColumn('escrow_txid', 'TEXT');
    addSessionColumn('claim_reported', 'INTEGER NOT NULL DEFAULT 0');
    addSessionColumn('claim_last_broadcast_ms', 'INTEGER');
    addSessionColumn('claim_attempt_count', 'INTEGER NOT NULL DEFAULT 0');
    addSessionColumn('claim_next_attempt_ms', 'INTEGER');
    addSessionColumn('claim_funding_confirmations', 'INTEGER');
    addSessionColumn('claim_funding_daa_score', 'INTEGER');
    addSessionColumn('claim_confirmed', 'INTEGER NOT NULL DEFAULT 0');
    addSessionColumn('storefront_url', 'TEXT');
  }

  /** Read the current next BIP32 receive index without advancing it. */
  getNextPayoutIndex(): number {
    const row = this.db
      .prepare(`SELECT value FROM daemon_state WHERE key = 'next_payout_index'`)
      .get() as { value: string } | undefined;
    const current = row ? Number(row.value) : 0;
    return Number.isInteger(current) && current >= 0 ? current : 0;
  }

  /** Atomically allocate the next monotonic non-hardened BIP32 receive index for xpub payouts. */
  allocatePayoutIndex(): number {
    const next = this.getNextPayoutIndex();
    this.db
      .prepare(
        `INSERT INTO daemon_state (key, value) VALUES ('next_payout_index', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(next + 1));
    return next;
  }

  /** Persist a claim-time payout address/index onto an existing swap session (idempotent on retry). */
  setSessionPayout(offerId: string, payoutAddress: string, payoutIndex: number | null): void {
    this.db
      .prepare(`UPDATE sessions SET payout_address = ?, payout_index = ? WHERE offer_id = ?`)
      .run(payoutAddress, payoutIndex, offerId);
  }

  close(): void {
    this.db.close();
  }

  upsertCatalogItem(item: DaemonCatalogItem): void {
    this.db
      .prepare(
        `INSERT INTO catalog (
          listing_id, revision, price_sats, pricing_json, fulfillment_mode, refund_timeout_blocks,
          k_master_hex, h_master_hex, ciphertext_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          revision = excluded.revision,
          price_sats = excluded.price_sats,
          pricing_json = excluded.pricing_json,
          fulfillment_mode = excluded.fulfillment_mode,
          refund_timeout_blocks = excluded.refund_timeout_blocks,
          k_master_hex = excluded.k_master_hex,
          h_master_hex = excluded.h_master_hex,
          ciphertext_sha256 = excluded.ciphertext_sha256`,
      )
      .run(
        item.listingId,
        item.revision,
        item.priceSats,
        item.pricing ? JSON.stringify(item.pricing) : null,
        item.fulfillmentMode,
        item.refundTimeoutBlocks,
        item.kMasterHex,
        item.hMasterHex,
        item.ciphertextSha256,
      );
  }

  getCatalogItem(listingId: string): DaemonCatalogItem | null {
    const row = this.db
      .prepare(`SELECT * FROM catalog WHERE listing_id = ?`)
      .get(listingId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapCatalog(row);
  }

  removeCatalogItem(listingId: string): void {
    this.db.prepare(`DELETE FROM catalog WHERE listing_id = ?`).run(listingId);
  }

  listCatalogItems(): DaemonCatalogItem[] {
    const rows = this.db
      .prepare(`SELECT * FROM catalog ORDER BY listing_id ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCatalog(r));
  }

  private mapCatalog(row: Record<string, unknown>): DaemonCatalogItem {
    return {
      listingId: String(row.listing_id),
      revision: Number(row.revision),
      priceSats: Number(row.price_sats),
      pricing: row.pricing_json ? (JSON.parse(String(row.pricing_json)) as FiatPricingSpec) : null,
      fulfillmentMode: String(row.fulfillment_mode) as 'instant' | 'next-block',
      refundTimeoutBlocks: Number(row.refund_timeout_blocks),
      kMasterHex: String(row.k_master_hex),
      hMasterHex: String(row.h_master_hex),
      ciphertextSha256: String(row.ciphertext_sha256),
    };
  }

  createSession(row: Omit<SwapSessionRow, 'status' | 'claimTxId' | 'claimTxHex' | 'createdAt'>): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (
          offer_id, listing_id, storefront_url, request_id, preimage_t_hex, hash_lock_hex, wrapped_key_hex,
          price_sats, refund_timeout_blocks, seller_bch_privkey_hex, seller_bch_pubkey_hex,
          payout_address, payout_index, status, claim_txid, claim_tx_hex, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered', NULL, NULL, ?)`,
      )
      .run(
        row.offerId,
        row.listingId,
        row.storefrontUrl ? row.storefrontUrl.replace(/\/+$/, '') : null,
        row.requestId ?? null,
        row.preimageTHex,
        row.hashLockHex,
        row.wrappedKeyHex,
        row.priceSats,
        row.refundTimeoutBlocks,
        row.sellerBchPrivKeyHex ?? null,
        row.sellerBchPubKeyHex ?? null,
        row.payoutAddress ?? null,
        row.payoutIndex ?? null,
        now,
      );
  }

  getSession(offerId: string): SwapSessionRow | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE offer_id = ?`)
      .get(offerId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  getSessionByHashLock(hashLockHex: string): SwapSessionRow | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE hash_lock_hex = ?`)
      .get(hashLockHex) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  private mapSession(row: Record<string, unknown>): SwapSessionRow {
    const optionalNumber = (value: unknown): number | null =>
      value === null || value === undefined ? null : Number(value);
    return {
      offerId: String(row.offer_id),
      listingId: String(row.listing_id),
      storefrontUrl: row.storefront_url ? String(row.storefront_url) : null,
      requestId: row.request_id ? String(row.request_id) : null,
      preimageTHex: String(row.preimage_t_hex),
      hashLockHex: String(row.hash_lock_hex),
      wrappedKeyHex: String(row.wrapped_key_hex),
      priceSats: Number(row.price_sats),
      refundTimeoutBlocks: Number(row.refund_timeout_blocks),
      sellerBchPrivKeyHex: row.seller_bch_privkey_hex ? String(row.seller_bch_privkey_hex) : null,
      sellerBchPubKeyHex: row.seller_bch_pubkey_hex ? String(row.seller_bch_pubkey_hex) : null,
      payoutAddress: row.payout_address ? String(row.payout_address) : null,
      payoutIndex:
        row.payout_index !== null && row.payout_index !== undefined
          ? Number(row.payout_index)
          : null,
      status: String(row.status) as 'offered' | 'claimed' | 'failed',
      claimTxId: row.claim_txid ? String(row.claim_txid) : null,
      claimTxHex: row.claim_tx_hex ? String(row.claim_tx_hex) : null,
      escrowAddress: row.escrow_address ? String(row.escrow_address) : null,
      escrowTxId: row.escrow_txid ? String(row.escrow_txid) : null,
      claimReported: Number(row.claim_reported ?? 0) !== 0,
      claimLastBroadcastMs: optionalNumber(row.claim_last_broadcast_ms),
      claimAttemptCount: Number(row.claim_attempt_count ?? 0),
      claimNextAttemptMs: optionalNumber(row.claim_next_attempt_ms),
      claimFundingConfirmations: optionalNumber(row.claim_funding_confirmations),
      claimFundingDaaScore: optionalNumber(row.claim_funding_daa_score),
      createdAt: String(row.created_at),
    };
  }

  markClaimed(offerId: string, claimTxId: string, claimTxHex: string): void {
    this.db
      .prepare(`UPDATE sessions SET status = 'claimed', claim_txid = ?, claim_tx_hex = ? WHERE offer_id = ?`)
      .run(claimTxId, claimTxHex, offerId);
  }

  /** Mark a tracked claim as mined/accepted so restarts do not resume rebroadcasting it. */
  markClaimConfirmed(offerId: string): void {
    this.db
      .prepare(`UPDATE sessions SET claim_confirmed = 1 WHERE offer_id = ?`)
      .run(offerId);
  }

  /** Persist claim-tracking state so rebroadcast/report retries survive a daemon restart. */
  updateClaimTracking(
    offerId: string,
    patch: {
      escrowAddress?: string | null;
      escrowTxId?: string | null;
      claimReported?: boolean;
      claimLastBroadcastMs?: number | null;
      claimAttemptCount?: number;
      claimNextAttemptMs?: number | null;
      claimFundingConfirmations?: number | null;
      claimFundingDaaScore?: number | null;
    },
  ): void {
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];
    const add = (column: string, value: string | number | boolean | null | undefined): void => {
      if (value === undefined) return;
      assignments.push(`${column} = ?`);
      values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
    };
    add('escrow_address', patch.escrowAddress);
    add('escrow_txid', patch.escrowTxId);
    add('claim_reported', patch.claimReported);
    add('claim_last_broadcast_ms', patch.claimLastBroadcastMs);
    add('claim_attempt_count', patch.claimAttemptCount);
    add('claim_next_attempt_ms', patch.claimNextAttemptMs);
    add('claim_funding_confirmations', patch.claimFundingConfirmations);
    add('claim_funding_daa_score', patch.claimFundingDaaScore);
    if (assignments.length === 0) return;
    values.push(offerId);
    this.db
      .prepare(`UPDATE sessions SET ${assignments.join(', ')} WHERE offer_id = ?`)
      .run(...values);
  }

  /**
   * Sessions whose claim may still need rebroadcasting or an indexer report retry.
   * When `storefrontUrl` is provided, scopes results to that storefront plus legacy null-URL rows
   * so multiple workers sharing one `DaemonStore` never report each other's claims to the wrong relay.
   */
  listClaimSessions(storefrontUrl?: string): SwapSessionRow[] {
    const normalizedUrl = storefrontUrl?.trim().replace(/\/+$/, '');
    const rows = normalizedUrl
      ? (this.db
          .prepare(
            `SELECT * FROM sessions
             WHERE status = 'claimed' AND claim_confirmed = 0
               AND claim_txid IS NOT NULL AND claim_tx_hex IS NOT NULL
               AND (storefront_url IS NULL OR storefront_url = ?)
             ORDER BY created_at ASC`,
          )
          .all(normalizedUrl) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM sessions
             WHERE status = 'claimed' AND claim_confirmed = 0
               AND claim_txid IS NOT NULL AND claim_tx_hex IS NOT NULL
             ORDER BY created_at ASC`,
          )
          .all() as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapSession(row));
  }
}
