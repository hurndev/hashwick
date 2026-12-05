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

      const resp = await fetch('/hashwick.wasm');
      if (!resp.ok) {
        throw new Error(`Failed to load /hashwick.wasm (${resp.status})`);
      }
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, imports);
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

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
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

  generateKem(): Promise<{ encaps_key_hex: string; decaps_key_hex: string }> {
    return callWasm({ op: 'generate_kem' });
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
};
