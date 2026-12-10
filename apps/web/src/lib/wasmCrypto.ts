import { sha256 as libauthSha256 } from '@bitauth/libauth';
// Content-hashed by Vite at build time (`/assets/hashwick-<hash>.wasm`), so the
// module can be served with `cache-control: immutable` instead of the old
// uncacheable `/hashwick.wasm` public-file URL.
import wasmUrl from '../assets/hashwick.wasm?url';

export const HASHWICK_WASM_URL = wasmUrl;

export interface WasmSealedEnvelope {
  kem_ciphertext_hex: string;
  nonce_hex: string;
  ciphertext_hex: string;
}

export interface WasmIdentity {
  creator_id: string;
  creator_id_hash_hex: string;
  creator_id_prefix_hex: string;
  public_key_hex: string;
  secret_key_hex: string;
}

export interface WasmEncryptedArchive {
  k_master_hex: string;
  h_master_hex: string;
  ciphertext_hex: string;
  ciphertext_sha256: string;
  size_bytes: number;
}

export interface WasmArchiveBegin {
  k_master_hex: string;
  h_master_hex: string;
  base_nonce_hex: string;
  chunk_size: number;
  header_hex: string;
}

export interface CryptoProgress {
  phase: 'encrypt' | 'decrypt';
  processedBytes: number;
  totalBytes: number;
}

export interface StreamedArchive {
  blob: Blob;
  plaintextSha256?: string;
  dispose: () => Promise<void>;
}

export interface WasmProveWrapResult {
  preimage_t_hex: string;
  h_t_hex: string;
  h_master_hex: string;
  e_hex: string;
  pi_wrap_hex: string;
}

interface WasmExports {
  memory: WebAssembly.Memory;
  hw_alloc(len: number): number;
  hw_dealloc(ptr: number, len: number): void;
  hw_call(reqPtr: number, reqLen: number): bigint;
}

let exportsPromise: Promise<WasmExports> | null = null;

async function getWasm(): Promise<WasmExports> {
  if (!exportsPromise) {
    exportsPromise = (async () => {
      let memoryRef: WebAssembly.Memory | null = null;
      const imports = {
        env: {
          hw_random_fill(ptr: number, len: number) {
            if (!memoryRef) throw new Error('WASM memory not initialized');
            // crypto.getRandomValues caps at 65536 bytes per call
            let offset = 0;
            while (offset < len) {
              const chunk = Math.min(65536, len - offset);
              const view = new Uint8Array(memoryRef.buffer, ptr + offset, chunk);
              crypto.getRandomValues(view);
              offset += chunk;
            }
          },
        },
      };

      let resp = await fetch(wasmUrl);
      if (!resp.ok) {
        throw new Error(`Failed to load ${wasmUrl} (${resp.status})`);
      }
      // Streamed compilation overlaps download with compile; fall back to a
      // buffered instantiate when streaming is unavailable or rejects.
      let instance: WebAssembly.Instance | undefined;
      const mime = resp.headers?.get?.('content-type') ?? '';
      if (mime.includes('application/wasm') && resp.body && 'instantiateStreaming' in WebAssembly) {
        try {
          ({ instance } = await WebAssembly.instantiateStreaming(resp as Response, imports));
        } catch {
          resp = await fetch(wasmUrl);
          if (!resp.ok) {
            throw new Error(`Failed to load ${wasmUrl} (${resp.status})`);
          }
        }
      }
      if (!instance) {
        const bytes = await resp.arrayBuffer();
        ({ instance } = await WebAssembly.instantiate(bytes, imports));
      }
      const exp = instance.exports as unknown as WasmExports;
      memoryRef = exp.memory;
      return exp;
    })();
  }
  return exportsPromise;
}

async function callWasm<T>(payload: Record<string, unknown>): Promise<T> {
  const wasm = await getWasm();
  const reqBytes = new TextEncoder().encode(JSON.stringify(payload));
  const reqPtr = wasm.hw_alloc(reqBytes.length);
  new Uint8Array(wasm.memory.buffer, reqPtr, reqBytes.length).set(reqBytes);

  const packed = wasm.hw_call(reqPtr, reqBytes.length);
  wasm.hw_dealloc(reqPtr, reqBytes.length);

  const outPtr = Number(packed >> 32n);
  const outLen = Number(packed & 0xffffffffn);
  const outJson = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
  wasm.hw_dealloc(outPtr, outLen);

  const parsed = JSON.parse(outJson) as T & { error?: string };
  if (parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error) {
    throw new Error(`hashwick.wasm: ${parsed.error}`);
  }
  return parsed;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob slice'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Compute SHA-256 over a Blob/File in bounded chunks (O(1) RAM regardless of file size).
 */
export async function sha256BlobStreamHex(
  blob: Blob,
  opts?: { chunkSizeBytes?: number; onProgress?: (processedBytes: number) => void },
): Promise<string> {
  const chunkSize = opts?.chunkSizeBytes ?? 2 * 1024 * 1024;
  let state = libauthSha256.init();
  let offset = 0;
  while (offset < blob.size) {
    const end = Math.min(offset + chunkSize, blob.size);
    const sliceBytes = await blobToUint8Array(blob.slice(offset, end));
    state = libauthSha256.update(state, sliceBytes);
    offset = end;
    opts?.onProgress?.(offset);
  }
  return bytesToHex(libauthSha256.final(state));
}

/**
 * Deterministically recompute `tag16 = SHA256("hashwick:item:v1" || itemId || salt32)[0..16]`
 * in the browser without trusting seller-supplied tag16 metadata.
 */
export function computeItemTag16Hex(itemId: string, saltHex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(saltHex)) {
    throw new Error('Invalid artifact keySaltHex (expected 64 hex chars)');
  }
  const domain = new TextEncoder().encode('hashwick:item:v1');
  const idBytes = new TextEncoder().encode(itemId);
  const saltBytes = hexToBytes(saltHex);
  let state = libauthSha256.init();
  state = libauthSha256.update(state, domain);
  state = libauthSha256.update(state, idBytes);
  state = libauthSha256.update(state, saltBytes);
  const full = libauthSha256.final(state);
  return bytesToHex(full.slice(0, 16));
}

const ARCHIVE_HEADER_LENGTH = 21;
const GCM_TAG_LENGTH = 16;
const ARCHIVE_CHUNK_SIZE = 1024 * 1024;
const ARCHIVE_MAGIC_BYTES = new TextEncoder().encode('HWKC');

/**
 * Native WebCrypto archive-chunk crypto.
 *
 * Bulk AES-256-GCM runs ~50x faster via SubtleCrypto (hardware AES/GHASH)
 * than the portable WASM build (~0.6ms vs ~30ms per 1MiB chunk locally).
 * The format is standard AES-GCM with the Rust implementation's nonce/AAD
 * derivation, so ciphertexts are byte-identical across implementations --
 * pinned by known-answer vectors shared with
 * crates/hashwick-crypto/src/cipher.rs (`archive_chunk_known_answer_vectors`)
 * and wasmCrypto.native.test.ts. The WASM chunk ops remain as fallback when
 * SubtleCrypto is unavailable (non-secure context).
 */
function hasNativeSubtle(): boolean {
  return typeof globalThis.crypto !== 'undefined' && !!globalThis.crypto.subtle;
}

/** nonce = baseNonce with the big-endian u64 chunk counter XORed into bytes 4..12. */
export function archiveChunkNonce(baseNonce: Uint8Array, chunkIndex: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(baseNonce.subarray(0, 12));
  const ctr = new DataView(new ArrayBuffer(8));
  ctr.setBigUint64(0, BigInt(chunkIndex));
  for (let i = 0; i < 8; i++) nonce[4 + i]! ^= ctr.getUint8(i);
  return nonce;
}

/** AAD = magic | version | chunk_size(BE32) | chunk_index low 7 bytes (BE) | is_final. */
export function archiveChunkAad(
  chunkSize: number,
  chunkIndex: number,
  isFinal: boolean,
): Uint8Array {
  const aad = new Uint8Array(17);
  aad.set(ARCHIVE_MAGIC_BYTES, 0);
  aad[4] = 1;
  const sizeView = new DataView(new ArrayBuffer(4));
  sizeView.setUint32(0, chunkSize);
  aad.set(new Uint8Array(sizeView.buffer), 5);
  const idxView = new DataView(new ArrayBuffer(8));
  idxView.setBigUint64(0, BigInt(chunkIndex));
  aad.set(new Uint8Array(idxView.buffer).subarray(1, 8), 9);
  aad[16] = isFinal ? 1 : 0;
  return aad;
}

async function importArchiveKey(
  kMasterHex: string,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    hexToBytes(kMasterHex) as BufferSource,
    { name: 'AES-GCM' },
    false,
    usages,
  );
}

async function encryptChunkNative(
  key: CryptoKey,
  baseNonce: Uint8Array,
  chunkSize: number,
  chunkIndex: number,
  isFinal: boolean,
  plaintext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const ct = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: archiveChunkNonce(baseNonce, chunkIndex) as BufferSource,
      additionalData: archiveChunkAad(chunkSize, chunkIndex, isFinal) as BufferSource,
    },
    key,
    plaintext as BufferSource,
  );
  return new Uint8Array(ct);
}

async function decryptChunkNative(
  key: CryptoKey,
  baseNonce: Uint8Array,
  chunkSize: number,
  chunkIndex: number,
  isFinal: boolean,
  ciphertext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: archiveChunkNonce(baseNonce, chunkIndex) as BufferSource,
        additionalData: archiveChunkAad(chunkSize, chunkIndex, isFinal) as BufferSource,
      },
      key,
      ciphertext as BufferSource,
    );
    return new Uint8Array(pt);
  } catch {
    throw new Error('decryption failed (wrong key or tampered ciphertext)');
  }
}

/** Direct SubtleCrypto chunk encryption (known-answer tested; no WASM involved). */
export function encryptArchiveChunkNative(
  kMasterHex: string,
  baseNonceHex: string,
  chunkSize: number,
  chunkIndex: number,
  isFinal: boolean,
  plaintext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return importArchiveKey(kMasterHex, ['encrypt']).then((key) =>
    encryptChunkNative(key, hexToBytes(baseNonceHex), chunkSize, chunkIndex, isFinal, plaintext),
  );
}

/** Direct SubtleCrypto chunk decryption (known-answer tested; no WASM involved). */
export function decryptArchiveChunkNative(
  kMasterHex: string,
  baseNonceHex: string,
  chunkSize: number,
  chunkIndex: number,
  isFinal: boolean,
  ciphertext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return importArchiveKey(kMasterHex, ['decrypt']).then((key) =>
    decryptChunkNative(key, hexToBytes(baseNonceHex), chunkSize, chunkIndex, isFinal, ciphertext),
  );
}

function sha256HexOfBytes(data: Uint8Array): string {
  let state = libauthSha256.init();
  state = libauthSha256.update(state, data);
  return bytesToHex(libauthSha256.final(state));
}

async function createArchiveSink(kind: 'encrypted' | 'decrypted'): Promise<{
  write: (chunk: BufferSource) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
  finish: () => Promise<StreamedArchive>;
}> {
  if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const name = `hashwick-${kind}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
      const handle = await root.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      let closed = false;
      return {
        write: async (chunk) => writable.write(chunk),
        close: async () => {
          if (!closed) {
            closed = true;
            await writable.close();
          }
        },
        abort: async () => {
          if (!closed) {
            closed = true;
            await writable.close().catch(() => undefined);
          }
          try {
            await root.removeEntry(name);
          } catch {
            // Best-effort private filesystem cleanup.
          }
        },
        finish: async () => {
          if (!closed) {
            closed = true;
            await writable.close();
          }
          const file = await handle.getFile();
          return {
            blob: file,
            dispose: async () => {
              try {
                await root.removeEntry(name);
              } catch {
                // Best-effort private filesystem cleanup.
              }
            },
          };
        },
      };
    } catch {
      // Fall back to an in-memory Blob when OPFS is blocked.
    }
  }

  const chunks: BlobPart[] = [];
  return {
    write: async (chunk) => {
      chunks.push(chunk);
    },
    close: async () => undefined,
    abort: async () => {
      chunks.length = 0;
    },
    finish: async () => ({
      blob: new Blob(chunks, { type: 'application/octet-stream' }),
      dispose: async () => undefined,
    }),
  };
}

export const wasmCrypto = {
  generateIdentity(seedHex?: string): Promise<WasmIdentity> {
    return callWasm({ op: 'generate_identity', seed_hex: seedHex ?? null });
  },

  sign(publicKeyHex: string, secretKeyHex: string, message: Uint8Array): Promise<{ signature_hex: string }> {
    return callWasm({
      op: 'sign',
      public_key_hex: publicKeyHex,
      secret_key_hex: secretKeyHex,
      message_hex: bytesToHex(message),
    });
  },

  verifySignature(
    publicKeyHex: string,
    message: Uint8Array,
    signatureHex: string,
  ): Promise<{ valid: boolean; creator_id: string; creator_id_prefix_hex: string }> {
    return callWasm({
      op: 'verify_signature',
      public_key_hex: publicKeyHex,
      message_hex: bytesToHex(message),
      signature_hex: signatureHex,
    });
  },

  generateKem(seedHex?: string): Promise<{ encaps_key_hex: string; decaps_key_hex: string }> {
    return seedHex
      ? callWasm({ op: 'generate_kem', seed_hex: seedHex })
      : callWasm({ op: 'generate_kem' });
  },

  sealEnvelope(recipientEkHex: string, plaintext: Uint8Array): Promise<WasmSealedEnvelope> {
    return callWasm({
      op: 'seal_envelope',
      recipient_ek_hex: recipientEkHex,
      plaintext_hex: bytesToHex(plaintext),
    });
  },

  async openEnvelope(decapsKeyHex: string, envelope: WasmSealedEnvelope): Promise<Uint8Array> {
    const res = await callWasm<{ plaintext_hex: string }>({
      op: 'open_envelope',
      decaps_key_hex: decapsKeyHex,
      envelope,
    });
    return hexToBytes(res.plaintext_hex);
  },

  async encryptArchive(
    plaintext: Uint8Array,
    kMasterHex?: string,
  ): Promise<WasmEncryptedArchive> {
    if (!hasNativeSubtle()) {
      return callWasm({
        op: 'encrypt_archive',
        plaintext_hex: bytesToHex(plaintext),
        k_master_hex: kMasterHex ?? null,
        chunk_size: null,
      });
    }
    const kMaster = kMasterHex
      ? hexToBytes(kMasterHex)
      : crypto.getRandomValues(new Uint8Array(32));
    const resolvedKMasterHex = bytesToHex(kMaster);
    const baseNonce = crypto.getRandomValues(new Uint8Array(12));
    const key = await importArchiveKey(resolvedKMasterHex, ['encrypt']);
    const totalChunks = plaintext.length === 0 ? 1 : Math.ceil(plaintext.length / ARCHIVE_CHUNK_SIZE);
    const header = new Uint8Array(ARCHIVE_HEADER_LENGTH);
    header.set(ARCHIVE_MAGIC_BYTES, 0);
    header[4] = 1;
    new DataView(header.buffer).setUint32(5, ARCHIVE_CHUNK_SIZE);
    header.set(baseNonce, 9);
    const parts: Uint8Array[] = [header];
    for (let index = 0; index < totalChunks; index++) {
      const slice = plaintext.subarray(
        index * ARCHIVE_CHUNK_SIZE,
        Math.min((index + 1) * ARCHIVE_CHUNK_SIZE, plaintext.length),
      );
      parts.push(
        await encryptChunkNative(
          key,
          baseNonce,
          ARCHIVE_CHUNK_SIZE,
          index,
          index + 1 === totalChunks,
          slice,
        ),
      );
    }
    const ciphertext = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let offset = 0;
    for (const part of parts) {
      ciphertext.set(part, offset);
      offset += part.length;
    }
    return {
      k_master_hex: resolvedKMasterHex,
      h_master_hex: sha256HexOfBytes(kMaster),
      ciphertext_hex: bytesToHex(ciphertext),
      ciphertext_sha256: sha256HexOfBytes(ciphertext),
      size_bytes: ciphertext.length,
    };
  },

  async decryptArchive(
    ciphertextHex: string,
    kMasterHex: string,
  ): Promise<{ plaintext: Uint8Array; sha256: string }> {
    if (!hasNativeSubtle()) {
      const res = await callWasm<{ plaintext_hex: string; plaintext_sha256: string }>({
        op: 'decrypt_archive',
        ciphertext_hex: ciphertextHex,
        k_master_hex: kMasterHex,
      });
      return {
        plaintext: hexToBytes(res.plaintext_hex),
        sha256: res.plaintext_sha256,
      };
    }
    const ciphertext = hexToBytes(ciphertextHex);
    if (ciphertext.length < ARCHIVE_HEADER_LENGTH + GCM_TAG_LENGTH) {
      throw new Error('Encrypted archive is truncated.');
    }
    if (
      ciphertext[0] !== 0x48 || // H
      ciphertext[1] !== 0x57 || // W
      ciphertext[2] !== 0x4b || // K
      ciphertext[3] !== 0x43 || // C
      ciphertext[4] !== 1
    ) {
      throw new Error('Encrypted archive has an invalid header.');
    }
    const chunkSize = new DataView(ciphertext.buffer, ciphertext.byteOffset, 9).getUint32(5);
    if (!chunkSize) throw new Error('Encrypted archive has an invalid chunk size.');
    const baseNonce = ciphertext.slice(9, 21);
    const key = await importArchiveKey(kMasterHex, ['decrypt']);
    const body = ciphertext.subarray(ARCHIVE_HEADER_LENGTH);
    const encChunkLength = chunkSize + GCM_TAG_LENGTH;
    const totalChunks = Math.max(1, Math.ceil(body.length / encChunkLength));
    const parts: Uint8Array[] = [];
    for (let index = 0; index < totalChunks; index++) {
      const slice = body.subarray(index * encChunkLength, Math.min((index + 1) * encChunkLength, body.length));
      if (slice.length < GCM_TAG_LENGTH) {
        throw new Error('Encrypted archive is truncated.');
      }
      parts.push(
        await decryptChunkNative(key, baseNonce, chunkSize, index, index + 1 === totalChunks, slice),
      );
    }
    const plaintext = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let offset = 0;
    for (const part of parts) {
      plaintext.set(part, offset);
      offset += part.length;
    }
    return { plaintext, sha256: sha256HexOfBytes(plaintext) };
  },

  deriveItemKey(
    kMasterHex: string,
    itemId: string,
    saltHex: string,
  ): Promise<{ tag16_hex: string; k_item_hex: string }> {
    return callWasm({
      op: 'derive_item_key',
      k_master_hex: kMasterHex,
      item_id: itemId,
      salt_hex: saltHex,
    });
  },

  /**
   * Stream-encrypt a File/Blob into the exact Hashwick chunked AES-256-GCM archive
   * format. Plaintext and ciphertext are held one chunk at a time; output is written
   * to Origin Private File System storage when available. Also computes streaming
   * `plaintextSha256` with O(1) memory.
   */
  async encryptArchiveStream(
    source: Blob,
    onProgress?: (progress: CryptoProgress) => void,
    kMasterHex?: string,
  ): Promise<WasmArchiveBegin & { archive: StreamedArchive; plaintextSha256: string }> {
    // Native begin (SubtleCrypto path): random key/nonce + header are plain
    // format bytes; the WASM begin op remains the no-SubtleCrypto fallback.
    const begin: WasmArchiveBegin = hasNativeSubtle()
      ? (() => {
          const kMaster = kMasterHex
            ? hexToBytes(kMasterHex)
            : crypto.getRandomValues(new Uint8Array(32));
          const baseNonce = crypto.getRandomValues(new Uint8Array(12));
          const header = new Uint8Array(ARCHIVE_HEADER_LENGTH);
          header.set(ARCHIVE_MAGIC_BYTES, 0);
          header[4] = 1;
          new DataView(header.buffer).setUint32(5, ARCHIVE_CHUNK_SIZE);
          header.set(baseNonce, 9);
          return {
            k_master_hex: bytesToHex(kMaster),
            h_master_hex: sha256HexOfBytes(kMaster),
            base_nonce_hex: bytesToHex(baseNonce),
            chunk_size: ARCHIVE_CHUNK_SIZE,
            header_hex: bytesToHex(header),
          };
        })()
      : await callWasm<WasmArchiveBegin>({
          op: 'begin_archive_encryption',
          k_master_hex: kMasterHex ?? null,
        });
    const sink = await createArchiveSink('encrypted');
    // Native WebCrypto bulk AES (~50x the WASM software path); WASM remains
    // the fallback when SubtleCrypto is unavailable.
    const nativeKey = hasNativeSubtle()
      ? await importArchiveKey(begin.k_master_hex, ['encrypt'])
      : null;
    const baseNonceBytes = nativeKey ? hexToBytes(begin.base_nonce_hex) : null;
    let hashState = libauthSha256.init();
    try {
      await sink.write(hexToBytes(begin.header_hex));
      const chunkSize = begin.chunk_size;
      const totalChunks = source.size === 0 ? 1 : Math.ceil(source.size / chunkSize);
      for (let index = 0; index < totalChunks; index++) {
        const start = index * chunkSize;
        const end = Math.min(start + chunkSize, source.size);
        const plaintext = new Uint8Array(await source.slice(start, end).arrayBuffer());
        hashState = libauthSha256.update(hashState, plaintext);
        const isFinal = index + 1 === totalChunks;
        if (nativeKey && baseNonceBytes) {
          const ciphertext = await encryptChunkNative(
            nativeKey,
            baseNonceBytes,
            chunkSize,
            index,
            isFinal,
            plaintext,
          );
          await sink.write(ciphertext as BufferSource);
        } else {
          const chunk = await callWasm<{ ciphertext_hex: string }>({
            op: 'encrypt_archive_chunk',
            k_master_hex: begin.k_master_hex,
            base_nonce_hex: begin.base_nonce_hex,
            chunk_size: chunkSize,
            chunk_index: index,
            is_final: isFinal,
            plaintext_hex: bytesToHex(plaintext),
          });
          await sink.write(hexToBytes(chunk.ciphertext_hex));
        }
        onProgress?.({
          phase: 'encrypt',
          processedBytes: end,
          totalBytes: source.size,
        });
      }
      const plaintextSha256 = bytesToHex(libauthSha256.final(hashState));
      const archive = await sink.finish();
      return { ...begin, plaintextSha256, archive: { ...archive, plaintextSha256 } };
    } catch (err) {
      await sink.abort().catch(() => undefined);
      throw err;
    }
  },

  /**
   * Stream-decrypt a Hashwick archive without loading it into memory. Output is
   * written to OPFS when available, otherwise an in-memory Blob is used.
   * Computes streaming `plaintextSha256` and verifies against `expectedPlaintextSha256` if given.
   */
  async decryptArchiveStream(
    ciphertext: Blob,
    kMasterHex: string,
    onProgress?: (progress: CryptoProgress) => void,
    expectedPlaintextSha256?: string,
  ): Promise<StreamedArchive> {
    if (ciphertext.size < ARCHIVE_HEADER_LENGTH + GCM_TAG_LENGTH) {
      throw new Error('Encrypted archive is truncated.');
    }
    const header = new Uint8Array(await ciphertext.slice(0, ARCHIVE_HEADER_LENGTH).arrayBuffer());
    const magic = new TextDecoder().decode(header.slice(0, 4));
    if (magic !== 'HWKC' || header[4] !== 1) {
      throw new Error('Encrypted archive has an invalid header.');
    }
    const chunkSize =
      (header[5] << 24) | (header[6] << 16) | (header[7] << 8) | header[8];
    if (!chunkSize) throw new Error('Encrypted archive has an invalid chunk size.');
    const baseNonceHex = bytesToHex(header.slice(9, 21));
    const encryptedChunkLength = chunkSize + GCM_TAG_LENGTH;
    const bodyLength = ciphertext.size - ARCHIVE_HEADER_LENGTH;
    const totalChunks = Math.max(1, Math.ceil(bodyLength / encryptedChunkLength));
    const sink = await createArchiveSink('decrypted');
    const nativeKey = hasNativeSubtle() ? await importArchiveKey(kMasterHex, ['decrypt']) : null;
    const baseNonceBytes = nativeKey ? header.slice(9, 21) : null;
    let hashState = libauthSha256.init();
    try {
      for (let index = 0; index < totalChunks; index++) {
        const start = ARCHIVE_HEADER_LENGTH + index * encryptedChunkLength;
        const end = Math.min(start + encryptedChunkLength, ciphertext.size);
        const encryptedChunk = new Uint8Array(await ciphertext.slice(start, end).arrayBuffer());
        const isFinal = index + 1 === totalChunks;
        let ptBytes: Uint8Array<ArrayBuffer>;
        if (nativeKey && baseNonceBytes) {
          ptBytes = await decryptChunkNative(
            nativeKey,
            baseNonceBytes,
            chunkSize,
            index,
            isFinal,
            encryptedChunk,
          );
        } else {
          const chunk = await callWasm<{ plaintext_hex: string }>({
            op: 'decrypt_archive_chunk',
            k_master_hex: kMasterHex,
            base_nonce_hex: baseNonceHex,
            chunk_size: chunkSize,
            chunk_index: index,
            is_final: isFinal,
            ciphertext_hex: bytesToHex(encryptedChunk),
          });
          ptBytes = hexToBytes(chunk.plaintext_hex);
        }
        hashState = libauthSha256.update(hashState, ptBytes);
        await sink.write(ptBytes);
        onProgress?.({
          phase: 'decrypt',
          processedBytes: end,
          totalBytes: ciphertext.size,
        });
      }
      const plaintextSha256 = bytesToHex(libauthSha256.final(hashState));
      if (
        expectedPlaintextSha256 &&
        plaintextSha256.toLowerCase() !== expectedPlaintextSha256.toLowerCase()
      ) {
        await sink.abort().catch(() => undefined);
        throw new Error(
          `Plaintext SHA-256 mismatch: expected ${expectedPlaintextSha256.slice(0, 12)}…, got ${plaintextSha256.slice(0, 12)}….`,
        );
      }
      const finished = await sink.finish();
      return { ...finished, plaintextSha256 };
    } catch (err) {
      await sink.abort().catch(() => undefined);
      throw err;
    }
  },

  proveWrap(kMasterHex: string): Promise<WasmProveWrapResult> {
    return callWasm({
      op: 'prove_wrap',
      k_master_hex: kMasterHex,
      preimage_t_hex: null,
      manual_seed_hex: null,
      listing_id: null,
      offer_index: null,
    });
  },

  async verifyWrap(params: {
    hTHex: string;
    hMasterHex: string;
    eHex: string;
    piWrapHex: string;
  }): Promise<boolean> {
    const res = await callWasm<{ valid: boolean }>({
      op: 'verify_wrap',
      h_t_hex: params.hTHex,
      h_master_hex: params.hMasterHex,
      e_hex: params.eHex,
      pi_wrap_hex: params.piWrapHex,
    });
    return res.valid;
  },

  async unwrapKey(eHex: string, preimageTHex: string, hMasterHex: string): Promise<string> {
    const res = await callWasm<{ k_master_hex: string }>({
      op: 'unwrap_key',
      e_hex: eHex,
      preimage_t_hex: preimageTHex,
      h_master_hex: hMasterHex,
    });
    return res.k_master_hex;
  },

  proveSample(
    kMasterHex: string,
    itemId: string,
    saltHex: string,
  ): Promise<{
    h_master_hex: string;
    tag16_hex: string;
    k_item_hex: string;
    pi_sample_hex: string;
  }> {
    return callWasm({
      op: 'prove_sample',
      k_master_hex: kMasterHex,
      item_id: itemId,
      salt_hex: saltHex,
    });
  },

  async verifySample(params: {
    hMasterHex: string;
    tag16Hex: string;
    kItemHex: string;
    piSampleHex: string;
  }): Promise<boolean> {
    const res = await callWasm<{ valid: boolean }>({
      op: 'verify_sample',
      h_master_hex: params.hMasterHex,
      tag16_hex: params.tag16Hex,
      k_item_hex: params.kItemHex,
      pi_sample_hex: params.piSampleHex,
    });
    return res.valid;
  },
};
