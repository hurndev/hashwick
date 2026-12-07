# Hashwick

**The trustless, post-quantum digital goods marketplace on Bitcoin Cash.**

Buy and sell DRM-free music, books, software, datasets, and art directly—with atomic payment-for-decryption-key settlement (`HashLockEscrow`), 0% platform sales cut, unlinkable per-offer `xpub`/`tpub` payouts and encrypted funding notices, optional Instant 0-conf delivery from any online seller client (or Next Block / Manual fulfillment with automatic escrow refunds), multi-file immutable listings, `pi_sample`-verified free previews and BCH block-hash random sampling (audio/video clips, masked image bands, PDF/EPUB/CBZ pages, text excerpts), fiat-pegged / pay-what-you-want / free pricing, retroactive extra-copy receipts, password-encrypted purchase backups, creator profiles with `.well-known` domain verification, Nostr (`njump.me`) links, and direct BCH tipping, and post-quantum cryptography across every layer except Bitcoin Cash L1 spend authorization.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the technical protocol specification and [ABOUT_AND_HOW_IT_WORKS.md](./ABOUT_AND_HOW_IT_WORKS.md) for the plain-English overview.

## Workspace Layout

* `crates/hashwick-crypto` — `ML-DSA-65` (FIPS 204) `hwk1...` creator identities, `ML-KEM-768` (FIPS 203) sealed envelopes, chunked streaming `AES-256-GCM` archives, per-item `K_item` derivation, deterministic manual preimage derivation.
* `crates/hashwick-zk` — Pure-Rust KKW (Picnic3-style) hash-based MPC-in-the-Head post-quantum ZK prover & verifier for `pi_wrap` and `pi_sample` (128.1-bit soundness, zero trusted setup).
* `crates/hashwick-wasm` — Self-contained `apps/web/public/hashwick.wasm` running real PQ crypto & ZK verification directly in the browser.
* `crates/hashwick-cli` — Native JSON-over-stdio bridge (`hashwick-crypto-cli`) used by Node services.
* `packages/protocol` — Canonical schemas, `ML-DSA-65` revision model, `HWK1` `OP_RETURN` anchor codec, deterministic BCH block-hash random sampling, and Node `pqCrypto` client.
* `packages/contracts` — CashScript `HashLockEscrow` (`OP_SHA256`, on-chain `priceSats` check, 1–4 UTXO top-ups, automatic `buyerChangePkh` surplus refund, BIP68 CSV timeout refund), `OP_RETURN` anchor + storefront fee tx builder, on-chain preimage extractor, and Electrum/Fulcrum 0-conf DSProof checker.
* `apps/indexer` — SQLite storefront indexer, configurable submission-fee verifier, moderation approval queue, content-addressed HTTP blob store, blind purchase mailbox, random-sample proof storage, Nostr & `.well-known` domain verification, and buyer-verified defect reports & objective fraud proofs.
* `apps/seller-daemon` — Standalone automated seller server package (`@hashwick/seller`) that imports a browser Seller Vault or outbound bundle, derives fresh per-offer payout addresses, and claims escrows directly to the seller's wallet.
* `apps/web` — Interactive React/Vite storefront powered by `hashwick.wasm` with WalletConnect v2 / WizardConnect support and client-side media/document slicing & reassembly.

## Commands

```bash
# Build Rust native CLI + browser WebAssembly bundle (apps/web/public/hashwick.wasm)
npm run build:rust

# Build all TypeScript packages & web app
npm run build

# Run all Rust PQ crypto & ZK soundness tests
npm run test:rust

# Run all protocol, CashScript BCH VM, and end-to-end swap integration tests
npm test

# Run the interactive storefront locally (http://localhost:5173)
npm run dev

# Run the lightweight seller server from an exported Seller Vault
HASHWICK_INDEXER_URL=http://your-storefront:4787 \
HASHWICK_VAULT_FILE=hashwick-seller-keyfile.json \
npx @hashwick/seller
```
