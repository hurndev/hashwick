# Multi-stage Dockerfile for Hashwick (Rust PQ/ZK CLI + WASM + Node.js Indexer & Seller Daemon)

FROM rust:1.86-slim-bookworm AS rust-builder
WORKDIR /build
RUN rustup target add wasm32-unknown-unknown
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release -p hashwick-cli && \
    cargo build --release --target wasm32-unknown-unknown -p hashwick-wasm

FROM node:22-bookworm-slim AS node-builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY apps ./apps
COPY --from=rust-builder /build/target/wasm32-unknown-unknown/release/hashwick_wasm.wasm apps/web/src/assets/hashwick.wasm
RUN npm ci
ARG VITE_HASHWICK_INDEXER_URL=http://127.0.0.1:4787
ARG VITE_HASHWICK_CHAIN=bch
ARG VITE_HASHWICK_NETWORK=
ARG VITE_HASHWICK_BCH_URL=
ARG VITE_HASHWICK_KASPA_URL=
ARG VITE_HASHWICK_WALLET_URL=
ARG VITE_WC_PROJECT_ID=
ENV VITE_HASHWICK_INDEXER_URL=${VITE_HASHWICK_INDEXER_URL}
ENV VITE_HASHWICK_CHAIN=${VITE_HASHWICK_CHAIN}
ENV VITE_HASHWICK_NETWORK=${VITE_HASHWICK_NETWORK}
ENV VITE_HASHWICK_BCH_URL=${VITE_HASHWICK_BCH_URL}
ENV VITE_HASHWICK_KASPA_URL=${VITE_HASHWICK_KASPA_URL}
ENV VITE_HASHWICK_WALLET_URL=${VITE_HASHWICK_WALLET_URL}
ENV VITE_WC_PROJECT_ID=${VITE_WC_PROJECT_ID}
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HASHWICK_HOST=0.0.0.0
COPY --from=rust-builder /build/target/release/hashwick-crypto-cli /app/target/release/hashwick-crypto-cli
COPY --from=node-builder /app/package.json /app/package-lock.json ./
COPY --from=node-builder /app/node_modules ./node_modules
COPY --from=node-builder /app/packages ./packages
COPY --from=node-builder /app/apps ./apps
EXPOSE 4787 4788 4789 4173
CMD ["node", "apps/indexer/dist/cli.js"]
