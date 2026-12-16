import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  CreatorProfileBody,
  FulfillmentMode,
  ProofOfPurchaseReport,
  PurchaseRequestKind,
  PurchaseRequestRecord,
  PurchaseRequestStatus,
  SealedEnvelope,
  SignedCreatorProfile,
  SignedListing,
  SignedRandomSampleSet,
  SignedSellerReportReply,
} from '@hashwick/protocol';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface StoredListingRow {
  listingId: string;
  creatorId: string;
  revision: number;
  status: 'active' | 'delisted';
  approvalStatus: ApprovalStatus;
  anchorTxId: string;
  /** Immutable revision-1 anchor txid whose confirmed BCH block hash seeds random sampling. */
  initialAnchorTxId?: string;
  anchorBlockHash?: string | null;
  anchorBlockHeight?: number | null;
  /** True when the anchor payload was verified to bind this listing's content (Kaspa HWK1). */
  anchorBound?: boolean;
  /** Optional separate `HWKF` storefront submission fee txid (when mirroring an already-anchored listing). */
  storefrontFeeTxId?: string | null;
  feePaidSats: number;
  listingSha256: string;
  signedListing: SignedListing;
  createdAt: string;
  updatedAt: string;
}

export interface SellerPresenceRow {
  listingId: string;
  creatorId: string;
  mode: 'instant' | 'next-block';
  lastSeenMs: number;
}

export interface BannedCreatorRow {
  creatorId: string;
  reason: string;
  bannedAt: string;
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

      -- Permanent preimage cache: Kaspa nodes prune old transactions (~30h), so a revealed
      -- preimage must remain queryable by txid long after the chain forgets the claim tx.
      CREATE TABLE IF NOT EXISTS claimed_preimages (
        claim_txid TEXT PRIMARY KEY,
        hash_lock_hex TEXT NOT NULL,
        preimage_hex TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_listings_anchor_txid ON listings(anchor_txid);

      -- Blind PQ-sealed mailbox: indexer NEVER sees plaintext wrapped keys (e) or k_master.
      CREATE TABLE IF NOT EXISTS purchase_requests (
        request_id TEXT PRIMARY KEY,
        listing_id TEXT NOT NULL,
        creator_id TEXT NOT NULL,
        buyer_kem_pubkey_hex TEXT NOT NULL,
        cancel_token_hash TEXT,
        purchase_mode TEXT NOT NULL DEFAULT 'manual',
        quantity INTEGER NOT NULL DEFAULT 1,
        request_kind TEXT NOT NULL DEFAULT 'escrow',
        offer_deadline_at TEXT,
        status TEXT NOT NULL,
        offer_id TEXT,
        sealed_offer_json TEXT,
        sealed_funding_json TEXT,
        sealed_claim_json TEXT,
        escrow_address TEXT,
        escrow_txid TEXT,
        escrow_vout INTEGER,
        buyer_pubkey_hex TEXT,
        hash_lock_hex TEXT,
        amount_sats INTEGER,
        refund_timeout_blocks INTEGER,
        claim_txid TEXT,
        claim_tx_hex TEXT,
        status_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Live outbound seller heartbeats (drives automatic Instant <-> Manual switching).
      -- Keyed per (listing_id, client_id) so a browser tab leaving the dashboard does not
      -- wipe an always-on seller daemon's presence.
      CREATE TABLE IF NOT EXISTS seller_presence (
        listing_id TEXT NOT NULL,
        client_id TEXT NOT NULL DEFAULT 'default',
        creator_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        PRIMARY KEY (listing_id, client_id)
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

      -- Blind end-to-end encrypted buyer library backups (keyed by opaque slot hash).
      CREATE TABLE IF NOT EXISTS library_sync (
        slot_id TEXT PRIMARY KEY,
        auth_token_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Creator ML-DSA-65 signed replies attached to buyer defect reports.
      CREATE TABLE IF NOT EXISTS report_replies (
        escrow_txid TEXT NOT NULL,
        escrow_vout INTEGER NOT NULL,
        listing_id TEXT NOT NULL,
        reply_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (escrow_txid, escrow_vout)
      );

      -- Persistent indexer key/value metadata (e.g. storefront moderator ML-KEM-768 keypair).
      CREATE TABLE IF NOT EXISTS indexer_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- Post-confirmation BCH block-hash random sample reveal sidecars (keeps /api/listings compact).
      CREATE TABLE IF NOT EXISTS random_sample_sets (
        listing_id TEXT PRIMARY KEY,
        anchor_block_hash TEXT NOT NULL,
        anchor_block_height INTEGER NOT NULL,
        signed_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Testnet faucet claims: one row per recipient address (cooldown key),
      -- plus a claims log dimension via last_claim_ms for the global daily cap.
      CREATE TABLE IF NOT EXISTS faucet_claims (
        address TEXT PRIMARY KEY,
        last_claim_ms INTEGER NOT NULL,
        txid TEXT NOT NULL,
        drip_sats INTEGER NOT NULL
      );

      -- Creators banned by the storefront moderator. Banned creators cannot publish or revise.
      CREATE TABLE IF NOT EXISTS banned_creators (
        creator_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        banned_at TEXT NOT NULL
      );

      -- Global creator profiles (PQ-signed; edited once and applied to every listing).
      CREATE TABLE IF NOT EXISTS creator_profiles (
        creator_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        signed_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Persistent last-seen activity per creator (drives paid-listing inactivity auto-hide).
      -- Unlike seller_presence (live instant/online state), these rows are NOT cleared on sign-off.
      CREATE TABLE IF NOT EXISTS creator_activity (
        creator_id TEXT PRIMARY KEY,
        last_seen_ms INTEGER NOT NULL
      );
    `);

    // Seed persistent activity for creators who already have listings but no activity row yet,
    // so pre-migration creators do not have every paid listing instantly auto-hidden.
    const seedActivity = this.db.prepare(
      `INSERT OR IGNORE INTO creator_activity (creator_id, last_seen_ms) VALUES (?, ?)`,
    );
    const existingActivityCreators = this.db
      .prepare(
        `SELECT creator_id, MAX(updated_at) AS latest_updated_at FROM listings GROUP BY creator_id`,
      )
      .all() as Array<{ creator_id: string; latest_updated_at: string }>;
    for (const row of existingActivityCreators) {
      const parsed = Date.parse(row.latest_updated_at);
      const seenMs = Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now();
      seedActivity.run(String(row.creator_id), seenMs);
    }

    const listingColumns = this.db.prepare(`PRAGMA table_info(listings)`).all() as Array<{
      name: string;
    }>;
    if (!listingColumns.some((column) => column.name === 'initial_anchor_txid')) {
      this.db.exec(`ALTER TABLE listings ADD COLUMN initial_anchor_txid TEXT`);
    }
    if (!listingColumns.some((column) => column.name === 'anchor_block_hash')) {
      this.db.exec(`ALTER TABLE listings ADD COLUMN anchor_block_hash TEXT`);
    }
    if (!listingColumns.some((column) => column.name === 'anchor_block_height')) {
      this.db.exec(`ALTER TABLE listings ADD COLUMN anchor_block_height INTEGER`);
    }
    if (!listingColumns.some((column) => column.name === 'anchor_bound')) {
      this.db.exec(`ALTER TABLE listings ADD COLUMN anchor_bound INTEGER NOT NULL DEFAULT 0`);
    }
    if (!listingColumns.some((column) => column.name === 'storefront_fee_txid')) {
      this.db.exec(`ALTER TABLE listings ADD COLUMN storefront_fee_txid TEXT`);
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_listings_storefront_fee_txid ON listings(storefront_fee_txid)`,
    );

    const requestColumns = this.db.prepare(`PRAGMA table_info(purchase_requests)`).all() as Array<{
      name: string;
    }>;
    if (!requestColumns.some((column) => column.name === 'cancel_token_hash')) {
      this.db.exec(`ALTER TABLE purchase_requests ADD COLUMN cancel_token_hash TEXT`);
    }
    if (!requestColumns.some((column) => column.name === 'purchase_mode')) {
      this.db.exec(
        `ALTER TABLE purchase_requests ADD COLUMN purchase_mode TEXT NOT NULL DEFAULT 'manual'`,
      );
    }
    if (!requestColumns.some((column) => column.name === 'offer_deadline_at')) {
      this.db.exec(`ALTER TABLE purchase_requests ADD COLUMN offer_deadline_at TEXT`);
    }
    if (!requestColumns.some((column) => column.name === 'sealed_funding_json')) {
      this.db.exec(`ALTER TABLE purchase_requests ADD COLUMN sealed_funding_json TEXT`);
    }
    if (!requestColumns.some((column) => column.name === 'sealed_claim_json')) {
      this.db.exec(`ALTER TABLE purchase_requests ADD COLUMN sealed_claim_json TEXT`);
    }
    if (!requestColumns.some((column) => column.name === 'quantity')) {
      this.db.exec(`ALTER TABLE purchase_requests ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1`);
    }
    if (!requestColumns.some((column) => column.name === 'request_kind')) {
      this.db.exec(
        `ALTER TABLE purchase_requests ADD COLUMN request_kind TEXT NOT NULL DEFAULT 'escrow'`,
      );
    }
    if (!requestColumns.some((column) => column.name === 'offer_sats')) {
      this.db.exec(`ALTER TABLE purchase_requests ADD COLUMN offer_sats INTEGER`);
    }

    const presenceColumns = this.db.prepare(`PRAGMA table_info(seller_presence)`).all() as Array<{
      name: string;
    }>;
    if (!presenceColumns.some((column) => column.name === 'client_id')) {
      this.db.exec(`
        CREATE TABLE seller_presence_v2 (
          listing_id TEXT NOT NULL,
          client_id TEXT NOT NULL DEFAULT 'default',
          creator_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          last_seen_ms INTEGER NOT NULL,
          PRIMARY KEY (listing_id, client_id)
        );
        INSERT INTO seller_presence_v2 (listing_id, client_id, creator_id, mode, last_seen_ms)
          SELECT listing_id, 'default', creator_id, mode, last_seen_ms FROM seller_presence;
        DROP TABLE seller_presence;
        ALTER TABLE seller_presence_v2 RENAME TO seller_presence;
      `);
    }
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

  /** Find the listing currently anchored by an on-chain transaction id (Kaspa anchor reuse guard). */
  getListingByAnchorTxId(anchorTxId: string): StoredListingRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM listings WHERE anchor_txid = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(anchorTxId.trim().toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapListing(row) : null;
  }

  getListingByStorefrontFeeTxId(storefrontFeeTxId: string): StoredListingRow | null {
    const row = this.db
      .prepare(`SELECT * FROM listings WHERE LOWER(storefront_fee_txid) = ? LIMIT 1`)
      .get(storefrontFeeTxId.trim().toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapListing(row) : null;
  }

  /** Persist a revealed HTLC preimage so it survives chain pruning and indexer restarts. */
  cacheClaimPreimage(claimTxId: string, hashLockHex: string, preimageHex: string): void {
    const normalizedTxId = claimTxId.trim().toLowerCase();
    this.db
      .prepare(
        `INSERT INTO claimed_preimages (claim_txid, hash_lock_hex, preimage_hex, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(claim_txid) DO UPDATE SET
           hash_lock_hex = excluded.hash_lock_hex,
           preimage_hex = excluded.preimage_hex`,
      )
      .run(
        normalizedTxId,
        hashLockHex.trim().toLowerCase(),
        preimageHex.trim().toLowerCase(),
        new Date().toISOString(),
      );
  }

  getCachedClaimPreimage(
    claimTxId: string,
  ): { hashLockHex: string; preimageHex: string } | null {
    const row = this.db
      .prepare(`SELECT hash_lock_hex, preimage_hex FROM claimed_preimages WHERE claim_txid = ?`)
      .get(claimTxId.trim().toLowerCase()) as
      | { hash_lock_hex: string; preimage_hex: string }
      | undefined;
    return row
      ? { hashLockHex: String(row.hash_lock_hex), preimageHex: String(row.preimage_hex) }
      : null;
  }

  upsertListing(entry: Omit<StoredListingRow, 'createdAt' | 'updatedAt'>): StoredListingRow {
    const now = new Date().toISOString();
    const existing = this.getListing(entry.listingId);
    const createdAt = existing?.createdAt ?? now;
    const initialAnchorTxId = existing?.initialAnchorTxId ?? existing?.anchorTxId ?? entry.anchorTxId;
    const anchorBlockHash = existing?.anchorBlockHash ?? entry.anchorBlockHash ?? null;
    const anchorBlockHeight = existing?.anchorBlockHeight ?? entry.anchorBlockHeight ?? null;
    const storefrontFeeTxId = existing?.storefrontFeeTxId ?? entry.storefrontFeeTxId ?? null;
    this.db
      .prepare(
        `INSERT INTO listings (
          listing_id, creator_id, revision, status, approval_status,
          anchor_txid, initial_anchor_txid, anchor_block_hash, anchor_block_height, anchor_bound,
          storefront_fee_txid, fee_paid_sats, listing_sha256, signed_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(listing_id) DO UPDATE SET
          revision = excluded.revision,
          status = excluded.status,
          approval_status = excluded.approval_status,
          anchor_txid = excluded.anchor_txid,
          initial_anchor_txid = COALESCE(listings.initial_anchor_txid, excluded.initial_anchor_txid),
          anchor_block_hash = COALESCE(listings.anchor_block_hash, excluded.anchor_block_hash),
          anchor_block_height = COALESCE(listings.anchor_block_height, excluded.anchor_block_height),
          anchor_bound = MAX(listings.anchor_bound, excluded.anchor_bound),
          storefront_fee_txid = COALESCE(listings.storefront_fee_txid, excluded.storefront_fee_txid),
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
        initialAnchorTxId,
        anchorBlockHash,
        anchorBlockHeight,
        entry.anchorBound ? 1 : 0,
        storefrontFeeTxId,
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
    query?: string;
    creatorId?: string;
  }): StoredListingRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM listings ORDER BY updated_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const q = filters?.query?.trim().toLowerCase() ?? '';
    const profileByCreator = new Map<string, CreatorProfileBody>();
    if (q) {
      const profileRows = this.db
        .prepare(`SELECT creator_id, signed_json FROM creator_profiles`)
        .all() as Array<{ creator_id: string; signed_json: string }>;
      for (const profileRow of profileRows) {
        try {
          const profile = JSON.parse(profileRow.signed_json) as SignedCreatorProfile;
          if (profile?.body) profileByCreator.set(profileRow.creator_id, profile.body);
        } catch {
          // Ignore malformed profile rows; listings still render from their own signed body.
        }
      }
    }
    return rows
      .map((r) => this.mapListing(r))
      .filter((item) => {
        if (!filters?.includePending && item.approvalStatus !== 'approved') return false;
        if (!filters?.includeDelisted && item.status !== 'active') return false;
        if (filters?.creatorId && item.creatorId !== filters.creatorId) return false;
        if (
          filters?.category &&
          filters.category !== 'All' &&
          item.signedListing.body.category !== filters.category
        ) {
          return false;
        }
        if (q) {
          const b = item.signedListing.body;
          const profile = profileByCreator.get(item.creatorId);
          const hay = (
            `${b.title} ${b.subtitle} ${b.creatorName} ${b.verifiedDomain ?? ''} ${b.category} ` +
            `${profile?.creatorName ?? ''} ${profile?.verifiedDomain ?? ''}`
          ).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }

  // --- Live Outbound Seller Presence ---

  private normalizePresenceClientId(clientId?: string): string {
    const clean = clientId?.trim().slice(0, 64);
    return clean || 'default';
  }

  recordPresence(
    creatorId: string,
    listingIds: string[],
    mode: 'instant' | 'next-block',
    seenMs: number,
    clientId?: string,
  ): void {
    const resolvedClientId = this.normalizePresenceClientId(clientId);
    const stmt = this.db.prepare(
      `INSERT INTO seller_presence (listing_id, client_id, creator_id, mode, last_seen_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(listing_id, client_id) DO UPDATE SET
         creator_id = excluded.creator_id,
         mode = excluded.mode,
         last_seen_ms = excluded.last_seen_ms`,
    );
    for (const listingId of listingIds) {
      stmt.run(listingId, resolvedClientId, creatorId, mode, seenMs);
    }
  }

  clearPresence(creatorId: string, listingIds?: string[], clientId?: string): void {
    const resolvedClientId = this.normalizePresenceClientId(clientId);
    if (listingIds && listingIds.length > 0) {
      const stmt = this.db.prepare(
        `DELETE FROM seller_presence WHERE creator_id = ? AND client_id = ? AND listing_id = ?`,
      );
      for (const listingId of listingIds) {
        stmt.run(creatorId, resolvedClientId, listingId);
      }
    } else {
      this.db
        .prepare(`DELETE FROM seller_presence WHERE creator_id = ? AND client_id = ?`)
        .run(creatorId, resolvedClientId);
    }
  }

  getPresence(listingId: string): SellerPresenceRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM seller_presence WHERE listing_id = ? ORDER BY last_seen_ms DESC LIMIT 1`,
      )
      .get(listingId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      listingId: String(row.listing_id),
      creatorId: String(row.creator_id),
      mode: String(row.mode) === 'next-block' ? 'next-block' : 'instant',
      lastSeenMs: Number(row.last_seen_ms),
    };
  }

  /**
   * Record persistent creator activity. Unlike live presence, this is monotonic and
   * survives sign-offs: heartbeats, listing publications, offers and claims all bump it,
   * but `clearPresence()` intentionally leaves it untouched so inactivity windows are
   * measured from the creator's true last interaction.
   */
  recordCreatorActivity(creatorId: string, seenMs: number): void {
    this.db
      .prepare(
        `INSERT INTO creator_activity (creator_id, last_seen_ms) VALUES (?, ?)
         ON CONFLICT(creator_id) DO UPDATE SET
           last_seen_ms = MAX(creator_activity.last_seen_ms, excluded.last_seen_ms)`,
      )
      .run(creatorId, seenMs);
  }

  getCreatorLastSeenMs(creatorId: string): number | null {
    const row = this.db
      .prepare(`SELECT last_seen_ms FROM creator_activity WHERE creator_id = ?`)
      .get(creatorId) as { last_seen_ms: number } | undefined;
    return row ? Number(row.last_seen_ms) : null;
  }

  /**
   * MIME type signed for a public media blob (cover art / free preview).
   * Encrypted archives intentionally remain `application/octet-stream`.
   */
  findBlobMimeType(sha256: string): string | null {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const rows = this.db
      .prepare(`SELECT signed_json FROM listings`)
      .all() as Array<{ signed_json: string }>;
    for (const row of rows) {
      const listing = JSON.parse(row.signed_json) as SignedListing;
      const body = listing.body;
      if (body.cover?.sha256 === sha256) return body.cover.mimeType;
      for (const preview of body.previews ?? []) {
        if (preview.source.sha256 === sha256) return preview.source.mimeType;
      }
      if (body.isFreeRelease || body.priceSats === 0) {
        if (body.archive?.sha256 === sha256) return body.archive.mimeType;
        for (const artifact of body.artifacts ?? []) {
          if (artifact.source.sha256 === sha256) return artifact.source.mimeType;
        }
      }
    }
    return null;
  }

  /**
   * Collect every content-addressed blob referenced by a listing body, including
   * post-confirmation random sample proof blobs stored in the `random_sample_sets` sidecar.
   */
  collectListingBlobHashes(listing: StoredListingRow): string[] {
    const hashes = new Set<string>();
    const body = listing.signedListing.body;
    const add = (value: string | null | undefined) => {
      if (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)) {
        hashes.add(value.toLowerCase());
      }
    };
    add(body.cover?.sha256);
    for (const preview of body.previews ?? []) add(preview.source?.sha256);
    add(body.archive?.sha256);
    for (const artifact of body.artifacts ?? []) add(artifact.source?.sha256);
    const sampleSet = this.getRandomSampleSet(listing.listingId);
    if (sampleSet) {
      for (const sample of sampleSet.body.samples ?? []) add(sample.piSampleSha256);
    }
    return [...hashes];
  }

  /**
   * A blob is publicly readable only while it is referenced by at least one approved,
   * active listing. Pending/rejected/delisted listing media stays private.
   */
  isBlobPubliclyAccessible(sha256: string): boolean {
    const target = sha256.toLowerCase();
    const rows = this.db
      .prepare(
        `SELECT * FROM listings
         WHERE approval_status = 'approved' AND status = 'active'`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.some((row) =>
      this.collectListingBlobHashes(this.mapListing(row)).includes(target),
    );
  }

  /** Whether a blob is still referenced by any non-rejected listing other than `excludeListingId`. */
  isBlobReferencedByOtherListing(sha256: string, excludeListingId: string): boolean {
    const target = sha256.toLowerCase();
    const rows = this.db
      .prepare(
        `SELECT * FROM listings
         WHERE approval_status != 'rejected' AND listing_id != ?`,
      )
      .all(excludeListingId) as Array<Record<string, unknown>>;
    return rows.some((row) =>
      this.collectListingBlobHashes(this.mapListing(row)).includes(target),
    );
  }

  /** Every blob hash referenced by any non-rejected listing (used by the orphan reaper). */
  getAllReferencedBlobHashes(): Set<string> {
    const referenced = new Set<string>();
    const rows = this.db
      .prepare(`SELECT * FROM listings WHERE approval_status != 'rejected'`)
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      for (const hash of this.collectListingBlobHashes(this.mapListing(row))) {
        referenced.add(hash);
      }
    }
    return referenced;
  }

  // --- Creator banlist ---

  banCreator(creatorId: string, reason: string): BannedCreatorRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO banned_creators (creator_id, reason, banned_at) VALUES (?, ?, ?)
         ON CONFLICT(creator_id) DO UPDATE SET
           reason = excluded.reason,
           banned_at = excluded.banned_at`,
      )
      .run(creatorId, reason, now);
    return { creatorId, reason, bannedAt: now };
  }

  unbanCreator(creatorId: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM banned_creators WHERE creator_id = ?`)
      .run(creatorId);
    return Number(result.changes) > 0;
  }

  isCreatorBanned(creatorId: string): boolean {
    const row = this.db
      .prepare(`SELECT creator_id FROM banned_creators WHERE creator_id = ?`)
      .get(creatorId) as { creator_id: string } | undefined;
    return Boolean(row);
  }

  listBannedCreators(): BannedCreatorRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM banned_creators ORDER BY banned_at DESC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      creatorId: String(row.creator_id),
      reason: String(row.reason),
      bannedAt: String(row.banned_at),
    }));
  }

  listListingsByCreator(creatorId: string): StoredListingRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM listings WHERE creator_id = ? ORDER BY updated_at DESC`)
      .all(creatorId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapListing(row));
  }

  // --- Global creator profiles ---

  getCreatorProfile(creatorId: string): SignedCreatorProfile | null {
    const row = this.db
      .prepare(`SELECT signed_json FROM creator_profiles WHERE creator_id = ?`)
      .get(creatorId) as { signed_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(String(row.signed_json)) as SignedCreatorProfile;
    } catch {
      return null;
    }
  }

  upsertCreatorProfile(profile: SignedCreatorProfile): SignedCreatorProfile {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO creator_profiles (creator_id, revision, signed_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(creator_id) DO UPDATE SET
           revision = excluded.revision,
           signed_json = excluded.signed_json,
           updated_at = excluded.updated_at`,
      )
      .run(profile.body.creatorId, profile.body.revision, JSON.stringify(profile), now);
    return this.getCreatorProfile(profile.body.creatorId) ?? profile;
  }

  getCreatorDomainMaterial(creatorId: string): {
    domain: string;
    creatorPublicKeyHex: string;
  } | null {
    // The latest signed creator profile is authoritative. An explicit `null` domain means
    // the creator cleared it, so we must NOT resurrect a stale domain from older listings.
    const profile = this.getCreatorProfile(creatorId);
    if (profile) {
      const domain = profile.body.verifiedDomain?.trim();
      if (!domain) return null;
      return {
        domain: domain.toLowerCase(),
        creatorPublicKeyHex: profile.creatorPublicKeyHex,
      };
    }

    const rows = this.db
      .prepare(`SELECT signed_json FROM listings WHERE creator_id = ?`)
      .all(creatorId) as Array<{ signed_json: string }>;
    for (const row of rows) {
      const listing = JSON.parse(row.signed_json) as SignedListing;
      if (listing.body.verifiedDomain) {
        return {
          domain: listing.body.verifiedDomain.toLowerCase(),
          creatorPublicKeyHex: listing.creatorPublicKeyHex,
        };
      }
    }
    return null;
  }

  /** Public key for a creator, taken from any of their signed listings. */
  getCreatorPublicKey(creatorId: string): string | null {
    const row = this.db
      .prepare(`SELECT signed_json FROM listings WHERE creator_id = ? LIMIT 1`)
      .get(creatorId) as { signed_json: string } | undefined;
    if (!row) return null;
    try {
      const listing = JSON.parse(row.signed_json) as SignedListing;
      return listing.creatorPublicKeyHex || null;
    } catch {
      return null;
    }
  }

  // --- Blind PQ-Sealed Mailbox Requests ---

  createPurchaseRequest(params: {
    requestId: string;
    listingId: string;
    creatorId: string;
    buyerKemPubkeyHex: string;
    cancelTokenHash?: string;
    purchaseMode: FulfillmentMode;
    quantity?: number;
    offerSats?: number | null;
    requestKind?: PurchaseRequestKind;
    offerDeadlineAt: string | null;
  }): PurchaseRequestRecord {
    const now = new Date().toISOString();
    const quantity = Math.max(1, Math.min(100, Math.floor(params.quantity ?? 1)));
    const requestKind: PurchaseRequestKind =
      params.requestKind === 'direct_invoice' ? 'direct_invoice' : 'escrow';
    this.db
      .prepare(
        `INSERT INTO purchase_requests (
          request_id, listing_id, creator_id, buyer_kem_pubkey_hex, cancel_token_hash,
          purchase_mode, quantity, offer_sats, request_kind, offer_deadline_at, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)`,
      )
      .run(
        params.requestId,
        params.listingId,
        params.creatorId,
        params.buyerKemPubkeyHex,
        params.cancelTokenHash ?? null,
        params.purchaseMode,
        quantity,
        params.offerSats ?? null,
        requestKind,
        params.offerDeadlineAt,
        now,
        now,
      );
    return this.getPurchaseRequest(params.requestId)!;
  }

  getPurchaseRequest(requestId: string): PurchaseRequestRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM purchase_requests WHERE request_id = ?`)
      .get(requestId) as Record<string, unknown> | undefined;
    return row ? this.mapPurchaseRequest(row) : null;
  }

  /** Stored SHA-256 hash of the buyer's cancel token, or null for legacy/tokenless requests. */
  getRequestCancelTokenHash(requestId: string): string | null {
    const row = this.db
      .prepare(`SELECT cancel_token_hash FROM purchase_requests WHERE request_id = ?`)
      .get(requestId) as { cancel_token_hash: string | null } | undefined;
    return row?.cancel_token_hash ? String(row.cancel_token_hash) : null;
  }

  listPurchaseRequests(filters?: {
    listingId?: string;
    creatorId?: string;
    status?: PurchaseRequestStatus;
  }): PurchaseRequestRecord[] {
    const clauses: string[] = [];
    const args: Array<string> = [];
    if (filters?.listingId) {
      clauses.push('listing_id = ?');
      args.push(filters.listingId);
    }
    if (filters?.creatorId) {
      clauses.push('creator_id = ?');
      args.push(filters.creatorId);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      args.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM purchase_requests ${where} ORDER BY created_at DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPurchaseRequest(r));
  }

  attachSealedOffer(
    requestId: string,
    offerId: string,
    sealedOfferEnvelope: SealedEnvelope,
  ): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE purchase_requests
         SET offer_id = ?, sealed_offer_json = ?, status = 'offered', status_note = NULL, updated_at = ?
         WHERE request_id = ? AND status = 'requested'`,
      )
      .run(offerId, JSON.stringify(sealedOfferEnvelope), now, requestId);
    return this.getPurchaseRequest(requestId);
  }

  cancelPurchaseRequest(requestId: string, cancelTokenHash: string): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'cancelled', status_note = 'Cancelled by buyer before funding', updated_at = ?
         WHERE request_id = ? AND cancel_token_hash = ? AND status IN ('requested', 'offered')`,
      )
      .run(now, requestId, cancelTokenHash);
    return result.changes > 0 ? this.getPurchaseRequest(requestId) : null;
  }

  /** Expire abandoned mailboxes. Only pre-funding statuses are eligible; funded escrows stay recoverable. */
  expireStaleRequests(olderThanIso: string): number {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'cancelled', status_note = 'Expired before funding', updated_at = ?
         WHERE status IN ('requested', 'offered') AND created_at < ?`,
      )
      .run(now, olderThanIso);
    return Number(result.changes);
  }

  /** Expire Instant requests whose sealed-offer window closed without funding. */
  expireExpiredInstantRequests(graceMs = 120_000): number {
    const cutoff = new Date(Date.now() - graceMs).toISOString();
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'cancelled', status_note = 'Instant offer window expired', updated_at = ?
         WHERE purchase_mode = 'instant'
           AND status IN ('requested', 'offered')
           AND offer_deadline_at IS NOT NULL
           AND offer_deadline_at < ?`,
      )
      .run(now, cutoff);
    return Number(result.changes);
  }

  /**
   * Permanently delete cancelled request rows that were never funded (no escrow tx).
   * Funded escrows — claimed, refunded, or cancelled after funding — are the buyer/seller
   * ledger and are never purged. Returns the number of rows removed.
   */
  purgeCancelledUnfundedRequests(olderThanIso: string): number {
    const result = this.db
      .prepare(
        `DELETE FROM purchase_requests
         WHERE status = 'cancelled' AND escrow_txid IS NULL AND updated_at < ?`,
      )
      .run(olderThanIso);
    return Number(result.changes);
  }

  markRequestFunded(
    requestId: string,
    params:
      | {
          sealedFundingEnvelope: SealedEnvelope;
          refundTimeoutBlocks: number;
        }
      | {
          escrowAddress: string;
          escrowTxId: string;
          escrowVout: number;
          buyerPubkeyHex: string;
          hashLockHex: string;
          amountSats: number;
          refundTimeoutBlocks: number;
        },
  ): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    if ('sealedFundingEnvelope' in params) {
      this.db
        .prepare(
          `UPDATE purchase_requests
           SET sealed_funding_json = ?, escrow_address = NULL, escrow_txid = NULL, escrow_vout = NULL,
               buyer_pubkey_hex = NULL, hash_lock_hex = NULL, amount_sats = NULL,
               refund_timeout_blocks = ?, status = 'funded', status_note = NULL, updated_at = ?
           WHERE request_id = ? AND status IN ('offered', 'funded', 'waiting_confirm')`,
        )
        .run(
          JSON.stringify(params.sealedFundingEnvelope),
          params.refundTimeoutBlocks,
          now,
          requestId,
        );
      return this.getPurchaseRequest(requestId);
    }
    this.db
      .prepare(
        `UPDATE purchase_requests
         SET sealed_funding_json = NULL, escrow_address = ?, escrow_txid = ?, escrow_vout = ?,
             buyer_pubkey_hex = ?, hash_lock_hex = ?, amount_sats = ?,
             refund_timeout_blocks = ?, status = 'funded', status_note = NULL, updated_at = ?
         WHERE request_id = ? AND status IN ('offered', 'funded', 'waiting_confirm')`,
      )
      .run(
        params.escrowAddress,
        params.escrowTxId,
        params.escrowVout,
        params.buyerPubkeyHex,
        params.hashLockHex,
        params.amountSats,
        params.refundTimeoutBlocks,
        now,
        requestId,
      );
    return this.getPurchaseRequest(requestId);
  }

  markRequestWaitingConfirm(requestId: string, statusNote: string): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'waiting_confirm', status_note = ?, updated_at = ?
         WHERE request_id = ? AND status IN ('funded', 'waiting_confirm')`,
      )
      .run(statusNote, now, requestId);
    return this.getPurchaseRequest(requestId);
  }

  markRequestClaimed(
    requestId: string,
    claimTxId: string,
    claimTxHex: string,
  ): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'claimed', claim_txid = ?, claim_tx_hex = ?, status_note = NULL, updated_at = ?
         WHERE request_id = ?`,
      )
      .run(claimTxId, claimTxHex, now, requestId);
    return this.getPurchaseRequest(requestId);
  }

  markRequestClaimedSealed(
    requestId: string,
    sealedClaimEnvelope: SealedEnvelope,
  ): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'claimed', sealed_claim_json = ?, claim_txid = NULL, claim_tx_hex = NULL,
             status_note = NULL, updated_at = ?
         WHERE request_id = ?`,
      )
      .run(JSON.stringify(sealedClaimEnvelope), now, requestId);
    return this.getPurchaseRequest(requestId);
  }

  markRequestRefunded(requestId: string, refundTxId?: string): PurchaseRequestRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE purchase_requests
         SET status = 'refunded', claim_txid = COALESCE(?, claim_txid), status_note = NULL, updated_at = ?
         WHERE request_id = ?`,
      )
      .run(refundTxId ?? null, now, requestId);
    return this.getPurchaseRequest(requestId);
  }

  countPendingRequests(listingId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM purchase_requests
         WHERE listing_id = ? AND status IN ('requested', 'funded', 'waiting_confirm')`,
      )
      .get(listingId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  // --- Buyer-verified defect reports ---

  countDefectReports(listingId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM defect_reports WHERE listing_id = ?`)
      .get(listingId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  // --- Batched enrichment reads (Phase 5) ---
  // One pass over each table per catalog request, replacing the per-row
  // getters above in `enrichListing`. Semantics mirror the single-row
  // methods exactly (latest presence per listing, same pending-status set,
  // malformed profile/sample rows skipped instead of served).

  /** Latest presence row per listing (mirrors `getPresence`). */
  getPresenceByListing(): Map<string, SellerPresenceRow> {
    const rows = this.db
      .prepare(`SELECT * FROM seller_presence ORDER BY last_seen_ms DESC`)
      .all() as Array<Record<string, unknown>>;
    const out = new Map<string, SellerPresenceRow>();
    for (const row of rows) {
      const listingId = String(row.listing_id);
      if (!out.has(listingId)) {
        out.set(listingId, {
          listingId,
          creatorId: String(row.creator_id),
          mode: String(row.mode) === 'next-block' ? 'next-block' : 'instant',
          lastSeenMs: Number(row.last_seen_ms),
        });
      }
    }
    return out;
  }

  /** All creator profiles by creator id (mirrors `getCreatorProfile`). */
  getCreatorProfilesById(): Map<string, SignedCreatorProfile> {
    const rows = this.db
      .prepare(`SELECT creator_id, signed_json FROM creator_profiles`)
      .all() as Array<{ creator_id: string; signed_json: string }>;
    const out = new Map<string, SignedCreatorProfile>();
    for (const row of rows) {
      try {
        out.set(String(row.creator_id), JSON.parse(String(row.signed_json)) as SignedCreatorProfile);
      } catch {
        // Ignore malformed profile rows; listings still render from their own signed body.
      }
    }
    return out;
  }

  /** All creator last-seen timestamps by creator id (mirrors `getCreatorLastSeenMs`). */
  getCreatorLastSeenById(): Map<string, number> {
    const rows = this.db
      .prepare(`SELECT creator_id, last_seen_ms FROM creator_activity`)
      .all() as Array<{ creator_id: string; last_seen_ms: number }>;
    const out = new Map<string, number>();
    for (const row of rows) out.set(String(row.creator_id), Number(row.last_seen_ms));
    return out;
  }

  /** Pending purchase-request counts by listing (mirrors `countPendingRequests`). */
  countPendingRequestsByListing(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT listing_id, COUNT(*) AS cnt FROM purchase_requests
         WHERE status IN ('requested', 'funded', 'waiting_confirm')
         GROUP BY listing_id`,
      )
      .all() as Array<{ listing_id: string; cnt: number }>;
    return new Map(rows.map((r) => [String(r.listing_id), Number(r.cnt)]));
  }

  /** Defect-report counts by listing (mirrors `countDefectReports`). */
  countDefectReportsByListing(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT listing_id, COUNT(*) AS cnt FROM defect_reports GROUP BY listing_id`,
      )
      .all() as Array<{ listing_id: string; cnt: number }>;
    return new Map(rows.map((r) => [String(r.listing_id), Number(r.cnt)]));
  }

  // --- Testnet faucet claims ---

  getFaucetClaim(address: string): { lastClaimMs: number; txid: string; dripSats: number } | null {
    const row = this.db
      .prepare(`SELECT last_claim_ms, txid, drip_sats FROM faucet_claims WHERE address = ?`)
      .get(address) as { last_claim_ms: number; txid: string; drip_sats: number } | undefined;
    if (!row) return null;
    return { lastClaimMs: Number(row.last_claim_ms), txid: String(row.txid), dripSats: Number(row.drip_sats) };
  }

  recordFaucetClaim(address: string, txid: string, dripSats: number, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO faucet_claims (address, last_claim_ms, txid, drip_sats)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(address) DO UPDATE SET
           last_claim_ms = excluded.last_claim_ms,
           txid = excluded.txid,
           drip_sats = excluded.drip_sats`,
      )
      .run(address, nowMs, txid, dripSats);
  }

  /** Claim timestamps strictly after `sinceMs`, ascending (daily-cap window). */
  listFaucetClaimTimesSince(sinceMs: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT last_claim_ms FROM faucet_claims WHERE last_claim_ms > ? ORDER BY last_claim_ms ASC`,
      )
      .all(sinceMs) as Array<{ last_claim_ms: number }>;
    return rows.map((r) => Number(r.last_claim_ms));
  }

  /** Revealed random-sample counts by listing (mirrors `getRandomSampleSet` length). */
  getRandomSampleCountsByListing(): Map<string, number> {
    const rows = this.db
      .prepare(`SELECT listing_id, signed_json FROM random_sample_sets`)
      .all() as Array<{ listing_id: string; signed_json: string }>;
    const out = new Map<string, number>();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.signed_json)) as SignedRandomSampleSet;
        const samples = parsed?.body?.samples;
        out.set(String(row.listing_id), Array.isArray(samples) ? samples.length : 0);
      } catch {
        out.set(String(row.listing_id), 0);
      }
    }
    return out;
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
            .prepare(
              `SELECT d.report_json, r.reply_json
               FROM defect_reports d
               LEFT JOIN report_replies r
                 ON d.escrow_txid = r.escrow_txid AND d.escrow_vout = r.escrow_vout
               WHERE d.listing_id = ?
               ORDER BY d.id DESC`,
            )
            .all(listingId)
        : this.db
            .prepare(
              `SELECT d.report_json, r.reply_json
               FROM defect_reports d
               LEFT JOIN report_replies r
                 ON d.escrow_txid = r.escrow_txid AND d.escrow_vout = r.escrow_vout
               ORDER BY d.id DESC`,
            )
            .all()
    ) as Array<{ report_json: string; reply_json: string | null }>;
    return rows.map((r) => {
      const report = JSON.parse(r.report_json) as ProofOfPurchaseReport;
      if (r.reply_json) {
        report.sellerReply = JSON.parse(r.reply_json) as SignedSellerReportReply;
      }
      return report;
    });
  }

  getDefectReport(escrowTxId: string, escrowVout: number): ProofOfPurchaseReport | null {
    const row = this.db
      .prepare(
        `SELECT d.report_json, r.reply_json
         FROM defect_reports d
         LEFT JOIN report_replies r
           ON d.escrow_txid = r.escrow_txid AND d.escrow_vout = r.escrow_vout
         WHERE d.escrow_txid = ? AND d.escrow_vout = ?`,
      )
      .get(escrowTxId, escrowVout) as { report_json: string; reply_json: string | null } | undefined;
    if (!row) return null;
    const report = JSON.parse(row.report_json) as ProofOfPurchaseReport;
    if (row.reply_json) {
      report.sellerReply = JSON.parse(row.reply_json) as SignedSellerReportReply;
    }
    return report;
  }

  upsertReportReply(reply: SignedSellerReportReply): void {
    this.db
      .prepare(
        `INSERT INTO report_replies (escrow_txid, escrow_vout, listing_id, reply_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(escrow_txid, escrow_vout) DO UPDATE SET
           reply_json = excluded.reply_json,
           created_at = excluded.created_at`,
      )
      .run(
        reply.body.escrowTxId,
        reply.body.escrowVout,
        reply.body.listingId,
        JSON.stringify(reply),
        reply.body.createdAt,
      );
  }

  getState(key: string): string | null {
    const row = this.db
      .prepare(`SELECT value FROM indexer_state WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO indexer_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  // --- Blind E2E-Encrypted Buyer Library Sync ---

  putEncryptedLibrary(
    slotId: string,
    authTokenHash: string,
    payloadJson: string,
  ): { ok: true; updatedAt: string } | { ok: false; reason: 'auth_mismatch' } {
    const existing = this.db
      .prepare(`SELECT auth_token_hash FROM library_sync WHERE slot_id = ?`)
      .get(slotId) as { auth_token_hash: string } | undefined;
    if (existing && existing.auth_token_hash !== authTokenHash) {
      return { ok: false, reason: 'auth_mismatch' };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO library_sync (slot_id, auth_token_hash, payload_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(slot_id) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(slotId, authTokenHash, payloadJson, now);
    return { ok: true, updatedAt: now };
  }

  getEncryptedLibrary(slotId: string): { payloadJson: string; updatedAt: string } | null {
    const row = this.db
      .prepare(`SELECT payload_json, updated_at FROM library_sync WHERE slot_id = ?`)
      .get(slotId) as { payload_json: string; updated_at: string } | undefined;
    if (!row) return null;
    return { payloadJson: String(row.payload_json), updatedAt: String(row.updated_at) };
  }

  // --- Phase 2.2: Anchor Block Confirmation & Random Sample Sidecars ---

  recordAnchorBlockConfirmation(
    listingId: string,
    anchorBlockHash: string,
    anchorBlockHeight: number,
  ): void {
    this.db
      .prepare(
        `UPDATE listings
         SET anchor_block_hash = COALESCE(anchor_block_hash, ?),
             anchor_block_height = COALESCE(anchor_block_height, ?)
         WHERE listing_id = ?`,
      )
      .run(anchorBlockHash.toLowerCase(), anchorBlockHeight, listingId);
  }

  upsertRandomSampleSet(sampleSet: SignedRandomSampleSet): void {
    this.db
      .prepare(
        `INSERT INTO random_sample_sets (
           listing_id, anchor_block_hash, anchor_block_height, signed_json, created_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(listing_id) DO UPDATE SET
           anchor_block_hash = excluded.anchor_block_hash,
           anchor_block_height = excluded.anchor_block_height,
           signed_json = excluded.signed_json,
           created_at = excluded.created_at`,
      )
      .run(
        sampleSet.body.listingId,
        sampleSet.body.anchorBlockHash.toLowerCase(),
        sampleSet.body.anchorBlockHeight,
        JSON.stringify(sampleSet),
        sampleSet.body.createdAt,
      );
  }

  getRandomSampleSet(listingId: string): SignedRandomSampleSet | null {
    const row = this.db
      .prepare(`SELECT signed_json FROM random_sample_sets WHERE listing_id = ?`)
      .get(listingId) as { signed_json: string } | undefined;
    return row ? (JSON.parse(String(row.signed_json)) as SignedRandomSampleSet) : null;
  }

  private mapListing(row: Record<string, unknown>): StoredListingRow {
    return {
      listingId: String(row.listing_id),
      creatorId: String(row.creator_id),
      revision: Number(row.revision),
      status: String(row.status) as 'active' | 'delisted',
      approvalStatus: String(row.approval_status) as ApprovalStatus,
      anchorTxId: String(row.anchor_txid),
      initialAnchorTxId: row.initial_anchor_txid
        ? String(row.initial_anchor_txid)
        : String(row.anchor_txid),
      anchorBlockHash: row.anchor_block_hash ? String(row.anchor_block_hash) : null,
      anchorBlockHeight:
        row.anchor_block_height !== null && row.anchor_block_height !== undefined
          ? Number(row.anchor_block_height)
          : null,
      anchorBound: Boolean(row.anchor_bound),
      storefrontFeeTxId: row.storefront_fee_txid ? String(row.storefront_fee_txid) : null,
      feePaidSats: Number(row.fee_paid_sats),
      listingSha256: String(row.listing_sha256),
      signedListing: JSON.parse(String(row.signed_json)) as SignedListing,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapPurchaseRequest(row: Record<string, unknown>): PurchaseRequestRecord {
    return {
      requestId: String(row.request_id),
      listingId: String(row.listing_id),
      creatorId: String(row.creator_id),
      buyerKemPubkeyHex: String(row.buyer_kem_pubkey_hex),
      purchaseMode:
        row.purchase_mode === 'instant' || row.purchase_mode === 'next-block'
          ? (String(row.purchase_mode) as FulfillmentMode)
          : 'manual',
      quantity:
        row.quantity !== null && row.quantity !== undefined ? Math.max(1, Number(row.quantity)) : 1,
      offerSats:
        row.offer_sats !== null && row.offer_sats !== undefined ? Number(row.offer_sats) : null,
      requestKind:
        row.request_kind === 'direct_invoice' ? 'direct_invoice' : 'escrow',
      offerDeadlineAt: row.offer_deadline_at ? String(row.offer_deadline_at) : null,
      status: String(row.status) as PurchaseRequestStatus,
      offerId: row.offer_id ? String(row.offer_id) : null,
      sealedOfferEnvelope: row.sealed_offer_json
        ? (JSON.parse(String(row.sealed_offer_json)) as SealedEnvelope)
        : null,
      sealedFundingEnvelope: row.sealed_funding_json
        ? (JSON.parse(String(row.sealed_funding_json)) as SealedEnvelope)
        : null,
      sealedClaimEnvelope: row.sealed_claim_json
        ? (JSON.parse(String(row.sealed_claim_json)) as SealedEnvelope)
        : null,
      escrowAddress: row.escrow_address ? String(row.escrow_address) : null,
      escrowTxId: row.escrow_txid ? String(row.escrow_txid) : null,
      escrowVout: row.escrow_vout !== null && row.escrow_vout !== undefined ? Number(row.escrow_vout) : null,
      buyerPubkeyHex: row.buyer_pubkey_hex ? String(row.buyer_pubkey_hex) : null,
      hashLockHex: row.hash_lock_hex ? String(row.hash_lock_hex) : null,
      amountSats: row.amount_sats !== null && row.amount_sats !== undefined ? Number(row.amount_sats) : null,
      refundTimeoutBlocks:
        row.refund_timeout_blocks !== null && row.refund_timeout_blocks !== undefined
          ? Number(row.refund_timeout_blocks)
          : null,
      claimTxId: row.claim_txid ? String(row.claim_txid) : null,
      claimTxHex: row.claim_tx_hex ? String(row.claim_tx_hex) : null,
      statusNote: row.status_note ? String(row.status_note) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
