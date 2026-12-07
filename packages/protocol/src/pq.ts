import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SealedEnvelope {
  kem_ciphertext_hex: string;
  nonce_hex: string;
  ciphertext_hex: string;
}

export interface GeneratedIdentity {
  creator_id: string;
  creator_id_hash_hex: string;
  creator_id_prefix_hex: string;
  public_key_hex: string;
  secret_key_hex: string;
}

export interface EncryptedArchiveResult {
  k_master_hex: string;
  h_master_hex: string;
  ciphertext_hex: string;
  ciphertext_sha256: string;
  size_bytes: number;
}

export interface ProveWrapResult {
  preimage_t_hex: string;
  h_t_hex: string;
  h_master_hex: string;
  e_hex: string;
  pi_wrap_hex: string;
}

function findCliBinary(): string {
  if (process.env.HASHWICK_CRYPTO_CLI && existsSync(process.env.HASHWICK_CRYPTO_CLI)) {
    return process.env.HASHWICK_CRYPTO_CLI;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../target/release/hashwick-crypto-cli'),
    resolve(here, '../../../target/debug/hashwick-crypto-cli'),
    resolve(process.cwd(), 'target/release/hashwick-crypto-cli'),
    resolve(process.cwd(), '../../target/release/hashwick-crypto-cli'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    `hashwick-crypto-cli binary not found. Run: cargo build --release -p hashwick-cli`,
  );
}

function callRust<T>(payload: Record<string, unknown>): Promise<T> {
  const bin = findCliBinary();
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      bin,
      [],
      { maxBuffer: 128 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (stdout) {
          try {
            const parsed = JSON.parse(stdout) as T & { error?: string };
            if (parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error) {
              reject(new Error(`hashwick-crypto-cli: ${parsed.error}`));
              return;
            }
            if (!err) {
              resolvePromise(parsed);
              return;
            }
          } catch {
            // fall through to err handling
          }
        }
        reject(new Error(stderr || err?.message || 'hashwick-crypto-cli failed'));
      },
    );
    child.stdin?.end(JSON.stringify(payload));
  });
}

export const pqCrypto = {
  generateIdentity(seedHex?: string): Promise<GeneratedIdentity> {
    return callRust({ op: 'generate_identity', seed_hex: seedHex ?? null });
  },

  sign(publicKeyHex: string, secretKeyHex: string, message: Uint8Array): Promise<{ signature_hex: string }> {
    return callRust({
      op: 'sign',
      public_key_hex: publicKeyHex,
      secret_key_hex: secretKeyHex,
      message_hex: Buffer.from(message).toString('hex'),
    });
  },

  verifySignature(
    publicKeyHex: string,
    message: Uint8Array,
    signatureHex: string,
  ): Promise<{ valid: boolean; creator_id: string; creator_id_prefix_hex: string }> {
    return callRust({
      op: 'verify_signature',
      public_key_hex: publicKeyHex,
      message_hex: Buffer.from(message).toString('hex'),
      signature_hex: signatureHex,
    });
  },

  generateKem(seedHex?: string): Promise<{ encaps_key_hex: string; decaps_key_hex: string }> {
    return seedHex
      ? callRust({ op: 'generate_kem', seed_hex: seedHex })
      : callRust({ op: 'generate_kem' });
  },

  sealEnvelope(recipientEkHex: string, plaintext: Uint8Array): Promise<SealedEnvelope> {
    return callRust({
      op: 'seal_envelope',
      recipient_ek_hex: recipientEkHex,
      plaintext_hex: Buffer.from(plaintext).toString('hex'),
    });
  },

  async openEnvelope(decapsKeyHex: string, envelope: SealedEnvelope): Promise<Uint8Array> {
    const res = await callRust<{ plaintext_hex: string }>({
      op: 'open_envelope',
      decaps_key_hex: decapsKeyHex,
      envelope,
    });
    return new Uint8Array(Buffer.from(res.plaintext_hex, 'hex'));
  },

  encryptArchive(plaintext: Uint8Array, kMasterHex?: string, chunkSize?: number): Promise<EncryptedArchiveResult> {
    return callRust({
      op: 'encrypt_archive',
      plaintext_hex: Buffer.from(plaintext).toString('hex'),
      k_master_hex: kMasterHex ?? null,
      chunk_size: chunkSize ?? null,
    });
  },

  async decryptArchive(ciphertext: Uint8Array, kMasterHex: string): Promise<{ plaintext: Uint8Array; sha256: string }> {
    const res = await callRust<{ plaintext_hex: string; plaintext_sha256: string }>({
      op: 'decrypt_archive',
      ciphertext_hex: Buffer.from(ciphertext).toString('hex'),
      k_master_hex: kMasterHex,
    });
    return {
      plaintext: new Uint8Array(Buffer.from(res.plaintext_hex, 'hex')),
      sha256: res.plaintext_sha256,
    };
  },

  deriveItemKey(
    kMasterHex: string,
    itemId: string,
    saltHex: string,
  ): Promise<{ tag16_hex: string; k_item_hex: string }> {
    return callRust({
      op: 'derive_item_key',
      k_master_hex: kMasterHex,
      item_id: itemId,
      salt_hex: saltHex,
    });
  },

  proveWrap(params: {
    kMasterHex: string;
    preimageTHex?: string;
    manualSeedHex?: string;
    listingId?: string;
    offerIndex?: number;
  }): Promise<ProveWrapResult> {
    return callRust({
      op: 'prove_wrap',
      k_master_hex: params.kMasterHex,
      preimage_t_hex: params.preimageTHex ?? null,
      manual_seed_hex: params.manualSeedHex ?? null,
      listing_id: params.listingId ?? null,
      offer_index: params.offerIndex ?? null,
    });
  },

  async verifyWrap(params: {
    hTHex: string;
    hMasterHex: string;
    eHex: string;
    piWrapHex: string;
  }): Promise<boolean> {
    const res = await callRust<{ valid: boolean }>({
      op: 'verify_wrap',
      h_t_hex: params.hTHex,
      h_master_hex: params.hMasterHex,
      e_hex: params.eHex,
      pi_wrap_hex: params.piWrapHex,
    });
    return res.valid;
  },

  async unwrapKey(eHex: string, preimageTHex: string, hMasterHex: string): Promise<string> {
    const res = await callRust<{ k_master_hex: string }>({
      op: 'unwrap_key',
      e_hex: eHex,
      preimage_t_hex: preimageTHex,
      h_master_hex: hMasterHex,
    });
    return res.k_master_hex;
  },

  proveSample(params: {
    kMasterHex: string;
    itemId: string;
    saltHex: string;
  }): Promise<{
    h_master_hex: string;
    tag16_hex: string;
    k_item_hex: string;
    pi_sample_hex: string;
  }> {
    return callRust({
      op: 'prove_sample',
      k_master_hex: params.kMasterHex,
      item_id: params.itemId,
      salt_hex: params.saltHex,
    });
  },

  async verifySample(params: {
    hMasterHex: string;
    tag16Hex: string;
    kItemHex: string;
    piSampleHex: string;
  }): Promise<boolean> {
    const res = await callRust<{ valid: boolean }>({
      op: 'verify_sample',
      h_master_hex: params.hMasterHex,
      tag16_hex: params.tag16Hex,
      k_item_hex: params.kItemHex,
      pi_sample_hex: params.piSampleHex,
    });
    return res.valid;
  },
};
