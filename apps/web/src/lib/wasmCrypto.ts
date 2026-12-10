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

  encryptArchive(plaintext: Uint8Array, kMasterHex?: string): Promise<WasmEncryptedArchive> {
    return callWasm({
      op: 'encrypt_archive',
      plaintext_hex: bytesToHex(plaintext),
      k_master_hex: kMasterHex ?? null,
      chunk_size: null,
    });
  },

  async decryptArchive(ciphertextHex: string, kMasterHex: string): Promise<{ plaintext: Uint8Array; sha256: string }> {
    const res = await callWasm<{ plaintext_hex: string; plaintext_sha256: string }>({
      op: 'decrypt_archive',
      ciphertext_hex: ciphertextHex,
      k_master_hex: kMasterHex,
    });
    return {
      plaintext: hexToBytes(res.plaintext_hex),
      sha256: res.plaintext_sha256,
    };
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
    const begin = await callWasm<WasmArchiveBegin>({
      op: 'begin_archive_encryption',
      k_master_hex: kMasterHex ?? null,
    });
    const sink = await createArchiveSink('encrypted');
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
        const chunk = await callWasm<{ ciphertext_hex: string }>({
          op: 'encrypt_archive_chunk',
          k_master_hex: begin.k_master_hex,
          base_nonce_hex: begin.base_nonce_hex,
          chunk_size: chunkSize,
          chunk_index: index,
          is_final: index + 1 === totalChunks,
          plaintext_hex: bytesToHex(plaintext),
        });
        await sink.write(hexToBytes(chunk.ciphertext_hex));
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
    let hashState = libauthSha256.init();
    try {
      for (let index = 0; index < totalChunks; index++) {
        const start = ARCHIVE_HEADER_LENGTH + index * encryptedChunkLength;
        const end = Math.min(start + encryptedChunkLength, ciphertext.size);
        const encryptedChunk = new Uint8Array(await ciphertext.slice(start, end).arrayBuffer());
        const chunk = await callWasm<{ plaintext_hex: string }>({
          op: 'decrypt_archive_chunk',
          k_master_hex: kMasterHex,
          base_nonce_hex: baseNonceHex,
          chunk_size: chunkSize,
          chunk_index: index,
          is_final: index + 1 === totalChunks,
          ciphertext_hex: bytesToHex(encryptedChunk),
        });
        const ptBytes = hexToBytes(chunk.plaintext_hex);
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
