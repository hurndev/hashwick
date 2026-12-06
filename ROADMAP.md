# Hashwick Roadmap

## Product Positioning & Trust Model

Hashwick is an **uncensorable, 0%-cut, private digital goods marketplace** (think Gumroad, Bandcamp, or itch.io without custodial middlemen or KYC), built on Bitcoin Cash with post-quantum application-layer cryptography.

A core design principle separates two kinds of trust:

* **Per-sale delivery trust (eliminated by cryptography):** Sellers cannot claim payment without releasing the exact decryption key for the committed listing, abandoned/crashed listings refund automatically via BIP68 timelocks, selective scamming and targeted tampered copies are impossible, and key delivery is provable on-chain with zero "he-said-she-said" disputes.
* **Static content trust (handled by identity, samples, and proofs):** Cryptography cannot judge artistic quality or inspect arbitrary binaries before decryption. Instead, standard listings stay **immutable** (fixed file hashes, metadata-only edits), backed by provable samples, creator identity / Nostr Web of Trust, and objective fraud proofs.

---

## Phase 1 — Core v1 Upgrades (Next)

### 1.1 On-Chain Privacy: Per-Offer Derived Keys & Encrypted Funding Notices
Eliminate on-chain linkability between listings, sales counts, and buyer UTXOs:

* **Remove static BCH keys from public `ListingBody`:** Derive a fresh `sellerBchPubkeyHex` and fresh `payoutAddress` per offer from a watch-only HD `xpub` in the seller vault, delivered only inside the `ML-KEM-768`-encrypted, `ML-DSA-65`-signed `WrappedOfferBody`.
* **Encrypted funding notices:** Encrypt buyer funding details (`escrowTxId`, `escrowAddress`, `buyerPubkeyHex`) to the seller's `ML-KEM` public key so storefront relays cannot link listings to on-chain transactions.
* **Dispute-only disclosure:** `ProofOfPurchaseReport` attaches the creator-signed `WrappedOfferBody` to prove an ephemeral escrow belonged to the listing, keeping normal purchases unlinkable on-chain.
* **Wallet-level CashFusion compatibility:** Document and support CashFusion workflows for sellers consolidating payouts and buyers funding from fused UTXOs.

### 1.2 Immutable Multi-Artifact Listings (`artifacts[]`)
Support real-world releases with multiple formats or platforms under a single purchase while keeping listing files immutable:

* **Per-item 1-block subkey derivation:**
  * `tag16 = SHA256("hashwick:item:v1" || itemId || salt32)[0..16]` (public)
  * `K_item = SHA256(tag16 || K_master)` (48-byte input fits in 1 SHA-256 block)
* **Independent AES-256-GCM keys:** Every artifact (`FLAC`, `MP3`, `Windows`, `macOS`, `Linux`, `PDF`, `EPUB`, or individual tracks) encrypts under its own derived `K_item` with zero nonce-reuse risk and zero changes to `pi_wrap` or `HashLockEscrow`.
* **Per-artifact `plaintextSha256`:** Each artifact commits to both its ciphertext `sha256` and `plaintextSha256` for objective verification and fraud proofs.
* **Immutability rule:** Standard listing revisions (`#/seller/edit/<id>`) may update metadata (title, description, price, fulfillment mode, delist) but keep `masterKeyCommitment` and committed artifacts immutable.
* **Progressive UX:** Single-file upload stays identical by default; an optional `+ Add another file` flow supports multi-format/multi-platform listings with auto-suggested labels, upfront file lists on the listing page, and selective per-file downloads after purchase.

### 1.3 Multiple Copies & Direct Extra-Copy Receipts
Allow buying multiple licenses/seats or additional copies without repeating atomic escrow unnecessarily:

* **Upfront multi-copy checkout:** Add `quantity` (default `1`) to `WrappedOfferBody` (`priceSats = quantity * unitPriceSats`)—still 1 `pi_wrap`, 1 `HashLockEscrow`, and 1 claim transaction.
* **Additional copies for existing owners:** When a buyer already owns `K_master`, skip `pi_wrap` and escrow. The seller signs a lightweight `DirectPaymentInvoice` (`listingId`, `revision`, `quantity`, `amountSats`, fresh `payoutAddress`) with `ML-DSA-65`, and the buyer pays in 1 direct BCH transaction.
* **Unified receipts & PoP:** Use one `.hashwick-receipt` format (`settlement: 'escrow' | 'direct'`) verified identically against the creator's `ML-DSA-65` signature and on-chain `txid`. PoP defect reports accept any settled `txid` (`escrow` or `direct`) paying at least `priceSats`.

### 1.4 Required Provable Hand-Selected Samples (`pi_sample`)
Any listing that provides a sample/preview must cryptographically prove that the sample comes directly from the committed encrypted package:

* **2-block `pi_sample` ZK circuit (`crates/hashwick-zk` + WASM):** Reuses `sha256_one_block` in the KKW MPC-in-the-Head prover to prove:
  1. `SHA256(K_master) == h_master`
  2. `SHA256(tag16 || K_master) == K_item`
* **Zero leakage:** Revealing `K_item` + `pi_sample` lets any buyer verify the proof and decrypt the sample straight out of the listing's committed blob while revealing zero bits of `K_master` or unrevealed items.
* **Single-file container support (e.g., `.epub`):** For multi-chapter monolithic formats like EPUB (ZIP), package chapters/assets as bundle items so Chapter 1 can be provably sampled while the buyer's browser re-zips all decrypted items into a standard `.epub` on download.

### 1.5 Private Purchase Backups & Portability
Prevent lost purchases when clearing browser storage or switching devices, without leaking purchase history:

* **1-click `.hashwick-receipt` export/import:** Portable ~1 KB JSON receipt (optionally passphrase-encrypted) containing listing metadata, settlement proof, `K_master`, and mirrors.
* **Deterministic buyer recovery seed:** Optional 12-word buyer vault mnemonic (with optional blind end-to-end encrypted library sync keyed by `SHA256(seed || "library")`).

### 1.6 Trust Layer: Nostr WoT, Objective Fraud Proofs & Seller Replies
Strengthen static content trust without introducing centralized gatekeepers:

* **Nostr `npub` mutual verification:** Cross-signed link between `hwk1...` (`ML-DSA-65`) and a creator's Nostr `npub` to enable Web-of-Trust signals (2-hop follow counts, NIP-05) alongside `.well-known/hashwick.json` and external creator links (GitHub/Codeberg, Bandcamp, YouTube).
* **Objective fraud proofs:** If `K_master` fails AES-256-GCM authentication on any chunk or decrypted output mismatches `plaintextSha256`, a settled buyer can submit `(escrowTxId, e, pi_wrap, sellerOfferSig)` so anyone can mathematically verify the defect.
* **Contextualized subjective reports:** Display report text, timestamps, listing age, and allow creators to publish **signed replies** to each report instead of wash-tradable percentage scores.
* **Opt-in moderator inspection:** Allow buyers filing subjective `wrong_content` reports to optionally attach `K_master` encrypted to a storefront's moderation `ML-KEM` key so operators can verify scams/malware privately without leaking legitimate files publicly.

### 1.7 Pricing & Hosting Flexibility
* **Pay-What-You-Want (PWYW):** Allow buyers to propose `offerSats >= listing.priceSats` in a single atomic escrow.
* **`$0` Free Releases:** Support unencrypted free releases paired with `DirectSupportPanel` tipping so creators can host demos, free singles, and open-source tools alongside paid releases.
* **Live fiat-pegged quoting:** Optional `displayCurrency` + `targetCents` metadata converted to locked sats by online seller clients at offer time (no on-chain revision required).
* **Arweave & resumable mirrors:** First-class support for permanent HTTPS mirrors (e.g., `https://arweave.net/<txid>`) inside `ContentSource.mirrors[]` plus HTTP `Range` resumable chunked downloads.

---

## Phase 2 — Major v2 Features (Planned Later)

### 2.1 Patreon-Style Subscriptions & Creator Passes
A dedicated protocol primitive separate from immutable listings, enabling 0%-cut, blind, uncensorable recurring memberships and software update channels:

* **Epoch keys (`K_epoch`):** Creators sell access to a billing period or season pass using the same `HashLockEscrow` + `pi_wrap` atomic swap. Ongoing posts, tracks, or patches during that epoch are encrypted under subkeys of `K_epoch` and relayed via blind storefronts.
* **Back-catalog key chains (optional):** Using a reverse SHA-256 chain (`K_{n-1} = SHA256("hashwick:prev:v1" || K_n)`), buying Month `n` automatically unlocks Month `n` plus the entire past archive (`K_1..K_n`), while keeping Month `n+1` locked until renewal.

### 2.2 Opt-In BCH Block-Hash Random Sampling
Non-interactive cut-and-choose built directly on top of `K_item` + `pi_sample` for ebooks, comics, albums, media packs, and datasets:

* Seller commits segmented encrypted items on-chain before confirmation.
* The confirmed BCH anchor block hash deterministically picks `k` random segments (~3–5% of the package), sampled by byte offset / uniform slice size (so a scammer cannot cheat by packing many tiny real slices next to one huge garbage slice), and the seller publishes only those `k` derived segment keys + `pi_sample` proofs.
* **Client-side `.epub` & `.cbz` page slicing:** For `.epub` ebooks, the browser unzips the archive locally, splits `.xhtml` chapters at `</p>` boundaries into ~2–4 KB page-sized slices (encrypting each under `K_i`), lets buyers read the randomly sampled pages directly in-browser before paying, and stitches/re-zips all decrypted slices back into a standard `.epub` on download. The same pattern applies to `.cbz` comics and multi-track albums.
* **Spoiler control:** Optional, transparently labeled sampling window (e.g., `"Sampled from first 85%"`) so fiction authors can prove authenticity without spoiling endings.
* Prevents Sybil scraping (fixed public sample) while exposing mostly-fake uploads before anyone buys. Opt-in only (not suited to compiled binaries).

### 2.3 MUSD (`CashToken`) Pricing & Atomic Cauldron Swaps
Eliminate BCH price volatility—especially valuable for slow/manual escrows:

* **Fungible CashToken escrow:** Extend `HashLockEscrow` to lock CashTokens (with **MUSD** as a first-class preset) plus ~2,000 sats dust for claim miner fees.
* **Single-tx Cauldron DEX checkout:** For connected wallets (WizardConnect / WalletConnect), compose a Cauldron `BCH → MUSD` swap and `HashLockEscrow` funding inside one atomic BCH transaction so BCH-only buyers can pay MUSD-priced listings seamlessly (plus 1-click refund swap-back).

### 2.4 Offline Seller Fulfillment: PWA Web Push & Android App
Bridge the gap between manual offline selling and running a VPS:

* **PWA + Web Push:** One-click push toggle in the Seller Dashboard that pings a seller's phone when an order arrives; tapping opens the dashboard and auto-fulfills.
* **Dedicated Android App:** Background service (UnifiedPush / FCM) capable of silently auto-fulfilling Instant orders from the seller's pocket with zero server setup.

### 2.5 Opt-In CashToken License & Collector NFTs
Optional mode for numbered/limited drops (`#001/100`), supporter badges, and token-gated perks:

* **Consensus-enforced encrypted key recovery:** Buyer sends `mask_B = SHA256("hashwick:nft:v1" || buyerBackupSecret || nftCategory || suffix8B)` (ML-KEM encrypted) to the seller; `claim()` atomically mints an immutable CashToken NFT whose 40-byte commitment holds `(K_master XOR mask_B) || suffix8B`, verified by CashScript `sha256(nftCommitment[0..32]) == h_masked` and a 2-block `pi_wrap`.
* Enables permanent, seller-independent `K_master` recovery from the buyer's wallet + seed (assuming `C` remains hosted on Arweave/mirrors).
* Strictly **opt-in** because minting from a listing's `nftCategory` publicly links the receiving wallet to that listing.

### 2.6 Multi-GB Distribution, Teams & Federation
* **Optional `.torrent` / `magnet:` mirrors with HTTP WebSeeds (BEP 19):** Allows desktop clients, NAS boxes, and sellers to seed large encrypted videos/games/datasets safely with zero piracy risk while HTTP WebSeeds keep downloads alive with zero peers.
* **Creator monetization tools:** Blind coupon/patron codes inside ML-KEM purchase requests, single-tx multi-item carts (`K_bundle`), CashScript collaborator revenue splits, and optional unslashable time-locked fidelity bonds / opt-in 2-of-3 arbitrators.
* **Storefront federation & creator feeds:** Standardized indexer catalog peering plus per-creator RSS/Atom and Nostr release feeds.

---

## Explicit Non-Goals

* **In-app paid media streaming library:** Buying DRM-free files to download and play offline in your own player is the point (in-app playback stays focused on previews/samples).
* **Mandatory sales fees for report percentages:** Hashwick keeps a **0% sales cut** and avoids wash-tradable report ratios.
* **Crowd-slashed seller collateral:** Automatically slashing bonds from buyer reports is trivially griefable by competitors.
* **IPFS pinning dependencies & in-browser BitTorrent clients:** Unreliable without centralized pinning services or incompatible with regular TCP/UDP peers.
