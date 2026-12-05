use thiserror::Error;

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("key generation failed: {0}")]
    KeyGen(String),
    #[error("signature generation failed: {0}")]
    Sign(String),
    #[error("invalid key or signature length: expected {expected}, got {got}")]
    InvalidLength { expected: usize, got: usize },
    #[error("invalid key material: {0}")]
    InvalidKey(String),
    #[error("encryption failed")]
    Encrypt,
    #[error("decryption failed (wrong key or tampered ciphertext)")]
    Decrypt,
    #[error("invalid ciphertext header or truncated stream")]
    InvalidArchive,
    #[error("bech32 encoding error: {0}")]
    Bech32(String),
    #[error("key commitment mismatch: unwrapped key does not match h_master")]
    KeyCommitmentMismatch,
}
