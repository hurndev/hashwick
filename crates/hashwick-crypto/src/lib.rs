pub mod cipher;
pub mod envelope;
pub mod error;
pub mod identity;

pub use cipher::{
    archive_header, decrypt_archive, decrypt_archive_chunk, derive_item_key,
    derive_item_key_from_tag, derive_item_tag, derive_manual_preimage, encrypt_archive,
    encrypt_archive_chunk, master_key_commitment, random_32, sha256, unwrap_master_key, wrap_mask,
    wrap_master_key, ARCHIVE_HEADER_LEN, ARCHIVE_MAGIC, ARCHIVE_VERSION, DEFAULT_CHUNK_SIZE,
    GCM_TAG_LEN, ITEM_DOMAIN, WRAP_DOMAIN,
};
pub use envelope::{open_envelope, seal_envelope, KemKeypair, SealedEnvelope};
pub use error::CryptoError;
pub use identity::{
    creator_id_hash, decode_creator_id, domain_binding_message, encode_creator_id,
    verify_signature, CreatorKeypair, CREATOR_HRP, IDENTITY_CONTEXT,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ml_dsa_identity_sign_verify_and_bech32m() {
        let kp = CreatorKeypair::from_seed([7u8; 32]);
        let id = kp.creator_id().unwrap();
        assert!(id.starts_with("hwk1"));

        let decoded = decode_creator_id(&id).unwrap();
        assert_eq!(decoded, kp.id_hash());

        let msg = domain_binding_message("kestrel.audio", &id);
        let sig = kp.sign(&msg).unwrap();
        assert!(verify_signature(&kp.public_key_bytes(), &msg, &sig).unwrap());

        let tampered = domain_binding_message("evil.example", &id);
        assert!(!verify_signature(&kp.public_key_bytes(), &tampered, &sig).unwrap());
    }

    #[test]
    fn ml_kem_deterministic_keygen_from_seed() {
        let d = [0x11u8; 32];
        let z = [0x22u8; 32];

        let kp1 = KemKeypair::from_seed(d, z);
        let kp2 = KemKeypair::from_seed(d, z);
        assert_eq!(kp1.encaps_key_bytes(), kp2.encaps_key_bytes());
        assert_eq!(kp1.decaps_key_bytes(), kp2.decaps_key_bytes());

        let other = KemKeypair::from_seed([0x33u8; 32], [0x44u8; 32]);
        assert_ne!(kp1.encaps_key_bytes(), other.encaps_key_bytes());

        let secret = b"deterministic seller recovery phrase offer";
        let env = seal_envelope(&kp1.encaps_key_bytes(), secret).unwrap();
        assert_eq!(kp1.open(&env).unwrap(), secret);
        assert!(other.open(&env).is_err());
    }

    #[test]
    fn ml_kem_sealed_envelope_roundtrip() {
        let buyer_kem = KemKeypair::generate().unwrap();
        let secret_offer = b"{\"h_t\":\"abcd\",\"e\":\"1234\"}";
        let env = seal_envelope(&buyer_kem.encaps_key_bytes(), secret_offer).unwrap();
        let opened = buyer_kem.open(&env).unwrap();
        assert_eq!(opened, secret_offer);

        // Wrong recipient cannot open
        let other = KemKeypair::generate().unwrap();
        assert!(other.open(&env).is_err());
    }

    #[test]
    fn chunked_archive_encrypt_decrypt_and_tamper_detection() {
        let k_master = random_32();
        let plaintext = vec![0x42u8; 2500];
        // Use small chunk size (1024B) to exercise multi-chunk + final-chunk AAD
        let ct = encrypt_archive(&plaintext, &k_master, 1024).unwrap();
        let pt = decrypt_archive(&ct, &k_master).unwrap();
        assert_eq!(pt, plaintext);

        // Empty file works too
        let empty_ct = encrypt_archive(b"", &k_master, 1024).unwrap();
        assert_eq!(decrypt_archive(&empty_ct, &k_master).unwrap(), b"");

        // Truncating the final chunk must fail (is_final flag authenticated in AAD)
        let truncated = &ct[..21 + 1024 + 16];
        assert!(decrypt_archive(truncated, &k_master).is_err());

        // Flipping any ciphertext byte fails
        let mut tampered = ct.clone();
        tampered[40] ^= 0x01;
        assert!(decrypt_archive(&tampered, &k_master).is_err());
    }

    #[test]
    fn incremental_chunk_roundtrip_matches_whole_archive() {
        let k_master = random_32();
        let plaintext = vec![0x5au8; 2600];
        let ct = encrypt_archive(&plaintext, &k_master, 1024).unwrap();

        let chunk_size = u32::from_be_bytes(ct[5..9].try_into().unwrap());
        let base_nonce: [u8; 12] = ct[9..21].try_into().unwrap();
        let mut streamed = archive_header(chunk_size, &base_nonce);
        let total_chunks =
            (ct.len() - ARCHIVE_HEADER_LEN).div_ceil(chunk_size as usize + GCM_TAG_LEN);
        for idx in 0..total_chunks {
            let start = ARCHIVE_HEADER_LEN + idx * (chunk_size as usize + GCM_TAG_LEN);
            let end = (start + chunk_size as usize + GCM_TAG_LEN).min(ct.len());
            let pt_len = end - start - GCM_TAG_LEN as usize;
            let chunk = encrypt_archive_chunk(
                &k_master,
                &base_nonce,
                chunk_size,
                idx as u64,
                idx + 1 == total_chunks,
                &plaintext[idx * chunk_size as usize..idx * chunk_size as usize + pt_len],
            )
            .unwrap();
            streamed.extend_from_slice(&chunk);
        }
        assert_eq!(streamed, ct);

        let mut recovered = Vec::new();
        for idx in 0..total_chunks {
            let start = ARCHIVE_HEADER_LEN + idx * (chunk_size as usize + GCM_TAG_LEN);
            let end = (start + chunk_size as usize + GCM_TAG_LEN).min(ct.len());
            let pt = decrypt_archive_chunk(
                &k_master,
                &base_nonce,
                chunk_size,
                idx as u64,
                idx + 1 == total_chunks,
                &ct[start..end],
            )
            .unwrap();
            recovered.extend_from_slice(&pt);
        }
        assert_eq!(recovered, plaintext);

        // A non-final chunk cannot be replayed as the final chunk.
        assert!(decrypt_archive_chunk(
            &k_master,
            &base_nonce,
            chunk_size,
            0,
            true,
            &ct[ARCHIVE_HEADER_LEN..ARCHIVE_HEADER_LEN + chunk_size as usize + GCM_TAG_LEN]
        )
        .is_err());
    }

    #[test]
    fn key_wrap_unwrap_and_manual_preimage_derivation() {
        let k_master = random_32();
        let h_master = master_key_commitment(&k_master);
        let seed = [9u8; 32];
        let t = derive_manual_preimage(&seed, "amber-telemetry", 0);
        let t2 = derive_manual_preimage(&seed, "amber-telemetry", 1);
        assert_ne!(t, t2);

        let (h_t, e) = wrap_master_key(&k_master, &t);
        assert_eq!(h_t, sha256(&t));

        let recovered = unwrap_master_key(&e, &t, &h_master).unwrap();
        assert_eq!(recovered, k_master);

        // Wrong preimage must fail h_master commitment check
        assert!(unwrap_master_key(&e, &t2, &h_master).is_err());
    }

    #[test]
    fn per_item_subkey_derivation_is_domain_separated_and_independent() {
        let k_master = random_32();
        let salt1 = [1u8; 32];
        let salt2 = [2u8; 32];
        let (tag_flac, k_flac) = derive_item_key(&k_master, "flac", &salt1);
        let (tag_mp3, k_mp3) = derive_item_key(&k_master, "mp3", &salt1);
        let (tag_flac_b, k_flac_b) = derive_item_key(&k_master, "flac", &salt2);

        assert_ne!(tag_flac, tag_mp3);
        assert_ne!(tag_flac, tag_flac_b);
        assert_ne!(k_flac, k_mp3);
        assert_ne!(k_flac, k_flac_b);
        assert_ne!(k_flac, k_master);
        assert_eq!(derive_item_key_from_tag(&tag_flac, &k_master), k_flac);

        let ct_flac = encrypt_archive(b"flac bytes", &k_flac, 1024).unwrap();
        assert_eq!(decrypt_archive(&ct_flac, &k_flac).unwrap(), b"flac bytes");
        assert!(decrypt_archive(&ct_flac, &k_mp3).is_err());
        assert!(decrypt_archive(&ct_flac, &k_master).is_err());
    }
}
