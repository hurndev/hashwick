use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};

use crate::error::CryptoError;

/// Binary archive header magic bytes (`HWKC`).
pub const ARCHIVE_MAGIC: &[u8; 4] = b"HWKC";
pub const ARCHIVE_VERSION: u8 = 1;
/// Default 1 MiB plaintext chunk size for authenticated streaming encryption.
pub const DEFAULT_CHUNK_SIZE: u32 = 1024 * 1024;
pub const ARCHIVE_HEADER_LEN: usize = 4 + 1 + 4 + 12; // magic + version + chunk_size + base_nonce
pub const GCM_TAG_LEN: usize = 16;

/// Domain prefix for wrapping `K_master` with per-buyer secret `t` (16 bytes -> 16+32=48B fits 1 SHA-256 block).
pub const WRAP_DOMAIN: &[u8; 16] = b"hashwick:wrap:v1";

/// Domain prefix for per-artifact subkey tags: `tag16 = SHA256("hashwick:item:v1" || item_id || salt32)[0..16]`.
pub const ITEM_DOMAIN: &[u8; 16] = b"hashwick:item:v1";

/// Compute the public 16-byte domain-separated item tag:
///   `tag16 = SHA256("hashwick:item:v1" || item_id || salt32)[0..16]`
pub fn derive_item_tag(item_id: &str, salt32: &[u8; 32]) -> [u8; 16] {
    let mut h = Sha256::new();
    h.update(ITEM_DOMAIN);
    h.update(item_id.as_bytes());
    h.update(salt32);
    let full: [u8; 32] = h.finalize().into();
    let mut tag = [0u8; 16];
    tag.copy_from_slice(&full[..16]);
    tag
}

/// Derive a 256-bit independent AES-256-GCM subkey for one artifact/item using a single SHA-256 block:
///   `K_item = SHA256(tag16 || K_master)` (48-byte input -> 1 SHA-256 compression block).
pub fn derive_item_key_from_tag(tag16: &[u8; 16], k_master: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(tag16);
    h.update(k_master);
    h.finalize().into()
}

/// Convenience helper deriving both `(tag16, K_item)` from `(k_master, item_id, salt32)`.
pub fn derive_item_key(
    k_master: &[u8; 32],
    item_id: &str,
    salt32: &[u8; 32],
) -> ([u8; 16], [u8; 32]) {
    let tag16 = derive_item_tag(item_id, salt32);
    let k_item = derive_item_key_from_tag(&tag16, k_master);
    (tag16, k_item)
}

/// Compute SHA-256 of arbitrary bytes.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

/// Generate a fresh 256-bit random symmetric master key (`K_master`) or preimage (`t`).
pub fn random_32() -> [u8; 32] {
    let mut out = [0u8; 32];
    OsRng.fill_bytes(&mut out);
    out
}

/// Compute `h_master = SHA256(K_master)`.
pub fn master_key_commitment(k_master: &[u8; 32]) -> [u8; 32] {
    sha256(k_master)
}

/// Compute the 32-byte key-wrapping mask `SHA256("hashwick:wrap:v1" || t)`.
pub fn wrap_mask(preimage_t: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(WRAP_DOMAIN);
    h.update(preimage_t);
    h.finalize().into()
}

/// Wrap `K_master` with per-buyer secret `t`: returns `(h_t, e)`.
/// - `h_t = SHA256(t)` (goes on-chain into BCH `OP_SHA256`)
/// - `e = K_master XOR SHA256("hashwick:wrap:v1" || t)` (sent off-chain)
pub fn wrap_master_key(k_master: &[u8; 32], preimage_t: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    let h_t = sha256(preimage_t);
    let mask = wrap_mask(preimage_t);
    let mut e = [0u8; 32];
    for i in 0..32 {
        e[i] = k_master[i] ^ mask[i];
    }
    (h_t, e)
}

/// Unwrap `K_master` from off-chain `e` and on-chain revealed `preimage_t`, verifying `SHA256(K_master) == h_master`.
pub fn unwrap_master_key(
    e: &[u8; 32],
    preimage_t: &[u8; 32],
    expected_h_master: &[u8; 32],
) -> Result<[u8; 32], CryptoError> {
    let mask = wrap_mask(preimage_t);
    let mut k_master = [0u8; 32];
    for i in 0..32 {
        k_master[i] = e[i] ^ mask[i];
    }
    if &master_key_commitment(&k_master) != expected_h_master {
        return Err(CryptoError::KeyCommitmentMismatch);
    }
    Ok(k_master)
}

/// Deterministically derive a manual seller's preimage `t_i` for a given listing & offer slot index,
/// so manual (no-server) sellers can always recover `t_i` from their master seed without a database.
pub fn derive_manual_preimage(
    seller_seed: &[u8; 32],
    listing_id: &str,
    offer_index: u32,
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hashwick:preimage:v1");
    h.update(seller_seed);
    h.update(listing_id.as_bytes());
    h.update(offer_index.to_be_bytes());
    h.finalize().into()
}

fn chunk_nonce(base_nonce: &[u8; 12], chunk_index: u64) -> [u8; 12] {
    let mut n = *base_nonce;
    let ctr = chunk_index.to_be_bytes();
    for i in 0..8 {
        n[4 + i] ^= ctr[i];
    }
    n
}

fn chunk_aad(chunk_size: u32, chunk_index: u64, is_final: bool) -> [u8; 17] {
    let mut aad = [0u8; 17];
    aad[0..4].copy_from_slice(ARCHIVE_MAGIC);
    aad[4] = ARCHIVE_VERSION;
    aad[5..9].copy_from_slice(&chunk_size.to_be_bytes());
    aad[9..16].copy_from_slice(&chunk_index.to_be_bytes()[1..8]);
    aad[16] = u8::from(is_final);
    aad
}

pub fn archive_header(chunk_size: u32, base_nonce: &[u8; 12]) -> Vec<u8> {
    let mut out = Vec::with_capacity(ARCHIVE_HEADER_LEN);
    out.extend_from_slice(ARCHIVE_MAGIC);
    out.push(ARCHIVE_VERSION);
    out.extend_from_slice(&chunk_size.to_be_bytes());
    out.extend_from_slice(base_nonce);
    out
}

/// Encrypt one archive chunk. `is_final` is authenticated, preventing chunk
/// reordering, duplication, or silent truncation of a streamed archive.
pub fn encrypt_archive_chunk(
    k_master: &[u8; 32],
    base_nonce: &[u8; 12],
    chunk_size: u32,
    chunk_index: u64,
    is_final: bool,
    plaintext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    if chunk_size == 0 || (!is_final && plaintext.len() != chunk_size as usize) {
        return Err(CryptoError::InvalidArchive);
    }
    if is_final && plaintext.len() > chunk_size as usize {
        return Err(CryptoError::InvalidArchive);
    }
    let cipher = Aes256Gcm::new_from_slice(k_master).map_err(|_| CryptoError::Encrypt)?;
    let nonce = chunk_nonce(base_nonce, chunk_index);
    let aad = chunk_aad(chunk_size, chunk_index, is_final);
    cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::Encrypt)
}

/// Decrypt and authenticate one archive chunk. Callers must supply the archive
/// header values and the correct `is_final` flag.
pub fn decrypt_archive_chunk(
    k_master: &[u8; 32],
    base_nonce: &[u8; 12],
    chunk_size: u32,
    chunk_index: u64,
    is_final: bool,
    ciphertext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    if chunk_size == 0 || ciphertext.len() < GCM_TAG_LEN {
        return Err(CryptoError::InvalidArchive);
    }
    let cipher = Aes256Gcm::new_from_slice(k_master).map_err(|_| CryptoError::Decrypt)?;
    let nonce = chunk_nonce(base_nonce, chunk_index);
    let aad = chunk_aad(chunk_size, chunk_index, is_final);
    cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::Decrypt)
}

/// Encrypt a digital good into Hashwick's chunked, authenticated AES-256-GCM archive format.
/// Prevents chunk reordering, duplication, or stream truncation.
pub fn encrypt_archive(
    plaintext: &[u8],
    k_master: &[u8; 32],
    chunk_size: u32,
) -> Result<Vec<u8>, CryptoError> {
    if chunk_size == 0 {
        return Err(CryptoError::InvalidArchive);
    }
    let cipher = Aes256Gcm::new_from_slice(k_master).map_err(|_| CryptoError::Encrypt)?;
    let mut base_nonce = [0u8; 12];
    OsRng.fill_bytes(&mut base_nonce);

    let cs = chunk_size as usize;
    let total_chunks = if plaintext.is_empty() {
        1
    } else {
        plaintext.len().div_ceil(cs)
    };

    let mut out = Vec::with_capacity(ARCHIVE_HEADER_LEN + plaintext.len() + total_chunks * GCM_TAG_LEN);
    out.extend_from_slice(&archive_header(chunk_size, &base_nonce));

    for idx in 0..total_chunks {
        let start = idx * cs;
        let end = (start + cs).min(plaintext.len());
        let slice = &plaintext[start..end];
        let is_final = idx + 1 == total_chunks;

        let nonce = chunk_nonce(&base_nonce, idx as u64);
        let aad = chunk_aad(chunk_size, idx as u64, is_final);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: slice,
                    aad: &aad,
                },
            )
            .map_err(|_| CryptoError::Encrypt)?;
        out.extend_from_slice(&ct);
    }

    Ok(out)
}

/// Decrypt and authenticate a Hashwick chunked AES-256-GCM archive.
pub fn decrypt_archive(ciphertext: &[u8], k_master: &[u8; 32]) -> Result<Vec<u8>, CryptoError> {
    if ciphertext.len() < ARCHIVE_HEADER_LEN + GCM_TAG_LEN {
        return Err(CryptoError::InvalidArchive);
    }
    if &ciphertext[0..4] != ARCHIVE_MAGIC || ciphertext[4] != ARCHIVE_VERSION {
        return Err(CryptoError::InvalidArchive);
    }
    let chunk_size = u32::from_be_bytes(
        ciphertext[5..9]
            .try_into()
            .map_err(|_| CryptoError::InvalidArchive)?,
    );
    if chunk_size == 0 {
        return Err(CryptoError::InvalidArchive);
    }
    let base_nonce: [u8; 12] = ciphertext[9..21]
        .try_into()
        .map_err(|_| CryptoError::InvalidArchive)?;

    let body = &ciphertext[ARCHIVE_HEADER_LEN..];
    let enc_chunk_len = (chunk_size as usize) + GCM_TAG_LEN;
    let total_chunks = body.len().div_ceil(enc_chunk_len);

    let cipher = Aes256Gcm::new_from_slice(k_master).map_err(|_| CryptoError::Decrypt)?;
    let mut out = Vec::with_capacity(body.len().saturating_sub(total_chunks * GCM_TAG_LEN));

    for idx in 0..total_chunks {
        let start = idx * enc_chunk_len;
        let end = (start + enc_chunk_len).min(body.len());
        let enc_slice = &body[start..end];
        if enc_slice.len() < GCM_TAG_LEN {
            return Err(CryptoError::InvalidArchive);
        }
        let is_final = idx + 1 == total_chunks;
        let nonce = chunk_nonce(&base_nonce, idx as u64);
        let aad = chunk_aad(chunk_size, idx as u64, is_final);

        let pt = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: enc_slice,
                    aad: &aad,
                },
            )
            .map_err(|_| CryptoError::Decrypt)?;
        out.extend_from_slice(&pt);
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    /// Known-answer vectors shared with the browser WebCrypto chunk path
    /// (apps/web/src/lib/wasmCrypto.native.test.ts): the archive chunk format
    /// (nonce derivation, AAD layout, tag placement) must stay byte-identical
    /// across implementations.
    #[test]
    fn archive_chunk_known_answer_vectors() {
        let k_master = [0x42u8; 32];
        let base_nonce: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
        let pt1: Vec<u8> = (0..1024).map(|i| (i % 251) as u8).collect();
        let pt2: Vec<u8> = (0..37).map(|i| (i * 7 % 256) as u8).collect();

        let ct1 = encrypt_archive_chunk(&k_master, &base_nonce, 1024, 0, false, &pt1).unwrap();
        assert_eq!(hex::encode(&ct1), "05df93deb529f40c950f4e18ddd05534228cdc79b45cf4fe0b803a3c8609a3e0749aab81551504dec25c2c3823acfb4359df26398efc027853fd81faac6497bf952ae4401adf1112126aeb9cd5fbdfdcc8a475ff125ba67219b91965d7bb68321fb14ccd294221d0b30465cd10c4ffae015ffc14ab2964c0ea6d3bff6b06c9ee12769fe122338de8e22951323cfc6a6ad4305ff108ebbb235fc8ceae5306f991c39cd4d010a63dc94576aaf9c730fe353ad4d31671cbd61c19949c092bbafcaf2cd7bb7a656bb66972636657529dfc9013a6783f35df2d8acf9e0adb90a8c847d89caf3dec202aff17011411e1dfe19b7f506cc256ead51ca463b2f0c27f62ef012c7f3acdd712ffba1a5371ba4c96d034b176a4d4d497ba899951c71c06e7ed5d4ae446b7b7a97e550246f3ec1f78500e53b38716065f4a34c78a38ce34e3a298492e2cad8a41cad3cafc64faee4b3f179116239c2c5d6e6b722040933b104f05c6ef6c00d551cdde29505f39d80472a87120ec03fbb5d50629f66aee44f9aa05a6f590eb2e07b01a0b94379cb22e5cf79ba091e470b48565f2599f6796549c07e35072b33cef6b83c5b436dff0c9dd1629eceb74249fa4270c6d7120273d140fc02b40b61bf45b715f82d4e30cd5ee085d1b76f1a3ab2b163fe59341c9b4fdb765658ecaf10ce17badfe8753c7773ac3e8471ea077dab246809e53cdd056fe21bb9504be6d90c65e7a3eeaa461bf547ce0c6bdfa80f742e2183a0229ae92a3158c1c6a6611142c1a4bddd5f659ed3289bd130f85d86ae675cdd73f923506e581afb6df7c744af01a84626093d74353672a57823fe93e28d96561808b3618729dfc78c068efb1567d9342e8aefd97a1021cf0802ac2bb77e499bbeac1a9d61c0e090a9590071dcff347834366226a6d4be2f7360e9f6d04957ace901e75bda47181c183ebe8379dcf78be09b8fb8a34d76be0a49a84d8ad217fe101a8cd65c4567e7a2315e29c303871a75097a8cd45eb305f9d65c59099dce3710674fa4a14d8fd8af0bb87c1944778d9d19b1d5cdb3b46d5dba0c2b5a56518b0dcaa81492b08b1b20b5bc2e7b98b744b2c7c463fe45e0d6a7d0ce3142506a8bdad4c69250a32c40435e23c5fbb37f4076f29a004b05c3d11a0bb61ce7f8acf40e40e7da061dbdd8e64d6037a4a32513059b2100eefa8279c302b03fc266b185df5faaaafdbdf80b485d33c3e7497efa21d578f3e3bc97e1a4de38f34800778a7419a67f4f4279bb77c2627c4da5ec6fce99d74ed6a9fd6bf143a29b7f775679c5c7a708b05408a9469c0b79938ba189f26f3cad56dbbd84eaac229bbce6281a4efa7f3201ceb2e2a03ad8210a5b3291bf494b936d42aee063b0c7eddefa3bac223c219f16e09503be998c02a2135eacb2056d182d5205460c393bdf51c01f55c721aff128788681817b0c3582a0871cdbbd4a85119");
        let ct2 = encrypt_archive_chunk(&k_master, &base_nonce, 1024, 1, true, &pt2).unwrap();
        assert_eq!(hex::encode(&ct2), "e0db410371e01a8f94fe82774fb61654e10bdbc09195791931bac368a00948d00db015fbc59dcf481fbdea60f3233f5c59d06ab9cd");
        let ct3 = encrypt_archive_chunk(&k_master, &base_nonce, 1024, 257, true, &[]).unwrap();
        assert_eq!(hex::encode(&ct3), "a6766b39478bce0f0ec995c71a272f32");

        // And each vector decrypts back under the same parameters.
        assert_eq!(
            decrypt_archive_chunk(&k_master, &base_nonce, 1024, 0, false, &ct1).unwrap(),
            pt1
        );
        assert_eq!(
            decrypt_archive_chunk(&k_master, &base_nonce, 1024, 1, true, &ct2).unwrap(),
            pt2
        );
        assert!(decrypt_archive_chunk(&k_master, &base_nonce, 1024, 0, true, &ct2).is_err());
    }
}
