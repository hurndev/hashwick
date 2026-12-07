// Horizontal-band image slicer & lossless reassembler (PNG, BMP, JPEG, WebP, static GIF).
// Images are divided into 9 horizontal bands grouped into 3 interleaved slices (3 bands per slice)
// so a single random sample always reveals 3 of 9 bands while never revealing a complete image.

import type { SlicerFailure } from './audioSlicers';

export interface ImageBandRegion {
  bandIndex: number; // 0..totalBands-1
  y: number; // target Y in full image
  height: number; // band height in pixels
  srcY: number; // source Y offset inside this slice image
}

export interface ImageStripLayout {
  groupKey: string;
  stripIndex: number; // 0-based slice index
  stripCount: number; // total slice count (3 for interleaved 9-band, or N for legacy single-band)
  totalBands: number; // total horizontal bands across the full image (9 for new, stripCount for legacy)
  sliceHeight: number; // total pixel height of this slice image
  y: number; // first band Y (kept for legacy callers)
  stripHeight: number; // total pixel height of this slice image
  bands: ImageBandRegion[];
  width: number;
  height: number;
  ext: string;
}

export interface SlicedImageStrip {
  stripIndex: number;
  y: number;
  stripHeight: number;
  bands: ImageBandRegion[];
  bytes: Uint8Array;
}

export interface ImageStripSliceResult {
  ok: true;
  width: number;
  height: number;
  totalBands: number;
  originalMimeType: string;
  stripExtension: string;
  stripMimeType: string;
  /** Optional preserved PNG ancillary chunks (iCCP, sRGB, gAMA, cHRM, pHYs) for reassembly. */
  ancillaryChunks?: Array<{ type: string; dataBase64: string }>;
  /** For BMP reassembly: original bits per pixel (24 or 32). */
  bmpBitsPerPixel?: 24 | 32;
  strips: SlicedImageStrip[];
}

export type ImageSliceOutcome = ImageStripSliceResult | SlicerFailure;

const IMAGE_TOTAL_BANDS = 9;
const IMAGE_SLICE_COUNT = 3;

const IMAGE_BANDS_RE =
  /^([a-z0-9_-]+)-imgbands-(\d+)of(\d+)-b(\d+)-(\d+)x(\d+)\.([a-z0-9]+)$/i;

const IMAGE_STRIP_RE =
  /^([a-z0-9_-]+)-imgstrip-(\d+)of(\d+)-y(\d+)-h(\d+)-(\d+)x(\d+)\.([a-z0-9]+)$/i;

function computeStripBands(height: number, count: number): Array<{ y: number; stripHeight: number }> {
  const bands: Array<{ y: number; stripHeight: number }> = [];
  for (let i = 0; i < count; i++) {
    const y0 = Math.floor((i * height) / count);
    const y1 = i === count - 1 ? height : Math.floor(((i + 1) * height) / count);
    bands.push({ y: y0, stripHeight: y1 - y0 });
  }
  return bands;
}

function computeInterleavedSliceBands(
  height: number,
  totalBands: number,
  sliceCount: number,
  sliceIndex: number,
): { bands: ImageBandRegion[]; sliceHeight: number } {
  const allBands = computeStripBands(height, totalBands);
  const bands: ImageBandRegion[] = [];
  let srcY = 0;
  for (let bandIndex = sliceIndex; bandIndex < totalBands; bandIndex += sliceCount) {
    const b = allBands[bandIndex];
    bands.push({
      bandIndex,
      y: b.y,
      height: b.stripHeight,
      srcY,
    });
    srcY += b.stripHeight;
  }
  return { bands, sliceHeight: srcY };
}

export function buildImageStripFilename(params: {
  entryId: string;
  stripIndex: number;
  stripCount: number;
  totalBands?: number;
  y: number;
  stripHeight: number;
  width: number;
  height: number;
  ext: string;
}): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (params.totalBands && params.totalBands > params.stripCount) {
    return `${params.entryId}-imgbands-${params.stripIndex + 1}of${params.stripCount}-b${params.totalBands}-${params.width}x${params.height}.${params.ext}`;
  }
  return `${params.entryId}-imgstrip-${pad(params.stripIndex + 1)}of${pad(params.stripCount)}-y${params.y}-h${params.stripHeight}-${params.width}x${params.height}.${params.ext}`;
}

/** Parse signed horizontal-band geometry from a committed slice filename (supports both interleaved 9-band and legacy single-band). */
export function parseImageStripFilename(filename: string): ImageStripLayout | null {
  const trimmed = filename.trim();
  const multiMatch = IMAGE_BANDS_RE.exec(trimmed);
  if (multiMatch) {
    const sliceNum = Number(multiMatch[2]);
    const sliceCount = Number(multiMatch[3]);
    const totalBands = Number(multiMatch[4]);
    const width = Number(multiMatch[5]);
    const height = Number(multiMatch[6]);
    if (
      !Number.isFinite(sliceNum) ||
      !Number.isFinite(sliceCount) ||
      !Number.isFinite(totalBands) ||
      sliceNum < 1 ||
      sliceNum > sliceCount ||
      totalBands < sliceCount ||
      width <= 0 ||
      height <= 0
    ) {
      return null;
    }
    const sliceIndex = sliceNum - 1;
    const { bands, sliceHeight } = computeInterleavedSliceBands(
      height,
      totalBands,
      sliceCount,
      sliceIndex,
    );
    if (bands.length === 0 || sliceHeight <= 0) return null;
    return {
      groupKey: multiMatch[1],
      stripIndex: sliceIndex,
      stripCount: sliceCount,
      totalBands,
      sliceHeight,
      y: bands[0].y,
      stripHeight: sliceHeight,
      bands,
      width,
      height,
      ext: multiMatch[7].toLowerCase(),
    };
  }

  const match = IMAGE_STRIP_RE.exec(trimmed);
  if (!match) return null;
  const stripNum = Number(match[2]);
  const stripCount = Number(match[3]);
  const y = Number(match[4]);
  const stripHeight = Number(match[5]);
  const width = Number(match[6]);
  const height = Number(match[7]);
  if (
    !Number.isFinite(stripNum) ||
    !Number.isFinite(stripCount) ||
    stripNum < 1 ||
    stripNum > stripCount ||
    width <= 0 ||
    height <= 0 ||
    stripHeight <= 0 ||
    y < 0 ||
    y + stripHeight > height
  ) {
    return null;
  }
  const stripIndex = stripNum - 1;
  return {
    groupKey: match[1],
    stripIndex,
    stripCount,
    totalBands: stripCount,
    sliceHeight: stripHeight,
    y,
    stripHeight,
    bands: [{ bandIndex: stripIndex, y, height: stripHeight, srcY: 0 }],
    width,
    height,
    ext: match[8].toLowerCase(),
  };
}

/** Detect animated GIF (> 1 image descriptor block) without decoding pixels. */
export function isAnimatedGif(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 14) return false;
  const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return false;
  let pos = 10;
  const packed = bytes[pos];
  pos += 3; // packed, bgColor, aspect
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }
  let frames = 0;
  while (pos < bytes.byteLength) {
    const intro = bytes[pos++];
    if (intro === 0x3b) break; // Trailer
    if (intro === 0x2c) {
      // Image Descriptor
      frames += 1;
      if (frames > 1) return true;
      if (pos + 9 > bytes.byteLength) break;
      const imgPacked = bytes[pos + 8];
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      pos += 1; // LZW minimum code size
      while (pos < bytes.byteLength) {
        const subLen = bytes[pos++];
        if (subLen === 0) break;
        pos += subLen;
      }
    } else if (intro === 0x21) {
      // Extension block
      pos += 1; // label
      while (pos < bytes.byteLength) {
        const subLen = bytes[pos++];
        if (subLen === 0) break;
        pos += subLen;
      }
    } else {
      break;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Pure-JS PNG Codec (100% pixel-lossless RGBA, works in browser & Node tests)
// ---------------------------------------------------------------------------

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CRC_TABLE = new Uint32Array(256);
(() => {
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    PNG_CRC_TABLE[n] = c >>> 0;
  }
})();

function pngCrc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < 4; i++) c = PNG_CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < data.byteLength; i++) c = PNG_CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
  ]);
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, pngCrc32(typeBytes, data), false);
  return out;
}

async function zlibInflate(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  void writer.write(new Uint8Array(compressed));
  void writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  void writer.write(new Uint8Array(raw));
  void writer.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

interface DecodedRgba {
  width: number;
  height: number;
  rgba: Uint8Array;
  ancillaryChunks?: Array<{ type: string; dataBase64: string }>;
}

const PRESERVED_PNG_CHUNKS = new Set(['iCCP', 'sRGB', 'gAMA', 'cHRM', 'pHYs']);

export async function decodePngPureJs(bytes: Uint8Array): Promise<DecodedRgba | null> {
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  const ancillaryChunks: Array<{ type: string; dataBase64: string }> = [];

  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const len = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.byteLength) return null;

    if (type === 'IHDR') {
      if (len < 13) return null;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];
      if (compression !== 0 || filter !== 0 || interlace !== 0 || bitDepth !== 8) {
        return null; // Let browser canvas handle exotic/interlaced/16-bit PNGs
      }
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (PRESERVED_PNG_CHUNKS.has(type)) {
      ancillaryChunks.push({ type, dataBase64: bytesToBase64(bytes.subarray(dataStart, dataEnd)) });
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height || idatParts.length === 0) return null;
  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) return null;
  if (colorType === 3 && !palette) return null;

  const totalIdat = idatParts.reduce((s, p) => s + p.byteLength, 0);
  const idat = new Uint8Array(totalIdat);
  let pos = 0;
  for (const p of idatParts) {
    idat.set(p, pos);
    pos += p.byteLength;
  }

  const inflated = await zlibInflate(idat);
  const rowBytes = width * channels;
  const expectedLen = height * (rowBytes + 1);
  if (inflated.byteLength < expectedLen) return null;

  const raw = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (rowBytes + 1)];
    const srcStart = y * (rowBytes + 1) + 1;
    const dstStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const filt = inflated[srcStart + x];
      const a = x >= channels ? raw[dstStart + x - channels] : 0;
      const b = y > 0 ? raw[prevStart + x] : 0;
      const c = y > 0 && x >= channels ? raw[prevStart + x - channels] : 0;
      let val = filt;
      if (filterType === 1) val = (filt + a) & 0xff;
      else if (filterType === 2) val = (filt + b) & 0xff;
      else if (filterType === 3) val = (filt + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
      else if (filterType !== 0) return null;
      raw[dstStart + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(raw);
  } else if (colorType === 2) {
    const tR = trns && trns.byteLength >= 6 ? trns[1] : -1;
    const tG = trns && trns.byteLength >= 6 ? trns[3] : -1;
    const tB = trns && trns.byteLength >= 6 ? trns[5] : -1;
    for (let i = 0, j = 0; i < raw.byteLength; i += 3, j += 4) {
      const r = raw[i];
      const g = raw[i + 1];
      const b = raw[i + 2];
      rgba[j] = r;
      rgba[j + 1] = g;
      rgba[j + 2] = b;
      rgba[j + 3] = r === tR && g === tG && b === tB ? 0 : 255;
    }
  } else if (colorType === 0) {
    const tGray = trns && trns.byteLength >= 2 ? trns[1] : -1;
    for (let i = 0, j = 0; i < raw.byteLength; i += 1, j += 4) {
      const v = raw[i];
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = v === tGray ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < raw.byteLength; i += 2, j += 4) {
      const v = raw[i];
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = raw[i + 1];
    }
  } else if (colorType === 3 && palette) {
    for (let i = 0, j = 0; i < raw.byteLength; i += 1, j += 4) {
      const idx = raw[i];
      rgba[j] = palette[idx * 3] ?? 0;
      rgba[j + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[j + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[j + 3] = trns && idx < trns.byteLength ? trns[idx] : 255;
    }
  }

  return { width, height, rgba, ancillaryChunks };
}

export async function encodePngPureJs(
  width: number,
  height: number,
  rgba: Uint8Array,
  ancillaryChunks?: Array<{ type: string; dataBase64: string }>,
): Promise<Uint8Array> {
  // Use Sub filter (type 1) for compact, fast lossless compression
  const rowBytes = width * 4;
  const filtered = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (rowBytes + 1);
    const src = y * rowBytes;
    filtered[dst] = 1; // Sub filter
    for (let x = 0; x < rowBytes; x++) {
      const cur = rgba[src + x];
      const left = x >= 4 ? rgba[src + x - 4] : 0;
      filtered[dst + 1 + x] = (cur - left) & 0xff;
    }
  }

  const compressed = await zlibDeflate(filtered);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const chunks: Uint8Array[] = [PNG_SIG, makePngChunk('IHDR', ihdrData)];
  for (const extra of ancillaryChunks ?? []) {
    if (extra.type.length === 4) {
      chunks.push(makePngChunk(extra.type, base64ToBytes(extra.dataBase64)));
    }
  }
  chunks.push(makePngChunk('IDAT', compressed));
  chunks.push(makePngChunk('IEND', new Uint8Array(0)));

  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure-JS BMP Codec (24-bit & 32-bit uncompressed BI_RGB)
// ---------------------------------------------------------------------------

function decodeBmpPureJs(
  bytes: Uint8Array,
): { width: number; height: number; rgba: Uint8Array; bpp: 24 | 32 } | null {
  if (bytes.byteLength < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  const dibSize = view.getUint32(14, true);
  if (dibSize < 40) return null;
  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const planes = view.getUint16(26, true);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);
  if (width <= 0 || rawHeight === 0 || planes !== 1 || compression !== 0 || (bpp !== 24 && bpp !== 32)) {
    return null;
  }
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  if (pixelOffset + rowStride * height > bytes.byteLength) return null;

  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const srcBase = pixelOffset + srcRow * rowStride;
    const dstBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const sp = srcBase + x * bytesPerPixel;
      const dp = dstBase + x * 4;
      rgba[dp] = bytes[sp + 2]; // R
      rgba[dp + 1] = bytes[sp + 1]; // G
      rgba[dp + 2] = bytes[sp]; // B
      rgba[dp + 3] = bpp === 32 ? bytes[sp + 3] : 255;
    }
  }
  return { width, height, rgba, bpp };
}

export function encodeBmpPureJs(width: number, height: number, rgba: Uint8Array, bpp: 24 | 32): Uint8Array {
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  const pixelSize = rowStride * height;
  const fileSize = 54 + pixelSize;
  const out = new Uint8Array(fileSize);
  const view = new DataView(out.buffer);
  out[0] = 0x42; // B
  out[1] = 0x4d; // M
  view.setUint32(2, fileSize, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // standard bottom-up BMP
  view.setUint16(26, 1, true);
  view.setUint16(28, bpp, true);
  view.setUint32(34, pixelSize, true);

  for (let y = 0; y < height; y++) {
    const dstRow = height - 1 - y;
    const dstBase = 54 + dstRow * rowStride;
    const srcBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const sp = srcBase + x * 4;
      const dp = dstBase + x * bytesPerPixel;
      out[dp] = rgba[sp + 2];
      out[dp + 1] = rgba[sp + 1];
      out[dp + 2] = rgba[sp];
      if (bpp === 32) out[dp + 3] = rgba[sp + 3];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Browser Canvas Decode/Encode Helper (for JPEG, WebP, static GIF, exotic PNG)
// ---------------------------------------------------------------------------

async function canvasEncodeBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), mimeType, quality),
  );
  if (!blob) throw new Error(`Browser failed to encode ${mimeType} image.`);
  return new Uint8Array(await blob.arrayBuffer());
}

async function sliceImageViaCanvas(
  bytes: Uint8Array,
  originalMimeType: string,
): Promise<ImageSliceOutcome> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return { ok: false, reason: 'Image decoding requires a browser canvas.' };
  }
  const blob = new Blob([new Uint8Array(bytes)], { type: originalMimeType });
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return { ok: false, reason: 'Could not decode image for strip slicing.' };
  }

  try {
    const { width, height } = bitmap;
    if (width < 32 || height < 32) {
      return { ok: false, reason: 'Image is too small to split into horizontal bars.' };
    }
    const isJpeg = originalMimeType === 'image/jpeg';
    const isWebp = originalMimeType === 'image/webp';
    const stripMimeType = isJpeg ? 'image/jpeg' : isWebp ? 'image/webp' : 'image/png';
    const stripExtension = isJpeg ? 'jpg' : isWebp ? 'webp' : 'png';
    const quality = isJpeg || isWebp ? 0.95 : undefined;

    const strips: SlicedImageStrip[] = [];
    for (let sliceIndex = 0; sliceIndex < IMAGE_SLICE_COUNT; sliceIndex++) {
      const { bands, sliceHeight } = computeInterleavedSliceBands(
        height,
        IMAGE_TOTAL_BANDS,
        IMAGE_SLICE_COUNT,
        sliceIndex,
      );
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = sliceHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, reason: 'Canvas 2D context unavailable.' };
      for (const band of bands) {
        ctx.drawImage(bitmap, 0, band.y, width, band.height, 0, band.srcY, width, band.height);
      }
      const encoded = await canvasEncodeBlob(canvas, stripMimeType, quality);
      strips.push({
        stripIndex: sliceIndex,
        y: bands[0].y,
        stripHeight: sliceHeight,
        bands,
        bytes: encoded,
      });
    }

    return {
      ok: true,
      width,
      height,
      totalBands: IMAGE_TOTAL_BANDS,
      originalMimeType,
      stripExtension,
      stripMimeType,
      strips,
    };
  } finally {
    bitmap.close();
  }
}

export async function sliceImageIntoBars(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
): Promise<ImageSliceOutcome> {
  const lower = filename.toLowerCase();

  // Never flatten animated GIFs!
  if (lower.endsWith('.gif') || mimeType === 'image/gif') {
    if (isAnimatedGif(bytes)) {
      return {
        ok: false,
        reason: 'Animated GIFs cannot be split into static image bars.',
      };
    }
    return sliceImageViaCanvas(bytes, 'image/gif');
  }

  // Pure-JS lossless PNG path (100% exact RGBA pixels, works in Node & browser)
  if (lower.endsWith('.png') || mimeType === 'image/png') {
    const decoded = await decodePngPureJs(bytes);
    if (decoded) {
      if (decoded.width < 32 || decoded.height < 32) {
        return { ok: false, reason: 'Image is too small to split into horizontal bars.' };
      }
      const strips: SlicedImageStrip[] = [];
      for (let sliceIndex = 0; sliceIndex < IMAGE_SLICE_COUNT; sliceIndex++) {
        const { bands, sliceHeight } = computeInterleavedSliceBands(
          decoded.height,
          IMAGE_TOTAL_BANDS,
          IMAGE_SLICE_COUNT,
          sliceIndex,
        );
        const sliceRgba = new Uint8Array(decoded.width * sliceHeight * 4);
        for (const band of bands) {
          const rowStart = band.y * decoded.width * 4;
          const rowEnd = (band.y + band.height) * decoded.width * 4;
          sliceRgba.set(decoded.rgba.subarray(rowStart, rowEnd), band.srcY * decoded.width * 4);
        }
        const stripBytes = await encodePngPureJs(decoded.width, sliceHeight, sliceRgba);
        strips.push({
          stripIndex: sliceIndex,
          y: bands[0].y,
          stripHeight: sliceHeight,
          bands,
          bytes: stripBytes,
        });
      }
      return {
        ok: true,
        width: decoded.width,
        height: decoded.height,
        totalBands: IMAGE_TOTAL_BANDS,
        originalMimeType: 'image/png',
        stripExtension: 'png',
        stripMimeType: 'image/png',
        ancillaryChunks: decoded.ancillaryChunks,
        strips,
      };
    }
    return sliceImageViaCanvas(bytes, 'image/png');
  }

  // Pure-JS lossless BMP path
  if (lower.endsWith('.bmp') || mimeType === 'image/bmp') {
    const decoded = decodeBmpPureJs(bytes);
    if (decoded) {
      if (decoded.width < 32 || decoded.height < 32) {
        return { ok: false, reason: 'Image is too small to split into horizontal bars.' };
      }
      const strips: SlicedImageStrip[] = [];
      for (let sliceIndex = 0; sliceIndex < IMAGE_SLICE_COUNT; sliceIndex++) {
        const { bands, sliceHeight } = computeInterleavedSliceBands(
          decoded.height,
          IMAGE_TOTAL_BANDS,
          IMAGE_SLICE_COUNT,
          sliceIndex,
        );
        const sliceRgba = new Uint8Array(decoded.width * sliceHeight * 4);
        for (const band of bands) {
          const rowStart = band.y * decoded.width * 4;
          const rowEnd = (band.y + band.height) * decoded.width * 4;
          sliceRgba.set(decoded.rgba.subarray(rowStart, rowEnd), band.srcY * decoded.width * 4);
        }
        // Encode strip previews as compact lossless PNG so every browser renders them cleanly!
        const stripBytes = await encodePngPureJs(decoded.width, sliceHeight, sliceRgba);
        strips.push({
          stripIndex: sliceIndex,
          y: bands[0].y,
          stripHeight: sliceHeight,
          bands,
          bytes: stripBytes,
        });
      }
      return {
        ok: true,
        width: decoded.width,
        height: decoded.height,
        totalBands: IMAGE_TOTAL_BANDS,
        originalMimeType: 'image/bmp',
        stripExtension: 'png',
        stripMimeType: 'image/png',
        bmpBitsPerPixel: decoded.bpp,
        strips,
      };
    }
    return sliceImageViaCanvas(bytes, 'image/bmp');
  }

  // JPEG / WebP
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || mimeType === 'image/jpeg') {
    return sliceImageViaCanvas(bytes, 'image/jpeg');
  }
  if (lower.endsWith('.webp') || mimeType === 'image/webp') {
    return sliceImageViaCanvas(bytes, 'image/webp');
  }

  return { ok: false, reason: 'Image format is not supported for horizontal bar slicing.' };
}

/** Reassemble all decrypted horizontal image strips back into the full image. */
export async function reassembleImageStrips(params: {
  width: number;
  height: number;
  originalMimeType: string;
  stripMimeType: string;
  ancillaryChunks?: Array<{ type: string; dataBase64: string }>;
  bmpBitsPerPixel?: 24 | 32;
  strips: Array<{
    y: number;
    stripHeight: number;
    bands?: Array<{ y: number; height: number; srcY: number }>;
    bytes: Uint8Array;
  }>;
}): Promise<Uint8Array> {
  // Fast pure-JS pixel-lossless path when strips are PNG and output is PNG or BMP!
  if (
    params.stripMimeType === 'image/png' &&
    (params.originalMimeType === 'image/png' || params.originalMimeType === 'image/bmp')
  ) {
    const fullRgba = new Uint8Array(params.width * params.height * 4);
    let allPureJs = true;
    for (const strip of params.strips) {
      const decoded = await decodePngPureJs(strip.bytes);
      if (!decoded || decoded.width !== params.width || decoded.height !== strip.stripHeight) {
        allPureJs = false;
        break;
      }
      const regions =
        strip.bands && strip.bands.length > 0
          ? strip.bands
          : [{ y: strip.y, height: strip.stripHeight, srcY: 0 }];
      for (const band of regions) {
        const srcStart = band.srcY * params.width * 4;
        const srcEnd = (band.srcY + band.height) * params.width * 4;
        fullRgba.set(decoded.rgba.subarray(srcStart, srcEnd), band.y * params.width * 4);
      }
    }
    if (allPureJs) {
      if (params.originalMimeType === 'image/bmp') {
        return encodeBmpPureJs(params.width, params.height, fullRgba, params.bmpBitsPerPixel ?? 24);
      }
      return encodePngPureJs(params.width, params.height, fullRgba, params.ancillaryChunks);
    }
  }

  // Browser canvas reassembly for JPEG / WebP / static GIF / fallback
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    throw new Error('Image reassembly requires a browser canvas for this format.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = params.width;
  canvas.height = params.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable for image reassembly.');

  for (const strip of params.strips) {
    const bitmap = await createImageBitmap(
      new Blob([new Uint8Array(strip.bytes)], { type: params.stripMimeType }),
    );
    try {
      const regions =
        strip.bands && strip.bands.length > 0
          ? strip.bands
          : [{ y: strip.y, height: strip.stripHeight, srcY: 0 }];
      for (const band of regions) {
        ctx.drawImage(
          bitmap,
          0,
          band.srcY,
          params.width,
          band.height,
          0,
          band.y,
          params.width,
          band.height,
        );
      }
    } finally {
      bitmap.close();
    }
  }

  const outMime =
    params.originalMimeType === 'image/jpeg'
      ? 'image/jpeg'
      : params.originalMimeType === 'image/webp'
        ? 'image/webp'
        : 'image/png';
  const quality = outMime === 'image/jpeg' || outMime === 'image/webp' ? 0.95 : undefined;
  return canvasEncodeBlob(canvas, outMime, quality);
}
