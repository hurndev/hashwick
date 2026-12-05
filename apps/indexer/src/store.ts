import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ProofOfPurchaseReport,
  SignedListing,
  SignedWrappedOffer,
} from '@hashwick/protocol';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface StoredListingRow {
  listingId: string;
  creatorId: string;
  revision: number;
  status: 'active' | 'delisted';
  approvalStatus: ApprovalStatus;
  anchorTxId: string;
  feePaidSats: number;
  listingSha256: string;
  signedListing: SignedListing;
  createdAt: string;
  updatedAt: string;
}

export interface StoredOrderRow {
  orderId: string;
  listingId: string;
  offerId: string;
  escrowAddress: string;
  escrowTxId: string;
  escrowVout: number;
  buyerPubkeyHex: string;
  hashLockHex: string;
  amountSats: number;
  refundTimeoutBlocks: number;
  status: 'funded' | 'claimed' | 'refunded';
  claimTxId: string | null;
  claimTxHex: string | null;
  createdAt: string;
}

export class IndexerStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS listings (
        listing_id TEXT PRIMARY KEY,
        creator_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        approval_status TEXT NOT NULL,
        anchor_txid TEXT NOT NULL,
        fee_paid_sats INTEGER NOT NULL,
        listing_sha256 TEXT NOT NULL,
        signed_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS manual_offers (
        offer_id TEXT PRIMARY KEY,
        listing_id TEXT NOT NULL,
        hash_lock_hex TEXT NOT NULL,
        status TEXT NOT NULL,
        offer_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        listing_id TEXT NOT NULL,
        offer_id TEXT NOT NULL,
        escrow_address TEXT NOT NULL,
        escrow_txid TEXT NOT NULL,
        escrow_vout INTEGER NOT NULL,
        buyer_pubkey_hex TEXT NOT NULL,
        hash_lock_hex TEXT NOT NULL,
        amount_sats INTEGER NOT NULL,
        refund_timeout_blocks INTEGER NOT NULL,
        status TEXT NOT NULL,
        claim_txid TEXT,
        claim_tx_hex TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS defect_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        listing_id TEXT NOT NULL,
        escrow_txid TEXT NOT NULL,
        escrow_vout INTEGER NOT NULL,
        buyer_pubkey_hex TEXT NOT NULL,
        reason TEXT NOT NULL,
        details TEXT NOT NULL,
        report_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(escrow_txid, escrow_vout)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getListing(listingId: string): StoredListingRow | null {
    const row = this.db
      .prepare(`SELECT * FROM listings WHERE listing_id = ?`)
      .get(listingId) as Record<string, unknown> | undefined;
    return row ? this.mapListing(row) : null;
  }

  upsertListing(entry: Omit<StoredListingRow, 'createdAt' | 'updatedAt'>): StoredListingRow {
    const now = new Date().toISOString();
    const existing = this.getListing(entry.listingId);
    const createdAt = existing?.createdAt ?? now;
    this.db
      .prepare(
        `INSERT INTO listings (
          listing_id, creator_id, revision, status, approval_status,
          anchor_txid, fee_paid_sats, listing_sha256, signed_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          revision = excluded.revision,
          status = excluded.status,
          approval_status = excluded.approval_status,
          anchor_txid = excluded.anchor_txid,
          fee_paid_sats = MAX(listings.fee_paid_sats, excluded.fee_paid_sats),
          listing_sha256 = excluded.listing_sha256,
          signed_json = excluded.signed_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        entry.listingId,
        entry.creatorId,
        entry.revision,
        entry.status,
        entry.approvalStatus,
        entry.anchorTxId,
        entry.feePaidSats,
        entry.listingSha256,
        JSON.stringify(entry.signedListing),
        createdAt,
        now,
      );
    return this.getListing(entry.listingId)!;
  }

  setApprovalStatus(listingId: string, approvalStatus: ApprovalStatus): StoredListingRow | null {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE listings SET approval_status = ?, updated_at = ? WHERE listing_id = ?`)
      .run(approvalStatus, now, listingId);
    return this.getListing(listingId);
  }

  listListings(filters?: {
    includePending?: boolean;
    includeDelisted?: boolean;
    category?: string;
    mode?: string;
    query?: string;
  }): StoredListingRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM listings ORDER BY updated_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const q = filters?.query?.trim().toLowerCase() ?? '';
    return rows
      .map((r) => this.mapListing(r))
      .filter((item) => {
        if (!filters?.includePending && item.approvalStatus !== 'approved') return false;
        if (!filters?.includeDelisted && item.status !== 'active') return false;
        if (filters?.category && filters.category !== 'All' && item.signedListing.body.category !== filters.category) {
          return false;
        }
        if (filters?.mode && item.signedListing.body.fulfillment.mode !== filters.mode) {
          return false;
        }
        if (q) {
          const b = item.signedListing.body;
          const hay = `${b.title} ${b.subtitle} ${b.creatorName} ${b.verifiedDomain ?? ''} ${b.category}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }

  addManualOffers(listingId: string, offers: SignedWrappedOffer[]): number {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO manual_offers (offer_id, listing_id, hash_lock_hex, status, offer_json, created_at)
       VALUES (?, ?, ?, 'available', ?, ?)`,
    );
    let inserted = 0;
    for (const offer of offers) {
      const res = stmt.run(
        offer.body.offerId,
        listingId,
        offer.body.hashLockHex,
        JSON.stringify(offer),
        now,
      );
      if (Number(res.changes) > 0) inserted++;
    }
    return inserted;
  }

  countAvailableManualOffers(listingId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM manual_offers WHERE listing_id = ? AND status = 'available'`)
      .get(listingId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  reserveManualOffer(listingId: string): SignedWrappedOffer | null {
    const row = this.db
      .prepare(
        `SELECT offer_id, offer_json FROM manual_offers
         WHERE listing_id = ? AND status = 'available'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(listingId) as { offer_id: string; offer_json: string } | undefined;
    if (!row) return null;
    this.db
      .prepare(`UPDATE manual_offers SET status = 'reserved' WHERE offer_id = ?`)
      .run(row.offer_id);
    return JSON.parse(row.offer_json) as SignedWrappedOffer;
  }

  createOrder(order: Omit<StoredOrderRow, 'status' | 'claimTxId' | 'claimTxHex' | 'createdAt'>): StoredOrderRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO orders (
          order_id, listing_id, offer_id, escrow_address, escrow_txid, escrow_vout,
          buyer_pubkey_hex, hash_lock_hex, amount_sats, refund_timeout_blocks,
          status, claim_txid, claim_tx_hex, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'funded', NULL, NULL, ?)`,
      )
      .run(
        order.orderId,
        order.listingId,
        order.offerId,
        order.escrowAddress,
        order.escrowTxId,
        order.escrowVout,
        order.buyerPubkeyHex,
        order.hashLockHex,
        order.amountSats,
        order.refundTimeoutBlocks,
        now,
      );
    return this.getOrder(order.orderId)!;
  }

  getOrder(orderId: string): StoredOrderRow | null {
    const row = this.db
      .prepare(`SELECT * FROM orders WHERE order_id = ?`)
      .get(orderId) as Record<string, unknown> | undefined;
    return row ? this.mapOrder(row) : null;
  }

  listOrders(listingId?: string): StoredOrderRow[] {
    const rows = (
      listingId
        ? this.db
            .prepare(`SELECT * FROM orders WHERE listing_id = ? ORDER BY created_at DESC`)
            .all(listingId)
        : this.db.prepare(`SELECT * FROM orders ORDER BY created_at DESC`).all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapOrder(r));
  }

  markOrderClaimed(orderId: string, claimTxId: string, claimTxHex: string): StoredOrderRow | null {
    const existing = this.getOrder(orderId);
    if (!existing) return null;
    this.db
      .prepare(`UPDATE orders SET status = 'claimed', claim_txid = ?, claim_tx_hex = ? WHERE order_id = ?`)
      .run(claimTxId, claimTxHex, orderId);
    this.db
      .prepare(`UPDATE manual_offers SET status = 'claimed' WHERE offer_id = ?`)
      .run(existing.offerId);
    return this.getOrder(orderId);
  }

  markOrderRefunded(orderId: string, refundTxId?: string): StoredOrderRow | null {
    const existing = this.getOrder(orderId);
    if (!existing) return null;
    this.db
      .prepare(`UPDATE orders SET status = 'refunded', claim_txid = COALESCE(?, claim_txid) WHERE order_id = ?`)
      .run(refundTxId ?? null, orderId);
    return this.getOrder(orderId);
  }

  countDefectReports(listingId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM defect_reports WHERE listing_id = ?`)
      .get(listingId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  addDefectReport(report: ProofOfPurchaseReport): void {
    this.db
      .prepare(
        `INSERT INTO defect_reports (
          listing_id, escrow_txid, escrow_vout, buyer_pubkey_hex, reason, details, report_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.listingId,
        report.escrowTxId,
        report.escrowVout,
        report.buyerBchPubkeyHex,
        report.reason,
        report.details,
        JSON.stringify(report),
        report.createdAt,
      );
  }

  listDefectReports(listingId?: string): ProofOfPurchaseReport[] {
    const rows = (
      listingId
        ? this.db
            .prepare(`SELECT report_json FROM defect_reports WHERE listing_id = ? ORDER BY id DESC`)
            .all(listingId)
        : this.db.prepare(`SELECT report_json FROM defect_reports ORDER BY id DESC`).all()
    ) as Array<{ report_json: string }>;
    return rows.map((r) => JSON.parse(r.report_json) as ProofOfPurchaseReport);
  }

  private mapListing(row: Record<string, unknown>): StoredListingRow {
    return {
      listingId: String(row.listing_id),
      creatorId: String(row.creator_id),
      revision: Number(row.revision),
      status: String(row.status) as 'active' | 'delisted',
      approvalStatus: String(row.approval_status) as ApprovalStatus,
      anchorTxId: String(row.anchor_txid),
      feePaidSats: Number(row.fee_paid_sats),
      listingSha256: String(row.listing_sha256),
      signedListing: JSON.parse(String(row.signed_json)) as SignedListing,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapOrder(row: Record<string, unknown>): StoredOrderRow {
    return {
      orderId: String(row.order_id),
      listingId: String(row.listing_id),
      offerId: String(row.offer_id),
      escrowAddress: String(row.escrow_address),
      escrowTxId: String(row.escrow_txid),
      escrowVout: Number(row.escrow_vout),
      buyerPubkeyHex: String(row.buyer_pubkey_hex),
      hashLockHex: String(row.hash_lock_hex),
      amountSats: Number(row.amount_sats),
      refundTimeoutBlocks: Number(row.refund_timeout_blocks),
      status: String(row.status) as 'funded' | 'claimed' | 'refunded',
      claimTxId: row.claim_txid ? String(row.claim_txid) : null,
      claimTxHex: row.claim_tx_hex ? String(row.claim_tx_hex) : null,
      createdAt: String(row.created_at),
    };
  }
}
