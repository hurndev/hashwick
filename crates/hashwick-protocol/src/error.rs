use hashwick_crypto::CryptoError;
use thiserror::Error;

/// Errors returned by Hashwick protocol parsing, verification, and chain helpers.
#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("invalid hex string for {field}: {reason}")]
    InvalidHex { field: String, reason: String },
    #[error("invalid length for {field}: expected {expected}, got {got}")]
    InvalidLength {
        field: String,
        expected: usize,
        got: usize,
    },
    #[error("invalid JSON: {0}")]
    InvalidJson(String),
    #[error("missing JSON field: {0}")]
    MissingField(String),
    #[error("signature verification failed")]
    SignatureVerificationFailed,
    #[error("creator ID mismatch: expected '{expected}', got '{actual}'")]
    CreatorIdMismatch { expected: String, actual: String },
    #[error("listing ID mismatch: expected '{expected}', got '{actual}'")]
    ListingIdMismatch { expected: String, actual: String },
    #[error("ZK proof verification failed: {0}")]
    ZkProof(String),
    #[error("invalid address: {0}")]
    InvalidAddress(String),
    #[error("invalid script: {0}")]
    InvalidScript(String),
    #[error("insufficient funds: {0}")]
    InsufficientFunds(String),
    #[error("dust output: {0}")]
    DustOutput(String),
    #[error("crypto error: {0}")]
    Crypto(#[from] CryptoError),
}

impl ProtocolError {
    pub(crate) fn invalid_hex(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::InvalidHex {
            field: field.into(),
            reason: reason.into(),
        }
    }

    pub(crate) fn invalid_length(
        field: impl Into<String>,
        expected: usize,
        got: usize,
    ) -> Self {
        Self::InvalidLength {
            field: field.into(),
            expected,
            got,
        }
    }
}
