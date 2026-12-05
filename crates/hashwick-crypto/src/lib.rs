pub mod cipher;
pub mod envelope;
pub mod error;
pub mod identity;

pub use cipher::{
    decrypt_archive, derive_manual_preimage, encrypt_archive, master_key_commitment, random_32,
    sha256, unwrap_master_key, wrap_mask, wrap_master_key, ARCHIVE_MAGIC, ARCHIVE_VERSION,
    DEFAULT_CHUNK_SIZE, WRAP_DOMAIN,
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
}
