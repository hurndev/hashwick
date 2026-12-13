# Hashwick

**Sell and buy DRM-free digital files directly with a 0% sales cut, no custodial middleman, and no trusted setup.**

Hashwick is an open protocol and reference suite for trust-minimized digital commerce (music, books, zines, software, art, datasets). Without a middleman taking 10-30% of every sale, direct sales between strangers run into a basic trust problem: either the buyer pays first and hopes the seller delivers, or the seller sends the file first and hopes the buyer pays. Hashwick removes that dilemma by exchanging on-chain payment atomically for a file's decryption key using hash-locked contracts and pure-Rust post-quantum zero-knowledge proofs (`KKW MPC-in-the-Head`).

> **Status:** Public testnet beta (not yet independently audited). Try it live with free testnet funds on Bitcoin Cash Chipnet ([hashwick.org](https://hashwick.org)) and Kaspa Testnet-10 ([kas.hashwick.org](https://kas.hashwick.org)).

---

## How It Works

1. **Encrypt & sign locally:** A creator encrypts their files locally (`AES-256-GCM`, 1 MiB authenticated chunks), signs the listing with their post-quantum identity (`ML-DSA-65`, `hwk1...`), and anchors its hash on-chain (`HWK1`). The master key `K_master` never leaves the creator's device.
2. **Verify before paying:** When a buyer wants to purchase, the seller derives a fresh per-sale secret `t`, locks `h_t = SHA256(t)` for the escrow, wraps `K_master` as `e = K_master XOR SHA256("hashwick:wrap:v1" || t)`, and proves in zero knowledge (`pi_wrap`, 128.1-bit soundness, zero trusted setup) that `t` behind `h_t` unwraps `e` into the listing's committed key. The offer is sealed to the buyer's one-time `ML-KEM-768` key and verified locally in WebAssembly or native Rust before any funds move.
3. **Atomic claim or unilateral refund:** The buyer funds a deterministic `HashLockEscrow` contract. To collect payment, the seller must reveal `t` on-chain, immediately letting the buyer unwrap `K_master`, download the encrypted blob from any mirror, and decrypt locally. If the seller never claims, the buyer reclaims 100% of their funds after the relative timelock expires.

**Cryptographic boundary:** The protocol guarantees *delivery fairness* (no taking payment without releasing the exact committed key, no selective scamming, automatic refunds, blind relays). It cannot judge artistic quality or inspect arbitrary binaries before decryption. For static content trust, Hashwick pairs immutable listings with `pi_sample`-verified free previews, deterministic block-hash random sampling, portable creator identities (DNS TXT + Nostr WoT), and buyer-verified defect reports / objective fraud proofs.

---

## Three-Layer Architecture

Hashwick separates the open protocol from individual storefronts so creators are never locked into one platform:

1. **Core Protocol ([spec/protocol-v1.md](./spec/protocol-v1.md)):** Chain-agnostic cryptography, `hwk1...` identities, `HWKC` encrypted archives, `pi_wrap` / `pi_sample` ZK circuits, canonical signed envelopes, portable receipts (`.hashwick-receipt`) and swap backups (`.hashwick-swap`), plus **Bitcoin Cash** and **Kaspa** chain bindings.
2. **Storefront API ([docs/storefront-api-v1.md](./docs/storefront-api-v1.md)):** Optional blind HTTP relay, catalog, content-addressed blob storage, SSE updates, and policy discovery (`x-hashwick-api-version: 1`). Anyone can run an independent storefront with their own niche, curation, and moderation policy.
3. **Reference Implementations:** Self-hostable storefront (`apps/indexer` + `apps/web`), Qt 6 desktop client (`crates/hashwick-qt`), headless seller daemon (`apps/seller-daemon`), buyer CLI (`crates/hashwick-buyer-cli`), and Rust/WASM protocol libraries.

Additional docs:
* [ARCHITECTURE.md](./ARCHITECTURE.md): Repository layout, runtime data flow, and cross-language verification
* [ROADMAP.md](./ROADMAP.md): Shipped features and technical roadmap toward mainnet and `v1.0.0`
* [docs/about.md](./docs/about.md) & [docs/how-it-works.md](./docs/how-it-works.md): Plain-English overview and walkthrough
* [docs/PERFORMANCE.md](./docs/PERFORMANCE.md): Prover, verifier, and streaming benchmarks

---

## Workspace Layout

### Rust Crates (`crates/`)
* `crates/hashwick-crypto`: `ML-DSA-65` (FIPS 204) `hwk1...` creator identities, `ML-KEM-768` (FIPS 203) sealed envelopes, streaming `HWKC` `AES-256-GCM` archives, per-item `K_item` derivation, and key wrapping.
* `crates/hashwick-zk`: Pure-Rust KKW (Picnic3-style) hash-based MPC-in-the-Head post-quantum ZK prover & verifier for `pi_wrap` and `pi_sample` (`N=16, M=250, TAU=36`, `< 2^-128.1` soundness error, zero trusted setup).
* `crates/hashwick-protocol`: Pure-Rust canonical schemas, BCH `HashLockEscrow` & Kaspa HTLC script/transaction codecs, and deterministic random-sampling verifier (`wasm32`-compatible).
* `crates/hashwick-wasm`: Browser WebAssembly bundle compiled to `apps/web/src/assets/hashwick.wasm`.
* `crates/hashwick-cli`: Native JSON-over-stdio bridge (`hashwick-crypto-cli`) used by Node.js services.
* `crates/hashwick-client`: Native Rust buyer protocol engine, storefront HTTP/SSE client, local vault, and random-sample verifier.
* `crates/hashwick-buyer-cli`: Headless native CLI buyer client.
* `crates/hashwick-qt`: Native desktop client (Qt 6 Widgets + CXX-Qt backed by `hashwick-client`; see [crates/hashwick-qt/README.md](./crates/hashwick-qt/README.md)).

### TypeScript Packages & Apps (`packages/`, `apps/`)
* `packages/protocol`: Canonical schemas, `ML-DSA-65` signing codecs, `HWK1` BCH/Kaspa anchor codecs, and block-hash random sampling.
* `packages/contracts`: CashScript `HashLockEscrow` P2SH32 covenant, Kaspa P2SH HTLC builder/extractor, Electrum/Fulcrum 0-conf DSProof checks, and cross-language golden test vectors.
* `apps/indexer`: Self-hostable SQLite storefront relay, listing fee verifier, moderation queue, content-addressed blob store, blind purchase mailbox, random-sample proof storage, and testnet faucet.
* `apps/seller-daemon`: Standalone automated seller server (`@hashwick/seller`) for headless instant fulfillment from an exported Seller Vault.
* `apps/web`: React/Vite storefront frontend powered by `hashwick.wasm` with WalletConnect v2 / WizardConnect support and client-side media/document slicing & reassembly.

---

## Quickstart

### Prerequisites
* Rust toolchain (with `wasm32-unknown-unknown` target for WASM builds)
* Node.js 22+ and npm
* Optional (for the Qt 6 desktop app only): Qt 6 Widgets + SVG dev packages, CMake, and a C++ compiler (see [crates/hashwick-qt/README.md](./crates/hashwick-qt/README.md))

### Build & Test
```bash
# Install JS workspace dependencies
npm install

# Build Rust native CLI + browser WebAssembly bundle (apps/web/src/assets/hashwick.wasm)
npm run build:rust

# Build all TypeScript packages, indexer, seller daemon, and web storefront
npm run build

# Run Rust PQ cryptography, ZK soundness, and protocol tests (headless crates; no Qt required)
npm run test:rust

# Run TypeScript protocol, CashScript VM, Kaspa HTLC, golden vectors, and app tests
npm test
```

### Run a Local Storefront
```bash
# Bitcoin Cash Chipnet storefront (indexer on :4787, web UI on :5173)
npm run dev:bch:indexer
npm run dev:bch:web

# Kaspa Testnet-10 storefront (indexer on :4797, web UI on :5174)
npm run dev:kaspa:indexer
npm run dev:kaspa:web
```

### Run the Desktop Client (Qt 6)
```bash
cargo build -p hashwick-qt
cargo run -p hashwick-qt -- --storefront https://hashwick.org
```

### Run the Headless Seller Server
```bash
HASHWICK_INDEXER_URL=http://127.0.0.1:4787 \
HASHWICK_VAULT_FILE=hashwick-seller-keyfile.json \
npx @hashwick/seller
```

---

## License

MIT
