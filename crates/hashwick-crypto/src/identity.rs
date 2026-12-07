use bech32::{Bech32m, Hrp};
use fips204::ml_dsa_65;
use fips204::traits::{KeyGen, SerDes, Signer, Verifier};
use sha2::{Digest, Sha256};

use crate::error::CryptoError;

/// Domain-separation context passed into ML-DSA-65 signing/verification.
pub const IDENTITY_CONTEXT: &[u8] = b"hashwick:identity:v1";

/// Human-readable part for Hashwick post-quantum creator IDs (`hwk1...`).
pub const CREATOR_HRP: &str = "hwk";

/// ML-DSA-65 creator identity keypair.
pub struct CreatorKeypair {
    pk: ml_dsa_65::PublicKey,
    sk: ml_dsa_65::PrivateKey,
}

impl CreatorKeypair {
    /// Generate a fresh random ML-DSA-65 keypair.
    pub fn generate() -> Result<Self, CryptoError> {
        let (pk, sk) =
            ml_dsa_65::try_keygen().map_err(|e| CryptoError::KeyGen(format!("{e:?}")))?;
        Ok(Self { pk, sk })
    }

    /// Deterministically derive an ML-DSA-65 keypair from a 32-byte seed.
    pub fn from_seed(seed: [u8; 32]) -> Self {
        let (pk, sk) = ml_dsa_65::KG::keygen_from_seed(&seed);
        Self { pk, sk }
    }

    /// Reconstruct from raw serialized public and private key bytes.
    pub fn from_bytes(pk_bytes: &[u8], sk_bytes: &[u8]) -> Result<Self, CryptoError> {
        let pk_arr: [u8; ml_dsa_65::PK_LEN] = pk_bytes.try_into().map_err(|_| {
            CryptoError::InvalidLength {
                expected: ml_dsa_65::PK_LEN,
                got: pk_bytes.len(),
            }
        })?;
        let sk_arr: [u8; ml_dsa_65::SK_LEN] = sk_bytes.try_into().map_err(|_| {
            CryptoError::InvalidLength {
                expected: ml_dsa_65::SK_LEN,
                got: sk_bytes.len(),
            }
        })?;
        let pk = ml_dsa_65::PublicKey::try_from_bytes(pk_arr)
            .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))?;
        let sk = ml_dsa_65::PrivateKey::try_from_bytes(sk_arr)
            .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))?;
        Ok(Self { pk, sk })
    }

    /// Export raw ML-DSA-65 public key bytes (1952 bytes).
    pub fn public_key_bytes(&self) -> [u8; ml_dsa_65::PK_LEN] {
        self.pk.clone().into_bytes()
    }

    /// Export raw ML-DSA-65 private key bytes (4032 bytes).
    pub fn secret_key_bytes(&self) -> [u8; ml_dsa_65::SK_LEN] {
        self.sk.clone().into_bytes()
    }

    /// 32-byte SHA-256 fingerprint of the ML-DSA-65 public key.
    pub fn id_hash(&self) -> [u8; 32] {
        creator_id_hash(&self.public_key_bytes())
    }

    /// Bech32m-encoded creator ID (`hwk1...`) derived from the 32-byte public key hash.
    pub fn creator_id(&self) -> Result<String, CryptoError> {
        encode_creator_id(&self.id_hash())
    }

    /// Sign an arbitrary message with ML-DSA-65 under Hashwick's domain context.
    pub fn sign(&self, message: &[u8]) -> Result<[u8; ml_dsa_65::SIG_LEN], CryptoError> {
        self.sk
            .try_sign(message, IDENTITY_CONTEXT)
            .map_err(|e| CryptoError::Sign(format!("{e:?}")))
    }
}

/// Compute the 32-byte SHA-256 fingerprint of a serialized ML-DSA-65 public key.
pub fn creator_id_hash(pk_bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"hashwick:pk:ml-dsa-65:v1");
    hasher.update(pk_bytes);
    hasher.finalize().into()
}

/// Encode a 32-byte creator ID hash into Bech32m (`hwk1...`).
pub fn encode_creator_id(id_hash: &[u8; 32]) -> Result<String, CryptoError> {
    let hrp = Hrp::parse(CREATOR_HRP).map_err(|e| CryptoError::Bech32(e.to_string()))?;
    bech32::encode::<Bech32m>(hrp, id_hash).map_err(|e| CryptoError::Bech32(e.to_string()))
}

/// Decode a Bech32m `hwk1...` creator ID back to its 32-byte hash.
pub fn decode_creator_id(id: &str) -> Result<[u8; 32], CryptoError> {
    let (hrp, data) = bech32::decode(id).map_err(|e| CryptoError::Bech32(e.to_string()))?;
    if hrp.as_str() != CREATOR_HRP {
        return Err(CryptoError::Bech32(format!(
            "unexpected hrp '{}', expected '{CREATOR_HRP}'",
            hrp.as_str()
        )));
    }
    data.try_into().map_err(|v: Vec<u8>| CryptoError::InvalidLength {
        expected: 32,
        got: v.len(),
    })
}

/// Verify an ML-DSA-65 signature produced by [`CreatorKeypair::sign`].
pub fn verify_signature(pk_bytes: &[u8], message: &[u8], sig_bytes: &[u8]) -> Result<bool, CryptoError> {
    let pk_arr: [u8; ml_dsa_65::PK_LEN] = pk_bytes.try_into().map_err(|_| {
        CryptoError::InvalidLength {
            expected: ml_dsa_65::PK_LEN,
            got: pk_bytes.len(),
        }
    })?;
    let sig_arr: [u8; ml_dsa_65::SIG_LEN] = sig_bytes.try_into().map_err(|_| {
        CryptoError::InvalidLength {
            expected: ml_dsa_65::SIG_LEN,
            got: sig_bytes.len(),
        }
    })?;
    let pk = ml_dsa_65::PublicKey::try_from_bytes(pk_arr)
        .map_err(|e| CryptoError::InvalidKey(format!("{e:?}")))?;
    Ok(pk.verify(message, &sig_arr, IDENTITY_CONTEXT))
}

/// Canonical payload a creator signs to bind a web domain (legacy helper; the app uses DNS TXT).
pub fn domain_binding_message(domain: &str, creator_id: &str) -> Vec<u8> {
    format!("hashwick:domain-verify:v1\n{}\n{}", domain.trim().to_ascii_lowercase(), creator_id)
        .into_bytes()
}
