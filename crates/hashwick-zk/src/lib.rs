pub mod circuit;
pub mod kkw;
pub mod prg;

pub use circuit::{NUM_SAMPLE_WORD_ANDS, NUM_WORD_ANDS};
pub use kkw::{
    prove_sample, prove_wrap, verify_sample, verify_wrap, SampleProof, SampleStatement, WrapProof,
    WrapStatement, ZkError, M_ROUNDS, N_PARTIES, TAU_ONLINE,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::circuit::{bytes32_to_words, eval_pi_wrap, words_to_bytes32, PlainOps};
    use hashwick_crypto::{master_key_commitment, random_32, sha256, wrap_master_key};
    use std::time::Instant;

    #[test]
    fn plain_circuit_matches_sha256_exactly() {
        let k_master = random_32();
        let t = random_32();
        let h_master = master_key_commitment(&k_master);
        let (h_t, e) = wrap_master_key(&k_master, &t);

        let mut ops = PlainOps { word_ands: 0 };
        let (out1, out2) = eval_pi_wrap(&mut ops, &bytes32_to_words(&t), &bytes32_to_words(&e));
        assert_eq!(ops.word_ands, NUM_WORD_ANDS);
        assert_eq!(words_to_bytes32(&out1), h_t);
        assert_eq!(words_to_bytes32(&out2), h_master);
    }

    #[test]
    fn pq_pi_wrap_prove_verify_and_soundness() {
        let k_master = random_32();
        let t = random_32();
        let h_master = master_key_commitment(&k_master);
        let (h_t, e) = wrap_master_key(&k_master, &t);

        let stmt = WrapStatement { h_t, h_master, e };

        let t0 = Instant::now();
        let proof = prove_wrap(&stmt, &t).expect("prove must succeed");
        let prove_ms = t0.elapsed().as_millis();

        let bytes = proof.to_bytes();
        let decoded = WrapProof::from_bytes(&bytes).expect("roundtrip decode");

        let t1 = Instant::now();
        assert!(verify_wrap(&stmt, &decoded), "honest proof must verify");
        let verify_ms = t1.elapsed().as_millis();
        eprintln!(
            "pi_wrap KKW (N={N_PARTIES}, M={M_ROUNDS}, tau={TAU_ONLINE}): size={} KB, prove={} ms, verify={} ms",
            bytes.len() / 1024,
            prove_ms,
            verify_ms
        );

        // Soundness checks: changing h_t, h_master, or e MUST fail verification
        let mut wrong_ht = stmt;
        wrong_ht.h_t[0] ^= 0x01;
        assert!(!verify_wrap(&wrong_ht, &decoded));

        let mut wrong_hmaster = stmt;
        wrong_hmaster.h_master[31] ^= 0x80;
        assert!(!verify_wrap(&wrong_hmaster, &decoded));

        let mut wrong_e = stmt;
        wrong_e.e[15] ^= 0x04;
        assert!(!verify_wrap(&wrong_e, &decoded));

        // Tampering with a byte inside the proof MUST fail verification
        let mut tampered_bytes = bytes.clone();
        let mid = tampered_bytes.len() / 2;
        tampered_bytes[mid] ^= 0x01;
        if let Ok(tampered_proof) = WrapProof::from_bytes(&tampered_bytes) {
            assert!(!verify_wrap(&stmt, &tampered_proof));
        }

        // Wrong witness MUST be rejected by prover
        let wrong_t = sha256(&t);
        assert!(prove_wrap(&stmt, &wrong_t).is_err());
    }

    #[test]
    fn pq_pi_sample_prove_verify_and_soundness() {
        let k_master = random_32();
        let h_master = master_key_commitment(&k_master);
        let salt = [0x42u8; 32];
        let (tag16, k_item) = hashwick_crypto::derive_item_key(&k_master, "track-01", &salt);

        let stmt = SampleStatement {
            h_master,
            tag16,
            k_item,
        };

        let t0 = Instant::now();
        let proof = prove_sample(&stmt, &k_master).expect("prove_sample must succeed");
        let prove_ms = t0.elapsed().as_millis();

        let bytes = proof.to_bytes();
        let decoded = SampleProof::from_sample_bytes(&bytes).expect("roundtrip decode");

        let t1 = Instant::now();
        assert!(verify_sample(&stmt, &decoded), "honest pi_sample proof must verify");
        let verify_ms = t1.elapsed().as_millis();
        eprintln!(
            "pi_sample KKW (2 blocks): size={} KB, prove={} ms, verify={} ms",
            bytes.len() / 1024,
            prove_ms,
            verify_ms
        );

        // Soundness: modifying h_master, tag16, or k_item must fail
        let mut wrong_hm = stmt;
        wrong_hm.h_master[0] ^= 0x01;
        assert!(!verify_sample(&wrong_hm, &decoded));

        let mut wrong_tag = stmt;
        wrong_tag.tag16[0] ^= 0x01;
        assert!(!verify_sample(&wrong_tag, &decoded));

        let mut wrong_kitem = stmt;
        wrong_kitem.k_item[31] ^= 0x80;
        assert!(!verify_sample(&wrong_kitem, &decoded));

        // Wrong witness must be rejected by prover
        assert!(prove_sample(&stmt, &k_item).is_err());
    }
}
