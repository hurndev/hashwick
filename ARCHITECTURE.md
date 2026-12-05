# Hashwick — Technical Architecture & Protocol Specification

Hashwick is a trustless, non-custodial, peer-to-peer digital goods marketplace built on **Bitcoin Cash (BCH)** with **post-quantum cryptography** across every layer except Bitcoin Cash Layer-1 spend authorization.

---

## 1. Core Security Model

| Layer | Primitive | Quantum Status |
| :--- | :--- | :--- |
| **File Encryption (`C`)** | Streaming chunked `AES-256-GCM` with random 256-bit `K_master` | Post-Quantum (128-bit Grover) |
| **Commitments (`H(C)`, `h_master`)** | `SHA-256` | Post-Quantum |
| **Atomic Swap Lock (`h_t`)** | BCH `OP_SHA256` hash-lock on random 256-bit preimage `t` | Post-Quantum |
| **Key Wrapping Proof (`pi_wrap`)** | Hash-based MPC-in-the-Head (KKW / Picnic3-style, SHA-256 / SHAKE256) | Post-Quantum (zero trusted setup) |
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

---

## 2. Bitcoin Cash Escrow Contract (`HashLockEscrow`)

```solidity
pragma cashscript ^0.10.0;

contract HashLockEscrow(
    pubkey buyerPk,
    pubkey sellerPk,
    bytes32 hashLock,
    int refundTimeout
) {
    function claim(sig sellerSig, bytes32 preimage) {
        require(sha256(preimage) == hashLock);
        require(checkSig(sellerSig, sellerPk));
    }

    function refund(sig buyerSig) {
        require(tx.age >= refundTimeout);
        require(checkSig(buyerSig, buyerPk));
    }
}
```

* Each purchase uses an ephemeral `buyerPk` derived from the buyer's local Hashwick seed so the user can fund from *any* BCH wallet via standard QR code while Hashwick handles claim monitoring, local decryption, and automatic timeout refunds.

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
  * **Cover art & free previews:** Sellers may attach one unencrypted cover image and up to eight unencrypted audio/PDF previews. Each is uploaded to a content-addressed blob store and referenced in the signed listing as `{ sha256, sizeBytes, mimeType, mirrors }`. The storefront serves the MIME type recorded in the listing, so signed audio plays inline and signed PDFs open without a second trust decision.
  * **Large-file streaming:** Browser publishing and buyer decryption process archives one authenticated 1 MiB AES-256-GCM chunk at a time in WASM. Encrypted/decrypted output is written to Origin Private File System storage, and blob uploads stream directly to indexer disk while being hashed. Multi-hundred-megabyte archives no longer require a whole-file JavaScript buffer, hex string, or base64 string.
* **On-Chain Anchor (`OP_RETURN`) & PQ Revisions:**
  * `OP_RETURN "HWK1" <creator_id_hash_20B> <listing_sha256_32B>`
  * Every `listing.json` carries `{ listingId, revision, status: "active" | "delisted" }` signed by the creator's **`ML-DSA-65`** key. Price updates and delistings simply anchor a higher revision signed by the same PQ key (no second storefront fee required), keeping update authority 100% post-quantum.
* **Configurable Storefront Policy (`GET /api/indexer-info`):**
  * Each storefront/indexer sets its own anti-spam policy (`fee` to operator's BCH address, `free`, `burn`, or `bond`) and moderation rules.
  * Flagship Hashwick requires a non-refundable BCH submission fee output in the initial anchor tx to fund infrastructure and moderation while taking a **0% cut on sales**.
  * Purchase requests and blob uploads use per-client-IP fixed-window rate limits. Abandoned pre-funding requests expire automatically (default 7 days); funded escrows are never cleaned up by the indexer.
* **Moderation, Approval Queue & Anti-Bait-and-Switch:**
  * Storefronts fetch, `SHA-256`-verify, and cache/re-encode cover thumbnails and previews on their own origin (preventing visitor IP leaks and post-approval image swaps), with a manual approval queue for new/untrusted sellers.
  * Negative defect reports require an on-chain **Proof-of-Purchase** (`buyerPk` signature referencing a settled escrow txid) to prevent review-bombing while avoiding easily wash-traded positive star ratings.
* **Domain Verification:** Optional live check of `https://<domain>/.well-known/hashwick.json`. The seller signs the canonical payload `hashwick:domain:v1\n{creatorId, domain, version}` with their **`ML-DSA-65`** key and serves:
  ```json
  {
    "body": { "version": 1, "creatorId": "hwk1...", "domain": "example.com" },
    "creatorPublicKeyHex": "...",
    "signatureHex": "..."
  }
  ```
  Creator pages fetch this file through the indexer (avoiding browser CORS), verify the signature, confirm the domain/creator/key match the signed listing, and display the live result with a check timestamp.
