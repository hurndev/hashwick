// Pure-JS lossless frame/page/sample-aligned audio slicers (MP3, WAV, AAC ADTS, FLAC, OGG/Opus).
// Every emitted slice is a standalone, browser-playable audio file AND reassembles bit-for-bit
// back into the original file on purchase.

export interface FramedAudioSlice {
  bytes: Uint8Array;
  durationSeconds: number;
  /** Number of leading synthetic header bytes to strip from this slice during lossless reassembly. */
  stripPrefixBytes: number;
  /** For Ogg reassembly: original first audio page sequence number in this slice. */
  oggStartSeq?: number;
  /** For Ogg reassembly: original headerType byte of the final page in this slice. */
  oggLastHeaderType?: number;
}

export interface FramedAudioSliceResult {
  ok: true;
  format: 'mp3' | 'wav' | 'aac' | 'flac' | 'ogg';
  extension: string;
  mimeType: string;
  /** Original leading file bytes (ID3v2, WAV headers, FLAC metadata, Ogg headers) stored in shell. */
  prefix: Uint8Array;
  /** Original trailing file bytes (ID3v1/APE, trailing WAV chunks) stored in shell. */
  suffix: Uint8Array;
  slices: FramedAudioSlice[];
  totalDurationSeconds: number;
}

export interface SlicerFailure {
  ok: false;
  reason: string;
}

export type AudioSliceOutcome = FramedAudioSliceResult | SlicerFailure;

const TARGET_CLIP_SECONDS = 18;
const MIN_CLIPS_PER_FILE = 3;
const MAX_AUDIO_CLIPS = 512;

function computeTargetClipDuration(totalSeconds: number, maxClips = MAX_AUDIO_CLIPS): number {
  const desired = Math.min(TARGET_CLIP_SECONDS, totalSeconds / MIN_CLIPS_PER_FILE);
  const minForCap = totalSeconds / maxClips;
  return Math.max(desired, minForCap, 0.5);
}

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

// ---------------------------------------------------------------------------
// MP3 (MPEG-1 / MPEG-2 / MPEG-2.5 Layer I/II/III)
// ---------------------------------------------------------------------------

const MP3_BITRATES_V1_L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0];
const MP3_BITRATES_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0];
const MP3_BITRATES_V2_L23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

const MP3_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

function parseMp3FrameHeader(
  bytes: Uint8Array,
  offset: number,
): { frameLength: number; durationSeconds: number; sampleRate: number } | null {
  if (offset + 4 > bytes.byteLength) return null;
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits === 0) return null;

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  if (bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) return null;

  const sampleRate = MP3_SAMPLE_RATES[versionBits]?.[sampleRateIdx];
  if (!sampleRate) return null;

  let kbps = 0;
  if (versionBits === 3) {
    kbps =
      layerBits === 3
        ? MP3_BITRATES_V1_L1[bitrateIdx]
        : layerBits === 2
          ? MP3_BITRATES_V1_L2[bitrateIdx]
          : MP3_BITRATES_V1_L3[bitrateIdx];
  } else {
    kbps = layerBits === 3 ? MP3_BITRATES_V2_L1[bitrateIdx] : MP3_BITRATES_V2_L23[bitrateIdx];
  }
  if (!kbps) return null;

  const bitrate = kbps * 1000;
  let samplesPerFrame: number;
  let frameLength: number;
  if (layerBits === 3) {
    samplesPerFrame = 384;
    frameLength = Math.floor(((12 * bitrate) / sampleRate + padding) * 4);
  } else if (layerBits === 2) {
    samplesPerFrame = 1152;
    frameLength = Math.floor((144 * bitrate) / sampleRate + padding);
  } else {
    // Layer III
    samplesPerFrame = versionBits === 3 ? 1152 : 576;
    const coeff = versionBits === 3 ? 144 : 72;
    frameLength = Math.floor((coeff * bitrate) / sampleRate + padding);
  }
  if (frameLength < 4 || offset + frameLength > bytes.byteLength) return null;
  return { frameLength, durationSeconds: samplesPerFrame / sampleRate, sampleRate };
}

function skipLeadingId3v2(bytes: Uint8Array): number {
  let offset = 0;
  while (
    offset + 10 <= bytes.byteLength &&
    bytes[offset] === 0x49 &&
    bytes[offset + 1] === 0x44 &&
    bytes[offset + 2] === 0x33
  ) {
    const flags = bytes[offset + 5];
    const size =
      ((bytes[offset + 6] & 0x7f) << 21) |
      ((bytes[offset + 7] & 0x7f) << 14) |
      ((bytes[offset + 8] & 0x7f) << 7) |
      (bytes[offset + 9] & 0x7f);
    const footer = (flags & 0x10) !== 0 ? 10 : 0;
    const next = offset + 10 + size + footer;
    if (next > bytes.byteLength) break;
    offset = next;
  }
  return offset;
}

function findTrailingTagStart(bytes: Uint8Array, minOffset: number): number {
  let end = bytes.byteLength;
  // ID3v1 tag at very end ("TAG", 128 bytes)
  if (
    end - 128 >= minOffset &&
    bytes[end - 128] === 0x54 &&
    bytes[end - 127] === 0x41 &&
    bytes[end - 126] === 0x47
  ) {
    end -= 128;
  }
  // APEv2 footer ("APETAGEX", 32 bytes)
  if (
    end - 32 >= minOffset &&
    bytes[end - 32] === 0x41 &&
    bytes[end - 31] === 0x50 &&
    bytes[end - 30] === 0x45 &&
    bytes[end - 29] === 0x54 &&
    bytes[end - 28] === 0x41 &&
    bytes[end - 27] === 0x47 &&
    bytes[end - 26] === 0x45 &&
    bytes[end - 25] === 0x58
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + end - 20, 4);
    const tagSize = view.getUint32(0, true);
    const flags = new DataView(bytes.buffer, bytes.byteOffset + end - 12, 4).getUint32(0, true);
    const hasHeader = (flags & 0x80000000) !== 0;
    const totalSize = tagSize + (hasHeader ? 32 : 0);
    if (end - totalSize >= minOffset) {
      end -= totalSize;
    }
  }
  return end;
}

function isXingOrVbriFrame(frame: Uint8Array): boolean {
  const limit = Math.min(frame.byteLength - 4, 64);
  for (let i = 4; i <= limit; i++) {
    const a = frame[i];
    const b = frame[i + 1];
    const c = frame[i + 2];
    const d = frame[i + 3];
    if (
      (a === 0x58 && b === 0x69 && c === 0x6e && d === 0x67) || // Xing
      (a === 0x49 && b === 0x6e && c === 0x66 && d === 0x6f) || // Info
      (a === 0x56 && b === 0x42 && c === 0x52 && d === 0x49) // VBRI
    ) {
      return true;
    }
  }
  return false;
}

export function sliceMp3(bytes: Uint8Array): AudioSliceOutcome {
  const start = skipLeadingId3v2(bytes);
  const audioEndLimit = findTrailingTagStart(bytes, start);

  // Locate first valid frame sync (confirming at least 2 consecutive valid frames)
  let firstSync = -1;
  const searchLimit = Math.min(audioEndLimit, start + 65_536);
  for (let pos = start; pos < searchLimit - 4; pos++) {
    const f1 = parseMp3FrameHeader(bytes, pos);
    if (!f1 || pos + f1.frameLength > audioEndLimit) continue;
    const f2 = parseMp3FrameHeader(bytes, pos + f1.frameLength);
    if (f2 && pos + f1.frameLength + f2.frameLength <= audioEndLimit) {
      firstSync = pos;
      break;
    }
  }
  if (firstSync < 0) {
    return { ok: false, reason: 'Could not find valid MP3 audio frames.' };
  }

  // Walk all consecutive valid MPEG frames
  const frames: Array<{ start: number; end: number; duration: number }> = [];
  let cursor = firstSync;
  while (cursor + 4 <= audioEndLimit) {
    const hdr = parseMp3FrameHeader(bytes, cursor);
    if (!hdr || cursor + hdr.frameLength > audioEndLimit) break;
    frames.push({ start: cursor, end: cursor + hdr.frameLength, duration: hdr.durationSeconds });
    cursor += hdr.frameLength;
  }

  // If the first frame is a Xing/Info/VBRI metadata header, keep it in prefix so clips don't inherit total duration.
  let firstAudioFrameIdx = 0;
  if (frames.length > 0 && isXingOrVbriFrame(bytes.subarray(frames[0].start, frames[0].end))) {
    firstAudioFrameIdx = 1;
  }
  const audioFrames = frames.slice(firstAudioFrameIdx);
  if (audioFrames.length < MIN_CLIPS_PER_FILE * 4) {
    return { ok: false, reason: 'MP3 is too short to slice into multiple partial clips.' };
  }

  const totalDuration = audioFrames.reduce((sum, f) => sum + f.duration, 0);
  if (totalDuration < 1.5) {
    return { ok: false, reason: 'MP3 is too short to slice into multiple partial clips.' };
  }

  const targetSec = computeTargetClipDuration(totalDuration);
  const prefix = bytes.subarray(0, audioFrames[0].start);
  const suffix = bytes.subarray(audioFrames[audioFrames.length - 1].end);

  const slices: FramedAudioSlice[] = [];
  let chunkStart = audioFrames[0].start;
  let chunkEnd = audioFrames[0].end;
  let chunkDur = 0;
  let elapsedDur = 0;

  for (let i = 0; i < audioFrames.length; i++) {
    const f = audioFrames[i];
    const remainingAfter = totalDuration - elapsedDur;
    if (
      chunkDur > 0 &&
      chunkDur + f.duration > targetSec &&
      remainingAfter >= targetSec * 0.45 &&
      slices.length < MAX_AUDIO_CLIPS - 1
    ) {
      slices.push({
        bytes: bytes.slice(chunkStart, chunkEnd),
        durationSeconds: chunkDur,
        stripPrefixBytes: 0,
      });
      chunkStart = f.start;
      chunkDur = 0;
    }
    chunkEnd = f.end;
    chunkDur += f.duration;
    elapsedDur += f.duration;
  }
  if (chunkDur > 0) {
    slices.push({
      bytes: bytes.slice(chunkStart, chunkEnd),
      durationSeconds: chunkDur,
      stripPrefixBytes: 0,
    });
  }

  if (slices.length < 2) {
    return { ok: false, reason: 'MP3 is too short to slice into multiple partial clips.' };
  }

  return {
    ok: true,
    format: 'mp3',
    extension: 'mp3',
    mimeType: 'audio/mpeg',
    prefix: new Uint8Array(prefix),
    suffix: new Uint8Array(suffix),
    slices,
    totalDurationSeconds: totalDuration,
  };
}

// ---------------------------------------------------------------------------
// WAV (Uncompressed PCM / IEEE Float)
// ---------------------------------------------------------------------------

function buildMinimalWavHeader(params: {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  byteRate: number;
  dataSize: number;
}): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + params.dataSize, true);
  header.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  header.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, params.audioFormat, true);
  view.setUint16(22, params.numChannels, true);
  view.setUint32(24, params.sampleRate, true);
  view.setUint32(28, params.byteRate, true);
  view.setUint16(32, params.blockAlign, true);
  view.setUint16(34, params.bitsPerSample, true);
  header.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, params.dataSize, true);
  return header;
}

export function sliceWav(bytes: Uint8Array): AudioSliceOutcome {
  if (bytes.byteLength < 44) {
    return { ok: false, reason: 'WAV file is too small or invalid.' };
  }
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== 'RIFF' || wave !== 'WAVE') {
    return { ok: false, reason: 'Not a standard RIFF WAVE file.' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let foundFmt = false;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    const size = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(bytes.byteLength, payloadStart + size);

    if (id === 'fmt ' && size >= 16 && payloadStart + 16 <= bytes.byteLength) {
      let fmtCode = view.getUint16(payloadStart, true);
      numChannels = view.getUint16(payloadStart + 2, true);
      sampleRate = view.getUint32(payloadStart + 4, true);
      byteRate = view.getUint32(payloadStart + 8, true);
      blockAlign = view.getUint16(payloadStart + 12, true);
      bitsPerSample = view.getUint16(payloadStart + 14, true);
      if (fmtCode === 0xfffe && size >= 40 && payloadStart + 26 <= bytes.byteLength) {
        // WAVE_FORMAT_EXTENSIBLE: check subformat tag in first 2 bytes of SubFormat GUID
        fmtCode = view.getUint16(payloadStart + 24, true);
      }
      audioFormat = fmtCode;
      foundFmt = true;
    } else if (id === 'data') {
      dataStart = payloadStart;
      dataSize = payloadEnd - payloadStart;
      break;
    }

    offset = payloadStart + size + (size % 2);
  }

  if (!foundFmt || dataStart < 0 || dataSize <= 0) {
    return { ok: false, reason: 'WAV file is missing fmt or data chunks.' };
  }
  if ((audioFormat !== 1 && audioFormat !== 3) || !numChannels || !sampleRate || !blockAlign || !byteRate) {
    return { ok: false, reason: 'Only uncompressed PCM / IEEE float WAV files can be sliced.' };
  }

  const totalFrames = Math.floor(dataSize / blockAlign);
  const totalDuration = totalFrames / sampleRate;
  if (totalDuration < 1.5 || totalFrames < MIN_CLIPS_PER_FILE * 256) {
    return { ok: false, reason: 'WAV is too short to slice into multiple partial clips.' };
  }

  const targetSec = computeTargetClipDuration(totalDuration);
  const framesPerClip = Math.max(1, Math.round(targetSec * sampleRate));
  const bytesPerClip = framesPerClip * blockAlign;

  const prefix = new Uint8Array(bytes.subarray(0, dataStart));
  const suffix = new Uint8Array(bytes.subarray(dataStart + dataSize));

  const slices: FramedAudioSlice[] = [];
  let cursor = dataStart;
  const dataEnd = dataStart + dataSize;
  while (cursor < dataEnd) {
    const remaining = dataEnd - cursor;
    const isLastAllowed = slices.length >= MAX_AUDIO_CLIPS - 1;
    // Absorb a tiny trailing remainder into the final clip so we never emit a stub clip.
    let take =
      isLastAllowed || remaining < bytesPerClip * 1.45
        ? remaining
        : Math.min(remaining, bytesPerClip);
    // Align to sample frame boundary except possibly trailing unaligned byte at EOF
    if (cursor + take < dataEnd) {
      take = Math.floor(take / blockAlign) * blockAlign;
      if (take === 0) take = remaining;
    }
    const pcm = bytes.subarray(cursor, cursor + take);
    const header = buildMinimalWavHeader({
      audioFormat,
      numChannels,
      sampleRate,
      bitsPerSample,
      blockAlign,
      byteRate,
      dataSize: pcm.byteLength,
    });
    slices.push({
      bytes: concatBytes([header, pcm]),
      durationSeconds: pcm.byteLength / (sampleRate * blockAlign),
      stripPrefixBytes: 44,
    });
    cursor += take;
  }

  if (slices.length < 2) {
    return { ok: false, reason: 'WAV is too short to slice into multiple partial clips.' };
  }

  return {
    ok: true,
    format: 'wav',
    extension: 'wav',
    mimeType: 'audio/wav',
    prefix,
    suffix,
    slices,
    totalDurationSeconds: totalDuration,
  };
}

// ---------------------------------------------------------------------------
// AAC (ADTS framed stream)
// ---------------------------------------------------------------------------

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function parseAdtsHeader(
  bytes: Uint8Array,
  offset: number,
): { frameLength: number; durationSeconds: number } | null {
  if (offset + 7 > bytes.byteLength) return null;
  if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xf6) !== 0xf0) return null;
  const srIdx = (bytes[offset + 2] >> 2) & 0x0f;
  const sampleRate = ADTS_SAMPLE_RATES[srIdx];
  if (!sampleRate) return null;
  const frameLength =
    ((bytes[offset + 3] & 0x03) << 11) |
    (bytes[offset + 4] << 3) |
    ((bytes[offset + 5] >> 5) & 0x07);
  if (frameLength < 7 || offset + frameLength > bytes.byteLength) return null;
  const blocks = (bytes[offset + 6] & 0x03) + 1;
  return { frameLength, durationSeconds: (blocks * 1024) / sampleRate };
}

export function sliceAacAdts(bytes: Uint8Array): AudioSliceOutcome {
  const start = skipLeadingId3v2(bytes);
  const frames: Array<{ start: number; end: number; duration: number }> = [];
  let cursor = start;
  while (cursor + 7 <= bytes.byteLength) {
    const hdr = parseAdtsHeader(bytes, cursor);
    if (!hdr) break;
    frames.push({ start: cursor, end: cursor + hdr.frameLength, duration: hdr.durationSeconds });
    cursor += hdr.frameLength;
  }
  if (frames.length < MIN_CLIPS_PER_FILE * 4) {
    return { ok: false, reason: 'Could not parse enough valid AAC ADTS frames.' };
  }
  const totalDuration = frames.reduce((sum, f) => sum + f.duration, 0);
  if (totalDuration < 1.5) {
    return { ok: false, reason: 'AAC file is too short to slice into multiple clips.' };
  }
  const targetSec = computeTargetClipDuration(totalDuration);
  const prefix = new Uint8Array(bytes.subarray(0, frames[0].start));
  const suffix = new Uint8Array(bytes.subarray(frames[frames.length - 1].end));

  const slices: FramedAudioSlice[] = [];
  let chunkStart = frames[0].start;
  let chunkEnd = frames[0].end;
  let chunkDur = 0;
  let elapsedDur = 0;

  for (const f of frames) {
    const remainingAfter = totalDuration - elapsedDur;
    if (
      chunkDur > 0 &&
      chunkDur + f.duration > targetSec &&
      remainingAfter >= targetSec * 0.45 &&
      slices.length < MAX_AUDIO_CLIPS - 1
    ) {
      slices.push({
        bytes: bytes.slice(chunkStart, chunkEnd),
        durationSeconds: chunkDur,
        stripPrefixBytes: 0,
      });
      chunkStart = f.start;
      chunkDur = 0;
    }
    chunkEnd = f.end;
    chunkDur += f.duration;
    elapsedDur += f.duration;
  }
  if (chunkDur > 0) {
    slices.push({
      bytes: bytes.slice(chunkStart, chunkEnd),
      durationSeconds: chunkDur,
      stripPrefixBytes: 0,
    });
  }
  if (slices.length < 2) {
    return { ok: false, reason: 'AAC file is too short to slice into multiple clips.' };
  }
  return {
    ok: true,
    format: 'aac',
    extension: 'aac',
    mimeType: 'audio/aac',
    prefix,
    suffix,
    slices,
    totalDurationSeconds: totalDuration,
  };
}

// ---------------------------------------------------------------------------
// FLAC (Frame-aligned with dual CRC-8 header + CRC-16 frame verification)
// ---------------------------------------------------------------------------

const FLAC_CRC8_TABLE = new Uint8Array(256);
const FLAC_CRC16_TABLE = new Uint16Array(256);
(() => {
  for (let i = 0; i < 256; i++) {
    let c8 = i;
    for (let j = 0; j < 8; j++) c8 = (c8 & 0x80) !== 0 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
    FLAC_CRC8_TABLE[i] = c8;

    let c16 = i << 8;
    for (let j = 0; j < 8; j++) c16 = (c16 & 0x8000) !== 0 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
    FLAC_CRC16_TABLE[i] = c16;
  }
})();

function flacCrc8(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc = FLAC_CRC8_TABLE[crc ^ bytes[i]];
  }
  return crc;
}

function flacCrc16(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc = ((crc << 8) ^ FLAC_CRC16_TABLE[((crc >> 8) ^ bytes[i]) & 0xff]) & 0xffff;
  }
  return crc;
}

function readFlacUtf8Number(bytes: Uint8Array, offset: number): { value: number; len: number } | null {
  if (offset >= bytes.byteLength) return null;
  const first = bytes[offset];
  if ((first & 0x80) === 0) return { value: first, len: 1 };
  let len = 0;
  if ((first & 0xe0) === 0xc0) len = 2;
  else if ((first & 0xf0) === 0xe0) len = 3;
  else if ((first & 0xf8) === 0xf0) len = 4;
  else if ((first & 0xfc) === 0xf8) len = 5;
  else if ((first & 0xfe) === 0xfc) len = 6;
  else if (first === 0xfe) len = 7;
  else return null;

  if (offset + len > bytes.byteLength) return null;
  let value = first & ((1 << (7 - len)) - 1);
  for (let i = 1; i < len; i++) {
    const b = bytes[offset + i];
    if ((b & 0xc0) !== 0x80) return null;
    value = value * 64 + (b & 0x3f);
  }
  return { value, len };
}

function parseFlacFrameHeader(
  bytes: Uint8Array,
  offset: number,
  streamInfo: { sampleRate: number; channels: number; bitsPerSample: number },
): { blockSize: number; number: number; variableBlock: boolean } | null {
  if (offset + 6 > bytes.byteLength) return null;
  if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xfe) !== 0xf8) return null;
  const variableBlock = (bytes[offset + 1] & 0x01) === 1;
  const bsCode = (bytes[offset + 2] >> 4) & 0x0f;
  const srCode = bytes[offset + 2] & 0x0f;
  const chCode = (bytes[offset + 3] >> 4) & 0x0f;
  const ssCode = (bytes[offset + 3] >> 1) & 0x07;
  const reserved = bytes[offset + 3] & 0x01;
  if (bsCode === 0 || srCode === 0x0f || chCode > 10 || ssCode === 3 || ssCode === 7 || reserved !== 0) {
    return null;
  }
  // Verify channel count matches STREAMINFO
  const frameChannels = chCode <= 7 ? chCode + 1 : 2;
  if (frameChannels !== streamInfo.channels) return null;

  const num = readFlacUtf8Number(bytes, offset + 4);
  if (!num) return null;
  let pos = offset + 4 + num.len;

  let blockSize = 0;
  if (bsCode === 1) blockSize = 192;
  else if (bsCode >= 2 && bsCode <= 5) blockSize = 576 << (bsCode - 2);
  else if (bsCode === 6) {
    if (pos + 1 > bytes.byteLength) return null;
    blockSize = bytes[pos] + 1;
    pos += 1;
  } else if (bsCode === 7) {
    if (pos + 2 > bytes.byteLength) return null;
    blockSize = ((bytes[pos] << 8) | bytes[pos + 1]) + 1;
    pos += 2;
  } else {
    blockSize = 256 << (bsCode - 8);
  }

  if (srCode === 12) pos += 1;
  else if (srCode === 13 || srCode === 14) pos += 2;

  if (pos >= bytes.byteLength) return null;
  const expectedCrc8 = bytes[pos];
  if (flacCrc8(bytes, offset, pos) !== expectedCrc8) return null;

  return { blockSize, number: num.value, variableBlock };
}

export function sliceFlac(bytes: Uint8Array): AudioSliceOutcome {
  if (
    bytes.byteLength < 42 ||
    bytes[0] !== 0x66 ||
    bytes[1] !== 0x4c ||
    bytes[2] !== 0x61 ||
    bytes[3] !== 0x43
  ) {
    return { ok: false, reason: 'Not a valid FLAC stream.' };
  }

  let offset = 4;
  let streamInfoRaw: Uint8Array | null = null;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;

  while (offset + 4 <= bytes.byteLength) {
    const header = bytes[offset];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    const payloadStart = offset + 4;
    const payloadEnd = payloadStart + blockLen;
    if (payloadEnd > bytes.byteLength) {
      return { ok: false, reason: 'Truncated FLAC metadata block.' };
    }
    if (blockType === 0 && blockLen === 34) {
      streamInfoRaw = bytes.slice(payloadStart, payloadEnd);
      sampleRate =
        (streamInfoRaw[10] << 12) | (streamInfoRaw[11] << 4) | (streamInfoRaw[12] >> 4);
      channels = ((streamInfoRaw[12] >> 1) & 0x07) + 1;
      bitsPerSample = (((streamInfoRaw[12] & 0x01) << 4) | (streamInfoRaw[13] >> 4)) + 1;
    }
    offset = payloadEnd;
    if (isLast) break;
  }

  if (!streamInfoRaw || !sampleRate || !channels) {
    return { ok: false, reason: 'FLAC file is missing STREAMINFO metadata.' };
  }

  const audioStart = offset;
  const firstHeader = parseFlacFrameHeader(bytes, audioStart, {
    sampleRate,
    channels,
    bitsPerSample,
  });
  if (!firstHeader) {
    return { ok: false, reason: 'Could not locate initial FLAC audio frame.' };
  }

  // Locate verified FLAC frame boundaries using dual CRC-8 + CRC-16 + monotonic frame/sample index.
  const frameStarts: Array<{ start: number; blockSize: number }> = [
    { start: audioStart, blockSize: firstHeader.blockSize },
  ];
  let prevStart = audioStart;
  let expectedNextNumber = firstHeader.variableBlock
    ? firstHeader.number + firstHeader.blockSize
    : firstHeader.number + 1;

  for (let pos = audioStart + 10; pos < bytes.byteLength - 6; pos++) {
    if (bytes[pos] !== 0xff || (bytes[pos + 1] & 0xfe) !== 0xf8) continue;
    const candidate = parseFlacFrameHeader(bytes, pos, {
      sampleRate,
      channels,
      bitsPerSample,
    });
    if (!candidate) continue;
    if (candidate.number !== expectedNextNumber) continue;
    // Verify CRC-16 footer of the previous frame right before this candidate!
    const storedCrc16 = (bytes[pos - 2] << 8) | bytes[pos - 1];
    if (flacCrc16(bytes, prevStart, pos - 2) !== storedCrc16) continue;

    frameStarts.push({ start: pos, blockSize: candidate.blockSize });
    prevStart = pos;
    expectedNextNumber = candidate.variableBlock
      ? candidate.number + candidate.blockSize
      : candidate.number + 1;
  }

  // Verify CRC-16 of the final frame against EOF
  if (bytes.byteLength - prevStart < 8) {
    return { ok: false, reason: 'Unexpected trailing bytes in FLAC stream.' };
  }
  const finalStoredCrc16 = (bytes[bytes.byteLength - 2] << 8) | bytes[bytes.byteLength - 1];
  if (flacCrc16(bytes, prevStart, bytes.byteLength - 2) !== finalStoredCrc16) {
    return { ok: false, reason: 'FLAC stream framing could not be verified cleanly.' };
  }

  if (frameStarts.length < MIN_CLIPS_PER_FILE * 2) {
    return { ok: false, reason: 'FLAC is too short to slice into multiple partial clips.' };
  }

  const totalSamples = frameStarts.reduce((sum, f) => sum + f.blockSize, 0);
  const totalDuration = totalSamples / sampleRate;
  if (totalDuration < 1.5) {
    return { ok: false, reason: 'FLAC is too short to slice into multiple partial clips.' };
  }

  // Helper building a 42-byte standalone FLAC STREAMINFO header with exact clip sample count
  // so browsers & ffprobe report the exact clip duration.
  const makeFlacClipHeader = (clipSamples: number): Uint8Array => {
    const hdr = new Uint8Array(42);
    hdr.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22], 0);
    const siCopy = new Uint8Array(streamInfoRaw!);
    // Clear minFrameSize, maxFrameSize (bytes 4..9), MD5 (18..33), and set exact 36-bit totalSamples
    siCopy.fill(0, 4, 10);
    const sBig = BigInt(Math.max(0, Math.floor(clipSamples)));
    siCopy[13] = (siCopy[13] & 0xf0) | Number((sBig >> 32n) & 0x0fn);
    siCopy[14] = Number((sBig >> 24n) & 0xffn);
    siCopy[15] = Number((sBig >> 16n) & 0xffn);
    siCopy[16] = Number((sBig >> 8n) & 0xffn);
    siCopy[17] = Number(sBig & 0xffn);
    siCopy.fill(0, 18, 34);
    hdr.set(siCopy, 8);
    return hdr;
  };

  const targetSec = computeTargetClipDuration(totalDuration);
  const slices: FramedAudioSlice[] = [];
  let chunkStart = frameStarts[0].start;
  let chunkDur = 0;
  let chunkSamples = 0;
  let elapsedDur = 0;

  for (let i = 0; i < frameStarts.length; i++) {
    const f = frameStarts[i];
    const nextStart = i + 1 < frameStarts.length ? frameStarts[i + 1].start : bytes.byteLength;
    const dur = f.blockSize / sampleRate;
    const remainingAfter = totalDuration - elapsedDur;
    if (
      chunkDur > 0 &&
      chunkDur + dur > targetSec &&
      remainingAfter >= targetSec * 0.45 &&
      slices.length < MAX_AUDIO_CLIPS - 1
    ) {
      const hdr = makeFlacClipHeader(chunkSamples);
      slices.push({
        bytes: concatBytes([hdr, bytes.subarray(chunkStart, f.start)]),
        durationSeconds: chunkDur,
        stripPrefixBytes: hdr.byteLength,
      });
      chunkStart = f.start;
      chunkDur = 0;
      chunkSamples = 0;
    }
    chunkDur += dur;
    chunkSamples += f.blockSize;
    elapsedDur += dur;
    if (i === frameStarts.length - 1) {
      const hdr = makeFlacClipHeader(chunkSamples);
      slices.push({
        bytes: concatBytes([hdr, bytes.subarray(chunkStart, nextStart)]),
        durationSeconds: chunkDur,
        stripPrefixBytes: hdr.byteLength,
      });
    }
  }

  if (slices.length < 2) {
    return { ok: false, reason: 'FLAC is too short to slice into multiple partial clips.' };
  }

  return {
    ok: true,
    format: 'flac',
    extension: 'flac',
    mimeType: 'audio/flac',
    prefix: new Uint8Array(bytes.subarray(0, audioStart)),
    suffix: new Uint8Array(0),
    slices,
    totalDurationSeconds: totalDuration,
  };
}

// ---------------------------------------------------------------------------
// OGG (Vorbis / Opus) — exact page framing + Ogg CRC-32
// ---------------------------------------------------------------------------

const OGG_CRC32_TABLE = new Uint32Array(256);
(() => {
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    OGG_CRC32_TABLE[i] = r >>> 0;
  }
})();

export function computeOggPageCrc(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.byteLength; i++) {
    const b = i >= 22 && i <= 25 ? 0 : page[i];
    crc = ((crc << 8) ^ OGG_CRC32_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function patchOggPage(page: Uint8Array, seqNum: number, headerType: number): Uint8Array {
  const copy = new Uint8Array(page);
  copy[5] = headerType;
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  view.setUint32(18, seqNum >>> 0, true);
  view.setUint32(22, computeOggPageCrc(copy), true);
  return copy;
}

interface ParsedOggPage {
  start: number;
  end: number;
  headerType: number;
  granule: bigint;
  serial: number;
  seq: number;
  payloadStart: number;
}

function parseOggPages(bytes: Uint8Array): ParsedOggPage[] | null {
  const pages: ParsedOggPage[] = [];
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset < bytes.byteLength) {
    if (
      offset + 27 > bytes.byteLength ||
      bytes[offset] !== 0x4f ||
      bytes[offset + 1] !== 0x67 ||
      bytes[offset + 2] !== 0x67 ||
      bytes[offset + 3] !== 0x53 ||
      bytes[offset + 4] !== 0
    ) {
      return null;
    }
    const headerType = bytes[offset + 5];
    const granule = view.getBigInt64(offset + 6, true);
    const serial = view.getUint32(offset + 14, true);
    const seq = view.getUint32(offset + 18, true);
    const segCount = bytes[offset + 26];
    const segTableEnd = offset + 27 + segCount;
    if (segTableEnd > bytes.byteLength) return null;
    let bodyLen = 0;
    for (let i = 0; i < segCount; i++) bodyLen += bytes[offset + 27 + i];
    const end = segTableEnd + bodyLen;
    if (end > bytes.byteLength) return null;
    pages.push({
      start: offset,
      end,
      headerType,
      granule,
      serial,
      seq,
      payloadStart: segTableEnd,
    });
    offset = end;
  }
  return pages;
}

export function sliceOgg(bytes: Uint8Array, originalFilename: string): AudioSliceOutcome {
  const pages = parseOggPages(bytes);
  if (!pages || pages.length < 6) {
    return { ok: false, reason: 'Ogg stream has too few pages to slice safely.' };
  }
  const serial = pages[0].serial;
  if (pages.some((p) => p.serial !== serial)) {
    return { ok: false, reason: 'Multi-stream Ogg files are not supported for partial slicing.' };
  }

  const firstPayload = bytes.subarray(pages[0].payloadStart, pages[0].end);
  let sampleRate = 0;
  let codec: 'opus' | 'vorbis' | null = null;
  if (
    firstPayload.byteLength >= 19 &&
    String.fromCharCode(...firstPayload.subarray(0, 8)) === 'OpusHead'
  ) {
    codec = 'opus';
    sampleRate = 48000; // Opus granule positions are always in 48 kHz samples
  } else if (
    firstPayload.byteLength >= 16 &&
    firstPayload[0] === 0x01 &&
    String.fromCharCode(...firstPayload.subarray(1, 7)) === 'vorbis'
  ) {
    codec = 'vorbis';
    sampleRate = new DataView(
      firstPayload.buffer,
      firstPayload.byteOffset + 12,
      4,
    ).getUint32(0, true);
  }
  if (!codec || !sampleRate) {
    return { ok: false, reason: 'Only Ogg Vorbis and Opus audio streams can be sliced.' };
  }

  // Find header pages (all leading pages with granule <= 0)
  let headerPageCount = 0;
  while (headerPageCount < pages.length && pages[headerPageCount].granule <= 0n) {
    headerPageCount += 1;
  }
  if (headerPageCount < 2 || pages.length - headerPageCount < MIN_CLIPS_PER_FILE) {
    return { ok: false, reason: 'Ogg audio is too short to slice into multiple partial clips.' };
  }

  const headerPrefix = new Uint8Array(bytes.subarray(0, pages[headerPageCount - 1].end));
  const audioPages = pages.slice(headerPageCount);
  const lastGranule = audioPages[audioPages.length - 1].granule;
  const totalDuration = Number(lastGranule) / sampleRate;
  if (!Number.isFinite(totalDuration) || totalDuration < 1.5) {
    return { ok: false, reason: 'Ogg audio is too short to slice into multiple partial clips.' };
  }

  const targetSec = computeTargetClipDuration(totalDuration);
  const slices: FramedAudioSlice[] = [];
  let groupStartIdx = 0;
  let groupStartGranule = 0n;

  const emitGroup = (startIdx: number, endIdxInclusive: number) => {
    const groupPages = audioPages.slice(startIdx, endIdxInclusive + 1);
    const patched: Uint8Array[] = [headerPrefix];
    for (let j = 0; j < groupPages.length; j++) {
      const p = groupPages[j];
      const isLast = j === groupPages.length - 1;
      const newType = isLast ? p.headerType | 0x04 : p.headerType & ~0x04;
      patched.push(
        patchOggPage(bytes.subarray(p.start, p.end), headerPageCount + j, newType),
      );
    }
    const endGranule = groupPages[groupPages.length - 1].granule;
    const dur = Math.max(0.1, Number(endGranule - groupStartGranule) / sampleRate);
    slices.push({
      bytes: concatBytes(patched),
      durationSeconds: dur,
      stripPrefixBytes: headerPrefix.byteLength,
      oggStartSeq: groupPages[0].seq,
      oggLastHeaderType: groupPages[groupPages.length - 1].headerType,
    });
    groupStartGranule = endGranule;
  };

  for (let i = 0; i < audioPages.length; i++) {
    const p = audioPages[i];
    const nextPage = i + 1 < audioPages.length ? audioPages[i + 1] : null;
    const curDur = Number(p.granule - groupStartGranule) / sampleRate;
    const canCutAfter =
      nextPage !== null &&
      (nextPage.headerType & 0x01) === 0 && // Next page begins a fresh packet
      curDur >= targetSec &&
      slices.length < MAX_AUDIO_CLIPS - 1;
    if (canCutAfter) {
      emitGroup(groupStartIdx, i);
      groupStartIdx = i + 1;
    }
  }
  if (groupStartIdx < audioPages.length) {
    emitGroup(groupStartIdx, audioPages.length - 1);
  }

  if (slices.length < 2) {
    return { ok: false, reason: 'Ogg audio is too short to slice into multiple partial clips.' };
  }

  const lower = originalFilename.toLowerCase();
  const isOpusExt = lower.endsWith('.opus');
  return {
    ok: true,
    format: 'ogg',
    extension: isOpusExt ? 'opus' : 'ogg',
    mimeType: isOpusExt ? 'audio/opus' : 'audio/ogg',
    prefix: headerPrefix,
    suffix: new Uint8Array(0),
    slices,
    totalDurationSeconds: totalDuration,
  };
}

/** Restore original Ogg sequence numbers, headerType flags, and CRCs during lossless reassembly. */
export function restoreOggSlicePages(
  strippedAudioBytes: Uint8Array,
  startSeq: number,
  lastHeaderType: number,
): Uint8Array {
  const pages = parseOggPages(strippedAudioBytes);
  if (!pages || pages.length === 0) {
    throw new Error('Corrupted Ogg slice during reassembly.');
  }
  const restored: Uint8Array[] = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const origType = i === pages.length - 1 ? lastHeaderType : p.headerType;
    restored.push(
      patchOggPage(strippedAudioBytes.subarray(p.start, p.end), startSeq + i, origType),
    );
  }
  return concatBytes(restored);
}
