// Client-side BCH block-hash deterministic slice selection + EPUB/CBZ page slicing & reassembly.
// Zero server trust: every slice is encrypted under its own K_item = SHA256(tag16 || K_master),
// sampled by byte offset using the confirmed BCH anchor block hash, and stitched back into a
// standard DRM-free `.epub` or `.cbz` locally in the buyer's browser after purchase.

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

export interface SlicedArtifactPayload {
  id: string;
  label: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface SlicedContainerPackage {
  containerFormat: 'epub' | 'cbz';
  originalFilename: string;
  originalMimeType: string;
  slices: SlicedArtifactPayload[];
  containerShell: SlicedArtifactPayload;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function guessImageMimeType(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return null;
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

  // Split after closing block tags (preserving exact delimiters so join('') is byte-identical!)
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
    // Fallback: split on double newlines or fixed char chunks if no block tags exist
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

/**
 * Client-side EPUB slicer: unzips an `.epub`, splits `.xhtml` chapters at `</p>` boundaries
 * into ~3 KB page slices, and packs static assets + reassembly manifest into `container-shell`.
 */
export async function sliceEpubForRandomSampling(
  epubBytes: Uint8Array,
  originalFilename: string,
  opts?: { targetSliceBytes?: number },
): Promise<SlicedContainerPackage> {
  const entries = await unzipEntries(epubBytes);
  const allPaths = [...entries.keys()];
  const spinePaths = resolveEpubSpinePaths(entries);
  const spineSet = new Set(spinePaths);
  const extraHtmlPaths = allPaths
    .filter((p) => isEpubContentPath(p) && !spineSet.has(p))
    .sort((a, b) => naturalCollator.compare(a, b));
  const chapterPaths = [...spinePaths, ...extraHtmlPaths];

  if (chapterPaths.length === 0) {
    throw new Error('This EPUB does not contain readable XHTML/HTML chapter files.');
  }

  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();
  const targetSliceBytes = opts?.targetSliceBytes ?? 3_200;
  const slices: SlicedArtifactPayload[] = [];
  const epubChapters: NonNullable<ContainerReassemblyManifest['epubChapters']> = [];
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

    // Skip empty or tiny stub documents (e.g. blank title-page wrappers) from slice sampling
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
      const id = `slice-${String(pageNumber).padStart(3, '0')}`;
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

    epubChapters.push({ zipPath, prefix, suffix, sliceIds });
  }

  if (slices.length === 0) {
    throw new Error('No readable chapter text found inside this EPUB.');
  }

  // Build entryOrder preserving EPUB spec requirement: `mimetype` first!
  const entryOrder = [
    ...(entries.has('mimetype') ? ['mimetype'] : []),
    ...allPaths.filter((p) => p !== 'mimetype'),
  ];

  const manifest: ContainerReassemblyManifest = {
    version: 1,
    format: 'epub',
    originalFilename,
    originalMimeType: 'application/epub+zip',
    epubChapters,
    entryOrder,
  };

  const shellInputs: ZipEntryInput[] = [];
  for (const p of entryOrder) {
    if (slicedPaths.has(p)) continue;
    shellInputs.push({
      name: p,
      data: entries.get(p)!,
      storeOnly: p === 'mimetype',
    });
  }
  shellInputs.push({
    name: CONTAINER_MANIFEST_ENTRY,
    data: encoder.encode(JSON.stringify(manifest)),
  });

  const shellZip = await zipEntries(shellInputs);
  return {
    containerFormat: 'epub',
    originalFilename,
    originalMimeType: 'application/epub+zip',
    slices,
    containerShell: {
      id: 'container-shell',
      label: 'EPUB Container Assets',
      filename: 'container-shell.zip',
      mimeType: 'application/zip',
      bytes: shellZip,
    },
  };
}

/**
 * Client-side CBZ comic slicer: unzips a `.cbz`, turns every image page into an individually
 * encrypted slice, and packs any XML metadata + reassembly manifest into `container-shell`.
 */
export async function sliceCbzForRandomSampling(
  cbzBytes: Uint8Array,
  originalFilename: string,
): Promise<SlicedContainerPackage> {
  const entries = await unzipEntries(cbzBytes);
  const allPaths = [...entries.keys()].sort((a, b) => naturalCollator.compare(a, b));
  const imagePaths = allPaths.filter((p) => guessImageMimeType(p) !== null);
  if (imagePaths.length === 0) {
    throw new Error('This CBZ archive does not contain supported image pages (.jpg, .png, .webp, .gif).');
  }

  const imageSet = new Set(imagePaths);
  const slices: SlicedArtifactPayload[] = [];
  const cbzPages: NonNullable<ContainerReassemblyManifest['cbzPages']> = [];

  for (let i = 0; i < imagePaths.length; i++) {
    const zipPath = imagePaths[i];
    const mimeType = guessImageMimeType(zipPath)!;
    const pageNum = i + 1;
    const id = `page-${String(pageNum).padStart(3, '0')}`;
    const basename = zipPath.split('/').pop() || `${id}.img`;
    cbzPages.push({ sliceId: id, zipPath });
    slices.push({
      id,
      label: `Page ${pageNum}`,
      filename: basename,
      mimeType,
      bytes: entries.get(zipPath)!,
    });
  }

  const manifest: ContainerReassemblyManifest = {
    version: 1,
    format: 'cbz',
    originalFilename,
    originalMimeType: 'application/vnd.comicbook+zip',
    cbzPages,
    entryOrder: allPaths,
  };

  const encoder = new TextEncoder();
  const shellInputs: ZipEntryInput[] = [];
  for (const p of allPaths) {
    if (imageSet.has(p)) continue;
    shellInputs.push({ name: p, data: entries.get(p)! });
  }
  shellInputs.push({
    name: CONTAINER_MANIFEST_ENTRY,
    data: encoder.encode(JSON.stringify(manifest)),
  });

  const shellZip = await zipEntries(shellInputs);
  return {
    containerFormat: 'cbz',
    originalFilename,
    originalMimeType: 'application/vnd.comicbook+zip',
    slices,
    containerShell: {
      id: 'container-shell',
      label: 'CBZ Container Metadata',
      filename: 'container-shell.zip',
      mimeType: 'application/zip',
      bytes: shellZip,
    },
  };
}

/**
 * Reassemble all decrypted slices + `container-shell` back into a valid, DRM-free `.epub` or `.cbz`.
 */
export async function reassembleContainerFromSlices(
  containerShellBytes: Uint8Array,
  decryptedSlices: Map<string, Uint8Array>,
): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }> {
  const shellEntries = await unzipEntries(containerShellBytes);
  const manifestBytes = shellEntries.get(CONTAINER_MANIFEST_ENTRY);
  if (!manifestBytes) {
    throw new Error('Container shell is missing reassembly manifest.');
  }
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();
  const manifest = JSON.parse(decoder.decode(manifestBytes)) as ContainerReassemblyManifest;

  const finalFiles = new Map<string, Uint8Array>();
  for (const [name, data] of shellEntries.entries()) {
    if (name === CONTAINER_MANIFEST_ENTRY) continue;
    finalFiles.set(name, data);
  }

  if (manifest.format === 'epub' && manifest.epubChapters) {
    for (const ch of manifest.epubChapters) {
      let stitched = ch.prefix;
      for (const sliceId of ch.sliceIds) {
        const partBytes = decryptedSlices.get(sliceId);
        if (!partBytes) {
          throw new Error(`Missing decrypted EPUB slice "${sliceId}" during reassembly.`);
        }
        stitched += decoder.decode(partBytes);
      }
      stitched += ch.suffix;
      finalFiles.set(ch.zipPath, encoder.encode(stitched));
    }
  } else if (manifest.format === 'cbz' && manifest.cbzPages) {
    for (const page of manifest.cbzPages) {
      const imgBytes = decryptedSlices.get(page.sliceId);
      if (!imgBytes) {
        throw new Error(`Missing decrypted CBZ page "${page.sliceId}" during reassembly.`);
      }
      finalFiles.set(page.zipPath, imgBytes);
    }
  }

  const orderedEntries: ZipEntryInput[] = [];
  const emitted = new Set<string>();
  for (const name of manifest.entryOrder) {
    const data = finalFiles.get(name);
    if (!data) continue;
    emitted.add(name);
    orderedEntries.push({
      name,
      data,
      storeOnly: manifest.format === 'epub' && name === 'mimetype',
    });
  }
  for (const [name, data] of finalFiles.entries()) {
    if (emitted.has(name)) continue;
    orderedEntries.push({ name, data });
  }

  const bytes = await zipEntries(orderedEntries);
  return {
    bytes,
    filename: manifest.originalFilename,
    mimeType: manifest.originalMimeType,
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
