//! Browser & Node WASM bindings for Hashwick post-quantum crypto and `pi_wrap` ZK proofs.

use hashwick_crypto::{
    decrypt_archive, encrypt_archive, master_key_commitment, open_envelope, random_32,
    seal_envelope, sha256, unwrap_master_key, verify_signature, wrap_master_key, CreatorKeypair,
    KemKeypair, SealedEnvelope, DEFAULT_CHUNK_SIZE,
};
use hashwick_zk::{prove_wrap, verify_wrap, WrapProof, WrapStatement};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Serialize, Deserialize)]
pub struct GeneratedIdentity {
    pub creator_id: String,
    pub public_key_hex: String,
    pub secret_key_hex: String,
}

#[derive(Serialize, Deserialize)]
pub struct GeneratedOffer {
    pub h_t_hex: String,
    pub e_hex: String,
    pub pi_wrap_hex: String,
    pub preimage_t_hex: String,
}

#[derive(Serialize, Deserialize)]
pub struct GeneratedKem {
    pub encaps_key_hex: String,
    pub decaps_key_hex: String,
}

fn decode_32(hex_str: &str, name: &str) -> Result<[u8; 32], JsValue> {
    let bytes = hex::decode(hex_str).map_err(|e| JsValue::from_str(&format!("{name}: {e}")))?;
    bytes
        .try_into()
        .map_err(|_| JsValue::from_str(&format!("{name}: expected 32 bytes")))
}

/// Generate a fresh ML-DSA-65 post-quantum creator identity (`hwk1...`).
#[wasm_bindgen]
pub fn generate_creator_identity() -> Result<String, JsValue> {
    let kp = CreatorKeypair::generate().map_err(|e| JsValue::from_str(&e.to_string()))?;
    let out = GeneratedIdentity {
        creator_id: kp.creator_id().map_err(|e| JsValue::from_str(&e.to_string()))?,
        public_key_hex: hex::encode(kp.public_key_bytes()),
        secret_key_hex: hex::encode(kp.secret_key_bytes()),
    };
    serde_json::to_string(&out).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Sign bytes with an ML-DSA-65 creator keypair, returning hex signature.
#[wasm_bindgen]
pub fn sign_message(pk_hex: &str, sk_hex: &str, message: &[u8]) -> Result<String, JsValue> {
    let pk = hex::decode(pk_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let sk = hex::decode(sk_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let kp = CreatorKeypair::from_bytes(&pk, &sk).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let sig = kp.sign(message).map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(hex::encode(sig))
}

/// Verify an ML-DSA-65 creator signature.
#[wasm_bindgen]
pub fn verify_creator_signature(
    pk_hex: &str,
    message: &[u8],
    sig_hex: &str,
) -> Result<bool, JsValue> {
    let pk = hex::decode(pk_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let sig = hex::decode(sig_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    verify_signature(&pk, message, &sig).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Generate an ephemeral ML-KEM-768 keypair for PQ off-chain negotiation.
#[wasm_bindgen]
pub fn generate_kem_keypair() -> Result<String, JsValue> {
    let kp = KemKeypair::generate().map_err(|e| JsValue::from_str(&e.to_string()))?;
    let out = GeneratedKem {
        encaps_key_hex: hex::encode(kp.encaps_key_bytes()),
        decaps_key_hex: hex::encode(kp.decaps_key_bytes()),
    };
    serde_json::to_string(&out).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Seal bytes to a recipient's ML-KEM-768 encapsulation key, returning JSON [`SealedEnvelope`].
#[wasm_bindgen]
pub fn seal_kem_envelope(recipient_ek_hex: &str, plaintext: &[u8]) -> Result<String, JsValue> {
    let ek = hex::decode(recipient_ek_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let env = seal_envelope(&ek, plaintext).map_err(|e| JsValue::from_str(&e.to_string()))?;
    serde_json::to_string(&env).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Open a JSON [`SealedEnvelope`] with an ML-KEM-768 decapsulation key.
#[wasm_bindgen]
pub fn open_kem_envelope(dk_hex: &str, envelope_json: &str) -> Result<Vec<u8>, JsValue> {
    let dk = hex::decode(dk_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let env: SealedEnvelope =
        serde_json::from_str(envelope_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    open_envelope(&dk, &env).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Encrypt a digital good into Hashwick's chunked AES-256-GCM archive format.
#[wasm_bindgen]
pub fn encrypt_digital_good(plaintext: &[u8], k_master_hex: &str) -> Result<Vec<u8>, JsValue> {
    let k_master = decode_32(k_master_hex, "k_master")?;
    encrypt_archive(plaintext, &k_master, DEFAULT_CHUNK_SIZE)
        .map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Decrypt a Hashwick chunked AES-256-GCM archive using `k_master_hex`.
#[wasm_bindgen]
pub fn decrypt_digital_good(ciphertext: &[u8], k_master_hex: &str) -> Result<Vec<u8>, JsValue> {
    let k_master = decode_32(k_master_hex, "k_master")?;
    decrypt_archive(ciphertext, &k_master).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Compute SHA-256 hex digest of bytes.
#[wasm_bindgen]
pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256(data))
}

/// Generate a fresh random 32-byte hex master key (`K_master`) or preimage (`t`).
#[wasm_bindgen]
pub fn random_key_hex() -> String {
    hex::encode(random_32())
}

/// Generate a complete per-buyer wrapped offer + post-quantum `pi_wrap` proof.
#[wasm_bindgen]
pub fn create_wrapped_offer(k_master_hex: &str, preimage_t_hex: &str) -> Result<String, JsValue> {
    let k_master = decode_32(k_master_hex, "k_master")?;
    let t = decode_32(preimage_t_hex, "preimage_t")?;
    let h_master = master_key_commitment(&k_master);
    let (h_t, e) = wrap_master_key(&k_master, &t);
    let stmt = WrapStatement { h_t, h_master, e };
    let proof = prove_wrap(&stmt, &t).map_err(|err| JsValue::from_str(&err.to_string()))?;

    let out = GeneratedOffer {
        h_t_hex: hex::encode(h_t),
        e_hex: hex::encode(e),
        pi_wrap_hex: hex::encode(proof.to_bytes()),
        preimage_t_hex: hex::encode(t),
    };
    serde_json::to_string(&out).map_err(|err| JsValue::from_str(&err.to_string()))
}

/// Verify a post-quantum `pi_wrap` proof against `(h_t, h_master, e)` in the browser.
#[wasm_bindgen]
pub fn verify_wrapped_offer(
    h_t_hex: &str,
    h_master_hex: &str,
    e_hex: &str,
    pi_wrap_hex: &str,
) -> Result<bool, JsValue> {
    let stmt = WrapStatement {
        h_t: decode_32(h_t_hex, "h_t")?,
        h_master: decode_32(h_master_hex, "h_master")?,
        e: decode_32(e_hex, "e")?,
    };
    let proof_bytes = hex::decode(pi_wrap_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let proof = WrapProof::from_bytes(&proof_bytes).map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(verify_wrap(&stmt, &proof))
}

/// Unwrap `K_master` after the seller reveals `preimage_t` on Bitcoin Cash, verifying `h_master`.
#[wasm_bindgen]
pub fn unwrap_and_verify_master_key(
    e_hex: &str,
    preimage_t_hex: &str,
    expected_h_master_hex: &str,
) -> Result<String, JsValue> {
    let e = decode_32(e_hex, "e")?;
    let t = decode_32(preimage_t_hex, "preimage_t")?;
    let h_master = decode_32(expected_h_master_hex, "h_master")?;
    let k_master =
        unwrap_master_key(&e, &t, &h_master).map_err(|err| JsValue::from_str(&err.to_string()))?;
    Ok(hex::encode(k_master))
}
