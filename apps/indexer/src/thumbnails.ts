// Server-derived cover thumbnails (Phase 4, design A).
//
// Catalog surfaces load small derivatives instead of full-resolution covers;
// the listing detail page keeps the seller-committed original blob. A
// derivative is display-only (the storefront derives it, the seller never
// committed its bytes), so it must never be treated as the listing image of
// record — clients verify the full cover by SHA-256 where it matters.
//
// Hardening: only raster formats identified by magic bytes are decoded
// (never SVG), input pixels are capped well below sharp's default to blunt
// decompression bombs, animated inputs collapse to the first frame, and
// output is a single conservative WebP at quality 75.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

export const THUMB_WIDTHS = [480, 800, 1200] as const;
export type ThumbWidth = (typeof THUMB_WIDTHS)[number];

const MAX_INPUT_PIXELS = 25_000_000;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;

export function isThumbWidth(value: string | null): value is `${ThumbWidth}` {
  return value !== null && THUMB_WIDTHS.some((w) => String(w) === value);
}

/** Magic-byte sniff for raster formats sharp can decode safely (no SVG). */
export function isRasterImage(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return true;
  }
  // GIF
  if (buf.toString('ascii', 0, 4) === 'GIF8') return true;
  // WebP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return true;
  }
  // AVIF/HEIF (ISO-BMFF brand at offset 4)
  const brand = buf.toString('ascii', 4, 12);
  if (brand.startsWith('ftyp') && ['avis', 'avif'].includes(brand.slice(4, 8))) return true;
  return false;
}

export interface BackfillDeps {
  /** SHA-256s of covers referenced by public (approved, active) listings. */
  listCoverShas: () => string[];
  getBlob: (sha256: string) => Buffer | null;
  statBlob: (sha256: string) => { sizeBytes: number } | null;
  thumbsDir: string;
}

export interface BackfillResult {
  /** Derivatives newly generated this run. */
  derived: number;
  /** Derivatives already on disk (skipped). */
  present: number;
  /** Covers with no usable raster source (missing/oversized/non-image). */
  skipped: string[];
}

/**
 * One-shot upgrade backfill: derive every missing thumbnail width for every
 * existing public cover, so upgrading a storefront converts its current
 * catalog immediately instead of waiting for lazy first-request derivation.
 * Idempotent — existing files are counted and left untouched.
 */
export async function backfillCoverThumbs(deps: BackfillDeps): Promise<BackfillResult> {
  const result: BackfillResult = { derived: 0, present: 0, skipped: [] };
  const shas = [...new Set(deps.listCoverShas())].filter((s) => /^[0-9a-f]{64}$/.test(s));
  for (const sha256 of shas) {
    const meta = deps.statBlob(sha256);
    let source: Buffer | null = null;
    let usable = meta !== null && meta.sizeBytes <= MAX_INPUT_BYTES;
    for (const width of THUMB_WIDTHS) {
      const thumbPath = join(deps.thumbsDir, `${sha256}-${width}.webp`);
      if (existsSync(thumbPath)) {
        result.present += 1;
        continue;
      }
      if (!usable) break;
      source ??= deps.getBlob(sha256);
      if (!source) {
        usable = false;
        break;
      }
      const derived = await deriveThumbnail(source, width);
      if (!derived) {
        usable = false;
        break;
      }
      mkdirSync(deps.thumbsDir, { recursive: true });
      writeFileSync(thumbPath, derived);
      result.derived += 1;
    }
    if (!usable) result.skipped.push(sha256);
  }
  return result;
}

export async function deriveThumbnail(
  source: Buffer,
  width: ThumbWidth,
): Promise<Buffer | null> {
  if (source.length > MAX_INPUT_BYTES || !isRasterImage(source)) return null;
  try {
    return await sharp(source, {
      limitInputPixels: MAX_INPUT_PIXELS,
      animated: false,
      failOn: 'error',
    })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();
  } catch {
    return null;
  }
}
