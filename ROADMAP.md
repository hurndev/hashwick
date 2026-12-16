# Hashwick Roadmap

Hashwick is an open, non-custodial protocol for direct digital commerce with a 0% sales cut, blind relays, atomic payment-for-key settlement, and post-quantum application-layer cryptography.

This roadmap tracks what is already implemented and the technical milestones planned toward mainnet and a `v1.0.0` release.

---

## Shipped (Live on BCH Chipnet & Kaspa Testnet-10)

* **Post-quantum cryptographic core & KKW ZK engine (`crates/hashwick-{crypto,zk,wasm,cli}`):** `ML-DSA-65` `hwk1...` creator identities, `ML-KEM-768` sealed envelopes, streaming `HWKC` `AES-256-GCM` archives, `pi_wrap` and `pi_sample` KKW MPC-in-the-Head proofs (`< 2^-128.1` soundness, zero trusted setup) compiled to native Rust and browser WASM.
* **Dual-chain atomic escrow & cross-language golden vectors (`packages/{protocol,contracts}`, `crates/hashwick-protocol`):**
  * Bitcoin Cash CashScript `HashLockEscrow` P2SH32 covenant (on-chain `priceSats` enforcement, 1-4 UTXO top-ups, automatic `buyerChangePkh` surplus return, BIP68 CSV refunds, 0-conf DSProof checks, `HWK1` `OP_RETURN` anchors).
  * Kaspa P2SH HTLC redeem script, BIP-340 Schnorr sighash, DAA-score relative timelocks, and transaction-level `HWK1` payload anchors.
* **On-chain privacy:** Per-offer derived claim keys and watch-only `xpub`/`tpub` payout addresses sealed inside `ML-KEM-768` offers, plus encrypted buyer funding notices so relays cannot link listings to escrow transactions.
* **Immutable multi-artifact listings & pricing:** Per-item `K_item = SHA256(tag16 || K_master)` subkeys, pay-what-you-want, `$0` free releases, fiat-pegged quoting, multi-copy offers, and direct extra-copy invoices.
* **Verifiable previews & block-hash random sampling:** `pi_sample`-proven free previews and deterministic confirmed-block-hash random sampling (`per-file` equal probability, <=50% per-file cap) with client-side slicing and lossless reassembly for audio, video, masked images, PDF, EPUB, CBZ, and text.
* **Portable identity, backups & trust layer:** Signed global creator profiles, DNS TXT domain verification, mutual Nostr `npub` attestations, `.hashwick-receipt` and `.hashwick-swap` backups, buyer-verified defect reports, objective fraud proofs, signed seller replies, and opt-in moderator inspection.
* **Reference apps:** Self-hostable storefront (`apps/indexer` + `apps/web` with Chipnet testnet faucet), headless seller daemon (`@hashwick/seller`), native Rust buyer library and CLI (`hashwick-client`, `hashwick-buyer-cli`), and the Qt 6 desktop client (`crates/hashwick-qt`).
* **Core Protocol & Storefront API specs:** [spec/protocol-v1.md](./spec/protocol-v1.md) and [docs/storefront-api-v1.md](./docs/storefront-api-v1.md).

---

## Near-Term: Protocol v1.x & Core Features

1. **Private / unlisted listings and bespoke handoffs:**
   * Additive v1.x `visibility: "unlisted"` and optional `maxCopies: 1` with capability links (secret in URL fragment) so creators, freelancers, and researchers can run 1-to-1 atomic deliverable swaps without listing publicly in a storefront catalog.
2. **Testnet sandbox checkout & protocol inspector:**
   * Ephemeral in-browser testnet wallet with automatic faucet funding and a step-by-step live cryptographic trace (ML-KEM envelope, WASM `pi_wrap` verification, escrow funding, on-chain preimage reveal, local decryption) so users can test a full on-chain swap without external wallet setup.
3. **Random-sampling anti-grinding hardening:**
   * Increase default micro-slice count `k` to raise grinding cost exponentially.
   * Display the exact listing fee paid for each listing directly in clients (web and desktop) alongside random-sample badges, clearly noting when a listing paid `$0` and offers best-effort sampling only.
   * Add optional **pre-committed, unslashable BIP68 time-locked identity fidelity bonds**: creators can lock collateral to themselves under their `hwk1...` identity before anchoring listings (`bond.confirmHeight < listing.anchorHeight`), and clients display the bond alongside the identity's on-chain `anchored / revealed` history so sellers can deter Sybil grinding without paying large non-refundable listing fees.

---

## Mainnet Readiness

1. **Native MUSD (`CashToken`) listings & escrow:**
   * Extend `HashLockEscrow` to lock fungible CashTokens (`MUSD` as a first-class preset) alongside dust for claim miner fees, eliminating BCH price volatility across manual escrows.
   * Optional single-transaction Cauldron DEX `BCH -> MUSD` checkout for connected wallets.
2. **Seller tools & background tray mode in `hashwick-qt`:**
   * Full listing publishing, catalog management, and background system-tray auto-fulfillment inside the Qt 6 desktop client so sellers can run Instant delivery locally without provisioning a VPS.
3. **Self-hosted BCH full node & Fulcrum backend:**
   * Run a dedicated BCH node + Fulcrum indexer for production storefronts to minimize query latency and eliminate third-party Electrum rate limits and privacy leaks.
4. **Bitcoin Cash mainnet beta:**
   * Deploy BCH mainnet support with explicit pre-audit guardrails and conservative recommended listing caps while per-purchase non-custodial escrows are battle-tested in production.

---

## Ecosystem, Multi-Storefront Federation & `v1.0.0`

1. **Storefront discovery & federation:**
   * Standardized `/.well-known/hashwick-storefront.json` manifest (chain, fee policy, focus tags, moderation stance) and open directory lists.
   * Multi-storefront switching in `hashwick-qt` and 1-click listing mirroring across storefronts in the Seller Dashboard.
   * Open namespaced `ListingBody.extensions` support so specialized storefronts (music, indie games, books, datasets) can carry rich domain metadata while keeping the signed core portable everywhere.
2. **Multi-party payouts (collaborator revenue splits):**
   * `payouts[]` array in `WrappedOfferBody` enforced on-chain inside `HashLockEscrow.claim()` for bands, co-authors, and small teams.
3. **Independent security audit (`v1.0.0`):**
   * Third-party cryptographic and contract audit covering `crates/hashwick-{crypto,zk}`, CashScript `HashLockEscrow` + MUSD CashToken covenant, and Kaspa HTLC before tagging `v1.0.0`.
4. **Kaspa mainnet & multi-GB distribution:**
   * Kaspa mainnet deployment and optional BitTorrent WebSeed (BEP 19) mirrors for large encrypted releases.

---

## Explicit Non-Goals

* **Custodial balances or sales commissions:** Storefronts take a 0% sales cut and never hold funds or plaintext keys.
* **In-app DRM or locked streaming libraries:** Buying DRM-free files to own and use offline is the point.
* **Crowd-slashed seller collateral:** Slashing bonds via buyer votes is trivially griefable by competitors; any listing bond stays unslashable (time-locked back to the seller).
* **Mandatory central registry or IPFS pinning dependency:** Content stays content-addressed over plain HTTPS/Arweave mirrors, and any storefront can operate independently.
