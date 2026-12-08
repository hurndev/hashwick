// Client-side BCH block-hash deterministic slice selection + multi-format slicing & reassembly.
// Zero server trust: every slice is encrypted under its own K_item = SHA256(tag16 || K_master),
// sampled by byte offset using the confirmed BCH anchor block hash, and stitched back into the
// original file(s) locally in the buyer's browser after purchase.
//
// Invariant: random sampling NEVER reveals a whole file. Every file participating in random
// sampling is split into >= 2 partial human-inspectable slices:
//  - Audio (MP3, WAV, FLAC, OGG/Opus, AAC, M4A): frame/page/sample-aligned playable clips
//  - Video (MP4, M4V, WebM): keyframe-aligned playable clips (zero re-encoding)
//  - Images (PNG, JPG, WebP, BMP, static GIF): horizontal bars (composited with masked bands)
//  - Documents & Books (PDF, EPUB, CBZ): individual pages / chapter excerpts
//  - Text, Code & Data (TXT, MD, CSV, JSON, code): partial text excerpts
// Incompatible files (or files too small to split partially) are stored encrypted as non-slice
// artifacts and clearly marked as not eligible for random sampling.

import { sha256 as libauthSha256 } from '@bitauth/libauth';
import type {
  RandomSampleKind,
  RandomSamplingFileStatus,
  RandomSamplingSelectionMode,
} from '../data/catalog';
import {
  restoreOggSlicePages,
  sliceAacAdts,
  sliceFlac,
  sliceMp3,
  sliceOgg,
  sliceWav,
  type AudioSliceOutcome,
} from './slicers/audioSlicers';
import {
  buildImageStripFilename,
  isAnimatedGif,
  parseImageStripFilename,
  reassembleImageStrips,
  sliceImageIntoBars,
  type ImageStripLayout,
} from './slicers/imageSlicers';
import { reassemblePdfSlices, slicePdfByPages } from './slicers/pdfSlicer';
import {
  patchFmp4FragmentDecodeTimes,
  sliceMp4,
  sliceWebm,
} from './slicers/videoSlicers';
import { bytesToHex } from './wasmCrypto';
import { unzipEntries, zipEntries, type ZipEntryInput } from './zipArchive';

export { parseImageStripFilename, type ImageStripLayout };

export interface BrowserRandomSampleSliceInput {
  id: string;
  plaintextSizeBytes: number;
  fileGroup?: string;
}

export interface BrowserSelectedRandomSlice {
  artifactId: string;
  sliceIndex: number;
  byteOffset: number;
  plaintextSizeBytes: number;
}

export interface SampleFilePosition {
  /** 0-based index of this slice within its source file. */
  sliceIndexInFile: number;
  /** Total number of slices in this source file. */
  totalSlicesInFile: number;
  /** Byte-weighted start offset within the source file (0..1). */
  startFraction: number;
  /** Byte-weighted share of the source file covered by this slice (0..1). */
  widthFraction: number;
}

/**
 * Compute where a revealed sample slice sits within its own source file (0..1),
 * weighted by plaintext slice byte size so the UI can draw an accurate file-coverage bar.
 */
export function computeSampleFilePosition(
  slices: BrowserRandomSampleSliceInput[],
  targetArtifactId: string,
): SampleFilePosition | undefined {
  const targetIdx = slices.findIndex((s) => s.id === targetArtifactId);
  if (targetIdx < 0) return undefined;
  const targetGroup = slices[targetIdx].fileGroup ?? 'file-0';
  const groupSlices = slices.filter((s) => (s.fileGroup ?? 'file-0') === targetGroup);
  const indexInFile = groupSlices.findIndex((s) => s.id === targetArtifactId);
  if (indexInFile < 0 || groupSlices.length === 0) return undefined;

  const totalBytes = groupSlices.reduce(
    (sum, s) => sum + Math.max(0, s.plaintextSizeBytes),
    0,
  );
  if (totalBytes <= 0) {
    return {
      sliceIndexInFile: indexInFile,
      totalSlicesInFile: groupSlices.length,
      startFraction: indexInFile / groupSlices.length,
      widthFraction: 1 / groupSlices.length,
    };
  }
  let offsetBytes = 0;
  for (let i = 0; i < indexInFile; i += 1) {
    offsetBytes += Math.max(0, groupSlices[i].plaintextSizeBytes);
  }
  const sliceBytes = Math.max(0, groupSlices[indexInFile].plaintextSizeBytes);
  return {
    sliceIndexInFile: indexInFile,
    totalSlicesInFile: groupSlices.length,
    startFraction: offsetBytes / totalBytes,
    widthFraction: sliceBytes / totalBytes,
  };
}

export interface FileSamplingClassification {
  compatible: boolean;
  kind: RandomSampleKind;
  badgeLabel: string;
  previewDescription: string;
  reason?: string;
}

/**
 * Map each slice ID to its source filename using `fileStatuses` (with an optional
 * single-container fallback filename for legacy listings lacking `fileStatuses`).
 */
export function resolveSliceSourceFilenames(
  sliceIds: string[],
  fileStatuses?: Array<{ filename: string; sampled: boolean; sliceCount: number }>,
  fallbackOriginalFilename?: string,
): Map<string, string> {
  const map = new Map<string, string>();
  if (fileStatuses && fileStatuses.length > 0) {
    const sampled = fileStatuses.filter((f) => f.sampled && f.sliceCount > 0);
    const totalFromStatuses = sampled.reduce((sum, f) => sum + f.sliceCount, 0);
    if (totalFromStatuses === sliceIds.length) {
      let cursor = 0;
      for (const file of sampled) {
        for (let i = 0; i < file.sliceCount; i += 1) {
          map.set(sliceIds[cursor], file.filename);
          cursor += 1;
        }
      }
      return map;
    }
  }
  const cleanFallback = fallbackOriginalFilename?.trim();
  if (cleanFallback) {
    for (const id of sliceIds) {
      map.set(id, cleanFallback);
    }
  }
  return map;
}

export interface SampleTitleParts {
  primary: string;
  detail?: string;
}

function capitalizeSamplePartLabel(detail: string): string {
  return detail.replace(
    /^(pages?|clip|excerpt|band)\b/i,
    (match) => match[0].toUpperCase() + match.slice(1).toLowerCase(),
  );
}

/**
 * Split a random-sample title into `{ primary, detail }` (typically `{ filename, 'Page 66' }`)
 * so headers can ellipsize long filenames while keeping the page/clip/excerpt suffix visible.
 * Also normalizes legacy EPUB/CBZ titles like `"Page 66 · sose_9781101195819_oeb_c43_r1"`
 * and extension-stripped legacy labels using `sourceFilename`.
 */
export function formatSampleTitleParts(
  title: string,
  sourceFilename?: string,
): SampleTitleParts {
  const trimmed = title.trim();
  const cleanSource = sourceFilename?.trim() || undefined;

  if (cleanSource && trimmed.startsWith(`${cleanSource} · `)) {
    const detail = trimmed.slice(cleanSource.length + 3).trim();
    return detail
      ? { primary: cleanSource, detail: capitalizeSamplePartLabel(detail) }
      : { primary: cleanSource };
  }

  // Legacy EPUB ("Page 66 · internal_xhtml_id") or CBZ ("Page 12")
  const legacyPageMatch = /^(page\s+\d+)(?:\s*·\s*.+)?$/i.exec(trimmed);
  if (legacyPageMatch) {
    const pageLabel = capitalizeSamplePartLabel(legacyPageMatch[1].replace(/\s+/g, ' '));
    return cleanSource ? { primary: cleanSource, detail: pageLabel } : { primary: pageLabel };
  }

  const sepIdx = trimmed.lastIndexOf(' · ');
  if (sepIdx > 0) {
    const left = trimmed.slice(0, sepIdx).trim();
    const right = trimmed.slice(sepIdx + 3).trim();
    if (right) {
      const normalizedDetail = capitalizeSamplePartLabel(right);
      if (cleanSource) {
        const sourceBase = cleanSource.replace(/\.[^./\\]+$/, '');
        if (left === cleanSource || left === sourceBase) {
          return { primary: cleanSource, detail: normalizedDetail };
        }
      }
      return { primary: left, detail: normalizedDetail };
    }
  }

  return { primary: trimmed || cleanSource || 'Sample' };
}

/**
 * Derive deterministic file-group keys matching `@hashwick/protocol::assignSliceFileGroups`.
 */
export function assignSliceFileGroups(
  sliceIds: string[],
  fileStatuses?: Array<{ sampled: boolean; sliceCount: number }>,
): string[] {
  if (fileStatuses && fileStatuses.length > 0) {
    const sampled = fileStatuses.filter((f) => f.sampled && f.sliceCount > 0);
    const totalFromStatuses = sampled.reduce((sum, f) => sum + f.sliceCount, 0);
    if (totalFromStatuses === sliceIds.length) {
      const groups: string[] = [];
      sampled.forEach((f, fileIdx) => {
        for (let i = 0; i < f.sliceCount; i += 1) {
          groups.push(`file-${fileIdx}`);
        }
      });
      return groups;
    }
  }
  return sliceIds.map((id) => {
    const match = /^([a-z0-9]+)-/i.exec(id);
    return match ? match[1].toLowerCase() : 'file-0';
  });
}

export function clampSampleCountForPackage(
  requestedCount: number,
  pkg: Pick<SlicedRandomSamplingPackage, 'slices' | 'fileStatuses'>,
): number {
  const totalSlices = pkg.slices.length;
  if (totalSlices <= 1) return 1;
  const sampledFiles = pkg.fileStatuses.filter((f) => f.sampled && f.sliceCount > 0);
  const maxSafe =
    sampledFiles.length > 0
      ? sampledFiles.reduce((sum, f) => sum + Math.max(1, Math.floor(f.sliceCount / 2)), 0)
      : Math.max(1, Math.floor(totalSlices / 2));
  return Math.max(1, Math.min(15, Math.floor(requestedCount), maxSafe));
}

const MAX_SUGGESTED_SAMPLES = 3;

/**
 * Compute a sensible default sample count targeting ~5% of total slices:
 * - Minimum 1 (never 0), e.g. a single 3-minute MP3 or single image defaults to 1 sample
 * - Scales slowly with larger releases (e.g. 3-track EP → 2, 10-track album or novel → 3)
 * - Capped at `MAX_SUGGESTED_SAMPLES` (3) and never exceeding `maxSafe` (per-file 50% cap)
 */
export function computeSuggestedSampleCount(totalSlices: number, maxSafe: number): number {
  if (totalSlices <= 1 || maxSafe <= 1) return 1;
  const target = Math.round(totalSlices / 20);
  return Math.max(1, Math.min(MAX_SUGGESTED_SAMPLES, maxSafe, target));
}

/** Exact suggested default sample count for an already-sliced random sampling package. */
export function suggestSampleCountForPackage(
  pkg: Pick<SlicedRandomSamplingPackage, 'slices' | 'fileStatuses'>,
): number {
  const maxSafe = clampSampleCountForPackage(15, pkg);
  return computeSuggestedSampleCount(pkg.slices.length, maxSafe);
}

function estimateSlicesForFile(filename: string, mimeType: string, sizeBytes: number): number {
  const compat = classifyFileForRandomSampling(filename, mimeType, sizeBytes);
  if (!compat.compatible) return 0;
  const lower = filename.toLowerCase();
  switch (compat.kind) {
    case 'image-bars':
      return 3;
    case 'audio': {
      // ~18s clips: uncompressed/lossless (~2.5 MB/clip) vs lossy (~450 KB/clip)
      const bytesPerClip =
        lower.endsWith('.wav') || lower.endsWith('.flac') ? 2_500_000 : 450_000;
      return Math.max(2, Math.min(512, Math.round(sizeBytes / bytesPerClip)));
    }
    case 'video':
      return Math.max(2, Math.min(512, Math.round(sizeBytes / 4_000_000)));
    case 'pdf':
      return Math.max(2, Math.min(512, Math.round(sizeBytes / 100_000)));
    case 'epub':
      return Math.max(2, Math.min(512, Math.round(sizeBytes / 40_000)));
    case 'cbz':
      return Math.max(2, Math.min(512, Math.round(sizeBytes / 400_000)));
    case 'text': {
      const target = computeEffectiveTextSliceTarget(
        sizeBytes,
        boundedSliceTarget(sizeBytes, TEXT_SLICE_TARGET_BYTES),
      );
      return Math.max(2, Math.min(512, Math.round(sizeBytes / target)));
    }
    default:
      return 0;
  }
}

/**
 * Fast pre-slice estimate of suggested sample count & max safe cap from file metadata alone
 * (refined by `suggestSampleCountForPackage` once real slices are computed).
 */
export function estimateSuggestedSampleCount(
  files: Array<{ filename: string; mimeType: string; sizeBytes: number }>,
): { suggestedCount: number; maxSafe: number; estimatedSlices: number } {
  let estimatedSlices = 0;
  let maxSafe = 0;
  for (const file of files) {
    const slices = estimateSlicesForFile(file.filename, file.mimeType, file.sizeBytes);
    if (slices > 0) {
      estimatedSlices += slices;
      maxSafe += Math.max(1, Math.floor(slices / 2));
    }
  }
  const cappedMaxSafe = Math.max(1, Math.min(15, maxSafe || 1));
  return {
    suggestedCount: computeSuggestedSampleCount(estimatedSlices, cappedMaxSafe),
    maxSafe: cappedMaxSafe,
    estimatedSlices,
  };
}

export function getSampleKindLabel(kind: RandomSampleKind): string {
  switch (kind) {
    case 'audio':
      return 'Audio clips';
    case 'video':
      return 'Video clips';
    case 'image-bars':
      return 'Image preview';
    case 'pdf':
      return 'PDF pages';
    case 'epub':
      return 'Book excerpts';
    case 'cbz':
      return 'Comic pages';
    case 'text':
      return 'Text excerpts';
    case 'manual-preview':
      return 'Free preview';
    case 'unsupported':
      return 'Not randomly sampled';
  }
}

function sha256Utf8Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return bytesToHex(libauthSha256.hash(bytes));
}

/**
 * Deterministic slice selector matching `@hashwick/protocol::selectRandomSampleSlicesWithHasher`
 * bit-for-bit so buyers and sellers independently verify the exact BCH block-hash picks.
 */
export function selectRandomSampleSlicesBrowser(params: {
  anchorBlockHash: string;
  listingId: string;
  slices: BrowserRandomSampleSliceInput[];
  sampleCount: number;
  selectionMode?: RandomSamplingSelectionMode;
}): BrowserSelectedRandomSlice[] {
  const blockHash = params.anchorBlockHash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(blockHash)) {
    throw new Error('anchorBlockHash must be a 64-char hex string');
  }
  if (params.slices.length === 0) return [];

  const normalized = params.slices.map((slice, index) => ({
    id: slice.id,
    sliceIndex: index,
    size: Math.max(1, Math.floor(slice.plaintextSizeBytes)),
    fileGroup: slice.fileGroup,
  }));

  if (params.selectionMode === 'per-file') {
    const fallbackGroups = assignSliceFileGroups(normalized.map((s) => s.id));
    const groupOrder: string[] = [];
    const grouped = new Map<
      string,
      Array<{ id: string; sliceIndex: number; size: number }>
    >();
    normalized.forEach((s, idx) => {
      const gid = s.fileGroup || fallbackGroups[idx];
      let list = grouped.get(gid);
      if (!list) {
        list = [];
        grouped.set(gid, list);
        groupOrder.push(gid);
      }
      list.push({ id: s.id, sliceIndex: s.sliceIndex, size: s.size });
    });

    interface EligibleSliceEntry {
      id: string;
      sliceIndex: number;
      size: number;
      startByte: number;
      endByte: number;
    }

    const filePools = groupOrder.map((groupId) => {
      const fileSlices = grouped.get(groupId)!;
      const eligible: EligibleSliceEntry[] = [];
      let cursor = 0;
      for (const s of fileSlices) {
        eligible.push({
          id: s.id,
          sliceIndex: s.sliceIndex,
          size: s.size,
          startByte: cursor,
          endByte: cursor + s.size,
        });
        cursor += s.size;
      }
      const eligibleTotalBytes = cursor;
      const maxPicks = Math.min(
        eligible.length,
        Math.max(1, Math.floor(fileSlices.length / 2)),
      );
      return { groupId, eligible, eligibleTotalBytes, maxPicks, pickedCount: 0 };
    });

    const totalSafeCap = filePools.reduce((sum, p) => sum + p.maxPicks, 0);
    const targetCount = Math.min(
      totalSafeCap,
      Math.max(1, Math.min(15, Math.floor(params.sampleCount))),
    );

    const pickedMap = new Map<string, BrowserSelectedRandomSlice>();
    let round = 0;
    while (pickedMap.size < targetCount) {
      const availablePools = filePools.filter(
        (pool) =>
          pool.pickedCount < pool.maxPicks &&
          pool.eligible.some((s) => !pickedMap.has(s.id)),
      );
      if (availablePools.length === 0) break;

      const rankedPools = availablePools
        .map((pool) => ({
          pool,
          rank: sha256Utf8Hex(
            `hashwick:sample-file:v2\n${blockHash}\n${params.listingId}\n${round}\n${pool.groupId}`,
          ),
        }))
        .sort((a, b) => a.rank.localeCompare(b.rank));

      for (const { pool } of rankedPools) {
        if (pickedMap.size >= targetCount) break;
        let chosen: BrowserSelectedRandomSlice | null = null;
        for (let attempt = 0; attempt < 64; attempt += 1) {
          const digestHex = sha256Utf8Hex(
            `hashwick:sample-pick:v2\n${blockHash}\n${params.listingId}\n${round}\n${pool.groupId}\n${attempt}`,
          );
          const rand64 = BigInt(`0x${digestHex.slice(0, 16)}`);
          const byteOffset = Number(rand64 % BigInt(pool.eligibleTotalBytes));
          const hit = pool.eligible.find(
            (e) => byteOffset >= e.startByte && byteOffset < e.endByte,
          );
          if (hit && !pickedMap.has(hit.id)) {
            chosen = {
              artifactId: hit.id,
              sliceIndex: hit.sliceIndex,
              byteOffset,
              plaintextSizeBytes: hit.size,
            };
            break;
          }
        }
        if (!chosen) {
          const remaining = pool.eligible
            .filter((e) => !pickedMap.has(e.id))
            .map((e) => ({
              entry: e,
              rank: sha256Utf8Hex(
                `hashwick:sample-fill:v2\n${blockHash}\n${params.listingId}\n${pool.groupId}\n${e.id}`,
              ),
            }))
            .sort((a, b) => a.rank.localeCompare(b.rank));
          if (remaining.length > 0) {
            const first = remaining[0].entry;
            chosen = {
              artifactId: first.id,
              sliceIndex: first.sliceIndex,
              byteOffset: first.startByte,
              plaintextSizeBytes: first.size,
            };
          }
        }
        if (chosen) {
          pickedMap.set(chosen.artifactId, chosen);
          pool.pickedCount += 1;
        }
      }
      round += 1;
    }

    return [...pickedMap.values()].sort((a, b) => a.sliceIndex - b.sliceIndex);
  }

  const eligible: Array<{
    id: string;
    sliceIndex: number;
    size: number;
    startByte: number;
    endByte: number;
  }> = [];
  let cursor = 0;
  for (const s of normalized) {
    eligible.push({
      id: s.id,
      sliceIndex: s.sliceIndex,
      size: s.size,
      startByte: cursor,
      endByte: cursor + s.size,
    });
    cursor += s.size;
  }

  const eligibleTotalBytes = cursor;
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
    }
  | {
      kind: 'raw';
      entryId: string;
      filename: string;
      mimeType: string;
      /** Single non-slice encrypted artifact ID (incompatible file or seller-picked full preview). */
      artifactId: string;
    }
  | {
      kind: 'framed-audio';
      entryId: string;
      filename: string;
      mimeType: string;
      format: 'mp3' | 'wav' | 'aac' | 'flac' | 'ogg';
      hasPrefix: boolean;
      hasSuffix: boolean;
      slices: Array<{
        sliceId: string;
        stripPrefixBytes: number;
        oggStartSeq?: number;
        oggLastHeaderType?: number;
      }>;
    }
  | {
      kind: 'webm';
      entryId: string;
      filename: string;
      mimeType: string;
      hasPrefix: boolean;
      hasSuffix: boolean;
      slices: Array<{
        sliceId: string;
        stripPrefixBytes: number;
      }>;
    }
  | {
      kind: 'fmp4';
      entryId: string;
      filename: string;
      mimeType: string;
      hasSuffix: boolean;
      slices: Array<{
        sliceId: string;
        stripPrefixBytes: number;
        trackBaseDecodeTimes?: Array<{ trackId: number; baseDecodeTime: string }>;
      }>;
    }
  | {
      kind: 'image-strips';
      entryId: string;
      filename: string;
      mimeType: string;
      width: number;
      height: number;
      originalMimeType: string;
      stripMimeType: string;
      ancillaryChunks?: Array<{ type: string; dataBase64: string }>;
      bmpBitsPerPixel?: 24 | 32;
      strips: Array<{
        sliceId: string;
        y: number;
        stripHeight: number;
        bands?: Array<{ y: number; height: number; srcY: number }>;
      }>;
    }
  | {
      kind: 'pdf';
      entryId: string;
      filename: string;
      mimeType: string;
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
  /** When true, seller explicitly opted to reveal this whole file via `provableSamples`. */
  manualPreview?: boolean;
}

export interface SlicedRandomSamplingPackage {
  containerFormat: 'epub' | 'cbz' | 'bundle';
  originalFilename: string;
  originalMimeType: string;
  /** Partial slices eligible for BCH block-hash random sampling. Never contains whole files. */
  slices: SlicedArtifactPayload[];
  /** Non-slice encrypted artifacts (incompatible files & seller-picked full previews) delivered on purchase. */
  extraArtifacts: Array<SlicedArtifactPayload & { provableSample: boolean }>;
  containerShell: SlicedArtifactPayload;
  /** Original files (never slices) for catalog display. */
  sourceFiles: Array<{ filename: string; mimeType: string }>;
  /** Signed per-file sampling eligibility & method summary for buyer & seller transparency. */
  fileStatuses: RandomSamplingFileStatus[];
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const TEXT_SLICE_TARGET_BYTES = 2_560;
const MIN_TEXT_SLICE_TARGET_BYTES = 120;
const TEXT_TARGET_SLICE_COUNT = 10;
const MIN_SAMPLEABLE_TEXT_BYTES = 480;
/** Upper bound on slices per origin file, keeping large uploads to a manageable blob count. */
const MAX_SLICES_PER_FILE = 512;

function computeEffectiveTextSliceTarget(
  totalBytes: number,
  targetBytes = TEXT_SLICE_TARGET_BYTES,
): number {
  return Math.min(
    targetBytes,
    Math.max(MIN_TEXT_SLICE_TARGET_BYTES, Math.floor(totalBytes / TEXT_TARGET_SLICE_COUNT)),
  );
}

const TEXT_EXTENSIONS_RE =
  /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|yaml|yml|log|srt|vtt|ini|toml|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rs|go|c|cpp|cc|h|hpp|java|kt|rb|php|sql|sh|bash|zsh|tex|rst)$/i;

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
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return null;
}

function guessAudioMimeType(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.ogg') || lower.endsWith('.oga')) return 'audio/ogg';
  if (lower.endsWith('.opus')) return 'audio/opus';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  return null;
}

function guessVideoMimeType(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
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
  const audioMime = guessAudioMimeType(lower);
  if (audioMime) return audioMime;
  const videoMime = guessVideoMimeType(lower);
  if (videoMime) return videoMime;
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (TEXT_EXTENSIONS_RE.test(lower)) {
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

function isPdfFile(filename: string, mimeType: string): boolean {
  return /\.pdf$/i.test(filename) || mimeType.toLowerCase() === 'application/pdf';
}

function isSliceableImageFile(filename: string, mimeType: string): boolean {
  const lower = filename.toLowerCase();
  const m = mimeType.toLowerCase();
  // Exclude SVG (vector) and AVIF (inconsistent canvas encoding) from pixel-bar slicing.
  if (lower.endsWith('.svg') || m === 'image/svg+xml') return false;
  if (lower.endsWith('.avif') || m === 'image/avif') return false;
  return (
    /\.(png|jpg|jpeg|webp|bmp|gif)$/i.test(lower) ||
    m === 'image/png' ||
    m === 'image/jpeg' ||
    m === 'image/webp' ||
    m === 'image/bmp' ||
    m === 'image/gif'
  );
}

function isAudioFile(filename: string, mimeType: string): boolean {
  if (guessAudioMimeType(filename) !== null) return true;
  const m = mimeType.toLowerCase();
  return (
    m === 'audio/mpeg' ||
    m === 'audio/mp3' ||
    m === 'audio/wav' ||
    m === 'audio/x-wav' ||
    m === 'audio/wave' ||
    m === 'audio/flac' ||
    m === 'audio/x-flac' ||
    m === 'audio/ogg' ||
    m === 'audio/opus' ||
    m === 'audio/aac' ||
    m === 'audio/mp4' ||
    m === 'audio/x-m4a'
  );
}

function isVideoFile(filename: string, mimeType: string): boolean {
  if (guessVideoMimeType(filename) !== null) return true;
  const m = mimeType.toLowerCase();
  return m === 'video/mp4' || m === 'video/webm';
}

function isTextFile(filename: string, mimeType: string): boolean {
  if (TEXT_EXTENSIONS_RE.test(filename)) return true;
  const m = mimeType.toLowerCase();
  return (
    (m.startsWith('text/') && !m.includes('html')) ||
    m === 'application/json' ||
    m === 'application/xml'
  );
}

/**
 * Synchronous filetype classifier for Seller & Buyer UIs showing whether a file is compatible
 * with partial random sampling and what kind of preview buyers will get.
 */
export function classifyFileForRandomSampling(
  filename: string,
  mimeType: string,
  sizeBytes?: number,
): FileSamplingClassification {
  if (isEpubFile(filename, mimeType)) {
    return {
      compatible: true,
      kind: 'epub',
      badgeLabel: 'Book excerpts',
      previewDescription: 'Random chapter excerpts (formatted text)',
    };
  }
  if (isCbzFile(filename, mimeType)) {
    return {
      compatible: true,
      kind: 'cbz',
      badgeLabel: 'Comic pages',
      previewDescription: 'Random individual pages from the comic',
    };
  }
  if (isPdfFile(filename, mimeType)) {
    return {
      compatible: true,
      kind: 'pdf',
      badgeLabel: 'PDF pages',
      previewDescription: 'Random single pages rendered inline',
    };
  }
  if (isAudioFile(filename, mimeType)) {
    return {
      compatible: true,
      kind: 'audio',
      badgeLabel: 'Audio clips',
      previewDescription: 'Short playable audio clips (browser player & download)',
    };
  }
  if (isVideoFile(filename, mimeType)) {
    return {
      compatible: true,
      kind: 'video',
      badgeLabel: 'Video clips',
      previewDescription: 'Short playable video clips (browser player & download)',
    };
  }
  if (isSliceableImageFile(filename, mimeType)) {
    return {
      compatible: true,
      kind: 'image-bars',
      badgeLabel: 'Image preview',
      previewDescription: 'Partial image preview (3 of 9 bands)',
    };
  }
  if (isTextFile(filename, mimeType)) {
    if (sizeBytes !== undefined && sizeBytes < MIN_SAMPLEABLE_TEXT_BYTES) {
      return {
        compatible: false,
        kind: 'unsupported',
        badgeLabel: 'Not sampled',
        previewDescription: 'Too small to split without revealing the whole file',
        reason: 'Too small to split without revealing the whole file',
      };
    }
    return {
      compatible: true,
      kind: 'text',
      badgeLabel: 'Text excerpts',
      previewDescription: 'Short text/code excerpts (never the whole file)',
    };
  }
  const lower = filename.toLowerCase();
  const reason = lower.endsWith('.svg')
    ? 'Vector SVG cannot be split into partial image bars — delivered encrypted on purchase'
    : /\.(zip|rar|7z|tar|gz)$/i.test(lower)
      ? 'Archives must be uploaded as individual files to enable random sampling'
      : 'File format is not compatible with partial random previews — delivered encrypted on purchase';
  return {
    compatible: false,
    kind: 'unsupported',
    badgeLabel: 'Not sampled',
    previewDescription: reason,
    reason,
  };
}

function isEpubContentPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.startsWith('meta-inf/')) return false;
  return lower.endsWith('.xhtml') || lower.endsWith('.html') || lower.endsWith('.htm');
}

/**
 * Parse the EPUB OPF `<spine>` reading order when available so slices follow the book's actual
 * chapter order.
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

/** Split plain text at line boundaries into partial slices whose concatenation is lossless. */
const SENTENCE_END_RE = /[.!?]["')\]]*$/;

function splitCodePointsByBytes(
  token: string,
  maxBytes: number,
  encoder: TextEncoder,
): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of token) {
    const chBytes = encoder.encode(ch).byteLength;
    if (current.length > 0 && currentBytes + chBytes > maxBytes) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function splitOversizedTextUnit(
  unit: string,
  maxBytes: number,
  encoder: TextEncoder,
): string[] {
  if (encoder.encode(unit).byteLength <= maxBytes) return [unit];
  const rawTokens = unit.match(/\S+\s*|\s+/g) ?? [unit];
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (encoder.encode(tok).byteLength > maxBytes) {
      tokens.push(...splitCodePointsByBytes(tok, maxBytes, encoder));
    } else {
      tokens.push(tok);
    }
  }

  const chunks: string[] = [];
  let buf: string[] = [];
  let bufBytes = 0;
  let lastSentenceIdx = -1;
  const minSentenceBytes = Math.floor(maxBytes * 0.6);

  const flushRange = (endExclusive: number) => {
    chunks.push(buf.slice(0, endExclusive).join(''));
    buf = buf.slice(endExclusive);
    bufBytes = buf.reduce((sum, t) => sum + encoder.encode(t).byteLength, 0);
    lastSentenceIdx = -1;
    let running = 0;
    for (let i = 0; i < buf.length; i += 1) {
      running += encoder.encode(buf[i]).byteLength;
      if (running >= minSentenceBytes && SENTENCE_END_RE.test(buf[i].trimEnd())) {
        lastSentenceIdx = i;
      }
    }
  };

  for (const tok of tokens) {
    const tokBytes = encoder.encode(tok).byteLength;
    if (buf.length > 0 && bufBytes + tokBytes > maxBytes) {
      if (lastSentenceIdx >= 0) {
        flushRange(lastSentenceIdx + 1);
      }
      if (buf.length > 0 && bufBytes + tokBytes > maxBytes) {
        flushRange(buf.length);
      }
    }
    buf.push(tok);
    bufBytes += tokBytes;
    if (bufBytes >= minSentenceBytes && SENTENCE_END_RE.test(tok.trimEnd())) {
      lastSentenceIdx = buf.length - 1;
    }
  }
  if (buf.length > 0) chunks.push(buf.join(''));
  return chunks;
}

export function splitTextIntoSlices(text: string, targetBytes = TEXT_SLICE_TARGET_BYTES): string[] {
  const encoder = new TextEncoder();
  const totalBytes = encoder.encode(text).byteLength;
  // Target ~10% per slice (min 120 B, capped at targetBytes, default 2.5 KB) so short files
  // don't leak 25-50% in a single sample while excerpts stay readable.
  const effectiveTarget = computeEffectiveTextSliceTarget(totalBytes, targetBytes);
  const oversizedThreshold = Math.ceil(effectiveTarget * 1.25);

  const rawLines = text.match(/[^\n]*\n|[^\n]+/g) ?? [text];
  const units: string[] = [];
  for (const line of rawLines) {
    if (encoder.encode(line).byteLength > oversizedThreshold) {
      units.push(...splitOversizedTextUnit(line, effectiveTarget, encoder));
    } else {
      units.push(line);
    }
  }

  const slices: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const unit of units) {
    const unitBytes = encoder.encode(unit).byteLength;
    if (current.length > 0 && currentBytes + unitBytes > effectiveTarget) {
      slices.push(current);
      current = unit;
      currentBytes = unitBytes;
    } else {
      current += unit;
      currentBytes += unitBytes;
    }
  }
  if (current.length > 0) slices.push(current);

  // Merge a tiny trailing sliver (< 25% of target) into the preceding slice so buyers don't draw
  // a one-word stub at EOF.
  if (
    slices.length >= 3 &&
    encoder.encode(slices[slices.length - 1]).byteLength < Math.floor(effectiveTarget * 0.25)
  ) {
    slices[slices.length - 2] += slices.pop()!;
  }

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
    const sliceIds: string[] = [];

    for (const part of chapterParts) {
      const id = `${opts.idPrefix}slice-${String(pageNumber).padStart(3, '0')}`;
      sliceIds.push(id);
      slices.push({
        id,
        label: `${opts.filename} · Page ${pageNumber}`,
        filename: `${id}.html`,
        mimeType: 'text/html',
        bytes: encoder.encode(part),
      });
      pageNumber += 1;
    }

    chapters.push({ zipPath, prefix, suffix, sliceIds });
  }

  if (slices.length < 2) {
    throw new Error(`"${opts.filename}" does not have enough chapter text to split into partial samples.`);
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
  if (imagePaths.length < 2) {
    throw new Error(
      `"${opts.filename}" needs at least 2 comic pages to enable partial random sampling.`,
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
      label: `${opts.filename} · Page ${pageNum}`,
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
    extraArtifacts: [],
    containerShell,
    sourceFiles: [{ filename: originalFilename, mimeType: 'application/epub+zip' }],
    fileStatuses: [
      {
        filename: originalFilename,
        mimeType: 'application/epub+zip',
        sampled: true,
        kind: 'epub',
        sliceCount: build.slices.length,
      },
    ],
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
    extraArtifacts: [],
    containerShell,
    sourceFiles: [{ filename: originalFilename, mimeType: 'application/vnd.comicbook+zip' }],
    fileStatuses: [
      {
        filename: originalFilename,
        mimeType: 'application/vnd.comicbook+zip',
        sampled: true,
        kind: 'cbz',
        sliceCount: build.slices.length,
      },
    ],
  };
}

function formatClipLength(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const rounded = Math.max(1, Math.round(seconds));
  return `${rounded}s`;
}

function trySliceAudioByFormat(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
): AudioSliceOutcome | null {
  const lower = filename.toLowerCase();
  const m = mimeType.toLowerCase();
  if (lower.endsWith('.mp3') || m === 'audio/mpeg' || m === 'audio/mp3') {
    return sliceMp3(bytes);
  }
  if (lower.endsWith('.wav') || m === 'audio/wav' || m === 'audio/x-wav' || m === 'audio/wave') {
    return sliceWav(bytes);
  }
  if (lower.endsWith('.aac') || m === 'audio/aac') {
    return sliceAacAdts(bytes);
  }
  if (lower.endsWith('.flac') || m === 'audio/flac' || m === 'audio/x-flac') {
    return sliceFlac(bytes);
  }
  if (lower.endsWith('.ogg') || lower.endsWith('.oga') || lower.endsWith('.opus') || m === 'audio/ogg' || m === 'audio/opus') {
    return sliceOgg(bytes, filename);
  }
  return null;
}

/**
 * Slice any combination of files for BCH block-hash random sampling.
 *
 * Strict security & anti-leak invariant:
 *  - A whole file is NEVER revealed by random sampling (only if `manualPreview: true`).
 *  - Compatible files are split into >= 2 human-inspectable partial slices (audio clips, video
 *    clips, horizontal image bars, PDF pages, EPUB/CBZ pages, text excerpts).
 *  - Incompatible or unsplittable files are stored encrypted in `extraArtifacts` (never in
 *    `slices`) and marked clearly in `fileStatuses`.
 */
export async function sliceFilesForRandomSampling(
  inputs: SamplingInputFile[],
): Promise<SlicedRandomSamplingPackage> {
  if (inputs.length === 0) throw new Error('Choose at least one file to sample.');

  if (inputs.length === 1 && !inputs[0].manualPreview) {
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
  const extraArtifacts: Array<SlicedArtifactPayload & { provableSample: boolean }> = [];
  const entries: BundleManifestEntry[] = [];
  const shellInputs: ZipEntryInput[] = [];
  const fileStatuses: RandomSamplingFileStatus[] = [];

  const pushUnsupportedRaw = (
    entryId: string,
    input: SamplingInputFile,
    reason: string,
  ) => {
    const artifactId = `${entryId}-raw`;
    extraArtifacts.push({
      id: artifactId,
      label: input.filename,
      filename: input.filename,
      mimeType: input.mimeType || 'application/octet-stream',
      bytes: input.bytes,
      provableSample: false,
    });
    entries.push({
      kind: 'raw',
      entryId,
      filename: input.filename,
      mimeType: input.mimeType || 'application/octet-stream',
      artifactId,
    });
    fileStatuses.push({
      filename: input.filename,
      mimeType: input.mimeType || 'application/octet-stream',
      sampled: false,
      kind: 'unsupported',
      sliceCount: 0,
      reason,
    });
  };

  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index];
    const entryId = `f${index}`;

    // 0. Seller explicitly marked this whole file as a manual free preview (`provableSamples`).
    if (input.manualPreview) {
      const artifactId = `${entryId}-preview`;
      extraArtifacts.push({
        id: artifactId,
        label: input.filename,
        filename: input.filename,
        mimeType: input.mimeType || 'application/octet-stream',
        bytes: input.bytes,
        provableSample: true,
      });
      entries.push({
        kind: 'raw',
        entryId,
        filename: input.filename,
        mimeType: input.mimeType || 'application/octet-stream',
        artifactId,
      });
      fileStatuses.push({
        filename: input.filename,
        mimeType: input.mimeType || 'application/octet-stream',
        sampled: false,
        kind: 'manual-preview',
        sliceCount: 0,
        reason: 'Manually revealed as a full free preview by the seller',
      });
      continue;
    }

    // 1. EPUB book
    if (isEpubFile(input.filename, input.mimeType)) {
      try {
        const build = await buildEpubSlices(input.bytes, {
          filename: input.filename,
          idPrefix: `${entryId}-`,
        });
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
        fileStatuses.push({
          filename: input.filename,
          mimeType: 'application/epub+zip',
          sampled: true,
          kind: 'epub',
          sliceCount: build.slices.length,
        });
        continue;
      } catch (err) {
        pushUnsupportedRaw(
          entryId,
          input,
          err instanceof Error ? err.message : 'Could not slice EPUB chapters.',
        );
        continue;
      }
    }

    // 2. CBZ comic archive
    if (isCbzFile(input.filename, input.mimeType)) {
      try {
        const build = await buildCbzSlices(input.bytes, {
          filename: input.filename,
          idPrefix: `${entryId}-`,
        });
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
        fileStatuses.push({
          filename: input.filename,
          mimeType: 'application/vnd.comicbook+zip',
          sampled: true,
          kind: 'cbz',
          sliceCount: build.slices.length,
        });
        continue;
      } catch (err) {
        pushUnsupportedRaw(
          entryId,
          input,
          err instanceof Error ? err.message : 'Could not slice CBZ pages.',
        );
        continue;
      }
    }

    // 3. PDF document (page-level slices)
    if (isPdfFile(input.filename, input.mimeType)) {
      const pdfRes = await slicePdfByPages(input.bytes);
      if (pdfRes.ok) {
        const sliceIds: string[] = [];
        pdfRes.slices.forEach((p, i) => {
          const id = `${entryId}-pdf-${String(i + 1).padStart(3, '0')}`;
          sliceIds.push(id);
          const pageRange =
            p.pageStart === p.pageEnd
              ? `Page ${p.pageStart}`
              : `Pages ${p.pageStart}–${p.pageEnd}`;
          slices.push({
            id,
            label: `${input.filename} · ${pageRange}`,
            filename: `${id}.pdf`,
            mimeType: 'application/pdf',
            bytes: p.bytes,
          });
        });
        entries.push({
          kind: 'pdf',
          entryId,
          filename: input.filename,
          mimeType: 'application/pdf',
          sliceIds,
        });
        fileStatuses.push({
          filename: input.filename,
          mimeType: 'application/pdf',
          sampled: true,
          kind: 'pdf',
          sliceCount: pdfRes.slices.length,
        });
      } else {
        pushUnsupportedRaw(entryId, input, pdfRes.reason);
      }
      continue;
    }

    // 4. MP4 / M4V / M4A (keyframe-aligned fMP4 clips)
    const lowerName = input.filename.toLowerCase();
    if (
      lowerName.endsWith('.mp4') ||
      lowerName.endsWith('.m4v') ||
      lowerName.endsWith('.m4a') ||
      input.mimeType.toLowerCase() === 'video/mp4' ||
      input.mimeType.toLowerCase() === 'audio/mp4' ||
      input.mimeType.toLowerCase() === 'audio/x-m4a'
    ) {
      const mp4Res = sliceMp4(input.bytes, input.filename);
      if (mp4Res.ok && mp4Res.format === 'fmp4') {
        shellInputs.push({ name: `${entryId}/init.bin`, data: mp4Res.initSegment });
        const hasSuffix = mp4Res.suffix.byteLength > 0;
        if (hasSuffix) {
          shellInputs.push({ name: `${entryId}/suffix.bin`, data: mp4Res.suffix });
        }
        const sliceRefs: Array<{
          sliceId: string;
          stripPrefixBytes: number;
          trackBaseDecodeTimes?: Array<{ trackId: number; baseDecodeTime: string }>;
        }> = [];
        mp4Res.slices.forEach((clip, i) => {
          const kindPrefix = mp4Res.isAudioOnly ? 'audio' : 'video';
          const id = `${entryId}-${kindPrefix}-${String(i + 1).padStart(3, '0')}`;
          const durText = formatClipLength(clip.durationSeconds);
          sliceRefs.push({
            sliceId: id,
            stripPrefixBytes: clip.stripPrefixBytes,
            ...(clip.fmp4TrackBaseDecodeTimes
              ? { trackBaseDecodeTimes: clip.fmp4TrackBaseDecodeTimes }
              : {}),
          });
          slices.push({
            id,
            label: `${input.filename} · Clip ${i + 1}${durText ? ` (${durText})` : ''}`,
            filename: `${id}.${mp4Res.extension}`,
            mimeType: mp4Res.mimeType,
            bytes: clip.bytes,
          });
        });
        entries.push({
          kind: 'fmp4',
          entryId,
          filename: input.filename,
          mimeType: mp4Res.mimeType,
          hasSuffix,
          slices: sliceRefs,
        });
        fileStatuses.push({
          filename: input.filename,
          mimeType: mp4Res.mimeType,
          sampled: true,
          kind: mp4Res.isAudioOnly ? 'audio' : 'video',
          sliceCount: mp4Res.slices.length,
        });
      } else {
        pushUnsupportedRaw(
          entryId,
          input,
          !mp4Res.ok ? mp4Res.reason : 'Could not slice MP4 media.',
        );
      }
      continue;
    }

    // 5. WebM video (cluster-aligned lossless clips)
    if (lowerName.endsWith('.webm') || input.mimeType.toLowerCase() === 'video/webm') {
      const webmRes = sliceWebm(input.bytes);
      if (webmRes.ok && webmRes.format === 'webm') {
        const hasPrefix = webmRes.prefix.byteLength > 0;
        const hasSuffix = webmRes.suffix.byteLength > 0;
        if (hasPrefix) shellInputs.push({ name: `${entryId}/prefix.bin`, data: webmRes.prefix });
        if (hasSuffix) shellInputs.push({ name: `${entryId}/suffix.bin`, data: webmRes.suffix });
        const sliceRefs: Array<{ sliceId: string; stripPrefixBytes: number }> = [];
        webmRes.slices.forEach((clip, i) => {
          const id = `${entryId}-video-${String(i + 1).padStart(3, '0')}`;
          const durText = formatClipLength(clip.durationSeconds);
          sliceRefs.push({ sliceId: id, stripPrefixBytes: clip.stripPrefixBytes });
          slices.push({
            id,
            label: `${input.filename} · Clip ${i + 1}${durText ? ` (${durText})` : ''}`,
            filename: `${id}.webm`,
            mimeType: 'video/webm',
            bytes: clip.bytes,
          });
        });
        entries.push({
          kind: 'webm',
          entryId,
          filename: input.filename,
          mimeType: 'video/webm',
          hasPrefix,
          hasSuffix,
          slices: sliceRefs,
        });
        fileStatuses.push({
          filename: input.filename,
          mimeType: 'video/webm',
          sampled: true,
          kind: 'video',
          sliceCount: webmRes.slices.length,
        });
      } else {
        pushUnsupportedRaw(
          entryId,
          input,
          !webmRes.ok ? webmRes.reason : 'Could not slice WebM video.',
        );
      }
      continue;
    }

    // 6. Audio (MP3, WAV, AAC ADTS, FLAC, OGG/Opus)
    const audioRes = trySliceAudioByFormat(input.bytes, input.filename, input.mimeType);
    if (audioRes !== null) {
      if (audioRes.ok) {
        const hasPrefix = audioRes.prefix.byteLength > 0;
        const hasSuffix = audioRes.suffix.byteLength > 0;
        if (hasPrefix) shellInputs.push({ name: `${entryId}/prefix.bin`, data: audioRes.prefix });
        if (hasSuffix) shellInputs.push({ name: `${entryId}/suffix.bin`, data: audioRes.suffix });
        const sliceRefs: Array<{
          sliceId: string;
          stripPrefixBytes: number;
          oggStartSeq?: number;
          oggLastHeaderType?: number;
        }> = [];
        audioRes.slices.forEach((clip, i) => {
          const id = `${entryId}-audio-${String(i + 1).padStart(3, '0')}`;
          const durText = formatClipLength(clip.durationSeconds);
          sliceRefs.push({
            sliceId: id,
            stripPrefixBytes: clip.stripPrefixBytes,
            ...(clip.oggStartSeq !== undefined ? { oggStartSeq: clip.oggStartSeq } : {}),
            ...(clip.oggLastHeaderType !== undefined
              ? { oggLastHeaderType: clip.oggLastHeaderType }
              : {}),
          });
          slices.push({
            id,
            label: `${input.filename} · Clip ${i + 1}${durText ? ` (${durText})` : ''}`,
            filename: `${id}.${audioRes.extension}`,
            mimeType: audioRes.mimeType,
            bytes: clip.bytes,
          });
        });
        entries.push({
          kind: 'framed-audio',
          entryId,
          filename: input.filename,
          mimeType: audioRes.mimeType,
          format: audioRes.format,
          hasPrefix,
          hasSuffix,
          slices: sliceRefs,
        });
        fileStatuses.push({
          filename: input.filename,
          mimeType: audioRes.mimeType,
          sampled: true,
          kind: 'audio',
          sliceCount: audioRes.slices.length,
        });
      } else {
        pushUnsupportedRaw(entryId, input, audioRes.reason);
      }
      continue;
    }

    // 7. Images -> horizontal strip bars (NEVER reveals whole image!)
    if (isSliceableImageFile(input.filename, input.mimeType)) {
      const imgRes = await sliceImageIntoBars(
        input.bytes,
        input.filename,
        guessImageMimeType(input.filename) ?? input.mimeType,
      );
      if (imgRes.ok) {
        const stripRefs: Array<{
          sliceId: string;
          y: number;
          stripHeight: number;
          bands: Array<{ y: number; height: number; srcY: number }>;
        }> = [];
        imgRes.strips.forEach((strip, i) => {
          const id = `${entryId}-imgstrip-${String(i + 1).padStart(2, '0')}`;
          const stripFilename = buildImageStripFilename({
            entryId,
            stripIndex: i,
            stripCount: imgRes.strips.length,
            totalBands: imgRes.totalBands,
            y: strip.y,
            stripHeight: strip.stripHeight,
            width: imgRes.width,
            height: imgRes.height,
            ext: imgRes.stripExtension,
          });
          stripRefs.push({
            sliceId: id,
            y: strip.y,
            stripHeight: strip.stripHeight,
            bands: strip.bands.map((b) => ({ y: b.y, height: b.height, srcY: b.srcY })),
          });
          slices.push({
            id,
            label: `${input.filename} · band ${i + 1}/${imgRes.strips.length}`,
            filename: stripFilename,
            mimeType: imgRes.stripMimeType,
            bytes: strip.bytes,
          });
        });
        entries.push({
          kind: 'image-strips',
          entryId,
          filename: input.filename,
          mimeType: imgRes.originalMimeType,
          width: imgRes.width,
          height: imgRes.height,
          originalMimeType: imgRes.originalMimeType,
          stripMimeType: imgRes.stripMimeType,
          ...(imgRes.ancillaryChunks?.length ? { ancillaryChunks: imgRes.ancillaryChunks } : {}),
          ...(imgRes.bmpBitsPerPixel ? { bmpBitsPerPixel: imgRes.bmpBitsPerPixel } : {}),
          strips: stripRefs,
        });
        fileStatuses.push({
          filename: input.filename,
          mimeType: imgRes.originalMimeType,
          sampled: true,
          kind: 'image-bars',
          sliceCount: imgRes.strips.length,
        });
      } else {
        pushUnsupportedRaw(entryId, input, imgRes.reason);
      }
      continue;
    }

    // 8. Text / Code / Data -> partial excerpts (min 2 slices, never whole file!)
    if (isTextFile(input.filename, input.mimeType)) {
      if (input.bytes.byteLength < MIN_SAMPLEABLE_TEXT_BYTES) {
        pushUnsupportedRaw(
          entryId,
          input,
          'Text file is too small to split without revealing the whole file.',
        );
        continue;
      }
      const decoder = new TextDecoder('utf-8');
      const text = decoder.decode(input.bytes);
      const textTarget = boundedSliceTarget(input.bytes.byteLength, TEXT_SLICE_TARGET_BYTES);
      const parts = splitTextIntoSlices(text, textTarget);
      if (parts.length < 2) {
        pushUnsupportedRaw(
          entryId,
          input,
          'Text file could not be split into multiple partial excerpts.',
        );
        continue;
      }
      const sliceIds: string[] = [];
      const extMatch = /\.([a-z0-9]+)$/i.exec(input.filename);
      const sliceExt =
        extMatch && TEXT_EXTENSIONS_RE.test(`.${extMatch[1]}`) ? extMatch[1].toLowerCase() : 'txt';
      parts.forEach((part, i) => {
        const id = `${entryId}-text-${String(i + 1).padStart(3, '0')}`;
        sliceIds.push(id);
        slices.push({
          id,
          label: `${input.filename} · Excerpt ${i + 1}`,
          filename: `${id}.${sliceExt}`,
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
      fileStatuses.push({
        filename: input.filename,
        mimeType: input.mimeType || 'text/plain',
        sampled: true,
        kind: 'text',
        sliceCount: parts.length,
      });
      continue;
    }

    // 9. Incompatible format -> stored encrypted whole, NEVER placed in random sampling slices!
    const classification = classifyFileForRandomSampling(
      input.filename,
      input.mimeType,
      input.bytes.byteLength,
    );
    pushUnsupportedRaw(
      entryId,
      input,
      classification.reason ??
        'File format is not compatible with partial random previews — delivered encrypted on purchase.',
    );
  }

  if (slices.length === 0) {
    throw new Error(
      'None of the selected files can be split into partial random samples. Pick a compatible format (audio, video, image, PDF, EPUB, CBZ, or text), or turn off random previews.',
    );
  }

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
    extraArtifacts,
    containerShell,
    sourceFiles: inputs.map((input) => ({
      filename: input.filename,
      mimeType: input.mimeType || 'application/octet-stream',
    })),
    fileStatuses,
  };
}

/** Quickly inspect an uploaded File's leading bytes (e.g. detect animated GIFs) for seller badges. */
export async function inspectFileSamplingCompatibility(
  file: File,
): Promise<FileSamplingClassification> {
  const base = classifyFileForRandomSampling(file.name, file.type || '', file.size);
  if (!base.compatible) return base;
  if (file.name.toLowerCase().endsWith('.gif') || file.type === 'image/gif') {
    try {
      const head = new Uint8Array(await file.slice(0, Math.min(file.size, 512 * 1024)).arrayBuffer());
      if (isAnimatedGif(head)) {
        return {
          compatible: false,
          kind: 'unsupported',
          badgeLabel: 'Not sampled',
          previewDescription: 'Animated GIFs cannot be split into static image bars',
          reason: 'Animated GIFs cannot be split into static image bars',
        };
      }
    } catch {
      // ignore read failure during badge hint
    }
  }
  return base;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatUint8(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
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
    if (entry.kind === 'raw') {
      const bytes = decryptedSlices.get(entry.artifactId);
      if (!bytes) {
        throw new Error(`Missing decrypted file "${entry.artifactId}" for "${entry.filename}".`);
      }
      files.push({ filename: entry.filename, bytes });
      continue;
    }

    if (entry.kind === 'file') {
      const parts: Uint8Array[] = [];
      for (const sliceId of entry.sliceIds) {
        const bytes = decryptedSlices.get(sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted slice "${sliceId}" for "${entry.filename}".`);
        }
        parts.push(bytes);
      }
      files.push({ filename: entry.filename, bytes: concatUint8(parts) });
      continue;
    }

    if (entry.kind === 'framed-audio') {
      const parts: Uint8Array[] = [];
      if (entry.hasPrefix) {
        const prefix = shellEntries.get(`${entry.entryId}/prefix.bin`);
        if (!prefix) throw new Error(`Missing audio header prefix for "${entry.filename}".`);
        parts.push(prefix);
      }
      for (const sliceRef of entry.slices) {
        const bytes = decryptedSlices.get(sliceRef.sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted audio slice "${sliceRef.sliceId}" for "${entry.filename}".`);
        }
        let body = bytes.subarray(sliceRef.stripPrefixBytes);
        if (
          entry.format === 'ogg' &&
          sliceRef.oggStartSeq !== undefined &&
          sliceRef.oggLastHeaderType !== undefined
        ) {
          body = restoreOggSlicePages(body, sliceRef.oggStartSeq, sliceRef.oggLastHeaderType);
        }
        parts.push(body);
      }
      if (entry.hasSuffix) {
        const suffix = shellEntries.get(`${entry.entryId}/suffix.bin`);
        if (!suffix) throw new Error(`Missing audio trailing metadata for "${entry.filename}".`);
        parts.push(suffix);
      }
      files.push({ filename: entry.filename, bytes: concatUint8(parts) });
      continue;
    }

    if (entry.kind === 'webm') {
      const parts: Uint8Array[] = [];
      if (entry.hasPrefix) {
        const prefix = shellEntries.get(`${entry.entryId}/prefix.bin`);
        if (!prefix) throw new Error(`Missing WebM header for "${entry.filename}".`);
        parts.push(prefix);
      }
      for (const sliceRef of entry.slices) {
        const bytes = decryptedSlices.get(sliceRef.sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted WebM slice "${sliceRef.sliceId}" for "${entry.filename}".`);
        }
        parts.push(bytes.subarray(sliceRef.stripPrefixBytes));
      }
      if (entry.hasSuffix) {
        const suffix = shellEntries.get(`${entry.entryId}/suffix.bin`);
        if (!suffix) throw new Error(`Missing WebM trailer for "${entry.filename}".`);
        parts.push(suffix);
      }
      files.push({ filename: entry.filename, bytes: concatUint8(parts) });
      continue;
    }

    if (entry.kind === 'fmp4') {
      const init = shellEntries.get(`${entry.entryId}/init.bin`);
      if (!init) throw new Error(`Missing MP4 init segment for "${entry.filename}".`);
      const parts: Uint8Array[] = [init];
      for (const sliceRef of entry.slices) {
        const bytes = decryptedSlices.get(sliceRef.sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted MP4 slice "${sliceRef.sliceId}" for "${entry.filename}".`);
        }
        let frag = bytes.subarray(sliceRef.stripPrefixBytes);
        if (sliceRef.trackBaseDecodeTimes && sliceRef.trackBaseDecodeTimes.length > 0) {
          frag = patchFmp4FragmentDecodeTimes(frag, sliceRef.trackBaseDecodeTimes);
        }
        parts.push(frag);
      }
      if (entry.hasSuffix) {
        const suffix = shellEntries.get(`${entry.entryId}/suffix.bin`);
        if (!suffix) throw new Error(`Missing MP4 trailer for "${entry.filename}".`);
        parts.push(suffix);
      }
      files.push({ filename: entry.filename, bytes: concatUint8(parts) });
      continue;
    }

    if (entry.kind === 'image-strips') {
      const strips: Array<{
        y: number;
        stripHeight: number;
        bands?: Array<{ y: number; height: number; srcY: number }>;
        bytes: Uint8Array;
      }> = [];
      for (const s of entry.strips) {
        const bytes = decryptedSlices.get(s.sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted image strip "${s.sliceId}" for "${entry.filename}".`);
        }
        strips.push({ y: s.y, stripHeight: s.stripHeight, bands: s.bands, bytes });
      }
      const rebuiltImage = await reassembleImageStrips({
        width: entry.width,
        height: entry.height,
        originalMimeType: entry.originalMimeType,
        stripMimeType: entry.stripMimeType,
        ancillaryChunks: entry.ancillaryChunks,
        bmpBitsPerPixel: entry.bmpBitsPerPixel,
        strips,
      });
      files.push({ filename: entry.filename, bytes: rebuiltImage });
      continue;
    }

    if (entry.kind === 'pdf') {
      const pdfSlices: Uint8Array[] = [];
      for (const sliceId of entry.sliceIds) {
        const bytes = decryptedSlices.get(sliceId);
        if (!bytes) {
          throw new Error(`Missing decrypted PDF slice "${sliceId}" for "${entry.filename}".`);
        }
        pdfSlices.push(bytes);
      }
      files.push({ filename: entry.filename, bytes: await reassemblePdfSlices(pdfSlices) });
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
