use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use fips203::ml_kem_768;
use fips203::traits::{Decaps, Encaps, KeyGen, SerDes};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::CryptoError;

const ENVELOPE_AAD: &[u8] = b"hashwick:ml-kem-768:envelope:v1";

/// Ephemeral or long-lived ML-KEM-768 keypair for PQ off-chain negotiation.
pub struct KemKeypair {
    ek: ml_kem_768::EncapsKey,
    dk: ml_kem_768::DecapsKey,
}

/// Post-quantum sealed envelope (ML-KEM-768 ciphertext + AES-256-GCM payload).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedEnvelope {
    pub kem_ciphertext_hex: String,
    pub nonce_hex: String,
    pub ciphertext_hex: String,
}

impl KemKeypair {
    pub fn generate() -> Result<Self, CryptoError> {
        let (ek, dk) =
            ml_kem_768::KG::try_keygen().map_err(|e| CryptoError::KeyGen(format!("{e:?}")))?;
        Ok(Self { ek, dk })
    }

    /// Deterministically derive an ML-KEM-768 keypair from the FIPS 203 `d` and `z` seeds
    /// (each 32 bytes), as used by BIP39 seller recovery phrase derivation.
    pub fn from_seed(d: [u8; 32], z: [u8; 32]) -> Self {
        let (ek, dk) = ml_kem_768::KG::keygen_from_seed(d, z);
        Self { ek, dk }
    }

    pub fn encaps_key_bytes(&self) -> [u8; ml_kem_768::EK_LEN] {
        self.ek.clone().into_bytes()
    }

    pub fn decaps_key_bytes(&self) -> [u8; ml_kem_768::DK_LEN] {
        self.dk.clone().into_bytes()
    }

    pub fn from_decaps_bytes(dk_bytes: &[u8]) -> Result<ml_kem_768::DecapsKey, CryptoError> {
        let arr: [u8; ml_kem_768::DK_LEN] = dk_bytes.try_into().map_err(|_| {
            CryptoError::InvalidLength {
                expected: ml_kem_768::DK_LEN,
                got: dk_bytes.len(),
            }
        })?;
        ml_kem_768::DecapsKey::try_from_bytes(arr)
            .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))
    }

    /// Open a [`SealedEnvelope`] addressed to this keypair.
    pub fn open(&self, envelope: &SealedEnvelope) -> Result<Vec<u8>, CryptoError> {
        open_envelope_with_dk(&self.dk, envelope)
    }
}

fn derive_aead_key(shared_secret: &[u8], kem_ct: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(ENVELOPE_AAD);
    h.update(shared_secret);
    h.update(kem_ct);
    h.finalize().into()
}

/// Seal arbitrary off-chain bytes (e.g. wrapped key offer) to a recipient's ML-KEM-768 encaps key.
pub fn seal_envelope(
    recipient_ek_bytes: &[u8],
    plaintext: &[u8],
) -> Result<SealedEnvelope, CryptoError> {
    let ek_arr: [u8; ml_kem_768::EK_LEN] = recipient_ek_bytes.try_into().map_err(|_| {
        CryptoError::InvalidLength {
            expected: ml_kem_768::EK_LEN,
            got: recipient_ek_bytes.len(),
        }
    })?;
    let ek = ml_kem_768::EncapsKey::try_from_bytes(ek_arr)
        .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))?;

    let (ss, ct) = ek
        .try_encaps()
        .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))?;
    let ct_bytes = ct.into_bytes();
    let ss_bytes = ss.into_bytes();

    let aead_key = derive_aead_key(&ss_bytes, &ct_bytes);
    let cipher = Aes256Gcm::new_from_slice(&aead_key).map_err(|_| CryptoError::Encrypt)?;

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad: ENVELOPE_AAD,
            },
        )
        .map_err(|_| CryptoError::Encrypt)?;

    Ok(SealedEnvelope {
        kem_ciphertext_hex: hex::encode(ct_bytes),
        nonce_hex: hex::encode(nonce_bytes),
        ciphertext_hex: hex::encode(ciphertext),
    })
}

/// Open a [`SealedEnvelope`] using raw ML-KEM-768 decapsulation key bytes.
pub fn open_envelope(
    dk_bytes: &[u8],
    envelope: &SealedEnvelope,
) -> Result<Vec<u8>, CryptoError> {
    let dk = KemKeypair::from_decaps_bytes(dk_bytes)?;
    open_envelope_with_dk(&dk, envelope)
}

fn open_envelope_with_dk(
    dk: &ml_kem_768::DecapsKey,
    envelope: &SealedEnvelope,
) -> Result<Vec<u8>, CryptoError> {
    let ct_vec = hex::decode(&envelope.kem_ciphertext_hex)
        .map_err(|e| CryptoError::InvalidKey(e.to_string()))?;
    let ct_arr: [u8; ml_kem_768::CT_LEN] = ct_vec.try_into().map_err(|v: Vec<u8>| {
        CryptoError::InvalidLength {
            expected: ml_kem_768::CT_LEN,
            got: v.len(),
        }
    })?;
    let ct = ml_kem_768::CipherText::try_from_bytes(ct_arr)
        .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))?;

    let ss = dk
        .try_decaps(&ct)
        .map_err(|_| CryptoError::Decrypt)?;
    let aead_key = derive_aead_key(&ss.into_bytes(), &ct_arr);

    let nonce_vec = hex::decode(&envelope.nonce_hex).map_err(|_| CryptoError::Decrypt)?;
    if nonce_vec.len() != 12 {
        return Err(CryptoError::Decrypt);
    }
    let payload_ct = hex::decode(&envelope.ciphertext_hex).map_err(|_| CryptoError::Decrypt)?;

    let cipher = Aes256Gcm::new_from_slice(&aead_key).map_err(|_| CryptoError::Decrypt)?;
    cipher
        .decrypt(
            Nonce::from_slice(&nonce_vec),
            Payload {
                msg: &payload_ct,
                aad: ENVELOPE_AAD,
            },
        )
        .map_err(|_| CryptoError::Decrypt)
}
