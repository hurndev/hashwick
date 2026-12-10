#!/usr/bin/env node
// Phase 0/1 performance measurement for hashwick.org.
//
// Fetches the storefront shell + discovered JS/CSS assets + the WASM module +
// key API endpoints from a base URL, recording wire bytes (identity and with
// `Accept-Encoding: br, gzip`), cache headers, and repeat-request behavior
// (ETag revalidation). Also breaks down /api/listings payload size by field.
//
// Usage:
//   node scripts/perf-measure.mjs --base https://hashwick.org --out docs/perf/baseline-live.json
//   node scripts/perf-measure.mjs --base http://127.0.0.1:4173 --api-base http://127.0.0.1:4787 --out docs/perf/after-local.json
//
// The JSON output is the input for the before/after chart in docs/PERFORMANCE.md.

import { writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { brotliCompressSync, gzipSync } from 'node:zlib';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const base = arg('--base', 'https://hashwick.org').replace(/\/$/, '');
const apiBase = arg('--api-base', base).replace(/\/$/, '');
const out = arg('--out', null);
const summary = process.argv.includes('--summary');

/** Raw HTTP GET (no transparent decompression) so `bytes` is true wire size. */
function rawGet(url, headers = {}, redirectsLeft = 5) {
  return new Promise((resolvePromise, reject) => {
    const started = performance.now();
    const target = new URL(url);
    const get = target.protocol === 'https:' ? httpsGet : httpGet;
    const req = get(target, { headers, agent: false }, (res) => {
      const headersAt = performance.now();
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        resolvePromise(rawGet(new URL(res.headers.location, url).toString(), headers, redirectsLeft - 1));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const doneAt = performance.now();
        const buf = Buffer.concat(chunks);
        resolvePromise({
          status: res.statusCode,
          bytes: buf.length,
          ttfbMs: Math.round(headersAt - started),
          totalMs: Math.round(doneAt - started),
          cacheControl: res.headers['cache-control'] ?? null,
          etag: res.headers.etag ?? null,
          contentEncoding: res.headers['content-encoding'] ?? null,
          contentType: res.headers['content-type'] ?? null,
          body: buf,
          headers: res.headers,
        });
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error(`timeout fetching ${url}`)));
    req.on('error', reject);
  });
}

async function timedFetch(url, headers = {}) {
  return rawGet(url, headers);
}

async function measureTarget(label, url) {
  const identity = await timedFetch(url, { 'accept-encoding': 'identity' });
  const encoded = await timedFetch(url, { 'accept-encoding': 'br, gzip' });
  const result = {
    label,
    url,
    status: identity.status,
    rawBytes: identity.bytes,
    gzipBytes: gzipSync(identity.body, { level: 9 }).length,
    brotliBytes: brotliCompressSync(identity.body).length,
    servedEncoding: encoded.contentEncoding ?? 'identity',
    servedBytes: encoded.bytes,
    ttfbMs: identity.ttfbMs,
    totalMs: identity.totalMs,
    cacheControl: identity.cacheControl,
    etag: identity.etag,
    body: identity.body,
  };
  // Repeat request: a compliant cache revalidates with If-None-Match (ETag) or
  // serves immutable assets without re-requesting. Report what the server does
  // with a conditional request so before/after cache behavior is comparable.
  if (identity.etag) {
    const repeat = await timedFetch(url, {
      'accept-encoding': 'identity',
      'if-none-match': identity.etag,
    });
    result.repeatStatus = repeat.status;
    result.repeatBytes = repeat.bytes;
    result.repeatTotalMs = repeat.totalMs;
  }
  return result;
}

function breakdownListings(body) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const listings = parsed.listings ?? [];
  const fieldBytes = {};
  const add = (key, value) => {
    fieldBytes[key] = (fieldBytes[key] ?? 0) + Buffer.byteLength(JSON.stringify(value ?? null));
  };
  for (const row of listings) {
    add('creatorProfile', row.creatorProfile);
    add('signedListing.signature+creatorId', {
      signature: row.signedListing?.signature,
      privacy: row.signedListing?.buyerKemPubkeyHex,
    });
    const b = row.signedListing?.body ?? {};
    for (const key of Object.keys(b)) add(`body.${key}`, b[key]);
  }
  return {
    count: listings.length,
    fieldBytes: Object.fromEntries(Object.entries(fieldBytes).sort((a, b) => b[1] - a[1])),
  };
}

const startedAt = new Date().toISOString();
const targets = [];

// Shell HTML + asset discovery.
const home = await measureTarget('index.html', `${base}/`);
targets.push(home);
const html = home.body.toString('utf8');
const assetPaths = new Set();
for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) assetPaths.add(m[1]);
for (const p of assetPaths) {
  const label = p.endsWith('.js') ? 'js' : p.endsWith('.css') ? 'css' : 'asset';
  targets.push(await measureTarget(`${label}:${p.split('/').pop()}`, `${base}${p}`));
}

// WASM module referenced by the bundle (hashed under /assets/ after Phase 1,
// plain /hashwick.wasm before). Prefer the /assets/ URL when both appear
// (the bundle also contains the bare filename in error strings).
let wasmPath = '/hashwick.wasm';
for (const t of targets) {
  const text = t.body?.toString('utf8') ?? '';
  const matches = [...text.matchAll(/(\/[\w./-]*hashwick[-\w.]*\.wasm)/g)].map((m) => m[1]);
  const hashed = matches.find((m) => m.includes('/assets/'));
  if (hashed) {
    wasmPath = hashed;
    break;
  }
  if (matches.length) wasmPath = matches[0];
}
targets.push(await measureTarget(`wasm:${wasmPath.split('/').pop()}`, `${base}${wasmPath}`));

// Key API endpoints.
let listingsBreakdown = null;
const listingsPath = summary ? '/api/listings?summary=true&limit=100&offset=0' : '/api/listings';
for (const [label, path] of [
  ['api:/api/listings', listingsPath],
  ['api:/api/requests', '/api/requests'],
  ['api:/api/indexer-info', '/api/indexer-info'],
]) {
  const t = await measureTarget(label, `${apiBase}${path}`);
  if (path === listingsPath) listingsBreakdown = breakdownListings(t.body);
  delete t.body;
  targets.push(t);
}
for (const t of targets) delete t.body;

const report = {
  measuredAt: startedAt,
  base,
  apiBase,
  note: 'rawBytes = uncompressed size; gzipBytes/brotliBytes = recompressed sizes of the same body; servedBytes = bytes actually transferred when Accept-Encoding: br, gzip is offered; repeat* = conditional revalidation with the served ETag.',
  targets,
  listingsBreakdown,
  totals: {
    coldWireBytes: targets
      .filter((t) => !t.label.startsWith('api:'))
      .reduce((sum, t) => sum + t.servedBytes, 0),
    listingsWireBytes: targets.find((t) => t.label === 'api:/api/listings')?.servedBytes ?? null,
  },
};

const json = JSON.stringify(report, null, 2);
if (out) {
  writeFileSync(out, `${json}\n`);
  console.error(`wrote ${out}`);
}
console.table(
  targets.map((t) => ({
    target: t.label,
    status: t.status,
    raw: t.rawBytes,
    served: t.servedBytes,
    enc: t.servedEncoding,
    brotli: t.brotliBytes,
    repeat: t.repeatStatus ?? (t.cacheControl?.includes('immutable') ? 'immutable' : '-'),
    cache: t.cacheControl ?? '-',
  })),
);
console.error(`cold shell wire bytes: ${report.totals.coldWireBytes}`);
if (listingsBreakdown) {
  console.error(`listings: ${listingsBreakdown.count} rows; top fields:`);
  for (const [k, v] of Object.entries(listingsBreakdown.fieldBytes).slice(0, 6)) {
    console.error(`  ${k}: ${v}`);
  }
}
