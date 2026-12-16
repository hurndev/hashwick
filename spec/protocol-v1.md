# Hashwick Protocol Specification (v1)

**Status:** Draft v1.2 (wire formats implemented in `crates/hashwick-{crypto,zk,protocol}` and `packages/{protocol,contracts}`)  
**License:** MIT

Hashwick is an open, non-custodial, post-quantum-ready protocol for exchanging encrypted digital files for on-chain payment without platform middlemen or custodial escrow.

This document defines the **Hashwick Core Protocol** independently of any specific storefront operator, web frontend, or desktop client.

---

## 1. Architecture Boundaries & Versioning

"Hashwick" comprises three cleanly separated layers. Implementations may replace any layer independently as long as they conform to the layer boundary below it.

| Layer | Specification | What It Defines | Versioning Policy |
| :--- | :--- | :--- | :--- |
| **1. Core Protocol** | This document (`spec/protocol-v1.md`) | Cryptographic primitives, `hwk1...` creator identities, encrypted container format, `pi_wrap` / `pi_sample` ZK circuits, canonical signed envelopes, atomic swap state machine, receipts, objective fraud proofs, and chain bindings (Appendices A–B). | Major version (`v1`) freezes wire formats and domain separators. Minor revisions (`v1.1`, `v1.2`, …) are strictly additive and backward-compatible. |
| **2. Storefront API** | [`docs/storefront-api-v1.md`](../docs/storefront-api-v1.md) | Optional HTTP relay, catalog, content-addressed blob storage, SSE notifications, and discovery interface (`x-hashwick-api-version: 1`). | Additive within `v1`. Any third-party storefront may implement or extend it. |
| **3. Applications** | Reference apps in `apps/` and `crates/` | `hashwick-storefront` (`apps/indexer` + `apps/web`), `hashwick-qt` (desktop client), `@hashwick/seller` (headless seller daemon), `hashwick-buyer-cli`, and `hashwick-rs` libraries. | Semver (`0.x` during testnet/beta; `1.0.0` after independent security audit). |

> **Storefront Independence:** Public deployments such as `hashwick.org` and `kas.hashwick.org` are individual storefronts running the reference software, not central authorities. A creator's `hwk1...` identity, signed listings, and receipts are portable across any compliant storefront or direct peer-to-peer mirror.

---

## 2. Security & Threat Model

### 2.1 What the Protocol Guarantees Mathematically
* **Atomic payment-for-key delivery:** A seller cannot claim escrowed funds without revealing the exact 32-byte preimage `t` on-chain that unwraps `K_master` committed to by the signed listing (`h_master = SHA256(K_master)`).
* **No selective scamming:** Because `h_master` and every artifact's ciphertext & plaintext `SHA-256` are signed into the immutable listing, every buyer receives the exact same key to the exact same committed files.
* **Unilateral refunds:** If a seller disappears or refuses to claim, the buyer reclaims 100% of escrowed funds after the agreed relative timelock with zero seller or storefront cooperation.
* **Blind relays:** Storefronts never hold funds, plaintext files, `K_master`, or unencrypted wrapped keys (`e`). Off-chain offers and funding notices are end-to-end encrypted with `ML-KEM-768`.
* **Per-sale on-chain unlinkability:** Public listings omit static payout/claim keys. Every offer derives a fresh claim key and payout address sealed inside the buyer's `ML-KEM-768` envelope.
* **Post-quantum application security:** Creator identity (`ML-DSA-65`), off-chain envelopes (`ML-KEM-768`), file encryption (`AES-256-GCM`), commitments (`SHA-256`), and zero-knowledge proofs (`KKW MPC-in-the-Head`) rely solely on post-quantum lattice, hash, and symmetric assumptions with **zero trusted setup**.

### 2.2 Explicit Cryptographic Boundaries
* **Layer-1 spend authorization:** Final on-chain transaction signatures on Bitcoin Cash and Kaspa use classical `secp256k1` Schnorr as required by each L1's consensus rules. Application-layer PQ security protects confidentiality, creator identity, and swap key secrecy even against harvest-now-decrypt-later adversaries, but L1 UTXO security inherits each blockchain's L1 signature assumptions.
* **Static content quality:** Cryptography proves you received the exact key to the exact committed file, not that a song sounds good or a binary is bug-free. Content trust relies on creator identity (`hwk1...`, DNS TXT, Nostr WoT), provable free previews (`pi_sample`), block-hash random sampling, and buyer-verified defect reports / objective fraud proofs.
* **Random-sampling anti-grinding:** Block-hash random sampling deters fake uploads only when anchoring a listing carries non-trivial economic cost (listing fee or time-locked fidelity bond) or reputation visibility. See Section 8.3.

---

## 3. Cryptographic Primitives & Key Hierarchy

| Component | Algorithm / Construction | Parameters & Notes |
| :--- | :--- | :--- |
| **Creator Identity & Signatures** | `ML-DSA-65` (FIPS 204) | Public key: `1952 B`, Secret key: `4032 B`, Context: `"hashwick:identity:v1"` |
| **Creator ID (`hwk1...`)** | `Bech32m("hwk", SHA256("hashwick:pk:ml-dsa-65:v1" \|\| pk_bytes))` | 32-byte digest encoded as Bech32m |
| **Off-Chain Envelopes** | `ML-KEM-768` (FIPS 203) + `AES-256-GCM` | AAD: `"hashwick:ml-kem-768:envelope:v1"`; `aead_key = SHA256(AAD \|\| shared_secret \|\| kem_ct)` |
| **File Encryption** | Streaming chunked `AES-256-GCM` (`HWKC` v1) | Default chunk size `1,048,576 B` (1 MiB), 12-byte nonce, 16-byte GCM tag |
| **Commitments & Hash Lock** | `SHA-256` | 32-byte digests |
| **Zero-Knowledge Proofs** | KKW (Picnic3-style) MPC-in-the-Head | `N = 16` parties, `M = 250` rounds, `TAU = 36` opened online executions; soundness error `< 2^-128.1`; PRG: ChaCha20; RO: SHA-256; zero trusted setup |

### 3.1 Master Key & Per-Artifact Subkey Derivation
Each paid listing has a 32-byte symmetric master key `K_master` and public commitment:

```text
h_master = SHA256(K_master)
```

Sellers MAY derive `K_master` deterministically from their `ML-DSA-65` secret key and `listingId` so an exported vault can serve future listings without extra state:

```text
seed     = SHA256("hashwick:listing-seed:v1\n" || creator_sk_bytes)
K_master = SHA256("hashwick:listing-kmaster:v1\n" || seed || "\n" || listing_id)
```

Multi-artifact listings (`artifacts[]`) and sliced random-sample packages derive an independent 256-bit `AES-256-GCM` key per item using a single SHA-256 compression block (48-byte input):

```text
tag16  = SHA256("hashwick:item:v1" || item_id || salt32)[0..16]   // public (16 bytes)
K_item = SHA256(tag16 || K_master)                                // 32-byte item key
```

### 3.2 Per-Sale Key Wrapping (`pi_wrap`)
Locking an escrow directly to `K_master` would expose the file key on-chain after the first purchase. Instead, each sale uses a fresh 32-byte preimage `t` (sampled randomly or derived deterministically for manual slots via `SHA256("hashwick:preimage:v1" || seller_seed || listing_id || offer_index_be32)`):

```text
h_t  = SHA256(t)                                   // placed on-chain in HashLockEscrow
mask = SHA256("hashwick:wrap:v1" || t)             // 48-byte input (1 SHA-256 block)
e    = K_master XOR mask                           // sent off-chain inside ML-KEM envelope
```

The seller generates a non-interactive KKW proof `pi_wrap` over the public statement `(h_t, h_master, e)` proving knowledge of witness `t` such that:
1. `SHA256(t) == h_t`
2. `SHA256(e XOR SHA256("hashwick:wrap:v1" || t)) == h_master`

After the seller claims on-chain and reveals `t`, the buyer recovers `K_master = e XOR SHA256("hashwick:wrap:v1" || t)` and verifies `SHA256(K_master) == h_master`.

### 3.3 Provable Samples (`pi_sample`)
To reveal a hand-selected free preview or a block-hash-selected random sample directly from committed ciphertext without revealing `K_master`, the seller publishes `(tag16, K_item, pi_sample)` proving knowledge of `K_master` such that:
1. `SHA256(K_master) == h_master`
2. `SHA256(tag16 || K_master) == K_item`

`pi_sample` uses the identical KKW proof wire format as `pi_wrap` over a 2-block SHA-256 circuit (`NUM_SAMPLE_WORD_ANDS`), leaking zero bits of `K_master` or any unrevealed `K_item`.

### 3.4 Encrypted Archive Wire Format (`HWKC` v1)
Encrypted blobs use a 21-byte binary header followed by authenticated chunks:

```text
Header (21 bytes):
  [0..4]   magic      = "HWKC" (0x48 0x57 0x4b 0x43)
  [4]      version    = 0x01
  [5..9]   chunk_size = uint32 big-endian (default 1048576; must be > 0)
  [9..21]  base_nonce = 12 random bytes

For chunk index i = 0, 1, ... (final chunk has is_final = 1, all others is_final = 0):
  nonce[0..4]   = base_nonce[0..4]
  nonce[4..12]  = base_nonce[4..12] XOR uint64_be(i)
  aad (17B)     = "HWKC" || 0x01 || uint32_be(chunk_size) || uint64_be(i)[1..8] || uint8(is_final)
  ciphertext_i  = AES-256-GCM-Encrypt(key, nonce, plaintext_i, aad)   // len(plaintext_i) + 16B tag
```

Every non-final chunk MUST contain exactly `chunk_size` plaintext bytes; the final chunk contains `0..=chunk_size` bytes. Authenticating `is_final` and `chunk_index` in AAD prevents chunk reordering, duplication, or silent truncation.

---

## 4. Canonical Serialization & Signing Domains

All signed JSON bodies are serialized using deterministic canonical JSON (`canonicalJson`):
* Object keys are sorted lexicographically by UTF-16 code unit / ASCII order; keys with `undefined` values are omitted; no extra whitespace.
* Arrays preserve element order.
* Primitives serialize per standard JSON (`RFC 8259`).

Every `ML-DSA-65` signature is computed over `<domain>\n<canonicalJson(body)>` with FIPS 204 context `"hashwick:identity:v1"`:

| Object | Domain Prefix | Scope |
| :--- | :--- | :--- |
| `ListingBody` | `hashwick:listing:v1` | Core Protocol |
| `WrappedOfferBody` | `hashwick:offer:v1` | Core Protocol |
| `DirectPaymentInvoiceBody` | `hashwick:direct-invoice:v1` | Core Protocol |
| `CreatorProfileBody` | `hashwick:creator-profile:v1` | Core Protocol |
| `RandomSampleSetBody` | `hashwick:random-samples:v1` | Core Protocol |
| `SellerReportReplyBody` | `hashwick:report-reply:v1` | Core Protocol |
| `SellerHeartbeatBody` | `hashwick:heartbeat:v1` | Storefront API |
| `SellerListingsRequestBody` | `hashwick:seller-listings:v1` | Storefront API |
| `MailboxOfferSubmissionBody` | `hashwick:mailbox-offer:v1` | Storefront API |
| `MailboxClaimSubmissionBody` | `hashwick:mailbox-claim:v1` | Storefront API |

A signature is valid only if:
1. `encode_creator_id(creator_id_hash(creatorPublicKeyHex)) == body.creatorId` (for records containing `creatorId`), and
2. `ML-DSA-65.Verify(creatorPublicKeyHex, payload, signatureHex, "hashwick:identity:v1") == true`.

---

## 5. Core Objects: Portable Envelope vs. Storefront Freedom

To enable an ecosystem of specialized storefronts (music, indie games, books/zines, datasets, private commissions) without vendor lock-in, Hashwick strictly separates the **standardized creator-signed core** from **storefront-specific presentation and policy**.

### 5.1 Standardized Creator-Signed Core (MUST be interoperable)
1. **`SignedListing` (`ListingBody` v1):**
   * Identity & revision: `version: 1`, `listingId`, `revision` (monotonic integer), `status: "active" | "delisted"`, `creatorId`, `publishedAt`.
   * Metadata: `creatorName`, `title`, `subtitle`, `description`, `category`, `formatSummary`, `contents[]`, optional `cover`.
   * Pricing & fulfillment: `priceSats` (`0` for free releases), optional `allowPayWhatYouWant`, `isFreeRelease`, `pricing` (`FiatPricingSpec`), `fulfillment` (`mode`, `daemonEndpoint`, `typicalWaitLabel`, `refundTimeoutBlocks`).
   * Content commitment (immutable across revisions): `masterKeyCommitment` (`h_master`), `archive` (`ContentSource`), `artifacts[]` (`ListingArtifact` with `keySaltHex`, `plaintextSha256`, `plaintextSizeBytes`, `source`), optional `provableSamples[]`, optional `randomSampling` (`RandomSamplingSpec`).
   * Off-chain privacy channel: `sellerKemPubkeyHex` (public `ML-KEM-768` encapsulation key for encrypted buyer funding notices). Static `sellerBchPubkeyHex` / `payoutAddress` are deprecated and omitted on v1.1+ listings.
   * **Immutability rule:** Revisions (`revision > 1`) MAY update metadata, pricing, mirrors, fulfillment settings, or `status` (`"delisted"`), and MUST NOT alter `masterKeyCommitment` or any committed artifact's `keySaltHex`, `plaintextSha256`, or ciphertext `sha256`.
2. **`SignedCreatorProfile` (`CreatorProfileBody` v1):** Portable global identity record binding `hwk1...` to `creatorName`, optional `verifiedDomain` (DNS TXT `_hashwick.<domain>` → `hashwick-verify=<creatorId>`), optional mutual BIP-340 Nostr attestation (`nostrNpub` + `nostrAttestation`), `creatorLinks[]`, optional public `tipAddress`, and self-reported `expectedReplyHours` / `manualRefundHours`.
3. **`SignedWrappedOffer` (`WrappedOfferBody` v1):** Sealed to the buyer's one-time `ML-KEM-768` public key. Contains `offerId`, `listingId`, `revision`, `hashLockHex` (`h_t`), `wrappedKeyHex` (`e`), `piWrapHex`, fresh per-offer `sellerBchPubkeyHex` (or chain claim pubkey), fresh `payoutAddress`, `quantity`, `priceSats`, `purchaseMode`, `refundTimeoutBlocks`, and `expiresAt`.
4. **`SignedDirectPaymentInvoice` (`DirectPaymentInvoiceBody` v1):** Lightweight single-tx invoice for buyers who already hold `K_master` and want additional copies/seats without repeating `pi_wrap` or escrow.
5. **Portable Buyer Artifacts (never sent to storefronts):**
   * **`.hashwick-receipt` (`schema: "hashwick.receipt.v1"`):** Self-contained proof of purchase (`settlement: "escrow" | "direct"`, `txid`, `vout`, `kMasterHex`, `hMasterHex`, `mirrors[]`, and `signedOffer` or `signedInvoice`).
   * **`.hashwick-swap` (`schema: "hashwick.swap.v1"`):** Self-contained active swap recovery file holding ephemeral buyer keys (`buyerKemSecretKeyHex`, `buyerEscrowPrivateKeyHex`), escrow parameters, and claim/refund state so any compliant client (web, Qt desktop, CLI) can resume, decrypt, or refund a swap.
6. **`ProofOfPurchaseReport` & `ObjectiveFraudProof`:** Dispute-only disclosure attaching the buyer's `secp256k1` signature and the creator-signed `WrappedOffer` (or `DirectPaymentInvoice`) referencing a settled on-chain `txid`. If `K_master` fails `AES-256-GCM` authentication or `plaintextSha256` verification, attaching `ObjectiveFraudProof { preimageTHex, artifactId?, failureKind }` allows any verifier to prove the defect deterministically.

### 5.2 Storefront Freedom & Extensions
Storefronts are free to choose their own:
* **Moderation & curation policy:** Open publishing, manual approval queues, niche editorial focus, search ranking, and delisting rules.
* **Anti-spam & listing fees:** `fee`, `free`, `burn`, or time-locked collateral (`bond`), advertised transparently via `GET /api/indexer-info`. **Storefronts take 0% of sales.**
* **Domain-specific metadata (`extensions`):** Future specialized storefronts MAY attach namespaced metadata under an optional `extensions` object (e.g. `{ "music.v1": { "bpm": 124, "tracks": [...] } }`) inside `ListingBody` or as storefront-indexed sidecars. Core clients MUST ignore unrecognized extension keys while preserving them during canonical JSON verification.
* **Storefront discovery:** Storefronts SHOULD expose `GET /api/indexer-info` (and optionally `/.well-known/hashwick-storefront.json`) advertising their chain, network, policy, capabilities, moderation stance, and focus tags so multi-storefront clients can discover and switch relays seamlessly.

### 5.3 Reserved Additive v1.x Protocol Extensions
The following optional fields are reserved for backward-compatible v1.x additions without breaking v1 parsers or signatures:
* **Unlisted / bespoke listings:** `ListingBody.visibility?: "public" | "unlisted"` and `maxCopies?: number` for private 1-to-1 commission/deliverable escrow links omitted from public catalog feeds.
* **Token-denominated pricing (e.g. BCH CashToken MUSD):** `pricingAsset?: { type: "native" } | { type: "cashtoken"; category: string; decimals: number; symbol: string }` on `ListingBody` and `WrappedOfferBody`.
* **Multi-party payouts:** `payouts?: Array<{ address: string; amount: number }>` on `WrappedOfferBody` for on-chain collaborator revenue splits enforced inside `claim()`.
* **Listing fidelity bonds:** Optional reference to an unslashable timelocked self-bond UTXO alongside the listing anchor for anti-grinding signaling.

---

## 6. Atomic Exchange State Machine

```text
  Seller Device                    Blind Storefront Relay                 Buyer Client
  ─────────────                    ──────────────────────                 ────────────
  1. Encrypt C (HWKC v1)
     Sign ListingBody (ML-DSA-65)
     Anchor HWK1 on-chain  ──────▶ Stores signed listing + C
                                   (optional: block confirms ──▶ random sample reveal)

                                                                          2. Verify ML-DSA-65 sig,
                                                                             pin hwk1..., inspect
                                                                             pi_sample previews.
                                   ◀── Request (pk_B, mode, qty) ────────    Generate ephemeral
                                                                             ML-KEM-768 (pk_B, sk_B)

  3. Derive fresh t, claim key,
     payout addr. Compute h_t, e,
     pi_wrap. Sign & ML-KEM-Seal
     offer to pk_B         ──────▶ Relays opaque envelope ──────────────▶ 4. Open with sk_B.
                                                                             Verify ML-DSA-65 sig,
                                                                             terms, and pi_wrap
                                                                             against h_master.

                                                                          5. Fund HashLockEscrow
                                                                             on-chain (exact price).
                                   ◀── Sealed FundedEscrowNotice ────────    Seal funding notice to
                                       (encrypted to seller pk_KEM)          seller's ML-KEM key.

  6. Open notice, verify UTXO
     (0-conf DSProof or 1-conf).
     Broadcast claim(sig, t) ────▶ [On-chain: t revealed publicly] ─────▶ 7. Extract t from claim tx,
                                                                             unwrap K_master, verify
                                                                             h_master, download C,
                                                                             decrypt & verify SHA-256.

  [Alternative: Seller does not claim before refundTimeout]
                                                                          7b. Broadcast refund(sig)
                                                                              after CSV/DAA timeout
                                                                              -> 100% funds returned.
```

### Fulfillment Modes
Fulfillment mode is a per-purchase service level, independent of whether the seller runs a browser tab, desktop app, or headless daemon:
* **Instant:** Requires a recent creator-signed online heartbeat. Seller must return a sealed offer within **30 seconds** (`INSTANT_OFFER_TIMEOUT_MS = 30_000`) or the buyer cancels with zero funds locked. Uses short fixed refund timeouts (`2` BCH blocks / `12,000` Kaspa DAA scores). Seller claims on 0-conf (after DSProof / confirmed-parent checks on BCH) or fast confirmation.
* **Next Block:** Online seller waits for 1 confirmation before claiming, using the listing's longer refund timeout.
* **Manual:** No online seller needed at request time. Zero funds are locked until a seller client returns a signed offer. Uses the listing's/profile's configured manual timeout (default `144–432` BCH blocks / `864,000` Kaspa DAA scores).

---

## 7. On-Chain Anchoring (`HWK1`)

Every anchored listing commits a 56-byte canonical anchor tuple:

```text
"HWK1" (4 bytes: 0x48 0x57 0x4b 0x31)
  || creator_id_hash[0..20]  (20 bytes)
  || SHA256(canonical_signed_listing_json) (32 bytes)
```

* **On Bitcoin Cash (Appendix A):** Encoded as a 60-byte `OP_RETURN` locking script (`0x6a 0x04 "HWK1" 0x14 <20B> 0x20 <32B>`).
* **On Kaspa (Appendix B):** Encoded as the raw 56-byte transaction-level `payload` (covered by Kaspa's BIP-340 Schnorr sighash).
* **Separate storefront admission fees (`HWKF`):** When mirroring an already-anchored listing onto another fee-charging storefront without creating a duplicate `HWK1` anchor, the storefront fee transaction uses the same 56-byte layout with magic `"HWKF"` (`0x48 0x57 0x4b 0x46`) committing to `(creator_id_hash[0..20], SHA256(canonical_signed_listing_json))` alongside the fee output.

---

## 8. Deterministic Block-Hash Random Sampling

### 8.1 Commitment & Selection
When a seller opts into random sampling, `ListingBody.randomSampling` (`RandomSamplingSpec`) commits to `sliceArtifactIds[]`, `sampleCount` (`1..15`), and `selectionMode` (`"per-file"` or legacy `"byte-weighted"`) **before** the `HWK1` anchor transaction confirms.

Once the anchor confirms in block `B` with hash `anchorBlockHash` (64 lowercase hex chars), deterministic selection uses `SHA-256` seeded with `(anchorBlockHash, listingId)` to pick `sampleCount` slices:
* **`per-file` (default):** Gives every sampled file equal probability (selecting distinct files first before repeating), using cumulative byte-weighted selection within each file and enforcing a **≤ 50% per-file reveal cap** so no single file is ever completely exposed.
* **`byte-weighted` (legacy):** Cumulative byte-offset selection across all eligible slices (prevents padding attacks with tiny real slices alongside one huge garbage slice).

### 8.2 Verification
The seller publishes a signed `SignedRandomSampleSet` containing `(anchorBlockHash, anchorBlockHeight, samples[])`, where each entry provides `(artifactId, sliceIndex, tag16Hex, kItemHex, piSampleSha256)`. Buyers MUST verify:
1. `anchorBlockHash` matches the confirmed on-chain block containing the listing's `HWK1` anchor transaction;
2. The revealed `(artifactId, sliceIndex)` list matches the exact deterministic output of the selector;
3. Every `tag16Hex` matches `SHA256("hashwick:item:v1" || artifactId || keySaltHex)[0..16]`;
4. Every `pi_sample` proof passes `verify_sample(h_master, tag16, k_item, pi_sample)`; and
5. Decrypted slice bytes match each artifact's committed `plaintextSha256`.

### 8.3 Anti-Grinding Semantics
If an attacker uploads a file that is fraction `p` real and `1 - p` fake, the probability of passing `k` independent random samples in one attempt is roughly `p^k`. Because a seller could abandon an unlucky anchor and re-list, **random sampling provides strong economic deterrence only when each attempt has meaningful cost** (a non-refundable storefront listing fee, an unslashable time-locked fidelity bond, and/or visible creator anchor-completion history).

Compliant clients SHOULD display the storefront's listing fee / bond policy alongside random sample badges and clearly indicate when a `$0`-fee storefront offers best-effort sampling only.

---

## Appendix A: Bitcoin Cash (`bch`) Chain Binding v1

* **Networks:** `mainnet` (`bitcoincash:`), `chipnet` (`bchtest:`).
* **Atomic unit:** `1 BCH = 100,000,000 satoshis`.
* **Anchor:** 60-byte `OP_RETURN` output (`encodeAnchorLockingBytecode`).
* **Escrow (`HashLockEscrow`, P2SH32):**
  * Parameters: `(pubkey buyerPk [33B compressed], pubkey sellerPk [33B compressed], bytes32 hashLock, int refundTimeout [BIP68 relative blocks], int priceSats, bytes20 buyerChangePkh)`.
  * **`claim(sig sellerSig, bytes32 preimage)`:**
    * Requires `sha256(preimage) == hashLock` and `checkSig(sellerSig, sellerPk)` on every escrow input.
    * On input `0`, verifies `1 <= tx.inputs.length <= 4`, requires all inputs share `tx.inputs[0].lockingBytecode`, sums `totalIn`, and enforces `totalIn >= priceSats`.
    * Fee ceiling `maxFee = 550 * n + 250` satoshis. If `surplus = totalIn - priceSats > 546 + maxFee`, enforces `tx.outputs.length >= 2`, `tx.outputs[1].lockingBytecode == P2PKH(buyerChangePkh)`, `tx.outputs[0].value <= priceSats`, and `tx.outputs[1].value >= surplus - maxFee`.
  * **`refund(sig buyerSig)`:** Requires `this.age >= refundTimeout` (BIP68 relative CSV) and `checkSig(buyerSig, buyerPk)`.
* **Reference implementation:** [`packages/contracts/contracts/HashLockEscrow.cash`](../packages/contracts/contracts/HashLockEscrow.cash), [`crates/hashwick-protocol/src/bch.rs`](../crates/hashwick-protocol/src/bch.rs).

---

## Appendix B: Kaspa (`kaspa`) Chain Binding v1

* **Networks:** `mainnet` (`kaspa:`), `testnet-10` (`kaspatest:`).
* **Atomic unit:** `1 KAS = 100,000,000 sompi`.
* **Keys & Hashing:** 32-byte x-only BIP-340 Schnorr public keys; P2SH script hash via unkeyed `BLAKE2b-256`; transaction hashing via keyed `BLAKE2b-256` with keys `"TransactionSigningHash"` and `"TransactionID"`.
* **Anchor:** 56-byte raw `HWK1` transaction `payload` (`encodeKaspaAnchorPayload`), covered by the transaction's Schnorr sighash.
* **Escrow (P2SH HTLC redeem script):**
  ```text
  OP_IF
    OP_SIZE <0x20> OP_EQUALVERIFY
    OP_SHA256 <32B hashLock> OP_EQUALVERIFY
    <32B sellerXOnlyPk> OP_CHECKSIG
  OP_ELSE
    <unsigned-LE refundTimeoutDaaScores> OP_CHECKSEQUENCEVERIFY
    <32B buyerXOnlyPk> OP_CHECKSIG
  OP_ENDIF
  ```
  * **Claim spending script:** `<sig+sighashType> <32B preimage> OP_TRUE <redeemScript>`
  * **Refund spending script:** `<sig+sighashType> OP_FALSE <redeemScript>` (with input sequence set to `refundTimeoutDaaScores`, relative DAA-score lock; defaults: `12,000` instant, `864,000` manual).
* **Reference implementation:** [`packages/contracts/src/kaspa.ts`](../packages/contracts/src/kaspa.ts), [`crates/hashwick-protocol/src/kaspa.rs`](../crates/hashwick-protocol/src/kaspa.rs).

---

## 9. Conformance & Cross-Language Golden Vectors

TypeScript (`packages/protocol`, `packages/contracts`) and Rust (`crates/hashwick-crypto`, `crates/hashwick-zk`, `crates/hashwick-protocol`) implementations are cross-checked against shared deterministic test vectors covering canonical JSON, `HWK1` anchors, BCH P2SH32 escrow derivation/preimage extraction/refunds, Kaspa P2SH HTLC derivation/sighash/txid/preimage extraction, and block-hash random sampling:
* [`packages/contracts/src/golden-vectors.test.ts`](../packages/contracts/src/golden-vectors.test.ts)
* [`crates/hashwick-protocol/tests/`](../crates/hashwick-protocol)
