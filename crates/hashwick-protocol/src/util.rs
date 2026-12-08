//! Small internal helpers shared by the protocol modules.

use serde::de::{self, Deserializer};
use serde::Deserialize;

use crate::error::ProtocolError;

/// Decode a hex string into bytes, reporting which field failed.
pub(crate) fn decode_hex(field: &str, value: &str) -> Result<Vec<u8>, ProtocolError> {
    hex::decode(value).map_err(|e| ProtocolError::invalid_hex(field, e.to_string()))
}

/// Decode a fixed-size hex string into an array.
pub(crate) fn decode_array<const N: usize>(
    field: &str,
    value: &str,
) -> Result<[u8; N], ProtocolError> {
    let bytes = decode_hex(field, value)?;
    let len = bytes.len();
    bytes
        .try_into()
        .map_err(|_| ProtocolError::invalid_length(field, N, len))
}

/// Lowercase hex encoding.
pub(crate) fn encode_hex(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// Serde helper accepting either a JSON integer or a decimal string.
pub(crate) fn de_u64_any<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    u64_from_value(&value).map_err(de::Error::custom)
}

/// Serde helper accepting a missing field, `null`, an integer, or a decimal string.
pub(crate) fn de_opt_u64_any<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    if value.is_null() {
        return Ok(None);
    }
    u64_from_value(&value).map(Some).map_err(de::Error::custom)
}

pub(crate) fn u64_from_value(value: &serde_json::Value) -> Result<u64, String> {
    match value {
        serde_json::Value::Number(n) => n
            .as_u64()
            .ok_or_else(|| format!("expected a non-negative integer, got {n}")),
        serde_json::Value::String(s) => s
            .trim()
            .parse::<u64>()
            .map_err(|_| format!("expected a decimal integer, got '{s}'")),
        other => Err(format!("expected an integer, got {other}")),
    }
}
