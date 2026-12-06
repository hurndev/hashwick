// Zero-dependency browser & Node ZIP reader/writer supporting STORED (method 0)
// and DEFLATE (method 8 via native CompressionStream / DecompressionStream 'deflate-raw').
// Compliant with EPUB 3 (uncompressed first `mimetype` entry) and CBZ comic archives.

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function runStreamTransform(
  input: Uint8Array,
  stream: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const writePromise = writer
    .write(input)
    .then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not supported in this browser.');
  }
  const ds = new DecompressionStream('deflate-raw') as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;
  return runStreamTransform(compressed, ds);
}

async function deflateRaw(plain: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw') as unknown as TransformStream<
      Uint8Array,
      Uint8Array
    >;
    return await runStreamTransform(plain, cs);
  } catch {
    return null;
  }
}

export interface ZipEntryInput {
  name: string;
  data: Uint8Array;
  /** Force method 0 (STORED, uncompressed) — required for EPUB `mimetype` first entry. */
  storeOnly?: boolean;
}

/**
 * Extract all file entries from a ZIP archive (`.epub`, `.cbz`, `.zip`).
 * Supports STORED (0) and DEFLATE (8) compression methods and verifies CRC-32.
 */
export async function unzipEntries(zipBytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // Locate End of Central Directory (signature 0x06054b50) scanning backwards from end
  const minEocdOffset = Math.max(0, zipBytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let pos = zipBytes.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map<string, Uint8Array>();

  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > zipBytes.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: corrupted Central Directory header.');
    }
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    // Skip directory entries
    if (name.endsWith('/')) continue;

    if (
      localHeaderOffset + 30 > zipBytes.byteLength ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP archive: missing local header for "${name}".`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = zipBytes.subarray(dataStart, dataStart + compressedSize);

    let fileBytes: Uint8Array;
    if (method === 0) {
      fileBytes = new Uint8Array(rawSlice);
    } else if (method === 8) {
      fileBytes = await inflateRaw(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}".`);
    }

    const actualCrc = crc32(fileBytes);
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for "${name}".`);
    }
    entries.set(name, fileBytes);
  }

  return entries;
}

/**
 * Create a standards-compliant ZIP archive (`.epub` / `.cbz` / `.zip`).
 * Preserves exact input entry order (put `mimetype` first with `storeOnly: true` for EPUB 3).
 */
export async function zipEntries(inputs: ZipEntryInput[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of inputs) {
    const nameBytes = encoder.encode(entry.name);
    const checksum = crc32(entry.data);
    let method = 0;
    let payload = entry.data;

    if (!entry.storeOnly && entry.data.byteLength > 64) {
      const deflated = await deflateRaw(entry.data);
      if (deflated && deflated.byteLength < entry.data.byteLength) {
        method = 8;
        payload = deflated;
      }
    }

    // Local File Header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0x5421, true); // mod date (deterministic)
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, entry.data.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true); // extra length
    lh.set(nameBytes, 30);

    localParts.push(lh, payload);

    // Central Directory Header (46 bytes + name)
    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, entry.data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true); // extra
    cv.setUint16(32, 0, true); // comment
    cv.setUint16(34, 0, true); // disk number
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, localOffset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    localOffset += lh.byteLength + payload.byteLength;
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, inputs.length, true);
  ev.setUint16(10, inputs.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);

  const totalSize = localOffset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const p of localParts) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  for (const p of cdParts) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  out.set(eocd, cursor);
  return out;
}
