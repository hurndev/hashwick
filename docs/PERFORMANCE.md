# Hashwick.org performance

Goal: 10× faster storefront, measured — not vibes. Each phase lands with a
before/after measurement from the same harness.

## How to measure

```bash
# Live production baseline / after a deploy:
node scripts/perf-measure.mjs --base https://hashwick.org --out docs/perf/<label>.json

# Local (built web + locally running indexer):
node scripts/perf-measure.mjs --base http://127.0.0.1:4174 --api-base http://127.0.0.1:4788 --out docs/perf/<label>.json
```

`scripts/perf-measure.mjs` uses raw HTTP (no transparent decompression), so
`servedBytes` is true wire size under `Accept-Encoding: br, gzip`. It also
records cache headers, ETag revalidation results, and a field-level size
breakdown of `/api/listings`.

## Phase 0 — baseline (live prod, 2026-12-10)

`docs/perf/baseline-live.json`. Cold load (HTML + JS + CSS + WASM + first
catalog fetch): **5.45 MB on the wire**, almost everything identity-encoded
(openresty gzipped only the HTML). `/api/listings` alone was 2,387,509 B for
5 listings: `provableSamples` proofs 1.69 MB, `artifacts` manifests 0.55 MB,
duplicated creator profiles 55 KB. Assets were served by `vite preview` with
`max-age≈9334s` (not immutable); the catalog had no ETag at all, so every
20-second poll re-downloaded all 2.4 MB.

## Phase 1 — compression, caching, static serving (2026-12-10)

`docs/perf/after-local.json`, chart in `docs/perf/phase1-chart.html`.

| Target | Before (wire) | After (wire) | × |
|---|---|---|---|
| JS bundle | 2,177,366 B identity | 674,913 B brotli | 3.2× |
| CSS | 88,701 B identity | 16,444 B brotli | 5.4× |
| Crypto WASM | 798,408 B, `no-cache` | 165,484 B brotli, immutable hashed URL | 4.8× |
| `/api/listings` first load | 2,387,509 B identity | 1,086,865 B brotli (same payload, server q6) | 2.2× |
| `/api/listings` unchanged poll | 2,387,509 B | 0 B (304) | ∞ |
| Cold total | 5,454,051 B | 1,945,478 B | 2.8× |

What changed:

- **Web**: `vite preview` replaced in deployment by `apps/web/serve.mjs`
  (precompressed `.br`/`.gz` siblings from the new `postbuild` step,
  `immutable` 1-year caching for Vite-hashed `/assets/*`, ETag/304 for
  `index.html`, SPA fallback). The WASM moved from uncacheable
  `/hashwick.wasm` to a content-hashed `?url` asset with streamed
  compilation.
- **Indexer**: `sendJson` now sends strong ETags on `GET /api/*`
  (`indexer-info` caches 300 s, everything else revalidates) and serves
  brotli/gzip from a small per-ETag variant cache, so repeated payloads
  compress once, not per request.

Caveats: "after" numbers are from a local build of the same code (prod
deploy pending). The listings "after" bar recompresses the identical live
payload; the local DB used for the live-server check held 1 of the 5 live
listings (1,830,185 B raw → 944,093 B served), consistent ratios.

## Remaining phases (the rest of the 10×)

- **Phase 2 — lean catalog API**: summary projection for `/api/listings`
  (proofs/manifests move to the single-listing endpoint), use the existing
  server pagination, SSE/ETag instead of the 20 s full-catalog poll.
  Payload: 2.39 MB → tens of KB.
- **Phase 3 — code splitting**: `React.lazy` per route; initial JS target
  ≤150 KB brotli. Self-hosted subsetted fonts.
- **Phase 4 — cover thumbnails**: content-addressed derivatives at blob
  ingestion (one legacy cover is 4.06 MB); catalog loads thumbs.
- **Phase 5 — server hygiene**: batched `enrichListing` queries, chain-status
  caching, drop `JSON.stringify` diffing in `App.tsx`.
- **Phase 6 — CDN** if still needed: hashed assets and immutable blobs are
  already CDN-shaped; edge-cache `/api/listings` 30–60 s with purge on publish.

## Budgets (targets)

| Metric | Target |
|---|---|
| Initial JS (brotli) | ≤150 KB |
| `/api/listings` first page | ≤100 KB, ≤50 ms server time |
| Cold-load wire bytes | ≤500 KB |
| LCP (Slow 4G, Moto-class) | ≤1.0 s |
