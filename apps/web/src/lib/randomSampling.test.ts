import { describe, expect, it } from 'vitest';
import {
  extractSafeReadableBlocks,
  reassembleContainerFromSlices,
  selectRandomSampleSlicesBrowser,
  sliceCbzForRandomSampling,
  sliceEpubForRandomSampling,
} from './randomSampling';
import { unzipEntries, zipEntries } from './zipArchive';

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
    expect(sliced.slices[0].label).toContain('ch01');
    expect(sliced.slices[sliced.slices.length - 1].label).toContain('ch02');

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
      spoilerWindowPercent: 100,
    });
    expect(picked.length).toBe(3);
    expect(picked.some((s) => s.artifactId === 'giant-fake')).toBe(true);
  });
});
