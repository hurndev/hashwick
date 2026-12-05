import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface DaemonCatalogItem {
  listingId: string;
  revision: number;
  priceSats: number;
  fulfillmentMode: 'instant' | 'next-block';
  refundTimeoutBlocks: number;
  kMasterHex: string;
  hMasterHex: string;
  ciphertextSha256: string;
}

export interface SwapSessionRow {
  offerId: string;
  listingId: string;
  preimageTHex: string;
  hashLockHex: string;
  wrappedKeyHex: string;
  priceSats: number;
  refundTimeoutBlocks: number;
  status: 'offered' | 'claimed' | 'failed';
  claimTxId: string | null;
  claimTxHex: string | null;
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
        status TEXT NOT NULL,
        claim_txid TEXT,
        claim_tx_hex TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  upsertCatalogItem(item: DaemonCatalogItem): void {
    this.db
      .prepare(
        `INSERT INTO catalog (
          listing_id, revision, price_sats, fulfillment_mode, refund_timeout_blocks,
          k_master_hex, h_master_hex, ciphertext_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          revision = excluded.revision,
          price_sats = excluded.price_sats,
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
          offer_id, listing_id, preimage_t_hex, hash_lock_hex, wrapped_key_hex,
          price_sats, refund_timeout_blocks, status, claim_txid, claim_tx_hex, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'offered', NULL, NULL, ?)`,
      )
      .run(
        row.offerId,
        row.listingId,
        row.preimageTHex,
        row.hashLockHex,
        row.wrappedKeyHex,
        row.priceSats,
        row.refundTimeoutBlocks,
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
    return {
      offerId: String(row.offer_id),
      listingId: String(row.listing_id),
      preimageTHex: String(row.preimage_t_hex),
      hashLockHex: String(row.hash_lock_hex),
      wrappedKeyHex: String(row.wrapped_key_hex),
      priceSats: Number(row.price_sats),
      refundTimeoutBlocks: Number(row.refund_timeout_blocks),
      status: String(row.status) as 'offered' | 'claimed' | 'failed',
      claimTxId: row.claim_txid ? String(row.claim_txid) : null,
      claimTxHex: row.claim_tx_hex ? String(row.claim_tx_hex) : null,
      createdAt: String(row.created_at),
    };
  }

  markClaimed(offerId: string, claimTxId: string, claimTxHex: string): void {
    this.db
      .prepare(`UPDATE sessions SET status = 'claimed', claim_txid = ?, claim_tx_hex = ? WHERE offer_id = ?`)
      .run(claimTxId, claimTxHex, offerId);
  }
}
