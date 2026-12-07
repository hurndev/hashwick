// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reassembleRandomSampling, sliceFilesForRandomSampling } from '../randomSampling';

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const FFMPEG_AVAILABLE = hasFfmpeg();

function probeDuration(filePath: string): number {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
    { encoding: 'utf8' },
  ).trim();
  return Number(out);
}

function assertCleanDecode(filePath: string): void {
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', filePath, '-f', 'null', '-'], {
    stdio: 'pipe',
  });
}

describe.skipIf(!FFMPEG_AVAILABLE)('Real ffmpeg/ffprobe verification of audio & video slicers', () => {
  let workDir = '';

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'hashwick-slicers-'));
  });

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  async function verifyFormat(params: {
    name: string;
    mimeType: string;
    ffmpegArgs: string[];
    expectBitExact: boolean;
    expectedKind: 'audio' | 'video';
    minTotalDurationSec: number;
  }) {
    const srcPath = join(workDir, params.name);
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...params.ffmpegArgs, srcPath], {
      stdio: 'pipe',
    });
    const srcBytes = new Uint8Array(readFileSync(srcPath));

    const pkg = await sliceFilesForRandomSampling([
      { filename: params.name, mimeType: params.mimeType, bytes: srcBytes },
    ]);

    expect(pkg.slices.length).toBeGreaterThanOrEqual(3);
    expect(pkg.fileStatuses).toEqual([
      expect.objectContaining({
        filename: params.name,
        sampled: true,
        kind: params.expectedKind,
        sliceCount: pkg.slices.length,
      }),
    ]);

    // Verify EVERY single emitted slice is an independently playable, error-free media file!
    for (let i = 0; i < pkg.slices.length; i++) {
      const slice = pkg.slices[i];
      const slicePath = join(workDir, `slice-${i}-${slice.filename}`);
      writeFileSync(slicePath, slice.bytes);
      assertCleanDecode(slicePath);
      const dur = probeDuration(slicePath);
      expect(dur).toBeGreaterThan(0.5);
    }

    // Reassemble and verify lossless reconstruction!
    const sliceMap = new Map(pkg.slices.map((s) => [s.id, s.bytes] as const));
    const rebuilt = await reassembleRandomSampling(pkg.containerShell.bytes, sliceMap);
    expect(rebuilt.filename).toBe(params.name);

    const outPath = join(workDir, `rebuilt-${params.name}`);
    writeFileSync(outPath, rebuilt.bytes);
    assertCleanDecode(outPath);
    const outDur = probeDuration(outPath);
    expect(outDur).toBeGreaterThanOrEqual(params.minTotalDurationSec);

    if (params.expectBitExact) {
      expect(Buffer.compare(Buffer.from(rebuilt.bytes), Buffer.from(srcBytes))).toBe(0);
    }
  }

  it('MP3 (with ID3v2/v1 tags): frame-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'track.mp3',
      mimeType: 'audio/mpeg',
      ffmpegArgs: [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
        '-metadata', 'title=Hashwick Test Track',
        '-c:a', 'libmp3lame', '-b:a', '128k',
      ],
      expectBitExact: true,
      expectedKind: 'audio',
      minTotalDurationSec: 11.5,
    });
  });

  it('WAV (PCM): sample-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'stem.wav',
      mimeType: 'audio/wav',
      ffmpegArgs: ['-f', 'lavfi', '-i', 'sine=frequency=523:duration=10', '-ar', '44100', '-ac', '2'],
      expectBitExact: true,
      expectedKind: 'audio',
      minTotalDurationSec: 9.5,
    });
  });

  it('FLAC: CRC-verified frame-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'lossless.flac',
      mimeType: 'audio/flac',
      ffmpegArgs: ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=10', '-c:a', 'flac'],
      expectBitExact: true,
      expectedKind: 'audio',
      minTotalDurationSec: 9.5,
    });
  });

  it('OGG Vorbis: page-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'ambient.ogg',
      mimeType: 'audio/ogg',
      ffmpegArgs: ['-f', 'lavfi', '-i', 'sine=frequency=262:duration=12', '-c:a', 'libvorbis', '-q:a', '3'],
      expectBitExact: true,
      expectedKind: 'audio',
      minTotalDurationSec: 11.5,
    });
  });

  it('Opus: page-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'podcast.opus',
      mimeType: 'audio/opus',
      ffmpegArgs: ['-f', 'lavfi', '-i', 'sine=frequency=392:duration=12', '-c:a', 'libopus', '-b:a', '64k'],
      expectBitExact: true,
      expectedKind: 'audio',
      minTotalDurationSec: 11.5,
    });
  });

  it('AAC ADTS: frame-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'loop.aac',
      mimeType: 'audio/aac',
      ffmpegArgs: ['-f', 'lavfi', '-i', 'sine=frequency=660:duration=10', '-c:a', 'aac', '-b:a', '128k', '-f', 'adts'],
      expectBitExact: true,
      expectedKind: 'audio',
      minTotalDurationSec: 9.5,
    });
  });

  it('M4A (MP4 AAC audio): lossless fMP4 playable clips + clean full reassembly', async () => {
    await verifyFormat({
      name: 'album.m4a',
      mimeType: 'audio/mp4',
      ffmpegArgs: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:a', 'aac', '-b:a', '128k'],
      expectBitExact: false,
      expectedKind: 'audio',
      minTotalDurationSec: 11.5,
    });
  });

  it('MP4 (H.264 video + AAC audio): keyframe-aligned playable clips + lossless fMP4 reassembly', async () => {
    await verifyFormat({
      name: 'course.mp4',
      mimeType: 'video/mp4',
      ffmpegArgs: [
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=12',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-shortest',
      ],
      expectBitExact: false,
      expectedKind: 'video',
      minTotalDurationSec: 11.5,
    });
  });

  it('WebM (VP8 video + Opus audio): cluster-aligned playable clips + bit-for-bit reassembly', async () => {
    await verifyFormat({
      name: 'reel.webm',
      mimeType: 'video/webm',
      ffmpegArgs: [
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=12',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
        '-c:v', 'libvpx', '-g', '24', '-deadline', 'realtime', '-b:v', '200k',
        '-c:a', 'libopus', '-b:a', '64k', '-shortest',
      ],
      expectBitExact: true,
      expectedKind: 'video',
      minTotalDurationSec: 11.0,
    });
  });
});
