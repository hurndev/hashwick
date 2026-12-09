//! Unified error type for the reusable Hashwick buyer SDK.

use hashwick_crypto::CryptoError;
use hashwick_protocol::{ApiErrorBody, ProtocolError};
use thiserror::Error;

/// Errors surfaced by [`crate::StorefrontClient`], the local vault, and the shared buyer
/// workflow.
#[derive(Debug, Error)]
pub enum ClientError {
    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),

    #[error("crypto error: {0}")]
    Crypto(#[from] CryptoError),

    #[error("HTTP transport error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("storefront API error (HTTP {status}): {}", body.error)]
    Api {
        status: u16,
        body: ApiErrorBody,
        /// Raw response text when the storefront did not return a structured `ApiErrorBody`.
        raw_body: Option<String>,
    },

    #[error("storefront returned invalid JSON: {0}")]
    Json(#[from] serde_json::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("invalid storefront URL: {0}")]
    InvalidUrl(String),

    #[error("verification failed: {0}")]
    VerificationFailed(String),

    #[error("vault error: {0}")]
    Vault(String),

    #[error("invalid request payload: {0}")]
    InvalidInput(String),

    #[error("passphrase required")]
    PassphraseRequired,

    #[error("blob download failed: {0}")]
    Blob(String),
}

impl ClientError {
    pub(crate) fn api_error(status: u16, body_text: &str) -> Self {
        match serde_json::from_str::<ApiErrorBody>(body_text) {
            Ok(body) => ClientError::Api {
                status,
                body,
                raw_body: None,
            },
            Err(_) => ClientError::Api {
                status,
                body: ApiErrorBody {
                    error: body_text.trim().to_string(),
                    code: None,
                    retry_after: None,
                },
                raw_body: Some(body_text.to_string()),
            },
        }
    }

    pub fn api_code(&self) -> Option<&str> {
        match self {
            ClientError::Api { body, .. } => body.code.as_deref(),
            _ => None,
        }
    }
}
