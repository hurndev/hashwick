# Hashwick — Technical Architecture & Protocol Specification

Hashwick is a trustless, non-custodial, peer-to-peer digital goods marketplace built on **Bitcoin Cash (BCH)** with **post-quantum cryptography** across every layer except Bitcoin Cash Layer-1 spend authorization.

---

## 1. Core Security Model

| Layer | Primitive | Quantum Status |
| :--- | :--- | :--- |
| **File Encryption (`C`)** | Streaming chunked `AES-256-GCM` (1 MiB chunks) with `K_master` / per-item `K_item = SHA256(tag16 \|\| K_master)` | Post-Quantum (128-bit Grover) |
| **Commitments (`H(C)`, `h_master`)** | `SHA-256` | Post-Quantum |
| **Atomic Swap Lock (`h_t`)** | BCH `OP_SHA256` hash-lock on random 256-bit preimage `t` | Post-Quantum |
| **Key & Sample Proofs (`pi_wrap`, `pi_sample`)** | Hash-based MPC-in-the-Head (KKW / Picnic3-style, SHA-256 / SHAKE256) | Post-Quantum (zero trusted setup) |
| **Off-Chain Confidentiality** | `ML-KEM-768` (FIPS 203) + `AES-256-GCM` envelope (+ PQ TLS) | Post-Quantum |
| **Creator Root Identity** | `ML-DSA-65` (FIPS 204), public ID `hwk1...` (`Bech32m(SHA256(pk))`) | Post-Quantum |
| **BCH L1 Spend Auth** | `secp256k1` Schnorr (enforced by Bitcoin Cash consensus) | Classical (L1 constraint) |

### Key Wrapping Relation (`pi_wrap`)
For each buyer purchase (or pre-signed manual offer slot):
1. Seller derives or samples a fresh 32-byte secret `t`.
2. `h_t = SHA256(t)` (32 bytes, placed into BCH `HashLockEscrow`).
3. `mask = SHA256("hashwick:wrap:v1" || t)` (32 bytes; 48-byte input fits in 1 SHA-256 block).
4. `e = K_master XOR mask` (32 bytes, sent off-chain inside ML-KEM envelope).
5. `pi_wrap` proves knowledge of `t` such that:
   * `SHA256(t) == h_t`
   * `SHA256(e XOR SHA256("hashwick:wrap:v1" || t)) == h_master`

Anyone observing the BCH blockchain sees `t` when the seller claims, but without `e` (kept off-chain and encrypted via ML-KEM), `t` reveals nothing about `K_master`. An unpaid attacker who obtains `(h_t, e, pi_wrap)` cannot recover `t` from `h_t` even with a quantum computer.

### Per-Item Subkeys & Provable Samples (`pi_sample`)
Multi-file releases (`artifacts[]`) and sliced random-sample packages derive an independent 256-bit encryption key for every item without changing `pi_wrap` or the escrow contract:
1. `tag16 = SHA256("hashwick:item:v1" || itemId || salt32)[0..16]` (public)
2. `K_item = SHA256(tag16 || K_master)` (48-byte input fits in 1 SHA-256 block)
3. To reveal a free preview or BCH block-hash random sample, the seller publishes `(K_item, pi_sample)` proving:
   * `SHA256(K_master) == h_master`
   * `SHA256(tag16 || K_master) == K_item`

This lets any browser verify and decrypt the revealed preview or random sample directly from the committed ciphertext while leaking zero bits of `K_master` or unrevealed items.

---

## 2. Bitcoin Cash Escrow Contract (`HashLockEscrow`)

```solidity
pragma cashscript ^0.14.0;

contract HashLockEscrow(
    pubkey buyerPk,
    pubkey sellerPk,
    bytes32 hashLock,
    int refundTimeout,
    int priceSats,
    bytes20 buyerChangePkh
) {
    function claim(sig sellerSig, bytes32 preimage) {
        require(sha256(preimage) == hashLock);
        require(checkSig(sellerSig, sellerPk));
        // On input 0: sums 1..4 escrow inputs, enforces totalIn >= priceSats,
        // and if surplus > 546 + maxFee enforces change >= surplus - maxFee to buyerChangePkh.
    }

    function refund(sig buyerSig) {
        require(this.age >= refundTimeout);
        require(checkSig(buyerSig, buyerPk));
    }
}
```

* Each purchase uses an ephemeral `buyerPk` derived from the buyer's local vault and a fresh per-offer `sellerPk` (plus a per-offer `xpub`/`tpub`-derived or configured payout address sealed inside the `ML-KEM-768` offer envelope—never placed in the public listing).
* `HashLockEscrow` enforces the agreed `priceSats` on-chain, allows buyers to top up an underpayment across 1–4 UTXOs to the same escrow address, and automatically returns any overpayment above dust + fee allowance to `buyerChangePkh`.
* Buyers who already own `K_master` can purchase additional copies via a creator-signed `DirectPaymentInvoice` in a single direct BCH transaction (skipping `pi_wrap` and escrow).

---

## 3. Fulfillment Modes

Instant is a purchase-specific service level, not a server feature. The Seller Dashboard, `apps/seller-daemon`, and compatible custom clients all advertise availability through the same ML-DSA-65-signed presence heartbeat and accept requests through the same blind mailbox.

1. **Instant (`0-conf`, fixed `refundTimeout = 2 blocks`):** A buyer eligible for live presence can request Instant terms. The seller must return a valid sealed offer within **30 seconds**; otherwise the buyer cancels before funding and may retry in Manual mode. The seller client claims as soon as it safely sees the funding transaction (0-conf after DSProof / parent-input checks). If unclaimed, the buyer can reclaim the BCH unilaterally 2 blocks after the escrow confirms.
2. **Next Block (`1-conf`):** An online seller client waits for 1 block confirmation (~10 min) before claiming, with the listing's longer refund timeout.
3. **Manual:** No online client is required. A buyer can request Manual terms at any time with zero BCH locked until a seller client seals an offer. The seller client claims whenever it next runs; unfilled escrows use the listing's configured longer timeout (`288–432 blocks`, typically `48–72h`).

---

## 4. Hosting, Listing Anchors, Storefront Fees & Moderation

* **Content-Addressed HTTPS Hosting (`{ sha256, sizeBytes, mirrors }`)**:
  * Every asset (`listing.json`, cover art, previews, encrypted archive `C`) is committed by its exact `SHA-256` hash with one or more HTTPS mirror URLs (and optional `ipfs://` / `ar://` mirrors later).
  * **Automated-server sellers** serve their own `listing.json`, media, and `C` directly over HTTPS.
  * **Manual (no-server) sellers** upload to storefront HTTP/object storage (e.g., local disk in dev / Cloudflare R2 in production, covered by the listing fee) or supply their own HTTPS mirror URLs.
  * **No cross-hosting onto random sellers:** Sellers never host strangers' files. Resilience comes from independent Storefronts/Indexers syncing lightweight signed `listing.json` catalogs from BCH `OP_RETURN` + peer indexers + seller servers.
  * **Cover art, verified free previews & random sampling:** Sellers may attach one cover image, mark specific files as `pi_sample`-proven free previews (verified and decrypted inline in the browser), and opt into **BCH block-hash random sampling**. When random sampling is enabled, compatible files (MP3/WAV/FLAC/OGG/Opus/AAC/M4A audio clips, MP4/M4V/WebM video clips, 9-band masked PNG/JPG/WebP/BMP/static GIF images, PDF/EPUB/CBZ pages, and text/code/CSV excerpts) are split into partial slices encrypted under per-slice `K_item` keys. Once the listing's `OP_RETURN` anchor confirms, the confirmed BCH block hash deterministically selects partial slices (`per-file` equal probability across compatible files, capped at ≤50% per file so a whole file is never revealed). After purchase, the buyer's browser decrypts and losslessly reassembles the original file(s) locally.
  * **Large-file streaming & resumable mirrors:** Browser publishing and buyer decryption process archives one authenticated 1 MiB AES-256-GCM chunk at a time in WASM, backed by Origin Private File System storage. Downloads happen after settlement with automatic fallback across HTTPS / Arweave mirrors and HTTP `Range` resume support.
* **On-Chain Anchor (`OP_RETURN`) & PQ Revisions:**
  * `OP_RETURN "HWK1" <creator_id_hash_20B> <listing_sha256_32B>`
  * Every `listing.json` carries `{ listingId, revision, status: "active" | "delisted" }` signed by the creator's **`ML-DSA-65`** key. Revisions can update metadata, pricing (fixed BCH, fiat-pegged, pay-what-you-want, or `$0` free release), fulfillment mode, or delist status while keeping `masterKeyCommitment` and committed artifacts immutable.
* **Configurable Storefront Policy (`GET /api/indexer-info`):**
  * Each storefront/indexer sets its own anti-spam policy (`fee` to operator's BCH address, `free`, `burn`, or `bond`) and moderation rules.
  * The Hashwick storefront requires a non-refundable BCH submission fee output in the initial anchor tx to fund infrastructure and moderation while taking a **0% cut on sales**.
  * Purchase requests and blob uploads use per-client-IP fixed-window rate limits. Abandoned pre-funding requests expire automatically (default 7 days); funded escrows are never cleaned up by the indexer.
* **Moderation, Objective Fraud Proofs & Trust Layer:**
  * Storefronts fetch, `SHA-256`-verify, and cache cover assets on their own origin, with a manual approval queue for new/untrusted sellers.
  * Defect reports require a buyer proof-of-purchase referencing a settled escrow (or direct extra-copy) txid and attaching the creator-signed offer only on dispute (preserving on-chain privacy for normal sales). Objective fraud proofs mathematically verify corrupted decryptions or `plaintextSha256` mismatches; subjective reports support signed creator replies and opt-in moderator inspection (`K_master` sealed to the storefront's `ML-KEM` moderation key).
* **Creator Identity, Domain Verification, Nostr & Tipping:**
  * Optional live verification of `https://<domain>/.well-known/hashwick.json` signed with the creator's **`ML-DSA-65`** key (`hashwick:domain:v1\n{creatorId, domain, version}`).
  * Optional mutual BIP-340 + `ML-DSA-65` Nostr attestation (`npub1...`) linking the creator's Nostr profile (linked via `njump.me`), external profile links, and an optional public BCH tip address shown on the creator's profile page (kept separate from private sale payouts).
