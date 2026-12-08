import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  assignSliceFileGroups,
  clampSampleCountForPackage,
  classifyFileForRandomSampling,
  computeSampleFilePosition,
  computeSuggestedSampleCount,
  estimateSuggestedSampleCount,
  extractSafeReadableBlocks,
  formatSampleTitleParts,
  guessPreviewMimeType,
  parseImageStripFilename,
  reassembleContainerFromSlices,
  reassembleRandomSampling,
  resolveSliceSourceFilenames,
  selectRandomSampleSlicesBrowser,
  sliceCbzForRandomSampling,
  sliceEpubForRandomSampling,
  sliceFilesForRandomSampling,
  splitTextIntoSlices,
  suggestSampleCountForPackage,
} from './randomSampling';
import {
  decodePngPureJs,
  encodeBmpPureJs,
  encodePngPureJs,
  isAnimatedGif,
} from './slicers/imageSlicers';
import { unzipEntries, zipEntries } from './zipArchive';

async function makeTestPng(width: number, height: number): Promise<{ png: Uint8Array; rgba: Uint8Array }> {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 7 + y * 3) & 0xff;
      rgba[idx + 1] = (y * 5 + 40) & 0xff;
      rgba[idx + 2] = ((x ^ y) * 11) & 0xff;
      rgba[idx + 3] = y % 5 === 0 ? 180 : 255;
    }
  }
  const png = await encodePngPureJs(width, height, rgba);
  return { png, rgba };
}

function makeTestWav(seconds: number, sampleRate = 8000): Uint8Array {
  const totalSamples = Math.floor(seconds * sampleRate);
  const dataSize = totalSamples * 2; // 16-bit mono
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + dataSize, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  out.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < totalSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000);
    view.setInt16(44 + i * 2, val, true);
  }
  return out;
}

describe('Phase 2.2 client-side ZIP, EPUB/CBZ slicing, reassembly & block-hash selection', () => {
  it('round-trips a real EPUB 3 archive through chapter slicing and lossless reassembly', async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8');
    const ch1Html =
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch 1</title></head><body><h1>Chapter One</h1>' +
      Array.from(
        { length: 24 },
        (_, i) =>
          `<p>Paragraph ${i + 1}: This is authentic prose written for a verifiable Hashwick ebook release that gets sliced cleanly at paragraph boundaries.</p>`,
      ).join('\n') +
      '</body></html>';
    const ch2Html =
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch 2</title></head><body><h1>Chapter Two</h1>' +
      Array.from(
        { length: 18 },
        (_, i) =>
          `<p>Chapter two paragraph ${i + 1}: Buyers can inspect randomly sampled pages chosen by the confirmed BCH block hash before paying.</p>`,
      ).join('\n') +
      '</body></html>';

    const originalEpub = await zipEntries([
      { name: 'mimetype', data: encoder.encode('application/epub+zip'), storeOnly: true },
      {
        name: 'META-INF/container.xml',
        data: encoder.encode(
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        ),
      },
      {
        name: 'OEBPS/content.opf',
        data: encoder.encode(
          '<package><manifest><item id="c1" href="ch01.xhtml"/><item id="c2" href="ch02.xhtml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
        ),
      },
      { name: 'OEBPS/style.css', data: encoder.encode('body { font-family: serif; }') },
      { name: 'OEBPS/ch01.xhtml', data: encoder.encode(ch1Html) },
      { name: 'OEBPS/ch02.xhtml', data: encoder.encode(ch2Html) },
    ]);

    const sliced = await sliceEpubForRandomSampling(originalEpub, 'hashwick-novel.epub', {
      targetSliceBytes: 1_200,
    });
    expect(sliced.containerFormat).toBe('epub');
    expect(sliced.slices.length).toBeGreaterThanOrEqual(4);
    expect(sliced.slices[0].label).toBe('hashwick-novel.epub · Page 1');
    expect(sliced.slices[sliced.slices.length - 1].label).toBe(
      `hashwick-novel.epub · Page ${sliced.slices.length}`,
    );

    // Safe inline reader extracts clean headings & paragraphs and strips scripts
    const sampleHtml = `${decoder.decode(sliced.slices[0].bytes)}<script>alert("xss")</script>`;
    const blocks = extractSafeReadableBlocks(sampleHtml);
    expect(blocks[0]).toEqual({ kind: 'heading', text: 'Chapter One' });
    expect(blocks.some((b) => b.text.includes('Paragraph 1:'))).toBe(true);
    expect(blocks.some((b) => b.text.includes('alert'))).toBe(false);

    // Reassemble all slices + container-shell back into a valid EPUB 3 archive
    const sliceMap = new Map(sliced.slices.map((s) => [s.id, s.bytes]));
    const reassembled = await reassembleContainerFromSlices(sliced.containerShell.bytes, sliceMap);
    expect(reassembled.filename).toBe('hashwick-novel.epub');
    expect(reassembled.mimeType).toBe('application/epub+zip');

    // Verify lossless chapter content & static assets
    const unpacked = await unzipEntries(reassembled.bytes);
    expect(decoder.decode(unpacked.get('mimetype')!)).toBe('application/epub+zip');
    expect(decoder.decode(unpacked.get('OEBPS/style.css')!)).toBe('body { font-family: serif; }');
    expect(decoder.decode(unpacked.get('OEBPS/ch01.xhtml')!)).toBe(ch1Html);
    expect(decoder.decode(unpacked.get('OEBPS/ch02.xhtml')!)).toBe(ch2Html);
  });

  it('round-trips a CBZ comic archive through image page slicing and lossless reassembly', async () => {
    const encoder = new TextEncoder();
    const page1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const page2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
    const page10 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 10, 11, 12]);
    const comicInfo = encoder.encode('<ComicInfo><Title>Issue #1</Title></ComicInfo>');

    const originalCbz = await zipEntries([
      { name: 'ComicInfo.xml', data: comicInfo },
      { name: 'page10.jpg', data: page10 },
      { name: 'page2.jpg', data: page2 },
      { name: 'page1.jpg', data: page1 },
    ]);

    const sliced = await sliceCbzForRandomSampling(originalCbz, 'issue-01.cbz');
    expect(sliced.containerFormat).toBe('cbz');
    // Natural numeric sort: page1, page2, page10
    expect(sliced.slices.map((s) => s.filename)).toEqual(['page1.jpg', 'page2.jpg', 'page10.jpg']);

    const sliceMap = new Map(sliced.slices.map((s) => [s.id, s.bytes]));
    const reassembled = await reassembleContainerFromSlices(sliced.containerShell.bytes, sliceMap);
    const unpacked = await unzipEntries(reassembled.bytes);
    expect(Array.from(unpacked.get('page1.jpg')!)).toEqual(Array.from(page1));
    expect(Array.from(unpacked.get('page2.jpg')!)).toEqual(Array.from(page2));
    expect(Array.from(unpacked.get('page10.jpg')!)).toEqual(Array.from(page10));
    expect(new TextDecoder().decode(unpacked.get('ComicInfo.xml')!)).toContain('Issue #1');
  });

  it('browser block-hash selector is deterministic and defeats byte-skew attacks', () => {
    const blockHash = '000000000000000002a9f4c8e1d7b3a560f9c2e4a7d183b5c9e0142738495a6b';
    const slices = [
      ...Array.from({ length: 50 }, (_, i) => ({ id: `tiny-${i}`, plaintextSizeBytes: 100 })),
      { id: 'giant-fake', plaintextSizeBytes: 5_000_000 },
    ];
    const picked = selectRandomSampleSlicesBrowser({
      anchorBlockHash: blockHash,
      listingId: 'book-1',
      slices,
      sampleCount: 3,
    });
    expect(picked.length).toBe(3);
    expect(picked.some((s) => s.artifactId === 'giant-fake')).toBe(true);
  });

  it('classifies slice filenames into readable preview MIME types across audio, video, image, PDF, and text', () => {
    expect(guessPreviewMimeType('slice-001.html')).toBe('text/html');
    expect(guessPreviewMimeType('page-001.jpg')).toBe('image/jpeg');
    expect(guessPreviewMimeType('f0-imgstrip-01of12-y0-h20-100x240.png')).toBe('image/png');
    expect(guessPreviewMimeType('f0-audio-001.mp3')).toBe('audio/mpeg');
    expect(guessPreviewMimeType('f0-audio-001.wav')).toBe('audio/wav');
    expect(guessPreviewMimeType('f0-audio-001.flac')).toBe('audio/flac');
    expect(guessPreviewMimeType('f0-audio-001.ogg')).toBe('audio/ogg');
    expect(guessPreviewMimeType('f0-video-001.mp4')).toBe('video/mp4');
    expect(guessPreviewMimeType('f0-video-001.webm')).toBe('video/webm');
    expect(guessPreviewMimeType('f0-pdf-001.pdf')).toBe('application/pdf');
    expect(guessPreviewMimeType('notes-text-001.txt')).toBe('text/plain');
    expect(guessPreviewMimeType('app-bin-001.bin')).toBe('application/octet-stream');
  });

  it('splits PNG images into horizontal bars, excludes incompatible binaries from random slices, and reassembles everything losslessly', async () => {
    const encoder = new TextEncoder();
    const text = Array.from(
      { length: 80 },
      (_, i) => `Line ${i + 1}: verifiable prose spanning multiple readable text lines.`,
    ).join('\n');
    const { png, rgba } = await makeTestPng(80, 160);
    const binary = new Uint8Array(64_000);
    for (let i = 0; i < binary.length; i++) binary[i] = i % 251;

    const sliced = await sliceFilesForRandomSampling([
      { filename: 'notes.md', mimeType: 'text/markdown', bytes: encoder.encode(text) },
      { filename: 'artwork.png', mimeType: 'image/png', bytes: png },
      { filename: 'project.psd', mimeType: 'application/octet-stream', bytes: binary },
    ]);

    expect(sliced.containerFormat).toBe('bundle');
    expect(sliced.sourceFiles.map((f) => f.filename)).toEqual([
      'notes.md',
      'artwork.png',
      'project.psd',
    ]);

    // Text splits into multiple partial slices (never 1 whole file)
    expect(sliced.slices.filter((s) => s.id.startsWith('f0-text-')).length).toBeGreaterThanOrEqual(2);

    // PNG splits into 9 horizontal bands grouped into 3 interleaved 3-band slices (never the whole image)
    const imgStrips = sliced.slices.filter((s) => s.id.startsWith('f1-imgstrip-'));
    expect(imgStrips.length).toBe(3);
    const parsedLayout = parseImageStripFilename(imgStrips[0].filename);
    expect(parsedLayout).not.toBeNull();
    expect(parsedLayout!.width).toBe(80);
    expect(parsedLayout!.height).toBe(160);
    expect(parsedLayout!.stripCount).toBe(3);
    expect(parsedLayout!.totalBands).toBe(9);
    expect(parsedLayout!.bands.map((b) => b.bandIndex)).toEqual([0, 3, 6]);

    // Legacy single-band imgstrip filenames remain supported for older listings
    const legacyLayout = parseImageStripFilename('f0-imgstrip-01of12-y0-h20-100x240.png');
    expect(legacyLayout).not.toBeNull();
    expect(legacyLayout!.totalBands).toBe(12);
    expect(legacyLayout!.bands).toEqual([{ bandIndex: 0, y: 0, height: 20, srcY: 0 }]);

    // Incompatible PSD is NOT in slices[], sits encrypted in extraArtifacts[], and is marked unsupported!
    expect(sliced.slices.some((s) => s.id.startsWith('f2-'))).toBe(false);
    expect(sliced.extraArtifacts.map((a) => a.id)).toEqual(['f2-raw']);
    expect(sliced.fileStatuses).toEqual([
      expect.objectContaining({ filename: 'notes.md', sampled: true, kind: 'text' }),
      expect.objectContaining({ filename: 'artwork.png', sampled: true, kind: 'image-bars', sliceCount: 3 }),
      expect.objectContaining({ filename: 'project.psd', sampled: false, kind: 'unsupported', sliceCount: 0 }),
    ]);

    // Reassembly decrypts all slices + extraArtifacts and restores pixel-identical PNG + exact PSD!
    const allArtifacts = new Map([
      ...sliced.slices.map((s) => [s.id, s.bytes] as const),
      ...sliced.extraArtifacts.map((a) => [a.id, a.bytes] as const),
    ]);
    const rebuilt = await reassembleRandomSampling(sliced.containerShell.bytes, allArtifacts);
    expect(rebuilt.mimeType).toBe('application/zip');
    const unpacked = await unzipEntries(rebuilt.bytes);
    expect(new TextDecoder().decode(unpacked.get('notes.md')!)).toBe(text);
    expect(Array.from(unpacked.get('project.psd')!)).toEqual(Array.from(binary));

    const rebuiltPng = await decodePngPureJs(unpacked.get('artwork.png')!);
    expect(rebuiltPng).not.toBeNull();
    expect(rebuiltPng!.width).toBe(80);
    expect(rebuiltPng!.height).toBe(160);
    expect(Array.from(rebuiltPng!.rgba)).toEqual(Array.from(rgba));
  });

  it('slices WAV audio into playable clips, returns single file directly, and reassembles bit-for-bit', async () => {
    const wavBytes = makeTestWav(12, 8000);
    const sliced = await sliceFilesForRandomSampling([
      { filename: 'demo.wav', mimeType: 'audio/wav', bytes: wavBytes },
    ]);
    expect(sliced.containerFormat).toBe('bundle');
    expect(sliced.slices.length).toBeGreaterThanOrEqual(3);
    // Every slice starts with a valid standalone RIFF/WAVE header!
    for (const s of sliced.slices) {
      expect(s.filename.endsWith('.wav')).toBe(true);
      expect(String.fromCharCode(...s.bytes.subarray(0, 4))).toBe('RIFF');
      expect(String.fromCharCode(...s.bytes.subarray(8, 12))).toBe('WAVE');
    }
    // Single-file sample cap never reveals more than half the clips
    expect(clampSampleCountForPackage(15, sliced)).toBeLessThanOrEqual(
      Math.floor(sliced.slices.length / 2),
    );

    const rebuilt = await reassembleRandomSampling(
      sliced.containerShell.bytes,
      new Map(sliced.slices.map((s) => [s.id, s.bytes])),
    );
    expect(rebuilt.filename).toBe('demo.wav');
    expect(rebuilt.mimeType).toBe('audio/wav');
    expect(Buffer.compare(Buffer.from(rebuilt.bytes), Buffer.from(wavBytes))).toBe(0);
  });

  it('slices BMP images into lossless horizontal PNG strips and reassembles pixel-identical BMP', async () => {
    const width = 64;
    const height = 96;
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = (i * 3) & 0xff;
      rgba[i * 4 + 1] = (i * 5) & 0xff;
      rgba[i * 4 + 2] = (i * 7) & 0xff;
      rgba[i * 4 + 3] = 255;
    }
    const bmp = encodeBmpPureJs(width, height, rgba, 24);
    const sliced = await sliceFilesForRandomSampling([
      { filename: 'sprite.bmp', mimeType: 'image/bmp', bytes: bmp },
    ]);
    expect(sliced.slices.length).toBe(3);
    const rebuilt = await reassembleRandomSampling(
      sliced.containerShell.bytes,
      new Map(sliced.slices.map((s) => [s.id, s.bytes])),
    );
    expect(rebuilt.filename).toBe('sprite.bmp');
    expect(Buffer.compare(Buffer.from(rebuilt.bytes), Buffer.from(bmp))).toBe(0);
  });

  it('slices multi-page PDFs by page and excludes single-page PDFs so whole files are never leaked', async () => {
    const multiDoc = await PDFDocument.create();
    for (let i = 0; i < 4; i++) multiDoc.addPage([400, 600]);
    const multiBytes = await multiDoc.save();

    const singleDoc = await PDFDocument.create();
    singleDoc.addPage([400, 600]);
    const singleBytes = await singleDoc.save();

    const sliced = await sliceFilesForRandomSampling([
      { filename: 'manual.pdf', mimeType: 'application/pdf', bytes: multiBytes },
      { filename: 'flyer.pdf', mimeType: 'application/pdf', bytes: singleBytes },
    ]);

    expect(sliced.slices.length).toBe(4);
    expect(sliced.slices.every((s) => s.filename.endsWith('.pdf'))).toBe(true);
    expect(sliced.extraArtifacts.map((a) => a.filename)).toEqual(['flyer.pdf']);
    expect(sliced.fileStatuses[1]).toEqual(
      expect.objectContaining({ filename: 'flyer.pdf', sampled: false, kind: 'unsupported' }),
    );

    const allArtifacts = new Map([
      ...sliced.slices.map((s) => [s.id, s.bytes] as const),
      ...sliced.extraArtifacts.map((a) => [a.id, a.bytes] as const),
    ]);
    const rebuilt = await reassembleRandomSampling(sliced.containerShell.bytes, allArtifacts);
    const unpacked = await unzipEntries(rebuilt.bytes);
    const reloadedMulti = await PDFDocument.load(unpacked.get('manual.pdf')!);
    expect(reloadedMulti.getPageCount()).toBe(4);
    expect(Buffer.compare(Buffer.from(unpacked.get('flyer.pdf')!), Buffer.from(singleBytes))).toBe(0);
  });

  it('respects manual full-file previews and excludes them from random sampling', async () => {
    const wav1 = makeTestWav(10, 8000);
    const wav2 = makeTestWav(10, 8000);
    const sliced = await sliceFilesForRandomSampling([
      { filename: 'track1.wav', mimeType: 'audio/wav', bytes: wav1, manualPreview: true },
      { filename: 'track2.wav', mimeType: 'audio/wav', bytes: wav2, manualPreview: false },
    ]);
    expect(sliced.slices.every((s) => s.id.startsWith('f1-'))).toBe(true);
    expect(sliced.extraArtifacts).toHaveLength(1);
    expect(sliced.extraArtifacts[0].provableSample).toBe(true);
    expect(sliced.fileStatuses[0]).toEqual(
      expect.objectContaining({ filename: 'track1.wav', sampled: false, kind: 'manual-preview' }),
    );
  });

  it('detects animated GIFs and classifies incompatible formats accurately', () => {
    // Minimal 2-frame GIF89a header + 2 Image Descriptors (0x2C)
    const animGif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x02, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, // 2x2, no GCT
      0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 0, // frame 1
      0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 0, // frame 2
      0x3b,
    ]);
    expect(isAnimatedGif(animGif)).toBe(true);
    expect(classifyFileForRandomSampling('archive.zip', 'application/zip').compatible).toBe(false);
    expect(classifyFileForRandomSampling('vector.svg', 'image/svg+xml').compatible).toBe(false);
    expect(classifyFileForRandomSampling('song.mp3', 'audio/mpeg').kind).toBe('audio');
    expect(classifyFileForRandomSampling('movie.mp4', 'video/mp4').kind).toBe('video');
    expect(classifyFileForRandomSampling('painting.png', 'image/png').kind).toBe('image-bars');
    expect(classifyFileForRandomSampling('tiny.txt', 'text/plain', 40).compatible).toBe(false);
  });

  it('rebuilds an EPUB that sits inside a multi-file bundle alongside an incompatible file', async () => {
    const encoder = new TextEncoder();
    const chapter =
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch 1</title></head><body><h1>Bundled Chapter</h1>' +
      Array.from(
        { length: 40 },
        (_, i) =>
          `<p>Paragraph ${i + 1}: bundled ebook prose that must survive slicing and namespaced shell storage intact.</p>`,
      ).join('\n') +
      '</body></html>';
    const book = await zipEntries([
      { name: 'mimetype', data: encoder.encode('application/epub+zip'), storeOnly: true },
      {
        name: 'META-INF/container.xml',
        data: encoder.encode(
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        ),
      },
      {
        name: 'OEBPS/content.opf',
        data: encoder.encode(
          '<package><manifest><item id="c1" href="ch01.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        ),
      },
      { name: 'OEBPS/ch01.xhtml', data: encoder.encode(chapter) },
    ]);
    const extraBlob = new Uint8Array([9, 8, 7]);

    const sliced = await sliceFilesForRandomSampling([
      { filename: 'book.epub', mimeType: 'application/epub+zip', bytes: book },
      { filename: 'bonus.bin', mimeType: 'application/octet-stream', bytes: extraBlob },
    ]);
    expect(sliced.containerFormat).toBe('bundle');

    const allArtifacts = new Map([
      ...sliced.slices.map((s) => [s.id, s.bytes] as const),
      ...sliced.extraArtifacts.map((a) => [a.id, a.bytes] as const),
    ]);
    const rebuilt = await reassembleRandomSampling(sliced.containerShell.bytes, allArtifacts);
    const unpacked = await unzipEntries(rebuilt.bytes);
    const rebuiltEpub = unpacked.get('book.epub');
    expect(rebuiltEpub).toBeTruthy();
    const epubEntries = await unzipEntries(rebuiltEpub!);
    expect(new TextDecoder().decode(epubEntries.get('mimetype')!)).toBe('application/epub+zip');
    expect(new TextDecoder().decode(epubEntries.get('OEBPS/ch01.xhtml')!)).toBe(chapter);
    expect(Array.from(unpacked.get('bonus.bin')!)).toEqual([9, 8, 7]);
  });

  it('gives each file equal odds in per-file mode, picks distinct files first, and caps image reveals to 3 of 9 bands', async () => {
    const encoder = new TextEncoder();
    const wavBytes = makeTestWav(12, 8000); // large audio
    const { png } = await makeTestPng(90, 180); // smaller PNG (3 interleaved slices)
    const text = Array.from(
      { length: 60 },
      (_, i) => `Line ${i + 1}: lyric line for mixed album equal-per-file test.`,
    ).join('\n');

    const sliced = await sliceFilesForRandomSampling([
      { filename: 'track.wav', mimeType: 'audio/wav', bytes: wavBytes },
      { filename: 'cover.png', mimeType: 'image/png', bytes: png },
      { filename: 'lyrics.txt', mimeType: 'text/plain', bytes: encoder.encode(text) },
    ]);

    const fileGroups = assignSliceFileGroups(
      sliced.slices.map((s) => s.id),
      sliced.fileStatuses,
    );
    const sliceInputs = sliced.slices.map((s, idx) => ({
      id: s.id,
      plaintextSizeBytes: s.bytes.byteLength,
      fileGroup: fileGroups[idx],
    }));

    const blockHash = '000000000000000002a9f4c8e1d7b3a560f9c2e4a7d183b5c9e0142738495a6b';
    const picked3 = selectRandomSampleSlicesBrowser({
      anchorBlockHash: blockHash,
      listingId: 'mixed-release',
      slices: sliceInputs,
      sampleCount: 3,
      selectionMode: 'per-file',
    });

    // With 3 samples across 3 files, all 3 files get 1 pick regardless of huge WAV vs tiny TXT
    expect(picked3.length).toBe(3);
    expect(picked3.filter((s) => s.artifactId.startsWith('f0-')).length).toBe(1);
    expect(picked3.filter((s) => s.artifactId.startsWith('f1-')).length).toBe(1);
    expect(picked3.filter((s) => s.artifactId.startsWith('f2-')).length).toBe(1);

    // Even at high sampleCount, the 3-slice image is capped at 1 slice (3 of 9 bands)
    const maxSafe = clampSampleCountForPackage(15, sliced);
    const pickedMax = selectRandomSampleSlicesBrowser({
      anchorBlockHash: blockHash,
      listingId: 'mixed-release',
      slices: sliceInputs,
      sampleCount: maxSafe,
      selectionMode: 'per-file',
    });
    expect(pickedMax.length).toBe(maxSafe);
    expect(pickedMax.filter((s) => s.artifactId.startsWith('f1-')).length).toBe(1);
  });

  it('suggests sensible default sample counts scaled to release size (~5% target, 1..3, never 0)', () => {
    // 1 single 3-minute MP3 (~10 slices) -> 1 sample, NOT 3 (~30%)
    expect(computeSuggestedSampleCount(10, 5)).toBe(1);
    // 1 single image (3 slices, maxSafe 1) -> 1 sample
    expect(computeSuggestedSampleCount(3, 1)).toBe(1);
    // Never suggests zero, even for empty/unknown packages
    expect(computeSuggestedSampleCount(0, 0)).toBe(1);
    // 1 longer 6-min track / 20-page PDF (20 slices) -> 1 sample (~5%)
    expect(computeSuggestedSampleCount(20, 10)).toBe(1);
    // 3-track EP (~35 slices) -> 2 samples (~5.7%)
    expect(computeSuggestedSampleCount(35, 15)).toBe(2);
    // 10-track album (~115 slices) -> capped at 3 samples
    expect(computeSuggestedSampleCount(115, 15)).toBe(3);

    // Pre-slice size-based estimator matches real-world expectations
    const singleMp3 = estimateSuggestedSampleCount([
      { filename: 'single.mp3', mimeType: 'audio/mpeg', sizeBytes: 4_500_000 },
    ]);
    expect(singleMp3.suggestedCount).toBe(1);

    const tenTrackAlbum = estimateSuggestedSampleCount(
      Array.from({ length: 10 }, (_, i) => ({
        filename: `track-${i + 1}.mp3`,
        mimeType: 'audio/mpeg',
        sizeBytes: 5_000_000,
      })),
    );
    expect(tenTrackAlbum.suggestedCount).toBe(3);

    const tenImagePack = estimateSuggestedSampleCount(
      Array.from({ length: 10 }, (_, i) => ({
        filename: `art-${i + 1}.png`,
        mimeType: 'image/png',
        sizeBytes: 1_200_000,
      })),
    );
    expect(tenImagePack.suggestedCount).toBe(2);
    expect(tenImagePack.maxSafe).toBe(10);

    // Exact package helper honors per-file 50% cap
    const singleImagePkg = {
      slices: [0, 1, 2].map((i) => ({
        id: `f0-imgbands-${i + 1}of3`,
        label: '',
        filename: '',
        mimeType: 'image/png',
        bytes: new Uint8Array(100),
      })),
      fileStatuses: [
        {
          filename: 'cover.png',
          mimeType: 'image/png',
          kind: 'image-bars' as const,
          sampled: true,
          sliceCount: 3,
        },
      ],
    };
    expect(suggestSampleCountForPackage(singleImagePkg)).toBe(1);
  });

  it('keeps short and unwrapped Markdown samples around ~10% and caps medium text slices near 2.5 KB losslessly', async () => {
    const encoder = new TextEncoder();

    // Below 480-byte threshold is excluded so tiny notes are never fragmented or leaked
    expect(classifyFileForRandomSampling('short.md', 'text/markdown', 300).compatible).toBe(false);
    expect(classifyFileForRandomSampling('short.md', 'text/markdown', 500).compatible).toBe(true);

    // 1. Short ~4 KB Markdown post with unwrapped long paragraphs (4 paragraphs, no soft line wraps)
    const unwrappedParagraph =
      'Markdown writers routinely write entire paragraphs on a single line without hard line breaks. ' +
      'If a slicer only splits on newlines, a four-paragraph essay collapses into four giant chunks and leaks a quarter of the work! ' +
      'Splitting oversized lines cleanly at sentence or word boundaries keeps each random excerpt concise and readable. ' +
      'Buyers still get genuine prose to verify quality, while sellers keep roughly ninety percent private. ';
    const unwrappedMd = [
      '# Field Notes on Atomic Digital Delivery\n\n',
      unwrappedParagraph.repeat(3).trimEnd() + '\n\n',
      unwrappedParagraph.repeat(3).trimEnd() + '\n\n',
      unwrappedParagraph.repeat(3).trimEnd() + '\n',
    ].join('');
    const unwrappedBytes = encoder.encode(unwrappedMd);
    expect(unwrappedBytes.byteLength).toBeGreaterThan(3_500);
    expect(unwrappedBytes.byteLength).toBeLessThan(6_000);

    const unwrappedSlices = splitTextIntoSlices(unwrappedMd);
    expect(unwrappedSlices.length).toBeGreaterThanOrEqual(8);
    expect(unwrappedSlices.length).toBeLessThanOrEqual(14);
    expect(unwrappedSlices.join('')).toBe(unwrappedMd);
    for (const s of unwrappedSlices) {
      expect(encoder.encode(s).byteLength).toBeLessThanOrEqual(
        Math.ceil(unwrappedBytes.byteLength * 0.16),
      );
    }

    // Full end-to-end slice + reassembly on the Markdown file preserves every byte
    const slicedMd = await sliceFilesForRandomSampling([
      { filename: 'essay.md', mimeType: 'text/markdown', bytes: unwrappedBytes },
    ]);
    expect(slicedMd.slices.length).toBe(unwrappedSlices.length);
    const rebuiltMd = await reassembleRandomSampling(
      slicedMd.containerShell.bytes,
      new Map(slicedMd.slices.map((s) => [s.id, s.bytes])),
    );
    expect(new TextDecoder().decode(rebuiltMd.bytes)).toBe(unwrappedMd);

    // 2. Medium ~32 KB Markdown guide caps individual slices near ~2.5 KB (not 8 KB)
    const mediumMd = Array.from(
      { length: 400 },
      (_, i) => `## Section ${i + 1}\nVerifiable markdown prose line number ${i + 1} with realistic words.\n`,
    ).join('');
    const mediumSlices = splitTextIntoSlices(mediumMd);
    expect(mediumSlices.join('')).toBe(mediumMd);
    expect(mediumSlices.length).toBeGreaterThanOrEqual(12);
    for (const s of mediumSlices) {
      expect(encoder.encode(s).byteLength).toBeLessThanOrEqual(3_200);
    }

    // 3. Single-line minified content with multi-byte UTF-8 / emoji splits losslessly by code points
    const minified = `{"items":[${Array.from({ length: 40 }, (_, i) => `"🚀item_${i}_café"`).join(',')}]}`;
    const minifiedSlices = splitTextIntoSlices(minified);
    expect(minifiedSlices.length).toBeGreaterThanOrEqual(4);
    expect(minifiedSlices.join('')).toBe(minified);
  });

  it('computes accurate per-file byte-weighted sample positions for the progress bar', () => {
    const slices = [
      { id: 'f0-a', plaintextSizeBytes: 100, fileGroup: 'file-0' },
      { id: 'f0-b', plaintextSizeBytes: 300, fileGroup: 'file-0' },
      { id: 'f0-c', plaintextSizeBytes: 600, fileGroup: 'file-0' },
      { id: 'f1-a', plaintextSizeBytes: 250, fileGroup: 'file-1' },
      { id: 'f1-b', plaintextSizeBytes: 750, fileGroup: 'file-1' },
    ];

    expect(computeSampleFilePosition(slices, 'f0-b')).toEqual({
      sliceIndexInFile: 1,
      totalSlicesInFile: 3,
      startFraction: 0.1,
      widthFraction: 0.3,
    });
    expect(computeSampleFilePosition(slices, 'f1-b')).toEqual({
      sliceIndexInFile: 1,
      totalSlicesInFile: 2,
      startFraction: 0.25,
      widthFraction: 0.75,
    });
    expect(computeSampleFilePosition(slices, 'missing')).toBeUndefined();
  });

  it('formats sample title parts cleanly for both new and legacy labels', () => {
    // New unified format
    expect(
      formatSampleTitleParts('Kokoro - Soseki Natsume.epub · Page 66', 'Kokoro - Soseki Natsume.epub'),
    ).toEqual({
      primary: 'Kokoro - Soseki Natsume.epub',
      detail: 'Page 66',
    });

    // Legacy EPUB title with internal XHTML spine ID
    expect(
      formatSampleTitleParts('Page 66 · sose_9781101195819_oeb_c43_r1', 'Kokoro - Soseki Natsume.epub'),
    ).toEqual({
      primary: 'Kokoro - Soseki Natsume.epub',
      detail: 'Page 66',
    });

    // Legacy EPUB title without fallback filename still drops internal spine ID
    expect(formatSampleTitleParts('Page 66 · sose_9781101195819_oeb_c43_r1')).toEqual({
      primary: 'Page 66',
    });

    // Legacy CBZ title without filename
    expect(formatSampleTitleParts('Page 12', 'Issue 01.cbz')).toEqual({
      primary: 'Issue 01.cbz',
      detail: 'Page 12',
    });

    // Legacy extensionless PDF / audio / text labels upgraded to full filename + capitalized part
    expect(formatSampleTitleParts('Guide · pages 12–13', 'Guide.pdf')).toEqual({
      primary: 'Guide.pdf',
      detail: 'Pages 12–13',
    });
    expect(formatSampleTitleParts('Track 01 · clip 2 (18s)', 'Track 01.mp3')).toEqual({
      primary: 'Track 01.mp3',
      detail: 'Clip 2 (18s)',
    });
    expect(formatSampleTitleParts('README · excerpt 3', 'README.md')).toEqual({
      primary: 'README.md',
      detail: 'Excerpt 3',
    });

    // Filenames containing the middle dot stay intact
    expect(
      formatSampleTitleParts('Part A · Part B.epub · Page 5', 'Part A · Part B.epub'),
    ).toEqual({
      primary: 'Part A · Part B.epub',
      detail: 'Page 5',
    });
  });

  it('maps slice IDs back to source filenames from fileStatuses or single-file fallback', () => {
    const byStatus = resolveSliceSourceFilenames(
      ['f0-slice-001', 'f0-slice-002', 'f1-page-001'],
      [
        { filename: 'Kokoro - Soseki Natsume.epub', sampled: true, sliceCount: 2 },
        { filename: 'bonus.zip', sampled: false, sliceCount: 0 },
        { filename: 'Issue 01.cbz', sampled: true, sliceCount: 1 },
      ],
    );
    expect(byStatus.get('f0-slice-001')).toBe('Kokoro - Soseki Natsume.epub');
    expect(byStatus.get('f0-slice-002')).toBe('Kokoro - Soseki Natsume.epub');
    expect(byStatus.get('f1-page-001')).toBe('Issue 01.cbz');

    const byFallback = resolveSliceSourceFilenames(
      ['slice-001', 'slice-002'],
      undefined,
      'Kokoro - Soseki Natsume.epub',
    );
    expect(byFallback.get('slice-001')).toBe('Kokoro - Soseki Natsume.epub');
    expect(byFallback.get('slice-002')).toBe('Kokoro - Soseki Natsume.epub');
  });
});
