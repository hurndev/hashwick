import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const wasmBytes = await readFile(new URL('../../src/assets/hashwick.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(wasmBytes, {
  env: {
    hw_random_fill(ptr, len) {
      const view = new Uint8Array(instance.exports.memory.buffer, ptr, len);
      for (let offset = 0; offset < len; offset += 65536) {
        globalThis.crypto.getRandomValues(
          new Uint8Array(
            view.buffer,
            view.byteOffset + offset,
            Math.min(65536, len - offset),
          ),
        );
      }
    },
  },
});

function call(payload) {
  const request = Buffer.from(JSON.stringify(payload), 'utf8');
  const reqPtr = instance.exports.hw_alloc(request.length);
  new Uint8Array(instance.exports.memory.buffer, reqPtr, request.length).set(request);
  const packed = instance.exports.hw_call(reqPtr, request.length);
  instance.exports.hw_dealloc(reqPtr, request.length);

  const outPtr = Number(packed >> 32n);
  const outLen = Number(packed & 0xffffffffn);
  const response = JSON.parse(
    Buffer.from(instance.exports.memory.buffer, outPtr, outLen).toString('utf8'),
  );
  instance.exports.hw_dealloc(outPtr, outLen);
  if (response?.error) throw new Error(response.error);
  return response;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

test('WASM streaming chunk encryption and decryption round-trips', () => {
  const begin = call({ op: 'begin_archive_encryption' });
  assert.equal(begin.chunk_size, 1024 * 1024);
  assert.equal(hexToBytes(begin.header_hex).length, 21);

  const first = new Uint8Array(begin.chunk_size).fill(0x41);
  const second = new Uint8Array(250_000).fill(0x42);

  const firstChunk = call({
    op: 'encrypt_archive_chunk',
    k_master_hex: begin.k_master_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 0,
    is_final: false,
    plaintext_hex: bytesToHex(first),
  });
  const secondChunk = call({
    op: 'encrypt_archive_chunk',
    k_master_hex: begin.k_master_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 1,
    is_final: true,
    plaintext_hex: bytesToHex(second),
  });
  assert.equal(hexToBytes(firstChunk.ciphertext_hex).length, first.length + 16);
  assert.equal(hexToBytes(secondChunk.ciphertext_hex).length, second.length + 16);

  const recoveredFirst = call({
    op: 'decrypt_archive_chunk',
    k_master_hex: begin.k_master_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 0,
    is_final: false,
    ciphertext_hex: firstChunk.ciphertext_hex,
  });
  const recoveredSecond = call({
    op: 'decrypt_archive_chunk',
    k_master_hex: begin.k_master_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 1,
    is_final: true,
    ciphertext_hex: secondChunk.ciphertext_hex,
  });
  assert.deepEqual(hexToBytes(recoveredFirst.plaintext_hex), first);
  assert.deepEqual(hexToBytes(recoveredSecond.plaintext_hex), second);
});

test('WASM streaming chunks reject final-flag forgery', () => {
  const begin = call({ op: 'begin_archive_encryption' });
  const plaintext = new Uint8Array(begin.chunk_size).fill(0x43);
  const chunk = call({
    op: 'encrypt_archive_chunk',
    k_master_hex: begin.k_master_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 0,
    is_final: false,
    plaintext_hex: bytesToHex(plaintext),
  });

  assert.throws(() =>
    call({
      op: 'decrypt_archive_chunk',
      k_master_hex: begin.k_master_hex,
      base_nonce_hex: begin.base_nonce_hex,
      chunk_size: begin.chunk_size,
      chunk_index: 0,
      is_final: true,
      ciphertext_hex: chunk.ciphertext_hex,
    }),
  );
});

test('WASM derive_item_key produces isolated per-artifact keys for streaming encryption', () => {
  const kMasterHex = '11'.repeat(32);
  const salt1 = 'aa'.repeat(32);
  const salt2 = 'bb'.repeat(32);
  const flac = call({ op: 'derive_item_key', k_master_hex: kMasterHex, item_id: 'flac', salt_hex: salt1 });
  const mp3 = call({ op: 'derive_item_key', k_master_hex: kMasterHex, item_id: 'mp3', salt_hex: salt2 });
  assert.notEqual(flac.k_item_hex, mp3.k_item_hex);
  assert.notEqual(flac.k_item_hex, kMasterHex);

  const begin = call({ op: 'begin_archive_encryption', k_master_hex: flac.k_item_hex });
  assert.equal(begin.k_master_hex, flac.k_item_hex);
  const pt = new Uint8Array([1, 2, 3, 4, 5]);
  const enc = call({
    op: 'encrypt_archive_chunk',
    k_master_hex: begin.k_master_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 0,
    is_final: true,
    plaintext_hex: bytesToHex(pt),
  });
  const dec = call({
    op: 'decrypt_archive_chunk',
    k_master_hex: flac.k_item_hex,
    base_nonce_hex: begin.base_nonce_hex,
    chunk_size: begin.chunk_size,
    chunk_index: 0,
    is_final: true,
    ciphertext_hex: enc.ciphertext_hex,
  });
  assert.deepEqual(hexToBytes(dec.plaintext_hex), pt);
  assert.throws(() =>
    call({
      op: 'decrypt_archive_chunk',
      k_master_hex: mp3.k_item_hex,
      base_nonce_hex: begin.base_nonce_hex,
      chunk_size: begin.chunk_size,
      chunk_index: 0,
      is_final: true,
      ciphertext_hex: enc.ciphertext_hex,
    }),
  );
});

test('WASM prove_sample and verify_sample round-trip and reject forgery', () => {
  const kMasterHex = '77'.repeat(32);
  const saltHex = '88'.repeat(32);
  const proved = call({
    op: 'prove_sample',
    k_master_hex: kMasterHex,
    item_id: 'chapter-01',
    salt_hex: saltHex,
  });
  const ok = call({
    op: 'verify_sample',
    h_master_hex: proved.h_master_hex,
    tag16_hex: proved.tag16_hex,
    k_item_hex: proved.k_item_hex,
    pi_sample_hex: proved.pi_sample_hex,
  });
  assert.equal(ok.valid, true);

  const forged = call({
    op: 'verify_sample',
    h_master_hex: proved.h_master_hex,
    tag16_hex: proved.tag16_hex,
    k_item_hex: '00'.repeat(32),
    pi_sample_hex: proved.pi_sample_hex,
  });
  assert.equal(forged.valid, false);
});
