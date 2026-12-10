// Known-answer interop tests for the native WebCrypto archive-chunk path.
//
// Vectors are produced by the Rust implementation
// (crates/hashwick-crypto/src/cipher.rs `archive_chunk_known_answer_vectors`):
// AES-GCM is deterministic for fixed key/nonce/plaintext, so byte equality
// here proves both directions -- WebCrypto encrypts identically to Rust, and
// decrypts Rust ciphertext. Parameters: k_master = 0x42*32,
// base_nonce = 00..0b, chunk_size = 1024.
import { describe, expect, it } from 'vitest';
import {
  decryptArchiveChunkNative,
  encryptArchiveChunkNative,
  wasmCrypto,
} from './wasmCrypto';

const K_MASTER = '42'.repeat(32);
const BASE_NONCE = '000102030405060708090a0b';
const CHUNK_SIZE = 1024;

const PT1 = Uint8Array.from({ length: 1024 }, (_, i) => i % 251);
const PT2 = Uint8Array.from({ length: 37 }, (_, i) => (i * 7) % 256);

const CT1 = '05df93deb529f40c950f4e18ddd05534228cdc79b45cf4fe0b803a3c8609a3e0749aab81551504dec25c2c3823acfb4359df26398efc027853fd81faac6497bf952ae4401adf1112126aeb9cd5fbdfdcc8a475ff125ba67219b91965d7bb68321fb14ccd294221d0b30465cd10c4ffae015ffc14ab2964c0ea6d3bff6b06c9ee12769fe122338de8e22951323cfc6a6ad4305ff108ebbb235fc8ceae5306f991c39cd4d010a63dc94576aaf9c730fe353ad4d31671cbd61c19949c092bbafcaf2cd7bb7a656bb66972636657529dfc9013a6783f35df2d8acf9e0adb90a8c847d89caf3dec202aff17011411e1dfe19b7f506cc256ead51ca463b2f0c27f62ef012c7f3acdd712ffba1a5371ba4c96d034b176a4d4d497ba899951c71c06e7ed5d4ae446b7b7a97e550246f3ec1f78500e53b38716065f4a34c78a38ce34e3a298492e2cad8a41cad3cafc64faee4b3f179116239c2c5d6e6b722040933b104f05c6ef6c00d551cdde29505f39d80472a87120ec03fbb5d50629f66aee44f9aa05a6f590eb2e07b01a0b94379cb22e5cf79ba091e470b48565f2599f6796549c07e35072b33cef6b83c5b436dff0c9dd1629eceb74249fa4270c6d7120273d140fc02b40b61bf45b715f82d4e30cd5ee085d1b76f1a3ab2b163fe59341c9b4fdb765658ecaf10ce17badfe8753c7773ac3e8471ea077dab246809e53cdd056fe21bb9504be6d90c65e7a3eeaa461bf547ce0c6bdfa80f742e2183a0229ae92a3158c1c6a6611142c1a4bddd5f659ed3289bd130f85d86ae675cdd73f923506e581afb6df7c744af01a84626093d74353672a57823fe93e28d96561808b3618729dfc78c068efb1567d9342e8aefd97a1021cf0802ac2bb77e499bbeac1a9d61c0e090a9590071dcff347834366226a6d4be2f7360e9f6d04957ace901e75bda47181c183ebe8379dcf78be09b8fb8a34d76be0a49a84d8ad217fe101a8cd65c4567e7a2315e29c303871a75097a8cd45eb305f9d65c59099dce3710674fa4a14d8fd8af0bb87c1944778d9d19b1d5cdb3b46d5dba0c2b5a56518b0dcaa81492b08b1b20b5bc2e7b98b744b2c7c463fe45e0d6a7d0ce3142506a8bdad4c69250a32c40435e23c5fbb37f4076f29a004b05c3d11a0bb61ce7f8acf40e40e7da061dbdd8e64d6037a4a32513059b2100eefa8279c302b03fc266b185df5faaaafdbdf80b485d33c3e7497efa21d578f3e3bc97e1a4de38f34800778a7419a67f4f4279bb77c2627c4da5ec6fce99d74ed6a9fd6bf143a29b7f775679c5c7a708b05408a9469c0b79938ba189f26f3cad56dbbd84eaac229bbce6281a4efa7f3201ceb2e2a03ad8210a5b3291bf494b936d42aee063b0c7eddefa3bac223c219f16e09503be998c02a2135eacb2056d182d5205460c393bdf51c01f55c721aff128788681817b0c3582a0871cdbbd4a85119';
const CT2 = 'e0db410371e01a8f94fe82774fb61654e10bdbc09195791931bac368a00948d00db015fbc59dcf481fbdea60f3233f5c59d06ab9cd';
const CT3 = 'a6766b39478bce0f0ec995c71a272f32';

// jsdom's Blob lacks arrayBuffer(); the stream APIs rely on it.
const blobProto = Blob.prototype as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> };
if (typeof blobProto.arrayBuffer !== 'function') {
  blobProto.arrayBuffer = function (this: Blob) {
    return new Promise((resolvePromise, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolvePromise(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('native WebCrypto archive chunk interop', () => {
  it('encrypts byte-identically to the Rust implementation', async () => {
    const ct1 = await encryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 0, false, PT1);
    expect(toHex(ct1)).toBe(CT1);
    const ct2 = await encryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 1, true, PT2);
    expect(toHex(ct2)).toBe(CT2);
    const ct3 = await encryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 257, true, new Uint8Array(0));
    expect(toHex(ct3)).toBe(CT3);
  });

  it('decrypts Rust-produced ciphertext', async () => {
    const ct1 = Uint8Array.from(Buffer.from(CT1, 'hex'));
    const pt1 = await decryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 0, false, ct1);
    expect(pt1).toEqual(PT1);
    const ct2 = Uint8Array.from(Buffer.from(CT2, 'hex'));
    const pt2 = await decryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 1, true, ct2);
    expect(pt2).toEqual(PT2);
  });

  it('rejects tampered ciphertext and wrong chunk parameters', async () => {
    const ct2 = Uint8Array.from(Buffer.from(CT2, 'hex'));
    const tampered = new Uint8Array(ct2);
    tampered[0]! ^= 0xff;
    await expect(
      decryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 1, true, tampered),
    ).rejects.toThrow('decryption failed');
    // Wrong index (nonce+AAD both change) must fail authentication.
    await expect(
      decryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 0, true, ct2),
    ).rejects.toThrow('decryption failed');
    // Wrong is_final (AAD change) must fail authentication.
    await expect(
      decryptArchiveChunkNative(K_MASTER, BASE_NONCE, CHUNK_SIZE, 1, false, ct2),
    ).rejects.toThrow('decryption failed');
  });

  it('round-trips whole archives through the public stream APIs', async () => {
    const plaintext = new Uint8Array(2 * 1024 * 1024 + 123);
    for (let i = 0; i < plaintext.length; i++) plaintext[i] = i % 251;
    const encrypted = await wasmCrypto.encryptArchiveStream(new Blob([plaintext]));
    const decrypted = await wasmCrypto.decryptArchiveStream(
      encrypted.archive.blob,
      encrypted.k_master_hex,
      undefined,
      encrypted.plaintextSha256,
    );
    const recovered = new Uint8Array(await decrypted.blob.arrayBuffer());
    expect(toHex(recovered)).toBe(toHex(plaintext));
    expect(decrypted.plaintextSha256).toBe(encrypted.plaintextSha256);
  });

  it('round-trips whole-buffer archives (encryptArchive/decryptArchive)', async () => {
    const plaintext = new TextEncoder().encode('hashwick native chunk interop');
    const encrypted = await wasmCrypto.encryptArchive(plaintext);
    expect(encrypted.size_bytes).toBeGreaterThan(plaintext.length);
    const decrypted = await wasmCrypto.decryptArchive(
      encrypted.ciphertext_hex,
      encrypted.k_master_hex,
    );
    expect(toHex(decrypted.plaintext)).toBe(toHex(plaintext));
  });
});
