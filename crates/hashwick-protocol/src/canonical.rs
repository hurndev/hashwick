//! Deterministic canonical JSON serialization and domain-separated signing payloads.
//!
//! These helpers MUST match `packages/protocol/src/codec.ts` byte-for-byte. Verification
//! helpers in this crate always canonicalize the raw `serde_json::Value` of a signed `body`,
//! never a re-serialized typed Rust struct, so unknown fields added by newer peers cannot
//! invalidate otherwise-valid ML-DSA-65 signatures.

use serde_json::Value;

pub const LISTING_SIGNING_DOMAIN: &[u8] = b"hashwick:listing:v1\n";
pub const CREATOR_PROFILE_SIGNING_DOMAIN: &[u8] = b"hashwick:creator-profile:v1\n";
pub const OFFER_SIGNING_DOMAIN: &[u8] = b"hashwick:offer:v1\n";
pub const DIRECT_INVOICE_SIGNING_DOMAIN: &[u8] = b"hashwick:direct-invoice:v1\n";
pub const RANDOM_SAMPLES_SIGNING_DOMAIN: &[u8] = b"hashwick:random-samples:v1\n";

/// Stable deterministic JSON serialization (recursively sorted object keys).
///
/// * objects: keys sorted lexicographically, every present field preserved (including `null`)
/// * arrays: original order preserved
/// * strings/numbers/booleans: exact JSON encoding via `serde_json`
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        Value::Number(n) => n.to_string(),
        // `serde_json::to_string` on a string cannot fail.
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(items) => {
            let mut out = String::with_capacity(2 + items.len() * 8);
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::with_capacity(2 + map.len() * 16);
            out.push('{');
            for (idx, key) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(
                    &serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string()),
                );
                out.push(':');
                if let Some(field) = map.get(*key) {
                    out.push_str(&canonical_json(field));
                }
            }
            out.push('}');
            out
        }
    }
}

pub(crate) fn domain_bytes(domain: &[u8], body: &Value) -> Vec<u8> {
    let mut out = Vec::with_capacity(domain.len() + 128);
    out.extend_from_slice(domain);
    out.extend_from_slice(canonical_json(body).as_bytes());
    out
}

pub fn canonical_listing_bytes(body: &Value) -> Vec<u8> {
    domain_bytes(LISTING_SIGNING_DOMAIN, body)
}

pub fn canonical_creator_profile_bytes(body: &Value) -> Vec<u8> {
    domain_bytes(CREATOR_PROFILE_SIGNING_DOMAIN, body)
}

pub fn canonical_offer_bytes(body: &Value) -> Vec<u8> {
    domain_bytes(OFFER_SIGNING_DOMAIN, body)
}

pub fn canonical_direct_invoice_bytes(body: &Value) -> Vec<u8> {
    domain_bytes(DIRECT_INVOICE_SIGNING_DOMAIN, body)
}

pub fn canonical_random_samples_bytes(body: &Value) -> Vec<u8> {
    domain_bytes(RANDOM_SAMPLES_SIGNING_DOMAIN, body)
}
