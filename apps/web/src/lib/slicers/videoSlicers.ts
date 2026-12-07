// Pure-JS lossless video & MP4/M4A slicers (WebM Cluster slicing + MP4/M4V/M4A keyframe-aligned fMP4).
// Zero re-encoding: every emitted slice is a standalone playable clip AND reassembles losslessly on purchase.

import type { SlicerFailure } from './audioSlicers';

export interface MediaContainerSlice {
  bytes: Uint8Array;
  durationSeconds: number;
  /** Leading init bytes prepended to make this slice standalone; stripped during reassembly. */
  stripPrefixBytes: number;
  /** For fMP4 reassembly: original per-track baseMediaDecodeTime (in track timescale) to restore in tfdt. */
  fmp4TrackBaseDecodeTimes?: Array<{ trackId: number; baseDecodeTime: string }>;
}

export interface WebmSliceResult {
  ok: true;
  format: 'webm';
  extension: 'webm';
  mimeType: string;
  /** Original bytes before the first Cluster (for bit-for-bit reassembly). */
  prefix: Uint8Array;
  /** Original bytes after the last Cluster (e.g. Cues/Tags). */
  suffix: Uint8Array;
  slices: MediaContainerSlice[];
  totalDurationSeconds: number;
}

export interface Fmp4SliceResult {
  ok: true;
  format: 'fmp4';
  extension: 'mp4' | 'm4v' | 'm4a';
  mimeType: string;
  /** Shared ftyp + moov init segment for reassembly. */
  initSegment: Uint8Array;
  /** Optional trailing bytes (non-empty for already-fragmented MP4 bit-for-bit reassembly). */
  suffix: Uint8Array;
  isAudioOnly: boolean;
  slices: MediaContainerSlice[];
  totalDurationSeconds: number;
}

export type VideoSliceOutcome = WebmSliceResult | Fmp4SliceResult | SlicerFailure;

const TARGET_VIDEO_CLIP_SECONDS = 10;
const TARGET_M4A_CLIP_SECONDS = 18;
const MIN_CLIPS_PER_FILE = 3;
const MAX_VIDEO_CLIPS = 512;

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function u32be(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function u64be(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, false);
  return b;
}

function str4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function asciiBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// WebM (EBML / Matroska Cluster Slicing — 100% bit-for-bit lossless)
// ---------------------------------------------------------------------------

function readEbmlId(bytes: Uint8Array, offset: number): { id: number; len: number } | null {
  if (offset >= bytes.byteLength) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>= 1;
    len += 1;
    if (len > 4) return null;
  }
  if (offset + len > bytes.byteLength) return null;
  let id = 0;
  for (let i = 0; i < len; i++) {
    id = id * 256 + bytes[offset + i];
  }
  return { id, len };
}

function readEbmlSize(
  bytes: Uint8Array,
  offset: number,
): { size: number; len: number; unknown: boolean } | null {
  if (offset >= bytes.byteLength) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>= 1;
    len += 1;
    if (len > 8) return null;
  }
  if (offset + len > bytes.byteLength) return null;
  const firstVal = first & (mask - 1);
  let val = BigInt(firstVal);
  let allOnes = firstVal === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    val = (val << 8n) | BigInt(b);
  }
  if (allOnes) return { size: -1, len, unknown: true };
  const num = Number(val);
  if (!Number.isSafeInteger(num)) return null;
  return { size: num, len, unknown: false };
}

function readEbmlUint(bytes: Uint8Array, start: number, len: number): number {
  let val = 0;
  for (let i = 0; i < len; i++) val = val * 256 + bytes[start + i];
  return val;
}

function parseWebmClusterTimecode(bytes: Uint8Array, payloadStart: number, payloadEnd: number): number | null {
  let pos = payloadStart;
  const limit = Math.min(payloadEnd, payloadStart + 256);
  while (pos < limit) {
    const idRes = readEbmlId(bytes, pos);
    if (!idRes) break;
    const sizeRes = readEbmlSize(bytes, pos + idRes.len);
    if (!sizeRes || sizeRes.unknown) break;
    const dataStart = pos + idRes.len + sizeRes.len;
    const dataEnd = dataStart + sizeRes.size;
    if (dataEnd > payloadEnd) break;
    if (idRes.id === 0xe7) {
      return readEbmlUint(bytes, dataStart, sizeRes.size);
    }
    pos = dataEnd;
  }
  return null;
}

/** Build a clean WebM Info element copy with Duration set to `durationTicks` (in TimecodeScale units). */
function buildWebmInfoWithDuration(infoElement: Uint8Array, durationTicks: number): Uint8Array {
  const idRes = readEbmlId(infoElement, 0);
  if (!idRes) return new Uint8Array(infoElement);
  const sizeRes = readEbmlSize(infoElement, idRes.len);
  if (!sizeRes || sizeRes.unknown) return new Uint8Array(infoElement);

  const keptChildren: Uint8Array[] = [];
  let pos = idRes.len + sizeRes.len;
  const end = pos + sizeRes.size;
  while (pos < end) {
    const cid = readEbmlId(infoElement, pos);
    if (!cid) break;
    const csize = readEbmlSize(infoElement, pos + cid.len);
    if (!csize || csize.unknown) break;
    const next = pos + cid.len + csize.len + csize.size;
    if (next > end) break;
    if (cid.id !== 0x4489) {
      keptChildren.push(infoElement.subarray(pos, next));
    }
    pos = next;
  }

  // Append an 8-byte IEEE-754 float64 Duration element (ID 0x4489, VINT size 0x88)
  const durEl = new Uint8Array(11);
  durEl[0] = 0x44;
  durEl[1] = 0x89;
  durEl[2] = 0x88;
  new DataView(durEl.buffer).setFloat64(3, Math.max(1, durationTicks), false);
  keptChildren.push(durEl);

  const body = concatBytes(keptChildren);
  // Encode Info element (ID 0x1549A966 + 4-byte VINT size)
  const header = new Uint8Array(8);
  header.set([0x15, 0x49, 0xa9, 0x66], 0);
  const sizeVal = body.byteLength;
  header[4] = 0x10 | ((sizeVal >>> 24) & 0x0f);
  header[5] = (sizeVal >>> 16) & 0xff;
  header[6] = (sizeVal >>> 8) & 0xff;
  header[7] = sizeVal & 0xff;
  return concatBytes([header, body]);
}

function makeWebmSegmentHeader(payloadSize: number): Uint8Array {
  const out = new Uint8Array(12);
  out.set([0x18, 0x53, 0x80, 0x67], 0); // Segment ID
  const sz = BigInt(payloadSize);
  out[4] = 0x01; // 8-byte VINT marker
  out[5] = Number((sz >> 48n) & 0xffn);
  out[6] = Number((sz >> 40n) & 0xffn);
  out[7] = Number((sz >> 32n) & 0xffn);
  out[8] = Number((sz >> 24n) & 0xffn);
  out[9] = Number((sz >> 16n) & 0xffn);
  out[10] = Number((sz >> 8n) & 0xffn);
  out[11] = Number(sz & 0xffn);
  return out;
}

export function sliceWebm(bytes: Uint8Array): VideoSliceOutcome {
  // 1. Parse EBML header
  const ebmlId = readEbmlId(bytes, 0);
  if (!ebmlId || ebmlId.id !== 0x1a45dfa3) {
    return { ok: false, reason: 'Not a valid WebM/EBML file.' };
  }
  const ebmlSize = readEbmlSize(bytes, ebmlId.len);
  if (!ebmlSize || ebmlSize.unknown) {
    return { ok: false, reason: 'Invalid WebM EBML header.' };
  }
  const ebmlEnd = ebmlId.len + ebmlSize.len + ebmlSize.size;
  if (ebmlEnd >= bytes.byteLength) {
    return { ok: false, reason: 'Truncated WebM file.' };
  }

  // 2. Parse Segment element
  const segId = readEbmlId(bytes, ebmlEnd);
  if (!segId || segId.id !== 0x18538067) {
    return { ok: false, reason: 'WebM file is missing Segment element.' };
  }
  const segSize = readEbmlSize(bytes, ebmlEnd + segId.len);
  if (!segSize) return { ok: false, reason: 'Invalid WebM Segment size.' };
  const segPayloadStart = ebmlEnd + segId.len + segSize.len;
  const segEnd = segSize.unknown
    ? bytes.byteLength
    : Math.min(bytes.byteLength, segPayloadStart + segSize.size);

  let infoElement: Uint8Array | null = null;
  let tracksElement: Uint8Array | null = null;
  let timecodeScaleNs = 1_000_000;
  const clusters: Array<{ start: number; end: number; timecodeSec: number }> = [];

  let pos = segPayloadStart;
  while (pos < segEnd) {
    const cid = readEbmlId(bytes, pos);
    if (!cid) break;
    const csize = readEbmlSize(bytes, pos + cid.len);
    if (!csize) break;
    const dataStart = pos + cid.len + csize.len;
    const dataEnd = csize.unknown ? segEnd : dataStart + csize.size;
    if (dataEnd > segEnd) break;

    if (cid.id === 0x1549a966) {
      infoElement = bytes.slice(pos, dataEnd);
      // Extract TimecodeScale (0x2AD7B1) if present
      let ip = dataStart;
      while (ip < dataEnd) {
        const iid = readEbmlId(bytes, ip);
        if (!iid) break;
        const isize = readEbmlSize(bytes, ip + iid.len);
        if (!isize || isize.unknown) break;
        const ids = ip + iid.len + isize.len;
        const ide = ids + isize.size;
        if (ide > dataEnd) break;
        if (iid.id === 0x2ad7b1 && isize.size >= 1 && isize.size <= 8) {
          timecodeScaleNs = readEbmlUint(bytes, ids, isize.size) || 1_000_000;
        }
        ip = ide;
      }
    } else if (cid.id === 0x1654ae6b) {
      tracksElement = bytes.slice(pos, dataEnd);
    } else if (cid.id === 0x1f43b675) {
      const tc = parseWebmClusterTimecode(bytes, dataStart, dataEnd) ?? 0;
      clusters.push({
        start: pos,
        end: dataEnd,
        timecodeSec: (tc * timecodeScaleNs) / 1_000_000_000,
      });
    }
    pos = dataEnd;
  }

  if (!infoElement || !tracksElement || clusters.length < MIN_CLIPS_PER_FILE) {
    return {
      ok: false,
      reason: 'WebM has too few keyframe clusters to slice into multiple partial clips.',
    };
  }

  // Ensure clusters are contiguous (no interleaved non-Cluster elements between first and last cluster)
  for (let i = 1; i < clusters.length; i++) {
    if (clusters[i].start !== clusters[i - 1].end) {
      return {
        ok: false,
        reason: 'WebM has non-contiguous clusters and cannot be losslessly sliced.',
      };
    }
  }

  const firstTc = clusters[0].timecodeSec;
  const lastTc = clusters[clusters.length - 1].timecodeSec;
  const avgClusterDur =
    clusters.length > 1 ? Math.max(0.5, (lastTc - firstTc) / (clusters.length - 1)) : 2;
  const totalDuration = Math.max(lastTc - firstTc + avgClusterDur, clusters.length * 0.5);
  const targetSec = Math.max(
    Math.min(TARGET_VIDEO_CLIP_SECONDS, totalDuration / MIN_CLIPS_PER_FILE),
    totalDuration / MAX_VIDEO_CLIPS,
    0.5,
  );

  const ebmlHeaderBytes = bytes.subarray(0, ebmlEnd);
  const slices: MediaContainerSlice[] = [];
  let groupStartIdx = 0;
  for (let i = 0; i < clusters.length; i++) {
    const startSec = clusters[groupStartIdx].timecodeSec;
    const nextSec =
      i + 1 < clusters.length ? clusters[i + 1].timecodeSec : lastTc + avgClusterDur;
    const dur = Math.max(0.1, nextSec - startSec);
    const remainingSec = lastTc + avgClusterDur - nextSec;
    const remainingClusters = clusters.length - (i + 1);
    const shouldCut =
      remainingClusters > 0 &&
      dur >= targetSec &&
      remainingSec >= targetSec * 0.45 &&
      slices.length < MAX_VIDEO_CLIPS - 1;
    if (shouldCut || i === clusters.length - 1) {
      const byteStart = clusters[groupStartIdx].start;
      const byteEnd = clusters[i].end;
      const clusterChunk = bytes.subarray(byteStart, byteEnd);
      const clipEndTicks = (nextSec * 1_000_000_000) / timecodeScaleNs;
      const clipInfo = buildWebmInfoWithDuration(infoElement, clipEndTicks);
      const segHeader = makeWebmSegmentHeader(
        clipInfo.byteLength + tracksElement.byteLength + clusterChunk.byteLength,
      );
      const initPrefix = concatBytes([ebmlHeaderBytes, segHeader, clipInfo, tracksElement]);
      slices.push({
        bytes: concatBytes([initPrefix, clusterChunk]),
        durationSeconds: dur,
        stripPrefixBytes: initPrefix.byteLength,
      });
      groupStartIdx = i + 1;
    }
  }

  if (slices.length < 2) {
    return {
      ok: false,
      reason: 'WebM is too short to slice into multiple partial clips.',
    };
  }

  return {
    ok: true,
    format: 'webm',
    extension: 'webm',
    mimeType: 'video/webm',
    prefix: new Uint8Array(bytes.subarray(0, clusters[0].start)),
    suffix: new Uint8Array(bytes.subarray(clusters[clusters.length - 1].end)),
    slices,
    totalDurationSeconds: totalDuration,
  };
}

// ---------------------------------------------------------------------------
// MP4 / M4V / M4A (Fragmented fMP4 pass-through + Pure-JS Lossless fMP4 Remux)
// ---------------------------------------------------------------------------

interface IsoBox {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

function parseIsoBoxes(bytes: Uint8Array, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = str4(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const bigSize = Number(view.getBigUint64(pos + 8, false));
      if (!Number.isSafeInteger(bigSize) || bigSize < 16) break;
      size = bigSize;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, headerSize, end: pos + size });
    pos += size;
  }
  return boxes;
}

function findBox(boxes: IsoBox[], type: string): IsoBox | undefined {
  return boxes.find((b) => b.type === type);
}

function makeBox(type: string, payloads: Uint8Array[]): Uint8Array {
  const bodySize = payloads.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(8 + bodySize);
  new DataView(out.buffer).setUint32(0, 8 + bodySize, false);
  out.set(asciiBytes(type), 4);
  let offset = 8;
  for (const p of payloads) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function makeFullBox(type: string, version: number, flags: number, payloads: Uint8Array[]): Uint8Array {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >> 16) & 0xff;
  vf[2] = (flags >> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeBox(type, [vf, ...payloads]);
}

interface TrackSample {
  dts: bigint;
  duration: number;
  ctsOffset: number;
  size: number;
  fileOffset: number;
  isSync: boolean;
}

interface ParsedMp4Track {
  trackId: number;
  handlerType: 'vide' | 'soun';
  timescale: number;
  tkhdBytes: Uint8Array;
  mdhdBytes: Uint8Array;
  hdlrBytes: Uint8Array;
  stsdBytes: Uint8Array;
  hasCts: boolean;
  samples: TrackSample[];
  totalDurationSec: number;
}

function zeroTkhdDuration(tkhd: Uint8Array): Uint8Array {
  const copy = new Uint8Array(tkhd);
  const version = copy[8];
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  if (version === 1 && copy.byteLength >= 44) {
    view.setBigUint64(36, 0n, false);
  } else if (version === 0 && copy.byteLength >= 32) {
    view.setUint32(28, 0, false);
  }
  return copy;
}

function zeroMdhdDuration(mdhd: Uint8Array): Uint8Array {
  const copy = new Uint8Array(mdhd);
  const version = copy[8];
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  if (version === 1 && copy.byteLength >= 40) {
    view.setBigUint64(32, 0n, false);
  } else if (version === 0 && copy.byteLength >= 28) {
    view.setUint32(24, 0, false);
  }
  return copy;
}

function parseMp4Track(bytes: Uint8Array, trak: IsoBox): ParsedMp4Track | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const children = parseIsoBoxes(bytes, trak.start + trak.headerSize, trak.end);
  const tkhd = findBox(children, 'tkhd');
  const mdia = findBox(children, 'mdia');
  if (!tkhd || !mdia) return null;

  const tkhdVer = bytes[tkhd.start + tkhd.headerSize];
  const trackId =
    tkhdVer === 1
      ? view.getUint32(tkhd.start + tkhd.headerSize + 20, false)
      : view.getUint32(tkhd.start + tkhd.headerSize + 12, false);

  const mdiaChildren = parseIsoBoxes(bytes, mdia.start + mdia.headerSize, mdia.end);
  const mdhd = findBox(mdiaChildren, 'mdhd');
  const hdlr = findBox(mdiaChildren, 'hdlr');
  const minf = findBox(mdiaChildren, 'minf');
  if (!mdhd || !hdlr || !minf) return null;

  const hdlrPayload = hdlr.start + hdlr.headerSize;
  if (hdlrPayload + 12 > hdlr.end) return null;
  const handlerType = str4(bytes, hdlrPayload + 8);
  if (handlerType !== 'vide' && handlerType !== 'soun') return null;

  const mdhdVer = bytes[mdhd.start + mdhd.headerSize];
  const timescale =
    mdhdVer === 1
      ? view.getUint32(mdhd.start + mdhd.headerSize + 20, false)
      : view.getUint32(mdhd.start + mdhd.headerSize + 12, false);
  if (!timescale) return null;

  const minfChildren = parseIsoBoxes(bytes, minf.start + minf.headerSize, minf.end);
  const stbl = findBox(minfChildren, 'stbl');
  if (!stbl) return null;
  const stblChildren = parseIsoBoxes(bytes, stbl.start + stbl.headerSize, stbl.end);

  const stsd = findBox(stblChildren, 'stsd');
  const stts = findBox(stblChildren, 'stts');
  const stsc = findBox(stblChildren, 'stsc');
  const stsz = findBox(stblChildren, 'stsz');
  const stco = findBox(stblChildren, 'stco');
  const co64 = findBox(stblChildren, 'co64');
  const stss = findBox(stblChildren, 'stss');
  const ctts = findBox(stblChildren, 'ctts');
  if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) return null;

  // Reject DRM-encrypted tracks
  const stsdEntryStart = stsd.start + stsd.headerSize + 8;
  if (stsdEntryStart + 8 <= stsd.end) {
    const codecFourcc = str4(bytes, stsdEntryStart + 4);
    if (codecFourcc === 'encv' || codecFourcc === 'enca') return null;
  }

  // stsz -> sample sizes
  const stszStart = stsz.start + stsz.headerSize;
  const fixedSize = view.getUint32(stszStart + 4, false);
  const sampleCount = view.getUint32(stszStart + 8, false);
  if (sampleCount === 0 || sampleCount > 5_000_000) return null;
  const sizes = new Uint32Array(sampleCount);
  if (fixedSize > 0) {
    sizes.fill(fixedSize);
  } else {
    if (stszStart + 12 + sampleCount * 4 > stsz.end) return null;
    for (let i = 0; i < sampleCount; i++) {
      sizes[i] = view.getUint32(stszStart + 12 + i * 4, false);
    }
  }

  // stco / co64 -> chunk offsets
  const chunkOffsets: number[] = [];
  if (stco) {
    const p = stco.start + stco.headerSize;
    const count = view.getUint32(p + 4, false);
    for (let i = 0; i < count; i++) {
      chunkOffsets.push(view.getUint32(p + 8 + i * 4, false));
    }
  } else if (co64) {
    const p = co64.start + co64.headerSize;
    const count = view.getUint32(p + 4, false);
    for (let i = 0; i < count; i++) {
      const off = Number(view.getBigUint64(p + 8 + i * 8, false));
      if (!Number.isSafeInteger(off)) return null;
      chunkOffsets.push(off);
    }
  }
  if (chunkOffsets.length === 0) return null;

  // stsc -> map sample index to file offset
  const stscStart = stsc.start + stsc.headerSize;
  const stscCount = view.getUint32(stscStart + 4, false);
  const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < stscCount; i++) {
    stscEntries.push({
      firstChunk: view.getUint32(stscStart + 8 + i * 12, false),
      samplesPerChunk: view.getUint32(stscStart + 12 + i * 12, false),
    });
  }
  if (stscEntries.length === 0) return null;

  const fileOffsets = new Float64Array(sampleCount);
  let sampleIdx = 0;
  for (let e = 0; e < stscEntries.length && sampleIdx < sampleCount; e++) {
    const startChunk = stscEntries[e].firstChunk;
    const endChunk =
      e + 1 < stscEntries.length ? stscEntries[e + 1].firstChunk - 1 : chunkOffsets.length;
    const perChunk = stscEntries[e].samplesPerChunk;
    for (let c = startChunk; c <= endChunk && sampleIdx < sampleCount; c++) {
      let chunkPos = chunkOffsets[c - 1];
      if (chunkPos === undefined) return null;
      for (let k = 0; k < perChunk && sampleIdx < sampleCount; k++) {
        fileOffsets[sampleIdx] = chunkPos;
        chunkPos += sizes[sampleIdx];
        sampleIdx += 1;
      }
    }
  }
  if (sampleIdx !== sampleCount) return null;

  // stts -> sample durations
  const sttsStart = stts.start + stts.headerSize;
  const sttsCount = view.getUint32(sttsStart + 4, false);
  const durations = new Uint32Array(sampleCount);
  let dIdx = 0;
  for (let i = 0; i < sttsCount && dIdx < sampleCount; i++) {
    const cnt = view.getUint32(sttsStart + 8 + i * 8, false);
    const delta = view.getUint32(sttsStart + 12 + i * 8, false);
    for (let k = 0; k < cnt && dIdx < sampleCount; k++) {
      durations[dIdx++] = delta;
    }
  }

  // ctts -> optional composition time offsets
  const ctsOffsets = new Int32Array(sampleCount);
  let hasCts = false;
  if (ctts) {
    const cttsStart = ctts.start + ctts.headerSize;
    const cttsVer = bytes[cttsStart];
    const cttsCount = view.getUint32(cttsStart + 4, false);
    let cIdx = 0;
    for (let i = 0; i < cttsCount && cIdx < sampleCount; i++) {
      const cnt = view.getUint32(cttsStart + 8 + i * 8, false);
      const off =
        cttsVer === 1
          ? view.getInt32(cttsStart + 12 + i * 8, false)
          : view.getUint32(cttsStart + 12 + i * 8, false);
      if (off !== 0) hasCts = true;
      for (let k = 0; k < cnt && cIdx < sampleCount; k++) {
        ctsOffsets[cIdx++] = off;
      }
    }
  }

  // stss -> sync samples (1-based)
  const syncSet = new Set<number>();
  if (stss) {
    const p = stss.start + stss.headerSize;
    const cnt = view.getUint32(p + 4, false);
    for (let i = 0; i < cnt; i++) {
      syncSet.add(view.getUint32(p + 8 + i * 4, false) - 1);
    }
  }

  const samples: TrackSample[] = [];
  let dts = 0n;
  for (let i = 0; i < sampleCount; i++) {
    const off = fileOffsets[i];
    if (off + sizes[i] > bytes.byteLength) return null;
    samples.push({
      dts,
      duration: durations[i],
      ctsOffset: ctsOffsets[i],
      size: sizes[i],
      fileOffset: off,
      isSync: stss ? syncSet.has(i) : true,
    });
    dts += BigInt(durations[i]);
  }

  return {
    trackId,
    handlerType,
    timescale,
    tkhdBytes: bytes.slice(tkhd.start, tkhd.end),
    mdhdBytes: bytes.slice(mdhd.start, mdhd.end),
    hdlrBytes: bytes.slice(hdlr.start, hdlr.end),
    stsdBytes: bytes.slice(stsd.start, stsd.end),
    hasCts,
    samples,
    totalDurationSec: Number(dts) / timescale,
  };
}

function buildFmp4InitSegment(tracks: ParsedMp4Track[]): Uint8Array {
  const ftyp = makeBox('ftyp', [
    asciiBytes('isom'),
    u32be(0x200),
    asciiBytes('isom'),
    asciiBytes('iso2'),
    asciiBytes('iso6'),
    asciiBytes('mp41'),
  ]);

  const maxTrackId = tracks.reduce((m, t) => Math.max(m, t.trackId), 1);
  // mvhd v0 (96 bytes payload after version/flags)
  const mvhdPayload = new Uint8Array(96);
  const mvView = new DataView(mvhdPayload.buffer);
  mvView.setUint32(8, 1000, false); // timescale
  mvView.setUint32(12, 0, false); // duration = 0 (fragmented)
  mvView.setUint32(16, 0x00010000, false); // rate 1.0
  mvView.setUint16(20, 0x0100, false); // volume 1.0
  // unity matrix
  mvView.setUint32(32, 0x00010000, false);
  mvView.setUint32(48, 0x00010000, false);
  mvView.setUint32(64, 0x40000000, false);
  mvView.setUint32(92, maxTrackId + 1, false);
  const mvhd = makeFullBox('mvhd', 0, 0, [mvhdPayload]);

  const emptyFull = (type: string, countBytes = 4) =>
    makeFullBox(type, 0, 0, [new Uint8Array(countBytes)]);
  const dref = makeFullBox('dref', 0, 0, [
    u32be(1),
    makeFullBox('url ', 0, 1, []),
  ]);
  const dinf = makeBox('dinf', [dref]);

  const trakBoxes = tracks.map((track) => {
    const mhd =
      track.handlerType === 'vide'
        ? makeFullBox('vmhd', 0, 1, [new Uint8Array(8)])
        : makeFullBox('smhd', 0, 0, [new Uint8Array(4)]);
    const stbl = makeBox('stbl', [
      track.stsdBytes,
      emptyFull('stts', 4),
      emptyFull('stsc', 4),
      emptyFull('stsz', 8),
      emptyFull('stco', 4),
    ]);
    const minf = makeBox('minf', [mhd, dinf, stbl]);
    const mdia = makeBox('mdia', [zeroMdhdDuration(track.mdhdBytes), track.hdlrBytes, minf]);
    return makeBox('trak', [zeroTkhdDuration(track.tkhdBytes), mdia]);
  });

  const trexBoxes = tracks.map((track) => {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, track.trackId, false);
    dv.setUint32(4, 1, false); // default_sample_description_index
    return makeFullBox('trex', 0, 0, [p]);
  });
  const mvex = makeBox('mvex', trexBoxes);

  const moov = makeBox('moov', [mvhd, ...trakBoxes, mvex]);
  return concatBytes([ftyp, moov]);
}

function buildFmp4Fragment(params: {
  sourceBytes: Uint8Array;
  sequenceNumber: number;
  trackSlices: Array<{
    track: ParsedMp4Track;
    samples: TrackSample[];
    baseDecodeTime: bigint;
  }>;
}): Uint8Array {
  const mfhd = makeFullBox('mfhd', 0, 0, [u32be(params.sequenceNumber)]);

  // Pre-collect sample payloads per track to compute offsets inside mdat
  const mdatParts: Uint8Array[] = [];
  const trackMdatOffsets: number[] = [];
  let mdatCursor = 8; // 8-byte mdat box header
  for (const ts of params.trackSlices) {
    trackMdatOffsets.push(mdatCursor);
    for (const s of ts.samples) {
      mdatParts.push(params.sourceBytes.subarray(s.fileOffset, s.fileOffset + s.size));
      mdatCursor += s.size;
    }
  }

  // First pass: build trafs with placeholder data_offset = 0 to learn exact moof byte size
  const buildTraf = (
    ts: (typeof params.trackSlices)[number],
    dataOffset: number,
  ): Uint8Array => {
    // tfhd: default-base-is-moof (0x020000)
    const tfhd = makeFullBox('tfhd', 0, 0x020000, [u32be(ts.track.trackId)]);
    // tfdt v1 (always 8-byte baseMediaDecodeTime so patching on reassembly never changes box size!)
    const tfdt = makeFullBox('tfdt', 1, 0, [u64be(ts.baseDecodeTime)]);

    const includeFlags = ts.track.handlerType === 'vide';
    const includeCts = ts.track.hasCts;
    // trun flags: 0x000001 data_offset, 0x000100 sample_duration, 0x000200 sample_size,
    //             0x000400 sample_flags, 0x000800 sample_composition_time_offset
    const trunFlags =
      0x000001 |
      0x000100 |
      0x000200 |
      (includeFlags ? 0x000400 : 0) |
      (includeCts ? 0x000800 : 0);
    const fieldsPerSample = 2 + (includeFlags ? 1 : 0) + (includeCts ? 1 : 0);
    const trunBody = new Uint8Array(8 + ts.samples.length * fieldsPerSample * 4);
    const tv = new DataView(trunBody.buffer);
    tv.setUint32(0, ts.samples.length, false);
    tv.setInt32(4, dataOffset, false);
    let pos = 8;
    for (const s of ts.samples) {
      tv.setUint32(pos, s.duration >>> 0, false);
      pos += 4;
      tv.setUint32(pos, s.size >>> 0, false);
      pos += 4;
      if (includeFlags) {
        // Sync sample: 0x02000000 (depends_on=2); non-sync: 0x01010000 (depends_on=1, non_sync=1)
        tv.setUint32(pos, s.isSync ? 0x02000000 : 0x01010000, false);
        pos += 4;
      }
      if (includeCts) {
        tv.setInt32(pos, s.ctsOffset, false);
        pos += 4;
      }
    }
    // Use version 1 when CTS is present so signed offsets are valid per ISO 14496-12
    const trun = makeFullBox('trun', includeCts ? 1 : 0, trunFlags, [trunBody]);
    return makeBox('traf', [tfhd, tfdt, trun]);
  };

  const draftTrafs = params.trackSlices.map((ts) => buildTraf(ts, 0));
  const draftMoof = makeBox('moof', [mfhd, ...draftTrafs]);
  const moofSize = draftMoof.byteLength;

  const finalTrafs = params.trackSlices.map((ts, idx) =>
    buildTraf(ts, moofSize + trackMdatOffsets[idx]),
  );
  const moof = makeBox('moof', [mfhd, ...finalTrafs]);
  const mdat = makeBox('mdat', mdatParts);
  return concatBytes([moof, mdat]);
}

/** Patch tfdt baseMediaDecodeTime values inside a fragment moof when reassembling a full fMP4. */
export function patchFmp4FragmentDecodeTimes(
  fragmentBytes: Uint8Array,
  trackBaseDecodeTimes: Array<{ trackId: number; baseDecodeTime: string }>,
): Uint8Array {
  const copy = new Uint8Array(fragmentBytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const map = new Map(trackBaseDecodeTimes.map((t) => [t.trackId, BigInt(t.baseDecodeTime)]));
  const topBoxes = parseIsoBoxes(copy, 0, copy.byteLength);
  for (const box of topBoxes) {
    if (box.type !== 'moof') continue;
    const moofChildren = parseIsoBoxes(copy, box.start + box.headerSize, box.end);
    for (const child of moofChildren) {
      if (child.type !== 'traf') continue;
      const trafChildren = parseIsoBoxes(copy, child.start + child.headerSize, child.end);
      const tfhd = findBox(trafChildren, 'tfhd');
      const tfdt = findBox(trafChildren, 'tfdt');
      if (!tfhd || !tfdt) continue;
      const trackId = view.getUint32(tfhd.start + tfhd.headerSize + 4, false);
      const targetTime = map.get(trackId);
      if (targetTime === undefined) continue;
      const ver = copy[tfdt.start + tfdt.headerSize];
      if (ver === 1 && tfdt.end - (tfdt.start + tfdt.headerSize) >= 12) {
        view.setBigUint64(tfdt.start + tfdt.headerSize + 4, targetTime, false);
      } else if (ver === 0 && tfdt.end - (tfdt.start + tfdt.headerSize) >= 8) {
        view.setUint32(tfdt.start + tfdt.headerSize + 4, Number(targetTime) >>> 0, false);
      }
    }
  }
  return copy;
}

function sliceAlreadyFragmentedMp4(
  bytes: Uint8Array,
  topBoxes: IsoBox[],
  ext: 'mp4' | 'm4v' | 'm4a',
  mimeType: string,
): VideoSliceOutcome {
  const firstMoofIdx = topBoxes.findIndex((b) => b.type === 'moof');
  if (firstMoofIdx < 0) {
    return { ok: false, reason: 'MP4 has no fragments.' };
  }
  const initEnd = topBoxes[firstMoofIdx].start;
  const initSegment = new Uint8Array(bytes.subarray(0, initEnd));

  // Pair consecutive moof + mdat boxes
  const pairs: Array<{ start: number; end: number }> = [];
  let idx = firstMoofIdx;
  while (idx + 1 < topBoxes.length && topBoxes[idx].type === 'moof' && topBoxes[idx + 1].type === 'mdat') {
    pairs.push({ start: topBoxes[idx].start, end: topBoxes[idx + 1].end });
    idx += 2;
  }
  if (pairs.length < MIN_CLIPS_PER_FILE) {
    return {
      ok: false,
      reason: 'Fragmented MP4 has too few fragments to slice into multiple partial clips.',
    };
  }
  const suffixStart = pairs[pairs.length - 1].end;
  const suffix = new Uint8Array(bytes.subarray(suffixStart));
  const pairsPerClip = Math.max(1, Math.ceil(pairs.length / Math.min(pairs.length, MAX_VIDEO_CLIPS)));
  const slices: MediaContainerSlice[] = [];
  for (let i = 0; i < pairs.length; i += pairsPerClip) {
    const groupEnd = Math.min(pairs.length - 1, i + pairsPerClip - 1);
    const fragBytes = bytes.subarray(pairs[i].start, pairs[groupEnd].end);
    slices.push({
      bytes: concatBytes([initSegment, fragBytes]),
      durationSeconds: 0,
      stripPrefixBytes: initSegment.byteLength,
    });
  }
  if (slices.length < 2) {
    return { ok: false, reason: 'MP4 has too few fragments to slice.' };
  }
  return {
    ok: true,
    format: 'fmp4',
    extension: ext,
    mimeType,
    initSegment,
    suffix,
    isAudioOnly: ext === 'm4a',
    slices,
    totalDurationSeconds: 0,
  };
}

export function sliceMp4(bytes: Uint8Array, originalFilename: string): VideoSliceOutcome {
  const topBoxes = parseIsoBoxes(bytes, 0, bytes.byteLength);
  const ftyp = findBox(topBoxes, 'ftyp');
  const moov = findBox(topBoxes, 'moov');
  if (!ftyp || !moov) {
    return { ok: false, reason: 'Not a valid MP4/M4A file (missing ftyp/moov).' };
  }

  const lower = originalFilename.toLowerCase();
  const ext: 'mp4' | 'm4v' | 'm4a' = lower.endsWith('.m4a')
    ? 'm4a'
    : lower.endsWith('.m4v')
      ? 'm4v'
      : 'mp4';

  // Fast path: already-fragmented MP4 (fMP4)
  if (topBoxes.some((b) => b.type === 'moof')) {
    return sliceAlreadyFragmentedMp4(
      bytes,
      topBoxes,
      ext,
      ext === 'm4a' ? 'audio/mp4' : 'video/mp4',
    );
  }

  // Standard progressive MP4 / M4A: parse tracks and remux losslessly into keyframe-aligned fMP4 clips
  const moovChildren = parseIsoBoxes(bytes, moov.start + moov.headerSize, moov.end);
  const parsedTracks: ParsedMp4Track[] = [];
  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;
    const track = parseMp4Track(bytes, child);
    if (track) parsedTracks.push(track);
  }

  const videoTrack = parsedTracks.find((t) => t.handlerType === 'vide') ?? null;
  const audioTracks = parsedTracks.filter((t) => t.handlerType === 'soun');
  const primaryTrack = videoTrack ?? audioTracks[0] ?? null;
  if (!primaryTrack) {
    return { ok: false, reason: 'MP4/M4A contains no supported unencrypted video or audio track.' };
  }

  const keptTracks: ParsedMp4Track[] = videoTrack
    ? [videoTrack, ...audioTracks.slice(0, 1)]
    : [primaryTrack];
  const isAudioOnly = videoTrack === null;
  const totalDuration = primaryTrack.totalDurationSec;
  if (!Number.isFinite(totalDuration) || totalDuration < 1.5) {
    return { ok: false, reason: 'Media is too short to slice into multiple partial clips.' };
  }

  const targetSec = Math.max(
    Math.min(
      isAudioOnly ? TARGET_M4A_CLIP_SECONDS : TARGET_VIDEO_CLIP_SECONDS,
      totalDuration / MIN_CLIPS_PER_FILE,
    ),
    totalDuration / MAX_VIDEO_CLIPS,
    0.5,
  );

  // Build clip time ranges [startIdx, endIdx) on primaryTrack along keyframe boundaries
  const keyframeIndices: number[] = [];
  for (let i = 0; i < primaryTrack.samples.length; i++) {
    if (primaryTrack.samples[i].isSync) keyframeIndices.push(i);
  }
  if (keyframeIndices.length === 0 || keyframeIndices[0] !== 0) {
    keyframeIndices.unshift(0);
  }

  const primaryRanges: Array<{ startIdx: number; endIdx: number; startSec: number; endSec: number }> = [];
  let rangeStartKfPos = 0;
  for (let k = 1; k < keyframeIndices.length; k++) {
    const startIdx = keyframeIndices[rangeStartKfPos];
    const candIdx = keyframeIndices[k];
    const startSec = Number(primaryTrack.samples[startIdx].dts) / primaryTrack.timescale;
    const candSec = Number(primaryTrack.samples[candIdx].dts) / primaryTrack.timescale;
    const dur = candSec - startSec;
    if (dur >= targetSec && primaryRanges.length < MAX_VIDEO_CLIPS - 1) {
      primaryRanges.push({ startIdx, endIdx: candIdx, startSec, endSec: candSec });
      rangeStartKfPos = k;
    }
  }
  // Final range
  {
    const startIdx = keyframeIndices[rangeStartKfPos];
    const startSec = Number(primaryTrack.samples[startIdx].dts) / primaryTrack.timescale;
    primaryRanges.push({
      startIdx,
      endIdx: primaryTrack.samples.length,
      startSec,
      endSec: totalDuration,
    });
  }

  if (primaryRanges.length < 2) {
    return {
      ok: false,
      reason: isAudioOnly
        ? 'M4A audio is too short to slice into multiple partial clips.'
        : 'Video has too few keyframes to slice into multiple partial clips.',
    };
  }

  const initSegment = buildFmp4InitSegment(keptTracks);
  const slices: MediaContainerSlice[] = [];

  // Track cursors for secondary (audio) tracks so every sample is included exactly once!
  const secondaryCursors = new Map<number, number>();
  for (const t of keptTracks) {
    if (t !== primaryTrack) secondaryCursors.set(t.trackId, 0);
  }

  for (let r = 0; r < primaryRanges.length; r++) {
    const range = primaryRanges[r];
    const isLastRange = r === primaryRanges.length - 1;
    const trackSlices: Array<{
      track: ParsedMp4Track;
      samples: TrackSample[];
      baseDecodeTime: bigint;
    }> = [];
    const origDecodeTimes: Array<{ trackId: number; baseDecodeTime: string }> = [];

    for (const track of keptTracks) {
      let samples: TrackSample[];
      if (track === primaryTrack) {
        samples = track.samples.slice(range.startIdx, range.endIdx);
      } else {
        const startCursor = secondaryCursors.get(track.trackId) ?? 0;
        let endCursor = startCursor;
        if (isLastRange) {
          endCursor = track.samples.length;
        } else {
          while (
            endCursor < track.samples.length &&
            Number(track.samples[endCursor].dts) / track.timescale < range.endSec
          ) {
            endCursor += 1;
          }
        }
        secondaryCursors.set(track.trackId, endCursor);
        samples = track.samples.slice(startCursor, endCursor);
      }
      if (samples.length === 0) continue;
      origDecodeTimes.push({
        trackId: track.trackId,
        baseDecodeTime: samples[0].dts.toString(),
      });
      // Standalone clip starts at tfdt = 0 so players play immediately at 0:00!
      trackSlices.push({ track, samples, baseDecodeTime: 0n });
    }

    const fragment = buildFmp4Fragment({
      sourceBytes: bytes,
      sequenceNumber: r + 1,
      trackSlices,
    });
    slices.push({
      bytes: concatBytes([initSegment, fragment]),
      durationSeconds: Math.max(0.1, range.endSec - range.startSec),
      stripPrefixBytes: initSegment.byteLength,
      fmp4TrackBaseDecodeTimes: origDecodeTimes,
    });
  }

  const resolvedExt: 'mp4' | 'm4v' | 'm4a' = isAudioOnly ? 'm4a' : ext === 'm4v' ? 'm4v' : 'mp4';
  return {
    ok: true,
    format: 'fmp4',
    extension: resolvedExt,
    mimeType: isAudioOnly ? 'audio/mp4' : 'video/mp4',
    initSegment,
    suffix: new Uint8Array(0),
    isAudioOnly,
    slices,
    totalDurationSeconds: totalDuration,
  };
}
