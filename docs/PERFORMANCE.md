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

## Phase 2 — lean catalog API (2026-12-10)

`docs/perf/phase2-full-local.json` + `docs/perf/phase2-summary-local.json`
(same-payload comparison: local indexer seeded with the exact 5 live
listings), chart in `docs/perf/phase2-chart.html`.

| Target | Before | After Phase 1 | After Phase 2 |
|---|---|---|---|
| `/api/listings` wire | 2,387,509 B (identity) | 1,085,972 B (brotli full) | **5,845 B** (brotli summary; 24,985 B raw) |
| Cold first load total | 5,454,051 B | 1,945,478 B | **865,048 B** |

`GET /api/listings?summary=true` returns only catalog-rendering fields
(slim profile, precomputed file size, live enrichment); the default
response stays full for signature-verifying desktop clients. The web
catalog consumes summaries through the existing limit/offset pagination
(100/page, transparently followed), availability checks use the
single-listing endpoint, and the detail/edit/dashboard-archive paths
fetch the full signed row by ID (`summaryOnly` flag). Trade-off, by
design: opening the largest listing now costs one 573 KB brotli detail
fetch — once per open, instead of embedded in every visitor's catalog
poll. Unchanged polls remain 304/0 B.

## Phase 3 — conservative code splitting + self-hosted fonts (2026-12-10)

`docs/perf/phase3-local.json`, chart in `docs/perf/phase3-chart.html`.

| Target | Before | After Phases 1+2 | After Phase 3 |
|---|---|---|---|
| Initial JS (brotli) | 2,178,097 B (identity) | 675,644 B | **379,195 B** |
| Cold first load total | 5,454,051 B | 865,048 B | **561,273 B** (≈9.7× vs live) |

PublishPage, SellerDashboardPage, ModerationPage, and HowItWorksPage are
lazy route chunks (pdf-lib and KaTeX ride along in theirs); React is isolated
in a stable `vendor-react` chunk. Chunk-load failures (stale shell after a
deploy) reload once automatically, then show an error boundary with retry.
Sell navigation prefetches on hover/focus. Light vault-storage/canonical
helpers were extracted from `sellerVault.ts` into `sellerVaultStorage.ts`
(re-exported from the original module) so eager pages no longer preload the
random-sampling/pdf-lib graph; `RandomSamplesPanel` lazy-loads in
ListingAbout and download reassembly dynamic-imports its slicer.

Fonts are self-hosted: latin + latin-ext woff2 subsets of JetBrains Mono,
Space Grotesk, and Unbounded (`src/fonts.css`, `src/assets/fonts/`),
hashed into `/assets/` for immutable caching. No more Google Fonts request
(no render-blocking third-party CSS, no IP/UA leak to Google). Trade-off:
scripts outside latin/latin-ext in user-generated titles fall back to system
fonts; font updates are now manual re-downloads.

Deliberately not split in this conservative pass: the wasmCrypto chunk
(libauth, ~149 KB brotli) and walletConnector chunk (~38 KB) remain initial
because ListingPage purchase flows and session restore use them eagerly.
Those, plus ListingPage itself, are the remaining levers toward the ≤150 KB
initial-JS budget (current: 379 KB).

## Phase 4 — cover thumbnails (2026-12-10)

`docs/perf/phase4-chart.html`. Design A (server-derived, display-only):

- `GET /thumbs/<sha256>?w=480|800|1200` derives a WebP (quality 75) from the
  stored blob on first request (sharp; magic-byte raster sniffing only — no
  SVG; 25 MP input-pixel cap; animated inputs collapse to first frame),
  caches it immutably on disk beside the blob dir, and applies the same
  public-access gate as `/blobs/<sha>`. Originals are untouched.
- **Startup backfill**: on boot the indexer derives all three widths for
  every cover referenced by an approved, active listing, in the background
  after listen. Idempotent (skip-if-present), so a prod upgrade converts the
  existing catalog immediately — verified against the live catalog:
  `derived=12 present=0` for the 4 current covers.
- Web catalog surfaces (grid cards, featured hero) use a 480/800/1200
  `srcset` ladder with container-appropriate `sizes`; the browser picks by
  viewport width × devicePixelRatio (and Save-Data). Seller-hosted mirrors
  without an indexer blob fall back to the full cover.
- The listing **detail page hash-verifies the full cover** against the
  signed listing's SHA-256 before displaying it (mismatch → category art;
  fetch failure → unverified fallback). Thumbnails never appear at the
  purchase decision point. Desktop clients are unaffected (they already
  fetch and hash-verify full cover blobs).

Measured on the real prod cover blobs:

| Cover | Original | 480w | 800w | 1200w |
|---|---|---|---|---|
| random-photos (legacy) | 4,063,244 B | 21,920 B | 55,552 B | 123,496 B |
| karamazov | 326,247 B | 18,822 B | 42,652 B | 73,550 B |
| deepseek-music | 361,607 B | 5,086 B | 11,918 B | 27,356 B |
| whitepaper | 9,394 B | 5,928 B | 5,928 B | 5,928 B |

Catalog covers total: 4,760,492 B → 183,994 B (featured@1200 + grid@800),
≈26× smaller. Including the featured cover a first landing load drops from
≈9.52 MB to ≈0.68 MB (≈14×).

## Phase 5 — conservative server/client hygiene (2026-12-10)

`docs/perf/phase5-chart.html`.

- **Batched enrichment**: catalog and seller-listing enrichment now build
  one-pass maps (latest presence per listing, all creator profiles/last-seen,
  pending + defect counts via `GROUP BY`, random-sample counts) instead of
  up to six SQLite queries per row. No TTL caching — values are computed
  fresh per request, so badges/auto-hide semantics are unchanged. A parity
  test (`enrichment-batch.test.ts`) proves batch maps match the per-row
  getters on seeded data. At 5 listings the endpoint stays parse-bound
  (~10 ms before and after locally); the win is query count (6N → ~6) as
  catalogs grow. Still deferred: caching parsed signed bodies (memory risk).
- **Chain-status cache**: `GET /api/chain/status` serves a 15 s (BCH) / 5 s
  (Kaspa) TTL cache with single-flight fill; failures are never cached and
  decision endpoints (`escrow-status`, UTXOs) are untouched. Locally:
  ~550 ms live Electrum call → ~0.3 ms cached; upstream calls per minute at
  10 polling clients drop 30 → ≤4.
- **Client poll hygiene**: polled fetch wrappers memoize on raw wire text
  and return the previous parsed object by reference when unchanged, so
  `App.refreshLiveState` uses `===` checks (plus a memoized rows→Listing
  mapping, invalidated when the USD rate changes) instead of seven
  `JSON.stringify` deep compares per poll. `refreshLiveState` is now
  single-flight: overlapping polls coalesce instead of racing.

## Phase 6 — instant paint: snapshot, service worker, prefetch (2026-12-10)

`docs/perf/phase6-chart.html`.

- **Catalog snapshot (SWR)**: the last successful summary rows persist in
  localStorage, keyed by chain + network + indexer URL (≤4 MB, public
  catalog data only — never vault/request data). First paint renders from
  disk flagged stale, then the normal poll revalidates silently; a failed
  refresh keeps showing last-known listings instead of an empty storefront.
- **Service worker** (production only): precaches the shell HTML and its
  hashed assets; `/assets/*` is cache-first, navigations network-first with
  cached-shell offline fallback, and API/blob/thumbnail traffic is never
  intercepted. The cache is versioned by a hash of the shell HTML, so
  deploys roll it cleanly; `serve.mjs` sends `/sw.js` as `no-cache`. Repeat
  visits load the shell from disk with no network wait.
- **Detail prefetch**: listing cards and the featured hero warm a 30 s-TTL
  full-row cache on hover/focus, so opening a listing needs no round-trip
  (concurrent requests deduped in-flight).

Cold paths are unchanged in cost (~4–10 ms local server time; ~390 ms prod
API TTFB measured in Phase 0) — the win is removing them from the critical
path: catalog content is visible on first frame, and detail data is ready
before the click lands. Covered by unit tests (snapshot round-trip/malformed
handling, prefetch single-fetch, SW install/cache-first/offline/bypass
behavior in a vm sandbox).

## Remaining phases (the rest of the 10×)

- **Phase 7 — CDN** if still needed: hashed assets and immutable blobs are
  already CDN-shaped; edge-cache `/api/listings` 30–60 s with purge on publish.
  Also remaining from Phase 3's conservative scope: splitting the eager
  wasmCrypto/libauth chunk (~149 KB brotli) and walletConnector (~38 KB) out
  of the initial bundle (initial JS currently 379 KB vs the ≤150 KB goal).

## Budgets (targets)

| Metric | Target |
|---|---|
| Initial JS (brotli) | ≤150 KB |
| `/api/listings` first page | ≤100 KB, ≤50 ms server time |
| Cold-load wire bytes | ≤500 KB |
| LCP (Slow 4G, Moto-class) | ≤1.0 s |
