// Client-side BCH block-hash deterministic slice selection + multi-format slicing & reassembly.
// Zero server trust: every slice is encrypted under its own K_item = SHA256(tag16 || K_master),
// sampled by byte offset using the confirmed BCH anchor block hash, and stitched back into the
// original file(s) locally in the buyer's browser after purchase.
//
// Supported sampling shapes:
//  - `epub`: XHTML chapter text sliced at block boundaries (readable text previews)
//  - `cbz`:  image pages (readable image previews)
//  - `bundle`: any mix of EPUB/CBZ, standalone images, plain-text files, or arbitrary binary
//    files. Readable filetypes (text, images) get human-inspectable slices; everything else is
//    split into fixed-size byte chunks that still carry block-hash selection + pi_sample proofs.

import { sha256 as libauthSha256 } from '@bitauth/libauth';
import { bytesToHex } from './wasmCrypto';
import { unzipEntries, zipEntries, type ZipEntryInput } from './zipArchive';

export interface BrowserRandomSampleSliceInput {
  id: string;
  plaintextSizeBytes: number;
}

export interface BrowserSelectedRandomSlice {
  artifactId: string;
  sliceIndex: number;
  byteOffset: number;
  plaintextSizeBytes: number;
}

function sha256Utf8Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return bytesToHex(libauthSha256.hash(bytes));
}

/**
 * Deterministic byte-weighted slice selector matching `@hashwick/protocol::selectRandomSampleSlicesWithHasher`
 * bit-for-bit so buyers and sellers independently verify the exact BCH block-hash picks.
 */
export function selectRandomSampleSlicesBrowser(params: {
  anchorBlockHash: string;
  listingId: string;
  slices: BrowserRandomSampleSliceInput[];
  sampleCount: number;
  spoilerWindowPercent: number;
}): BrowserSelectedRandomSlice[] {
  const blockHash = params.anchorBlockHash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(blockHash)) {
    throw new Error('anchorBlockHash must be a 64-char hex string');
  }
  if (params.slices.length === 0) return [];

  const clampedWindow = Math.max(10, Math.min(100, Math.round(params.spoilerWindowPercent)));
  const normalized = params.slices.map((slice, index) => ({
    id: slice.id,
    sliceIndex: index,
    size: Math.max(1, Math.floor(slice.plaintextSizeBytes)),
  }));
  const totalBytes = normalized.reduce((sum, s) => sum + s.size, 0);
  const windowByteLimit = Math.max(1, Math.floor((totalBytes * clampedWindow) / 100));

  const eligible: Array<{
    id: string;
    sliceIndex: number;
    size: number;
    startByte: number;
    endByte: number;
  }> = [];
  let cursor = 0;
  for (const s of normalized) {
    if (eligible.length === 0 || cursor < windowByteLimit) {
      eligible.push({
        id: s.id,
        sliceIndex: s.sliceIndex,
        size: s.size,
        startByte: cursor,
        endByte: cursor + s.size,
      });
    }
    cursor += s.size;
  }

  const eligibleTotalBytes = eligible.reduce((sum, s) => sum + s.size, 0);
  const targetCount = Math.min(
    eligible.length,
    Math.max(1, Math.min(15, Math.floor(params.sampleCount))),
  );

  const pickedMap = new Map<string, BrowserSelectedRandomSlice>();
  const maxAttempts = targetCount * 32 + 64;
  for (let attempt = 0; attempt < maxAttempts && pickedMap.size < targetCount; attempt++) {
    const digestHex = sha256Utf8Hex(
      `hashwick:sample-pick:v1\n${blockHash}\n${params.listingId}\n${attempt}`,
    );
    const rand64 = BigInt(`0x${digestHex.slice(0, 16)}`);
    const byteOffset = Number(rand64 % BigInt(eligibleTotalBytes));
    const hit = eligible.find((e) => byteOffset >= e.startByte && byteOffset < e.endByte);
    if (hit && !pickedMap.has(hit.id)) {
      pickedMap.set(hit.id, {
        artifactId: hit.id,
        sliceIndex: hit.sliceIndex,
        byteOffset,
        plaintextSizeBytes: hit.size,
      });
    }
  }

  if (pickedMap.size < targetCount) {
    const remaining = eligible
      .filter((e) => !pickedMap.has(e.id))
      .map((e) => ({
        entry: e,
        rank: sha256Utf8Hex(`hashwick:sample-fill:v1\n${blockHash}\n${params.listingId}\n${e.id}`),
      }))
      .sort((a, b) => a.rank.localeCompare(b.rank));
    for (const item of remaining) {
      if (pickedMap.size >= targetCount) break;
      pickedMap.set(item.entry.id, {
        artifactId: item.entry.id,
        sliceIndex: item.entry.sliceIndex,
        byteOffset: item.entry.startByte,
        plaintextSizeBytes: item.entry.size,
      });
    }
  }

  return [...pickedMap.values()].sort((a, b) => a.sliceIndex - b.sliceIndex);
}

export const CONTAINER_MANIFEST_ENTRY = '__hashwick_manifest__.json';

export interface ContainerReassemblyManifest {
  version: 1;
  format: 'epub' | 'cbz';
  originalFilename: string;
  originalMimeType: string;
  epubChapters?: Array<{
    zipPath: string;
    prefix: string;
    suffix: string;
    sliceIds: string[];
  }>;
  cbzPages?: Array<{
    sliceId: string;
    zipPath: string;
  }>;
  entryOrder: string[];
}

export interface EpubChapterRecipe {
  zipPath: string;
  prefix: string;
  suffix: string;
  sliceIds: string[];
}

export interface CbzPageRecipe {
  sliceId: string;
  zipPath: string;
}

/** Per-file recipe in a multi-file `bundle` shell. */
export type BundleManifestEntry =
  | {
      kind: 'epub';
      entryId: string;
      filename: string;
      mimeType: string;
      chapters: EpubChapterRecipe[];
      entryOrder: string[];
    }
  | {
      kind: 'cbz';
      entryId: string;
      filename: string;
      mimeType: string;
      pages: CbzPageRecipe[];
      entryOrder: string[];
    }
  | {
      kind: 'file';
      entryId: string;
      filename: string;
      mimeType: string;
      /** Ordered slice IDs concatenated to rebuild the original file byte-for-byte. */
      sliceIds: string[];
    };

export interface BundleManifest {
  version: 2;
  originalFilename: string;
  originalMimeType: string;
  entries: BundleManifestEntry[];
}

type AnyReassemblyManifest = ContainerReassemblyManifest | BundleManifest;

export interface SlicedArtifactPayload {
  id: string;
  label: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface SamplingInputFile {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface SlicedRandomSamplingPackage {
  containerFormat: 'epub' | 'cbz' | 'bundle';
  originalFilename: string;
  originalMimeType: string;
  slices: SlicedArtifactPayload[];
  containerShell: SlicedArtifactPayload;
  /** Original files (never slices) for catalog display. */
  sourceFiles: Array<{ filename: string; mimeType: string }>;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const TEXT_SLICE_TARGET_BYTES = 8_192;
/** Minimum binary chunk; larger files grow the chunk so a file never exceeds MAX_SLICES_PER_FILE. */
const MIN_BINARY_CHUNK_BYTES = 1024 * 1024;
/** Upper bound on slices per origin file, keeping large uploads to a manageable blob count. */
const MAX_SLICES_PER_FILE = 512;

function boundedSliceTarget(totalBytes: number, minBytes: number): number {
  const evenSplit = Math.ceil(totalBytes / MAX_SLICES_PER_FILE);
  return Math.max(minBytes, Math.ceil(evenSplit / 1024) * 1024);
}

function guessImageMimeType(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return null;
}

/**
 * Map a committed slice filename to the MIME type of its PLAINTEXT, used to decide how a buyer
 * can preview a random sample. Both sellers (when signing reveal sidecars) and buyers (when
 * rendering them) derive this deterministically from the signed artifact filename.
 */
export function guessPreviewMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.xhtml')) {
    return 'text/html';
  }
  const imageMime = guessImageMimeType(lower);
  if (imageMime) return imageMime;
  if (
    /\.(txt|md|markdown|csv|tsv|json|xml|yaml|yml|log|srt|vtt|ini|toml)$/.test(lower)
  ) {
    return 'text/plain';
  }
  return 'application/octet-stream';
}

function isEpubFile(filename: string, mimeType: string): boolean {
  return /\.epub$/i.test(filename) || mimeType === 'application/epub+zip';
}

function isCbzFile(filename: string, mimeType: string): boolean {
  const m = mimeType.toLowerCase();
  return (
    /\.cbz$/i.test(filename) ||
    m === 'application/vnd.comicbook+zip' ||
    m === 'application/x-cbz' ||
    m === 'application/comicbook+zip'
  );
}

function isImageFile(filename: string, mimeType: string): boolean {
  return guessImageMimeType(filename) !== null || mimeType.toLowerCase().startsWith('image/');
}

function isTextFile(filename: string, mimeType: string): boolean {
  if (guessPreviewMimeType(filename) === 'text/plain') return true;
  const m = mimeType.toLowerCase();
  return m.startsWith('text/') && !m.includes('html');
}

function isEpubContentPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.startsWith('meta-inf/')) return false;
  return lower.endsWith('.xhtml') || lower.endsWith('.html') || lower.endsWith('.htm');
}

/**
 * Parse the EPUB OPF `<spine>` reading order when available so slices follow the book's actual
 * chapter order (which also makes the spoiler-control percentage window accurate!).
 */
function resolveEpubSpinePaths(entries: Map<string, Uint8Array>): string[] {
  const decoder = new TextDecoder('utf-8');
  let opfPath: string | null = null;
  const containerXml = entries.get('META-INF/container.xml');
  if (containerXml) {
    const xml = decoder.decode(containerXml);
    const match = /full-path\s*=\s*["']([^"']+)["']/i.exec(xml);
    if (match?.[1]) opfPath = match[1];
  }
  if (!opfPath) {
    opfPath = [...entries.keys()].find((k) => k.toLowerCase().endsWith('.opf')) ?? null;
  }
  if (!opfPath || !entries.has(opfPath)) return [];

  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opfText = decoder.decode(entries.get(opfPath)!);

  const idToHref = new Map<string, string>();
  const itemRegex = /<item\b([^>]+)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRegex.exec(opfText)) !== null) {
    const attrs = m[1];
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (idMatch?.[1] && hrefMatch?.[1]) {
      idToHref.set(idMatch[1], decodeURIComponent(hrefMatch[1]));
    }
  }

  const ordered: string[] = [];
  const itemrefRegex = /<itemref\b([^>]+)\/?>/gi;
  while ((m = itemrefRegex.exec(opfText)) !== null) {
    const idrefMatch = /\bidref\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (!idrefMatch?.[1]) continue;
    const href = idToHref.get(idrefMatch[1]);
    if (!href) continue;
    const fullPath = `${opfDir}${href}`.replace(/\/+/g, '/');
    if (entries.has(fullPath) && isEpubContentPath(fullPath)) {
      ordered.push(fullPath);
    }
  }
  return ordered;
}

/**
 * Split HTML inner body text at `</p>` (or block-closing tag) boundaries into ~2–4 KB slices
 * while guaranteeing lossless concatenation (`slices.join('') === innerHtml`).
 */
export function splitHtmlIntoPageSlices(innerHtml: string, targetBytes = 3_200): string[] {
  const encoder = new TextEncoder();
  if (encoder.encode(innerHtml).byteLength <= targetBytes * 1.25) {
    return [innerHtml];
  }

  const segments: string[] = [];
  const boundaryRegex = /<\/(?:p|div|section|blockquote|li|h[1-6]|pre)>/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = boundaryRegex.exec(innerHtml)) !== null) {
    const end = match.index + match[0].length;
    segments.push(innerHtml.slice(lastIndex, end));
    lastIndex = end;
  }
  if (lastIndex < innerHtml.length) {
    segments.push(innerHtml.slice(lastIndex));
  }

  if (segments.length <= 1) {
    const fallback: string[] = [];
    let offset = 0;
    while (offset < innerHtml.length) {
      fallback.push(innerHtml.slice(offset, offset + targetBytes));
      offset += targetBytes;
    }
    return fallback;
  }

  const slices: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const seg of segments) {
    const segBytes = encoder.encode(seg).byteLength;
    if (current.length > 0 && currentBytes + segBytes > targetBytes) {
      slices.push(current);
      current = seg;
      currentBytes = segBytes;
    } else {
      current += seg;
      currentBytes += segBytes;
    }
  }
  if (current.length > 0) {
    slices.push(current);
  }
  return slices;
}

/** Split plain text at line boundaries into ~3 KB slices whose concatenation is lossless. */
export function splitTextIntoSlices(text: string, targetBytes = TEXT_SLICE_TARGET_BYTES): string[] {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= targetBytes * 1.25) return [text];
  const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [text];
  const slices: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const line of lines) {
    const lineBytes = encoder.encode(line).byteLength;
    if (current.length > 0 && currentBytes + lineBytes > targetBytes) {
      slices.push(current);
      current = line;
      currentBytes = lineBytes;
    } else {
      current += line;
      currentBytes += lineBytes;
    }
  }
  if (current.length > 0) slices.push(current);
  return slices;
}

interface ContainerSliceBuild {
  slices: SlicedArtifactPayload[];
  chapters?: EpubChapterRecipe[];
  pages?: CbzPageRecipe[];
  staticFiles: Array<{ path: string; data: Uint8Array }>;
  entryOrder: string[];
}

/** Shared EPUB slicing used by both the single-container and bundle paths. */
async function buildEpubSlices(
  epubBytes: Uint8Array,
  opts: { filename: string; idPrefix: string; targetSliceBytes?: number },
): Promise<ContainerSliceBuild> {
  const entries = await unzipEntries(epubBytes);
  const allPaths = [...entries.keys()];
  const spinePaths = resolveEpubSpinePaths(entries);
  const spineSet = new Set(spinePaths);
  const extraHtmlPaths = allPaths
    .filter((p) => isEpubContentPath(p) && !spineSet.has(p))
    .sort((a, b) => naturalCollator.compare(a, b));
  const chapterPaths = [...spinePaths, ...extraHtmlPaths];

  if (chapterPaths.length === 0) {
    throw new Error(`"${opts.filename}" does not contain readable XHTML/HTML chapter files.`);
  }

  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();
  const targetSliceBytes = opts.targetSliceBytes ?? 3_200;
  const slices: SlicedArtifactPayload[] = [];
  const chapters: EpubChapterRecipe[] = [];
  const slicedPaths = new Set<string>();
  let pageNumber = 1;

  for (const zipPath of chapterPaths) {
    const rawHtml = decoder.decode(entries.get(zipPath)!);
    const bodyOpen = /<body\b[^>]*>/i.exec(rawHtml);
    const bodyCloseIdx = rawHtml.toLowerCase().lastIndexOf('</body>');
    if (!bodyOpen || bodyCloseIdx < 0 || bodyCloseIdx <= bodyOpen.index + bodyOpen[0].length) {
      continue;
    }
    const innerStart = bodyOpen.index + bodyOpen[0].length;
    const prefix = rawHtml.slice(0, innerStart);
    const innerHtml = rawHtml.slice(innerStart, bodyCloseIdx);
    const suffix = rawHtml.slice(bodyCloseIdx);

    const strippedTextLen = innerHtml.replace(/<[^>]+>/g, '').trim().length;
    if (strippedTextLen < 40) {
      continue;
    }

    slicedPaths.add(zipPath);
    const chapterParts = splitHtmlIntoPageSlices(innerHtml, targetSliceBytes);
    const chapterName =
      zipPath
        .split('/')
        .pop()
        ?.replace(/\.(xhtml|html|htm)$/i, '') || 'chapter';
    const sliceIds: string[] = [];

    for (const part of chapterParts) {
      const id = `${opts.idPrefix}slice-${String(pageNumber).padStart(3, '0')}`;
      sliceIds.push(id);
      slices.push({
        id,
        label: `Page ${pageNumber} · ${chapterName}`,
        filename: `${id}.html`,
        mimeType: 'text/html',
        bytes: encoder.encode(part),
      });
      pageNumber += 1;
    }

    chapters.push({ zipPath, prefix, suffix, sliceIds });
  }

  if (slices.length === 0) {
    throw new Error(`No readable chapter text found inside "${opts.filename}".`);
  }

  const entryOrder = [
    ...(entries.has('mimetype') ? ['mimetype'] : []),
    ...allPaths.filter((p) => p !== 'mimetype'),
  ];
  const staticFiles: Array<{ path: string; data: Uint8Array }> = [];
  for (const p of entryOrder) {
    if (slicedPaths.has(p)) continue;
    staticFiles.push({ path: p, data: entries.get(p)! });
  }

  return { slices, chapters, staticFiles, entryOrder };
}

/** Shared CBZ slicing used by both the single-container and bundle paths. */
async function buildCbzSlices(
  cbzBytes: Uint8Array,
  opts: { filename: string; idPrefix: string },
): Promise<ContainerSliceBuild> {
  const entries = await unzipEntries(cbzBytes);
  const allPaths = [...entries.keys()].sort((a, b) => naturalCollator.compare(a, b));
  const imagePaths = allPaths.filter((p) => guessImageMimeType(p) !== null);
  if (imagePaths.length === 0) {
    throw new Error(
      `"${opts.filename}" does not contain supported image pages (.jpg, .png, .webp, .gif, .avif, .svg).`,
    );
  }

  const imageSet = new Set(imagePaths);
  const slices: SlicedArtifactPayload[] = [];
  const pages: CbzPageRecipe[] = [];

  for (let i = 0; i < imagePaths.length; i++) {
    const zipPath = imagePaths[i];
    const mimeType = guessImageMimeType(zipPath)!;
    const pageNum = i + 1;
    const id = `${opts.idPrefix}page-${String(pageNum).padStart(3, '0')}`;
    const basename = zipPath.split('/').pop() || `${id}.img`;
    pages.push({ sliceId: id, zipPath });
    slices.push({
      id,
      label: `Page ${pageNum}`,
      filename: basename,
      mimeType,
      bytes: entries.get(zipPath)!,
    });
  }

  const staticFiles: Array<{ path: string; data: Uint8Array }> = [];
  for (const p of allPaths) {
    if (imageSet.has(p)) continue;
    staticFiles.push({ path: p, data: entries.get(p)! });
  }

  return { slices, pages, staticFiles, entryOrder: allPaths };
}

function shellPayload(bytes: Uint8Array, label: string): SlicedArtifactPayload {
  return {
    id: 'container-shell',
    label,
    filename: 'container-shell.zip',
    mimeType: 'application/zip',
    bytes,
  };
}

async function buildV1Shell(
  format: 'epub' | 'cbz',
  originalFilename: string,
  originalMimeType: string,
  chapters: EpubChapterRecipe[] | undefined,
  pages: CbzPageRecipe[] | undefined,
  staticFiles: Array<{ path: string; data: Uint8Array }>,
  entryOrder: string[],
): Promise<SlicedArtifactPayload> {
  const manifest: ContainerReassemblyManifest = {
    version: 1,
    format,
    originalFilename,
    originalMimeType,
    ...(chapters ? { epubChapters: chapters } : {}),
    ...(pages ? { cbzPages: pages } : {}),
    entryOrder,
  };
  const encoder = new TextEncoder();
  const inputs: ZipEntryInput[] = staticFiles.map((f) => ({
    name: f.path,
    data: f.data,
    storeOnly: format === 'epub' && f.path === 'mimetype',
  }));
  inputs.push({ name: CONTAINER_MANIFEST_ENTRY, data: encoder.encode(JSON.stringify(manifest)) });
  const shellZip = await zipEntries(inputs);
  return shellPayload(
    shellZip,
    format === 'epub' ? 'EPUB Container Assets' : 'CBZ Container Metadata',
  );
}

/**
 * Client-side single EPUB slicer (kept for backward-compatible revision-1 listings and tests).
 */
export async function sliceEpubForRandomSampling(
  epubBytes: Uint8Array,
  originalFilename: string,
  opts?: { targetSliceBytes?: number },
): Promise<SlicedRandomSamplingPackage> {
  const build = await buildEpubSlices(epubBytes, {
    filename: originalFilename,
    idPrefix: '',
    targetSliceBytes: opts?.targetSliceBytes,
  });
  const containerShell = await buildV1Shell(
    'epub',
    originalFilename,
    'application/epub+zip',
    build.chapters,
    undefined,
    build.staticFiles,
    build.entryOrder,
  );
  return {
    containerFormat: 'epub',
    originalFilename,
    originalMimeType: 'application/epub+zip',
    slices: build.slices,
    containerShell,
    sourceFiles: [{ filename: originalFilename, mimeType: 'application/epub+zip' }],
  };
}

/** Client-side single CBZ slicer (kept for backward-compatible revision-1 listings and tests). */
export async function sliceCbzForRandomSampling(
  cbzBytes: Uint8Array,
  originalFilename: string,
): Promise<SlicedRandomSamplingPackage> {
  const build = await buildCbzSlices(cbzBytes, { filename: originalFilename, idPrefix: '' });
  const containerShell = await buildV1Shell(
    'cbz',
    originalFilename,
    'application/vnd.comicbook+zip',
    undefined,
    build.pages,
    build.staticFiles,
    build.entryOrder,
  );
  return {
    containerFormat: 'cbz',
    originalFilename,
    originalMimeType: 'application/vnd.comicbook+zip',
    slices: build.slices,
    containerShell,
    sourceFiles: [{ filename: originalFilename, mimeType: 'application/vnd.comicbook+zip' }],
  };
}

/**
 * Slice any combination of files for BCH block-hash random sampling.
 *
 * - A single EPUB/CBZ keeps the dedicated `epub`/`cbz` container format.
 * - Everything else (single images/text/PDF/audio/etc. or multiple files) becomes a `bundle`
 *   whose encrypted shell carries a per-file reassembly manifest.
 */
export async function sliceFilesForRandomSampling(
  inputs: SamplingInputFile[],
): Promise<SlicedRandomSamplingPackage> {
  if (inputs.length === 0) throw new Error('Choose at least one file to sample.');

  if (inputs.length === 1) {
    const only = inputs[0];
    if (isEpubFile(only.filename, only.mimeType)) {
      return sliceEpubForRandomSampling(only.bytes, only.filename);
    }
    if (isCbzFile(only.filename, only.mimeType)) {
      return sliceCbzForRandomSampling(only.bytes, only.filename);
    }
  }

  const encoder = new TextEncoder();
  const slices: SlicedArtifactPayload[] = [];
  const entries: BundleManifestEntry[] = [];
  const shellInputs: ZipEntryInput[] = [];

  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index];
    const entryId = `f${index}`;

    if (isEpubFile(input.filename, input.mimeType)) {
      const build = await buildEpubSlices(input.bytes, { filename: input.filename, idPrefix: `${entryId}-` });
      slices.push(...build.slices);
      entries.push({
        kind: 'epub',
        entryId,
        filename: input.filename,
        mimeType: 'application/epub+zip',
        chapters: build.chapters!,
        entryOrder: build.entryOrder,
      });
      for (const file of build.staticFiles) {
        shellInputs.push({
          name: `${entryId}/${file.path}`,
          data: file.data,
          storeOnly: file.path === 'mimetype',
        });
      }
      continue;
    }

    if (isCbzFile(input.filename, input.mimeType)) {
      const build = await buildCbzSlices(input.bytes, { filename: input.filename, idPrefix: `${entryId}-` });
      slices.push(...build.slices);
      entries.push({
        kind: 'cbz',
        entryId,
        filename: input.filename,
        mimeType: 'application/vnd.comicbook+zip',
        pages: build.pages!,
        entryOrder: build.entryOrder,
      });
      for (const file of build.staticFiles) {
        shellInputs.push({ name: `${entryId}/${file.path}`, data: file.data });
      }
      continue;
    }

    const baseName = input.filename.replace(/\.[^./\\]+$/, '') || input.filename;

    if (isImageFile(input.filename, input.mimeType)) {
      const id = `${entryId}-image-001`;
      slices.push({
        id,
        label: input.filename,
        filename: input.filename,
        mimeType: guessImageMimeType(input.filename) ?? (input.mimeType || 'image/png'),
        bytes: input.bytes,
      });
      entries.push({
        kind: 'file',
        entryId,
        filename: input.filename,
        mimeType: input.mimeType || guessImageMimeType(input.filename) || 'application/octet-stream',
        sliceIds: [id],
      });
      continue;
    }

    if (isTextFile(input.filename, input.mimeType)) {
      const decoder = new TextDecoder('utf-8');
      const text = decoder.decode(input.bytes);
      const textTarget = boundedSliceTarget(input.bytes.byteLength, TEXT_SLICE_TARGET_BYTES);
      const parts = splitTextIntoSlices(text, textTarget);
      const sliceIds: string[] = [];
      parts.forEach((part, i) => {
        const id = `${entryId}-text-${String(i + 1).padStart(3, '0')}`;
        sliceIds.push(id);
        slices.push({
          id,
          label: `${baseName} · part ${i + 1}`,
          filename: `${id}.txt`,
          mimeType: 'text/plain',
          bytes: encoder.encode(part),
        });
      });
      entries.push({
        kind: 'file',
        entryId,
        filename: input.filename,
        mimeType: input.mimeType || 'text/plain',
        sliceIds,
      });
      continue;
    }

    // Arbitrary binary file: fixed-size byte chunks, losslessly concatenated on reassembly.
    const binaryChunkBytes = boundedSliceTarget(input.bytes.byteLength, MIN_BINARY_CHUNK_BYTES);
    const sliceIds: string[] = [];
    let offset = 0;
    let chunk = 1;
    while (offset < input.bytes.byteLength || (input.bytes.byteLength === 0 && chunk === 1)) {
      const end = Math.min(input.bytes.byteLength, offset + binaryChunkBytes);
      const id = `${entryId}-bin-${String(chunk).padStart(3, '0')}`;
      sliceIds.push(id);
      slices.push({
        id,
        label: `${input.filename} · chunk ${chunk}`,
        filename: `${id}.bin`,
        mimeType: 'application/octet-stream',
        bytes: input.bytes.subarray(offset, end),
      });
      offset = end;
      chunk += 1;
      if (input.bytes.byteLength === 0) break;
    }
    entries.push({
      kind: 'file',
      entryId,
      filename: input.filename,
      mimeType: input.mimeType || 'application/octet-stream',
      sliceIds,
    });
  }

  if (slices.length === 0) throw new Error('No sampleable slices were produced from these files.');

  const single = inputs.length === 1 ? inputs[0] : null;
  const originalFilename = single ? single.filename : 'hashwick-bundle.zip';
  const originalMimeType = single
    ? single.mimeType || 'application/octet-stream'
    : 'application/zip';

  const manifest: BundleManifest = {
    version: 2,
    originalFilename,
    originalMimeType,
    entries,
  };
  shellInputs.push({
    name: CONTAINER_MANIFEST_ENTRY,
    data: encoder.encode(JSON.stringify(manifest)),
  });
  const containerShell = shellPayload(await zipEntries(shellInputs), 'Sample bundle manifest');

  return {
    containerFormat: 'bundle',
    originalFilename,
    originalMimeType,
    slices,
    containerShell,
    sourceFiles: inputs.map((input) => ({
      filename: input.filename,
      mimeType: input.mimeType || 'application/octet-stream',
    })),
  };
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function assembleContainerZip(params: {
  entryOrder: string[];
  getStatic: (path: string) => Uint8Array | undefined;
  finalFiles: Map<string, Uint8Array>;
  storeMimetype: boolean;
}): Promise<Uint8Array> {
  const orderedEntries: ZipEntryInput[] = [];
  const emitted = new Set<string>();
  for (const name of params.entryOrder) {
    const data = params.finalFiles.get(name) ?? params.getStatic(name);
    if (!data) continue;
    emitted.add(name);
    orderedEntries.push({
      name,
      data,
      storeOnly: params.storeMimetype && name === 'mimetype',
    });
  }
  for (const [name, data] of params.finalFiles.entries()) {
    if (emitted.has(name)) continue;
    orderedEntries.push({ name, data });
  }
  return zipEntries(orderedEntries);
}

async function buildEpubBytes(
  chapters: EpubChapterRecipe[],
  entryOrder: string[],
  getStatic: (path: string) => Uint8Array | undefined,
  decryptedSlices: Map<string, Uint8Array>,
): Promise<Uint8Array> {
  const finalFiles = new Map<string, Uint8Array>();
  for (const ch of chapters) {
    let stitched = ch.prefix;
    for (const sliceId of ch.sliceIds) {
      const partBytes = decryptedSlices.get(sliceId);
      if (!partBytes) {
        throw new Error(`Missing decrypted EPUB slice "${sliceId}" during reassembly.`);
      }
      stitched += decodeUtf8(partBytes);
    }
    stitched += ch.suffix;
    finalFiles.set(ch.zipPath, encodeUtf8(stitched));
  }
  return assembleContainerZip({ entryOrder, getStatic, finalFiles, storeMimetype: true });
}

async function buildCbzBytes(
  pages: CbzPageRecipe[],
  entryOrder: string[],
  getStatic: (path: string) => Uint8Array | undefined,
  decryptedSlices: Map<string, Uint8Array>,
): Promise<Uint8Array> {
  const finalFiles = new Map<string, Uint8Array>();
  for (const page of pages) {
    const imgBytes = decryptedSlices.get(page.sliceId);
    if (!imgBytes) {
      throw new Error(`Missing decrypted CBZ page "${page.sliceId}" during reassembly.`);
    }
    finalFiles.set(page.zipPath, imgBytes);
  }
  return assembleContainerZip({ entryOrder, getStatic, finalFiles, storeMimetype: false });
}

function parseManifest(shellEntries: Map<string, Uint8Array>): AnyReassemblyManifest {
  const manifestBytes = shellEntries.get(CONTAINER_MANIFEST_ENTRY);
  if (!manifestBytes) {
    throw new Error('Container shell is missing reassembly manifest.');
  }
  return JSON.parse(decodeUtf8(manifestBytes)) as AnyReassemblyManifest;
}

async function buildV1File(
  manifest: ContainerReassemblyManifest,
  shellEntries: Map<string, Uint8Array>,
  decryptedSlices: Map<string, Uint8Array>,
): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }> {
  const getStatic = (path: string) => shellEntries.get(path);
  let bytes: Uint8Array;
  if (manifest.format === 'epub' && manifest.epubChapters) {
    bytes = await buildEpubBytes(
      manifest.epubChapters,
      manifest.entryOrder,
      getStatic,
      decryptedSlices,
    );
  } else if (manifest.format === 'cbz' && manifest.cbzPages) {
    bytes = await buildCbzBytes(manifest.cbzPages, manifest.entryOrder, getStatic, decryptedSlices);
  } else {
    throw new Error('Container shell has an unsupported format.');
  }
  return { bytes, filename: manifest.originalFilename, mimeType: manifest.originalMimeType };
}

/**
 * Reassemble all decrypted slices + `container-shell` back into a valid, DRM-free `.epub` or `.cbz`.
 * Only understands the revision-1 single-container shell layout (kept for legacy listings/tests).
 */
export async function reassembleContainerFromSlices(
  containerShellBytes: Uint8Array,
  decryptedSlices: Map<string, Uint8Array>,
): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }> {
  const shellEntries = await unzipEntries(containerShellBytes);
  const manifest = parseManifest(shellEntries);
  if (manifest.version !== 1) {
    throw new Error('This shell is a multi-file bundle; use reassembleRandomSampling instead.');
  }
  return buildV1File(manifest, shellEntries, decryptedSlices);
}

function dedupeFilenames(files: Array<{ filename: string; bytes: Uint8Array }>): Array<{
  filename: string;
  bytes: Uint8Array;
}> {
  const used = new Set<string>();
  return files.map((file) => {
    if (!used.has(file.filename)) {
      used.add(file.filename);
      return file;
    }
    const dot = file.filename.lastIndexOf('.');
    const base = dot > 0 ? file.filename.slice(0, dot) : file.filename;
    const ext = dot > 0 ? file.filename.slice(dot) : '';
    let n = 2;
    let candidate = `${base} (${n})${ext}`;
    while (used.has(candidate)) {
      n += 1;
      candidate = `${base} (${n})${ext}`;
    }
    used.add(candidate);
    return { filename: candidate, bytes: file.bytes };
  });
}

/**
 * Reassemble a sampling shell of any version into downloadable file(s):
 *  - single EPUB/CBZ or single-file bundle → that file directly
 *  - multi-file bundle → a `.zip` containing every original file
 */
export async function reassembleRandomSampling(
  containerShellBytes: Uint8Array,
  decryptedSlices: Map<string, Uint8Array>,
): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }> {
  const shellEntries = await unzipEntries(containerShellBytes);
  const manifest = parseManifest(shellEntries);

  if (manifest.version === 1) {
    return buildV1File(manifest, shellEntries, decryptedSlices);
  }

  const files: Array<{ filename: string; bytes: Uint8Array }> = [];
  for (const entry of manifest.entries) {
    if (entry.kind === 'file') {
      const parts: Uint8Array[] = [];
      for (const sliceId of entry.sliceIds) {
        const bytes = decryptedSlices.get(sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted slice "${sliceId}" for "${entry.filename}".`);
        }
        parts.push(bytes);
      }
      const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
      }
      files.push({ filename: entry.filename, bytes: out });
      continue;
    }

    const getStatic = (path: string) => shellEntries.get(`${entry.entryId}/${path}`);
    if (entry.kind === 'epub') {
      files.push({
        filename: entry.filename,
        bytes: await buildEpubBytes(entry.chapters, entry.entryOrder, getStatic, decryptedSlices),
      });
    } else {
      files.push({
        filename: entry.filename,
        bytes: await buildCbzBytes(entry.pages, entry.entryOrder, getStatic, decryptedSlices),
      });
    }
  }

  if (files.length === 0) throw new Error('The sample bundle did not contain any files.');
  if (files.length === 1) {
    const only = files[0];
    const singleEntry = manifest.entries[0];
    return { bytes: only.bytes, filename: only.filename, mimeType: singleEntry.mimeType };
  }

  const deduped = dedupeFilenames(files);
  const zip = await zipEntries(deduped.map((file) => ({ name: file.filename, data: file.bytes })));
  return {
    bytes: zip,
    filename: manifest.originalFilename.endsWith('.zip')
      ? manifest.originalFilename
      : 'hashwick-bundle.zip',
    mimeType: 'application/zip',
  };
}

/**
 * Extract safe, readable paragraphs from a decrypted `.epub` XHTML slice for inline preview
 * without executing any scripts, styles, or external fetches.
 */
export function extractSafeReadableBlocks(htmlSlice: string): Array<{
  kind: 'heading' | 'paragraph' | 'quote';
  text: string;
}> {
  const blocks: Array<{ kind: 'heading' | 'paragraph' | 'quote'; text: string }> = [];
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(`<div>${htmlSlice}</div>`, 'text/html');
      doc.querySelectorAll('script, style, iframe, object, embed, link').forEach((el) => el.remove());
      const nodes = doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6, p, blockquote, li');
      nodes.forEach((el) => {
        const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (!text) return;
        const tag = el.tagName.toLowerCase();
        const kind = tag.startsWith('h')
          ? 'heading'
          : tag === 'blockquote'
            ? 'quote'
            : 'paragraph';
        blocks.push({ kind, text });
      });
      if (blocks.length > 0) return blocks;
      const fallbackText = (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (fallbackText) return [{ kind: 'paragraph', text: fallbackText }];
    } catch {
      // fall through to regex text extraction
    }
  }
  const plain = htmlSlice
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain ? [{ kind: 'paragraph', text: plain }] : [];
}
