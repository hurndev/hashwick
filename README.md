# Hashwick

**The trustless, post-quantum digital goods marketplace on Bitcoin Cash.**

Buy and sell DRM-free music, books, software, datasets, and art directly—with atomic payment-for-decryption-key settlement, 0% platform sales cut, optional Instant 0-conf delivery from any online seller client (or Manual fulfillment with automatic escrow refunds), signed cover art and free audio/PDF previews, streamed large-file encryption/decryption, free PQ-signed listing revisions and archival, clickable creator profiles with live `.well-known` domain verification, optional manual-mode browser alerts, and post-quantum cryptography across every layer except Bitcoin Cash L1 spend authorization.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full protocol specification.

## Workspace Layout

* `crates/hashwick-crypto` — `ML-DSA-65` (FIPS 204) `hwk1...` creator identities, `ML-KEM-768` (FIPS 203) sealed envelopes, chunked streaming `AES-256-GCM` archives, deterministic manual preimage derivation.
* `crates/hashwick-zk` — Pure-Rust KKW (Picnic3-style) hash-based MPC-in-the-Head post-quantum ZK prover & verifier for `pi_wrap` (128.1-bit soundness, zero trusted setup, ~105 ms prove / ~104 ms verify natively; ~180 ms in browser WASM).
* `crates/hashwick-wasm` — Self-contained `apps/web/public/hashwick.wasm` (676 KB) running real PQ crypto & ZK verification directly in the browser.
* `crates/hashwick-cli` — Native JSON-over-stdio bridge (`hashwick-crypto-cli`) used by Node services.
* `packages/protocol` — Canonical schemas, `ML-DSA-65` revision model, `HWK1` `OP_RETURN` anchor codec, and Node `pqCrypto` client.
* `packages/contracts` — CashScript `HashLockEscrow` (`OP_SHA256` + BIP68 CSV timeout refund), `OP_RETURN` anchor + storefront fee tx builder, on-chain preimage extractor, and Electrum/Fulcrum 0-conf DSProof checker.
* `apps/indexer` — SQLite storefront indexer, configurable submission-fee verifier, moderation approval queue, content-addressed HTTP blob store, manual offer pool, and Proof-of-Purchase defect reports.
* `apps/seller-daemon` — Standalone automated seller server package (`@hashwick/seller`) that imports a browser Seller Vault or outbound bundle, then claims escrows directly to the seller's cold payout address.
* `apps/web` — Interactive React/Vite storefront powered by `hashwick.wasm`.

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
