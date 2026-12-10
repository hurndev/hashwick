#!/usr/bin/env node
// Production static server for the built web app (dist/).
//
// Replaces `vite preview` in deployment (docker-compose `web` services):
//  - serves precompressed `.br`/`.gz` siblings (see scripts/precompress.mjs)
//    negotiated via Accept-Encoding, with correct Vary/content-length
//  - hashed /assets/* (JS, CSS, WASM) are `cache-control: immutable` for a year
//  - index.html is `no-cache` with a strong ETag (instant HTML swap on deploy,
//    cheap 304 revalidation everywhere else)
//  - SPA fallback to index.html for extensionless paths (hash routing means
//    the app itself only needs `/`, but deep links stay robust)
//
// Env: PORT (default 4173), HOST (default 0.0.0.0), DIST_DIR (default ./dist
// relative to this file).

import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const distDir = resolve(process.env.DIST_DIR ?? fileURLToPath(new URL('./dist', import.meta.url)));
const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
};

function cacheControlFor(urlPath) {
  if (
    urlPath === '/' ||
    urlPath.endsWith('/index.html') ||
    urlPath === '/index.html' ||
    urlPath === '/sw.js'
  ) {
    return 'no-cache';
  }
  // Vite content-hashes everything under /assets/ (it changes iff content does).
  if (urlPath.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

function etagFor(file, variant) {
  const s = statSync(file);
  return `"${s.size.toString(36)}-${Math.round(s.mtimeMs).toString(36)}${variant ? `-${variant}` : ''}"`;
}

function ifNoneMatch(req, etag) {
  const header = req.headers['if-none-match'];
  if (!header) return false;
  return header
    .split(',')
    .map((v) => v.trim().replace(/^W\//, ''))
    .includes(etag);
}

function resolveInDist(urlPath) {
  const target = resolve(distDir, `.${urlPath}`);
  if (target !== distDir && !target.startsWith(distDir + sep)) return null;
  return target;
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    res.writeHead(400);
    res.end('bad request');
    return;
  }

  let file = resolveInDist(urlPath);
  if (!file) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) {
    // SPA fallback only for extensionless routes; missing assets stay 404s.
    if (!extname(urlPath)) {
      file = join(distDir, 'index.html');
      urlPath = '/index.html';
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
  }

  const cacheControl = cacheControlFor(urlPath);
  const accept = (req.headers['accept-encoding'] ?? '').toLowerCase();
  let variant = null;
  let servedFile = file;
  if (accept.includes('br') && existsSync(`${file}.br`)) {
    variant = 'br';
    servedFile = `${file}.br`;
  } else if (accept.includes('gzip') && existsSync(`${file}.gz`)) {
    variant = 'gzip';
    servedFile = `${file}.gz`;
  }

  const etag = etagFor(file, variant);
  const baseHeaders = {
    'cache-control': cacheControl,
    etag,
    vary: 'Accept-Encoding',
  };
  if (ifNoneMatch(req, etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }

  const headers = {
    ...baseHeaders,
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'content-length': statSync(servedFile).size,
  };
  if (variant) headers['content-encoding'] = variant === 'br' ? 'br' : 'gzip';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(readFileSync(servedFile));
});

server.listen(port, host, () => {
  console.log(`hashwick-web static server: http://${host}:${port} serving ${distDir}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
