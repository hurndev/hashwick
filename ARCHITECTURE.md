# Hashwick System & Repository Architecture

This document explains how the Hashwick codebase is organized, how its runtime components communicate, and where each specification lives.

For normative wire formats, cryptographic parameters, and chain bindings, see:
* **Core Protocol Specification:** [spec/protocol-v1.md](./spec/protocol-v1.md)
* **Storefront HTTP API Specification:** [docs/storefront-api-v1.md](./docs/storefront-api-v1.md)

---

## 1. Layer Separation

Hashwick is deliberately split into three independent layers so that **protocol rules**, **storefront relays**, and **user interfaces** can evolve or be replaced independently:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 3: Applications & Clients                                        │
│  apps/web (React+WASM) · crates/hashwick-qt (Qt6) · hashwick-buyer-cli  │
│  apps/seller-daemon (@hashwick/seller) · apps/indexer (Storefront srv)  │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Storefront API v1 (optional blind HTTP/SSE)
                                   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 2: Storefront Interface (docs/storefront-api-v1.md)              │
│  GET /api/indexer-info · Catalog · Content-Addressed Blobs · Mailbox    │
│  Moderation Queue · Random Sample Proofs · Chain Helpers (x-api-ver: 1) │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Creator-signed envelopes & ML-KEM ciphertexts
                                   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 1: Core Protocol (spec/protocol-v1.md)                           │
│  ML-DSA-65 (hwk1...) · ML-KEM-768 · HWKC AES-256-GCM · KKW ZK Proofs   │
│  Canonical JSON · Atomic Swap State Machine · BCH & Kaspa Bindings      │
└─────────────────────────────────────────────────────────────────────────┘
```

### Key Architectural Invariant: Blind Relays
Storefronts (`apps/indexer`) are treated as **untrusted relays and caches**:
* They store creator-signed JSON records and encrypted `HWKC` blobs, and relay opaque `ML-KEM-768` envelopes between buyers and sellers.
* They never receive plaintext files, `K_master`, unwrapped keys, buyer secrets, or unencrypted on-chain escrow txids.
* Any client verifies every `ML-DSA-65` signature, `pi_wrap` / `pi_sample` proof, `SHA-256` hash, and on-chain escrow script locally.

---

## 2. Cryptographic & Protocol Sharing Across Languages

The core cryptography and zero-knowledge prover live in pure Rust and run in three environments from a single source of truth:

| Target | Crate | Used By |
| :--- | :--- | :--- |
| **Native Rust library** | `hashwick-crypto`, `hashwick-zk`, `hashwick-protocol`, `hashwick-client` | `hashwick-qt` (official desktop app), `hashwick-buyer-cli` |
| **WebAssembly (`wasm32`)** | `hashwick-wasm` → `apps/web/src/assets/hashwick.wasm` | Browser storefront (`apps/web`) for client-side encryption, ZK proving/verifying, and streaming decryption |
| **Native CLI bridge** | `hashwick-cli` (`hashwick-crypto-cli` JSON-over-stdio) | Node.js services (`apps/indexer`, `apps/seller-daemon`, `packages/protocol` tests) |

### Cross-Language Conformance
TypeScript (`packages/protocol`, `packages/contracts`) and Rust (`crates/hashwick-protocol`) both implement canonical JSON serialization, `HWK1` anchor codecs, BCH `HashLockEscrow` P2SH32 scripts, Kaspa P2SH HTLC scripts/sighashes, and deterministic block-hash random sampling. Byte-for-byte parity is enforced by shared golden test vectors in [packages/contracts/src/golden-vectors.test.ts](./packages/contracts/src/golden-vectors.test.ts) and `crates/hashwick-protocol`.

---

## 3. Component Overview

### `apps/indexer` (Reference Storefront Server)
* SQLite-backed catalog, moderation queue, per-IP rate limiting, and content-addressed blob storage (local disk or S3/R2-compatible object store).
* Chain-agnostic runtime parameterized by `HASHWICK_CHAIN=bch|kaspa` and `HASHWICK_NETWORK`.
* Verifies `ML-DSA-65` listing signatures, `HWK1` anchors, configurable listing fee policies (`fee`, `free`, `burn`), `pi_sample` random-sample sets, DNS TXT domain claims, Nostr attestations, and buyer-verified defect reports / objective fraud proofs.
* Optional testnet faucet (auto-funded key stored in `indexer_state`, toggleable in moderation UI).

### `apps/web` (Reference Web Storefront & Seller Dashboard)
* React/Vite single-page app loading `hashwick.wasm` for all PQ cryptography, KKW ZK verification/proving, and 1 MiB chunked streaming decryption (using Origin Private File System for large files).
* Built-in Seller Dashboard for publishing immutable multi-artifact listings, client-side random-sample slicing (audio, video, masked images, PDF, EPUB, CBZ, text), live online heartbeats, and automated or manual offer signing.
* Cross-chain browser `localStorage` isolation so BCH and Kaspa storefronts never collide when run locally.

### `crates/hashwick-qt` (Official Native Desktop Client)
* Qt 6 Widgets UI (`src/qt/`) bridged via CXX-Qt to a Rust `Backend` QObject (`src/backend.rs`) backed by `hashwick-client`.
* Local encrypted buyer vault, multi-storefront connection support, native random-sample verification & preview, local BCH/Kaspa escrow derivation, QR payment codes, automatic swap polling, and unilateral timelock refunds.
* Included in the root Cargo workspace but excluded from `default-members` so headless server/CI builds do not require Qt 6 dev libraries.

### `apps/seller-daemon` (`@hashwick/seller`)
* Lightweight headless Node.js daemon importing a creator's exported Seller Vault.
* Broadcasts signed online heartbeats, signs `pi_wrap` offers for incoming Instant / Next-Block orders, verifies 0-conf DSProofs (BCH) or confirmations, derives fresh per-offer payout addresses from a watch-only `xpub`/`tpub`, and claims escrows automatically.

---

## 4. Production Deployment Model

A single storefront deployment runs:
1. `apps/indexer` behind HTTPS reverse proxy (serving API + static `apps/web` bundle + blobs/R2).
2. Chain backend: Electrum/Fulcrum server for Bitcoin Cash (self-hosted full node + Fulcrum recommended for mainnet) or Kaspa REST/node endpoint for Kaspa.
3. Optional always-online `@hashwick/seller` daemon(s) run independently by individual creators on their own hardware or desktop app.

See [Dockerfile](./Dockerfile) and [docker-compose.yml](./docker-compose.yml) for containerized deployment.
