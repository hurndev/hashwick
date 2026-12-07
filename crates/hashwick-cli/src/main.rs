//! Native JSON-over-stdio bridge for Hashwick's PQ crypto (`ML-DSA-65`, `ML-KEM-768`,
//! chunked `AES-256-GCM`) and KKW `pi_wrap` ZK prover/verifier.
//! Used by Node services (`apps/indexer`, `apps/seller-daemon`) and CLI scripts.

use std::io::{self, Read};

use hashwick_crypto::{
    creator_id_hash, decrypt_archive, derive_item_key, derive_manual_preimage, encode_creator_id,
    encrypt_archive, master_key_commitment, open_envelope, random_32, seal_envelope, sha256,
    unwrap_master_key, verify_signature, wrap_master_key, CreatorKeypair, KemKeypair,
    SealedEnvelope, DEFAULT_CHUNK_SIZE,
};
use hashwick_zk::{
    prove_sample, prove_wrap, verify_sample, verify_wrap, SampleProof, SampleStatement, WrapProof,
    WrapStatement,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    GenerateIdentity {
        seed_hex: Option<String>,
    },
    Sign {
        public_key_hex: String,
        secret_key_hex: String,
        message_hex: String,
    },
    VerifySignature {
        public_key_hex: String,
        message_hex: String,
        signature_hex: String,
    },
    GenerateKem {
        #[serde(default)]
        seed_hex: Option<String>,
    },
    SealEnvelope {
        recipient_ek_hex: String,
        plaintext_hex: String,
    },
    OpenEnvelope {
        decaps_key_hex: String,
        envelope: SealedEnvelope,
    },
    EncryptArchive {
        plaintext_hex: String,
        k_master_hex: Option<String>,
        chunk_size: Option<u32>,
    },
    DecryptArchive {
        ciphertext_hex: String,
        k_master_hex: String,
    },
    DeriveItemKey {
        k_master_hex: String,
        item_id: String,
        salt_hex: String,
    },
    ProveWrap {
        k_master_hex: String,
        preimage_t_hex: Option<String>,
        manual_seed_hex: Option<String>,
        listing_id: Option<String>,
        offer_index: Option<u32>,
    },
    VerifyWrap {
        h_t_hex: String,
        h_master_hex: String,
        e_hex: String,
        pi_wrap_hex: String,
    },
    ProveSample {
        k_master_hex: String,
        item_id: String,
        salt_hex: String,
    },
    VerifySample {
        h_master_hex: String,
        tag16_hex: String,
        k_item_hex: String,
        pi_sample_hex: String,
    },
    UnwrapKey {
        e_hex: String,
        preimage_t_hex: String,
        h_master_hex: String,
    },
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

fn decode_32(hex_str: &str, field: &str) -> Result<[u8; 32], String> {
    let bytes = hex::decode(hex_str).map_err(|e| format!("{field}: {e}"))?;
    bytes
        .try_into()
        .map_err(|_| format!("{field}: expected 32 bytes"))
}

fn decode_16(hex_str: &str, field: &str) -> Result<[u8; 16], String> {
    let bytes = hex::decode(hex_str).map_err(|e| format!("{field}: {e}"))?;
    bytes
        .try_into()
        .map_err(|_| format!("{field}: expected 16 bytes"))
}

fn handle(req: Request) -> Result<serde_json::Value, String> {
    match req {
        Request::GenerateIdentity { seed_hex } => {
            let kp = match seed_hex {
                Some(s) => CreatorKeypair::from_seed(decode_32(&s, "seed_hex")?),
                None => CreatorKeypair::generate().map_err(|e| e.to_string())?,
            };
            let creator_id = kp.creator_id().map_err(|e| e.to_string())?;
            let id_hash = kp.id_hash();
            Ok(serde_json::json!({
                "creator_id": creator_id,
                "creator_id_hash_hex": hex::encode(id_hash),
                "creator_id_prefix_hex": hex::encode(&id_hash[..20]),
                "public_key_hex": hex::encode(kp.public_key_bytes()),
                "secret_key_hex": hex::encode(kp.secret_key_bytes()),
            }))
        }
        Request::Sign {
            public_key_hex,
            secret_key_hex,
            message_hex,
        } => {
            let pk = hex::decode(&public_key_hex).map_err(|e| e.to_string())?;
            let sk = hex::decode(&secret_key_hex).map_err(|e| e.to_string())?;
            let msg = hex::decode(&message_hex).map_err(|e| e.to_string())?;
            let kp = CreatorKeypair::from_bytes(&pk, &sk).map_err(|e| e.to_string())?;
            let sig = kp.sign(&msg).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "signature_hex": hex::encode(sig) }))
        }
        Request::VerifySignature {
            public_key_hex,
            message_hex,
            signature_hex,
        } => {
            let pk = hex::decode(&public_key_hex).map_err(|e| e.to_string())?;
            let msg = hex::decode(&message_hex).map_err(|e| e.to_string())?;
            let sig = hex::decode(&signature_hex).map_err(|e| e.to_string())?;
            let valid = verify_signature(&pk, &msg, &sig).map_err(|e| e.to_string())?;
            let id_hash = creator_id_hash(&pk);
            let creator_id = encode_creator_id(&id_hash).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "valid": valid,
                "creator_id": creator_id,
                "creator_id_prefix_hex": hex::encode(&id_hash[..20]),
            }))
        }
        Request::GenerateKem { seed_hex } => {
            let kp = match seed_hex {
                Some(s) => {
                    let bytes = hex::decode(&s).map_err(|e| format!("seed_hex: {e}"))?;
                    if bytes.len() != 64 {
                        return Err(format!(
                            "seed_hex: expected 64 bytes (128 hex chars), got {}",
                            bytes.len()
                        ));
                    }
                    let mut d = [0u8; 32];
                    let mut z = [0u8; 32];
                    d.copy_from_slice(&bytes[..32]);
                    z.copy_from_slice(&bytes[32..]);
                    KemKeypair::from_seed(d, z)
                }
                None => KemKeypair::generate().map_err(|e| e.to_string())?,
            };
            Ok(serde_json::json!({
                "encaps_key_hex": hex::encode(kp.encaps_key_bytes()),
                "decaps_key_hex": hex::encode(kp.decaps_key_bytes()),
            }))
        }
        Request::SealEnvelope {
            recipient_ek_hex,
            plaintext_hex,
        } => {
            let ek = hex::decode(&recipient_ek_hex).map_err(|e| e.to_string())?;
            let pt = hex::decode(&plaintext_hex).map_err(|e| e.to_string())?;
            let env = seal_envelope(&ek, &pt).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(env).map_err(|e| e.to_string())?)
        }
        Request::OpenEnvelope {
            decaps_key_hex,
            envelope,
        } => {
            let dk = hex::decode(&decaps_key_hex).map_err(|e| e.to_string())?;
            let pt = open_envelope(&dk, &envelope).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "plaintext_hex": hex::encode(pt) }))
        }
        Request::EncryptArchive {
            plaintext_hex,
            k_master_hex,
            chunk_size,
        } => {
            let pt = hex::decode(&plaintext_hex).map_err(|e| e.to_string())?;
            let k_master = match k_master_hex {
                Some(h) => decode_32(&h, "k_master_hex")?,
                None => random_32(),
            };
            let ct = encrypt_archive(&pt, &k_master, chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE))
                .map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "k_master_hex": hex::encode(k_master),
                "h_master_hex": hex::encode(master_key_commitment(&k_master)),
                "ciphertext_hex": hex::encode(&ct),
                "ciphertext_sha256": hex::encode(sha256(&ct)),
                "size_bytes": ct.len(),
            }))
        }
        Request::DecryptArchive {
            ciphertext_hex,
            k_master_hex,
        } => {
            let ct = hex::decode(&ciphertext_hex).map_err(|e| e.to_string())?;
            let k_master = decode_32(&k_master_hex, "k_master_hex")?;
            let pt = decrypt_archive(&ct, &k_master).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "plaintext_hex": hex::encode(&pt),
                "plaintext_sha256": hex::encode(sha256(&pt)),
            }))
        }
        Request::DeriveItemKey {
            k_master_hex,
            item_id,
            salt_hex,
        } => {
            let k_master = decode_32(&k_master_hex, "k_master_hex")?;
            let salt = decode_32(&salt_hex, "salt_hex")?;
            let (tag16, k_item) = derive_item_key(&k_master, &item_id, &salt);
            Ok(serde_json::json!({
                "tag16_hex": hex::encode(tag16),
                "k_item_hex": hex::encode(k_item),
            }))
        }
        Request::ProveWrap {
            k_master_hex,
            preimage_t_hex,
            manual_seed_hex,
            listing_id,
            offer_index,
        } => {
            let k_master = decode_32(&k_master_hex, "k_master_hex")?;
            let t = if let Some(th) = preimage_t_hex {
                decode_32(&th, "preimage_t_hex")?
            } else if let (Some(sh), Some(lid), Some(idx)) =
                (manual_seed_hex, listing_id, offer_index)
            {
                derive_manual_preimage(&decode_32(&sh, "manual_seed_hex")?, &lid, idx)
            } else {
                random_32()
            };
            let h_master = master_key_commitment(&k_master);
            let (h_t, e) = wrap_master_key(&k_master, &t);
            let stmt = WrapStatement { h_t, h_master, e };
            let proof = prove_wrap(&stmt, &t).map_err(|err| err.to_string())?;
            Ok(serde_json::json!({
                "preimage_t_hex": hex::encode(t),
                "h_t_hex": hex::encode(h_t),
                "h_master_hex": hex::encode(h_master),
                "e_hex": hex::encode(e),
                "pi_wrap_hex": hex::encode(proof.to_bytes()),
            }))
        }
        Request::VerifyWrap {
            h_t_hex,
            h_master_hex,
            e_hex,
            pi_wrap_hex,
        } => {
            let stmt = WrapStatement {
                h_t: decode_32(&h_t_hex, "h_t_hex")?,
                h_master: decode_32(&h_master_hex, "h_master_hex")?,
                e: decode_32(&e_hex, "e_hex")?,
            };
            let proof_bytes = hex::decode(&pi_wrap_hex).map_err(|e| e.to_string())?;
            let proof = WrapProof::from_bytes(&proof_bytes).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "valid": verify_wrap(&stmt, &proof) }))
        }
        Request::ProveSample {
            k_master_hex,
            item_id,
            salt_hex,
        } => {
            let k_master = decode_32(&k_master_hex, "k_master_hex")?;
            let salt = decode_32(&salt_hex, "salt_hex")?;
            let h_master = master_key_commitment(&k_master);
            let (tag16, k_item) = derive_item_key(&k_master, &item_id, &salt);
            let stmt = SampleStatement {
                h_master,
                tag16,
                k_item,
            };
            let proof = prove_sample(&stmt, &k_master).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "h_master_hex": hex::encode(h_master),
                "tag16_hex": hex::encode(tag16),
                "k_item_hex": hex::encode(k_item),
                "pi_sample_hex": hex::encode(proof.to_bytes()),
            }))
        }
        Request::VerifySample {
            h_master_hex,
            tag16_hex,
            k_item_hex,
            pi_sample_hex,
        } => {
            let stmt = SampleStatement {
                h_master: decode_32(&h_master_hex, "h_master_hex")?,
                tag16: decode_16(&tag16_hex, "tag16_hex")?,
                k_item: decode_32(&k_item_hex, "k_item_hex")?,
            };
            let proof_bytes = hex::decode(&pi_sample_hex).map_err(|e| e.to_string())?;
            let proof = SampleProof::from_sample_bytes(&proof_bytes).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "valid": verify_sample(&stmt, &proof) }))
        }
        Request::UnwrapKey {
            e_hex,
            preimage_t_hex,
            h_master_hex,
        } => {
            let e = decode_32(&e_hex, "e_hex")?;
            let t = decode_32(&preimage_t_hex, "preimage_t_hex")?;
            let h_master = decode_32(&h_master_hex, "h_master_hex")?;
            let k_master = unwrap_master_key(&e, &t, &h_master).map_err(|err| err.to_string())?;
            Ok(serde_json::json!({ "k_master_hex": hex::encode(k_master) }))
        }
    }
}

fn main() {
    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        eprintln!("{e}");
        std::process::exit(1);
    }
    let req: Request = match serde_json::from_str(&input) {
        Ok(r) => r,
        Err(e) => {
            println!(
                "{}",
                serde_json::to_string(&ErrorResponse {
                    error: format!("invalid request JSON: {e}"),
                })
                .unwrap()
            );
            std::process::exit(1);
        }
    };
    match handle(req) {
        Ok(val) => println!("{}", serde_json::to_string(&val).unwrap()),
        Err(err) => {
            println!(
                "{}",
                serde_json::to_string(&ErrorResponse { error: err }).unwrap()
            );
            std::process::exit(1);
        }
    }
}
