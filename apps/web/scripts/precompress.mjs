#!/usr/bin/env node
// Post-build precompression: writes `.gz` (level 9) and `.br` (quality 9)
// siblings for every compressible text/wasm asset in dist/. The production
// static server (serve.mjs) negotiates and streams the precompressed file,
// so compression cost is paid once at build time, never per request.
// Runs automatically via the `postbuild` npm script after `vite build`.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.wasm', '.xml', '.txt', '.webmanifest']);
const MIN_BYTES = 1024;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

let files = 0;
let rawTotal = 0;
let wireTotal = 0;
for (const file of walk(distDir)) {
  if (!COMPRESSIBLE.has(extname(file))) continue;
  const body = readFileSync(file);
  if (body.length < MIN_BYTES) continue;
  const gz = gzipSync(body, { level: 9 });
  const br = brotliCompressSync(body, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
  });
  writeFileSync(`${file}.gz`, gz);
  writeFileSync(`${file}.br`, br);
  files += 1;
  rawTotal += body.length;
  wireTotal += br.length;
  console.log(
    `${relative(distDir, file)}: ${body.length} -> gzip ${gz.length}, brotli ${br.length}`,
  );
}
console.log(`precompressed ${files} file(s): ${rawTotal} raw bytes, ${wireTotal} brotli bytes`);
