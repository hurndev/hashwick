// Client-side PDF page-level slicer & reassembler via pdf-lib.
// Requires at least 2 pages so a single-page PDF is never revealed whole.

import { PDFDocument } from 'pdf-lib';
import type { SlicerFailure } from './audioSlicers';

export interface PdfSlice {
  pageStart: number; // 1-based inclusive
  pageEnd: number; // 1-based inclusive
  bytes: Uint8Array;
}

export interface PdfSliceResult {
  ok: true;
  pageCount: number;
  slices: PdfSlice[];
}

export type PdfSliceOutcome = PdfSliceResult | SlicerFailure;

const MAX_PDF_SLICES = 256;

export async function slicePdfByPages(bytes: Uint8Array): Promise<PdfSliceOutcome> {
  let src: PDFDocument;
  try {
    src = await PDFDocument.load(bytes, { ignoreEncryption: false });
  } catch {
    return {
      ok: false,
      reason: 'Encrypted or unreadable PDF cannot be sliced into sample pages.',
    };
  }

  const pageCount = src.getPageCount();
  if (pageCount < 2) {
    return {
      ok: false,
      reason: 'Single-page PDF cannot be sampled without revealing the whole file.',
    };
  }

  const pagesPerSlice = Math.max(1, Math.ceil(pageCount / MAX_PDF_SLICES));
  const slices: PdfSlice[] = [];

  for (let start = 0; start < pageCount; start += pagesPerSlice) {
    const end = Math.min(pageCount, start + pagesPerSlice);
    const indices: number[] = [];
    for (let i = start; i < end; i++) indices.push(i);
    const out = await PDFDocument.create();
    const copied = await out.copyPages(src, indices);
    for (const page of copied) out.addPage(page);
    const sliceBytes = await out.save();
    slices.push({
      pageStart: start + 1,
      pageEnd: end,
      bytes: sliceBytes,
    });
  }

  if (slices.length < 2) {
    return {
      ok: false,
      reason: 'PDF has too few pages to split into multiple partial slices.',
    };
  }

  return { ok: true, pageCount, slices };
}

export async function reassemblePdfSlices(sliceBytesList: Uint8Array[]): Promise<Uint8Array> {
  const merged = await PDFDocument.create();
  for (const sliceBytes of sliceBytesList) {
    const doc = await PDFDocument.load(sliceBytes);
    const indices = doc.getPageIndices();
    const pages = await merged.copyPages(doc, indices);
    for (const page of pages) merged.addPage(page);
  }
  return merged.save();
}
