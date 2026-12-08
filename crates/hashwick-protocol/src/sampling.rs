//! Verifiable random samples: deterministic block-hash slice selection, the signed
//! post-confirmation reveal sidecar, and pure preview helpers.
//!
//! This module is a byte-for-byte Rust port of `packages/protocol/src/sampling.ts` so buyers
//! and sellers independently compute the exact same slice picks from a confirmed anchor block
//! hash. All helpers are pure: no networking, no filesystem, no clock.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use hashwick_crypto::{creator_id_hash, encode_creator_id, verify_signature};

use crate::canonical::{domain_bytes, RANDOM_SAMPLES_SIGNING_DOMAIN};
use crate::error::ProtocolError;
use crate::types::{ListingArtifact, ListingBody};
use crate::util::decode_hex;

// ---------------------------------------------------------------------------------------------
// Sampling commitment (`ListingBody.randomSampling`)
// ---------------------------------------------------------------------------------------------

/// How slice selection is weighted (`byte-weighted` legacy v1, `per-file` v2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RandomSamplingSelectionMode {
    #[serde(rename = "byte-weighted")]
    ByteWeighted,
    #[serde(rename = "per-file")]
    PerFile,
}

/// Signed per-file sampling eligibility breakdown for buyer transparency.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomSamplingFileStatus {
    pub filename: String,
    pub mime_type: String,
    pub sampled: bool,
    pub kind: String,
    pub slice_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Opt-in random sampling commitment embedded in `ListingBody.randomSampling`.
///
/// Kept as raw JSON on [`ListingBody`] and parsed here on demand so unknown extra fields can
/// never break older clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomSamplingSpec {
    pub version: u32,
    /// `epub`, `cbz`, or `bundle`.
    pub container_format: String,
    pub original_filename: String,
    pub original_mime_type: String,
    /// Ordered artifact IDs in `ListingBody.artifacts[]` eligible for sampling.
    pub slice_artifact_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container_shell_artifact_id: Option<String>,
    /// Target unique slices deterministically selected by the confirmed block hash (1..15).
    pub sample_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection_mode: Option<RandomSamplingSelectionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_statuses: Option<Vec<RandomSamplingFileStatus>>,
}

impl RandomSamplingSpec {
    /// Parse the commitment from its raw JSON value on the listing body.
    pub fn from_value(value: &Value) -> Result<Self, ProtocolError> {
        serde_json::from_value(value.clone())
            .map_err(|error| ProtocolError::InvalidJson(error.to_string()))
    }

    /// Parse the commitment from a listing body's raw `randomSampling` field, if present.
    pub fn from_listing_body(body: &ListingBody) -> Result<Option<Self>, ProtocolError> {
        body.random_sampling
            .as_ref()
            .map(Self::from_value)
            .transpose()
    }
}

// ---------------------------------------------------------------------------------------------
// Deterministic slice selection (matches packages/protocol/src/sampling.ts byte-for-byte)
// ---------------------------------------------------------------------------------------------

/// One slice eligible for sampling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RandomSampleSliceInput {
    pub id: String,
    pub plaintext_size_bytes: u64,
    /// Optional file group used when the selection mode is `per-file`.
    pub file_group: Option<String>,
}

/// One slice deterministically selected by the confirmed anchor block hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedRandomSlice {
    pub artifact_id: String,
    pub slice_index: u32,
    pub byte_offset: u64,
    pub plaintext_size_bytes: u64,
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest: [u8; 32] = hasher.finalize().into();
    hex::encode(digest)
}

fn is_hex_64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Derive deterministic file-group keys for each slice ID.
///
/// Uses the signed `fileStatuses` slice counts when they cover every slice, falling back to
/// the slice ID prefix (`f0-`, `f1-`, ... -> `file-0` style keys from statuses).
pub fn assign_slice_file_groups(
    slice_ids: &[String],
    file_statuses: Option<&[RandomSamplingFileStatus]>,
) -> Vec<String> {
    if let Some(statuses) = file_statuses.filter(|list| !list.is_empty()) {
        let sampled: Vec<&RandomSamplingFileStatus> =
            statuses.iter().filter(|f| f.sampled && f.slice_count > 0).collect();
        let total_from_statuses: u32 = sampled.iter().map(|f| f.slice_count).sum();
        if total_from_statuses as usize == slice_ids.len() {
            let mut groups = Vec::with_capacity(slice_ids.len());
            for (file_idx, status) in sampled.iter().enumerate() {
                for _ in 0..status.slice_count {
                    groups.push(format!("file-{file_idx}"));
                }
            }
            return groups;
        }
    }
    slice_ids
        .iter()
        .map(|id| {
            let prefix = id.split_once('-').map(|(prefix, _)| prefix);
            match prefix {
                Some(prefix) if !prefix.is_empty() => prefix.to_ascii_lowercase(),
                _ => "file-0".to_string(),
            }
        })
        .collect()
}

#[derive(Clone)]
struct EligibleEntry {
    id: String,
    slice_index: u32,
    size: u64,
    start_byte: u64,
    end_byte: u64,
}

/// Deterministic slice selector driven by a confirmed block hash.
///
/// * `byte-weighted` (legacy default): cumulative byte offset across all slices.
/// * `per-file`: distinct files first, byte-weighted within each file, with a 50% per-file
///   reveal cap so random sampling can never expose a whole file.
pub fn select_random_sample_slices(
    anchor_block_hash: &str,
    listing_id: &str,
    slices: &[RandomSampleSliceInput],
    sample_count: u32,
    selection_mode: Option<RandomSamplingSelectionMode>,
) -> Result<Vec<SelectedRandomSlice>, ProtocolError> {
    let block_hash = anchor_block_hash.trim().to_ascii_lowercase();
    if !is_hex_64(&block_hash) {
        return Err(ProtocolError::InvalidJson(
            "anchorBlockHash must be a 64-char hex string".to_string(),
        ));
    }
    if slices.is_empty() {
        return Ok(Vec::new());
    }

    let normalized: Vec<(String, u32, u64, Option<&str>)> = slices
        .iter()
        .enumerate()
        .map(|(index, slice)| {
            (
                slice.id.clone(),
                index as u32,
                slice.plaintext_size_bytes.max(1),
                slice.file_group.as_deref(),
            )
        })
        .collect();

    let result = match selection_mode {
        Some(RandomSamplingSelectionMode::PerFile) => select_per_file(
            &block_hash,
            listing_id,
            &normalized,
            sample_count,
        ),
        _ => select_byte_weighted(&block_hash, listing_id, &normalized, sample_count),
    };

    let mut picked = result;
    picked.sort_by_key(|slice| slice.slice_index);
    Ok(picked)
}

fn select_byte_weighted(
    block_hash: &str,
    listing_id: &str,
    normalized: &[(String, u32, u64, Option<&str>)],
    sample_count: u32,
) -> Vec<SelectedRandomSlice> {
    let mut eligible: Vec<EligibleEntry> = Vec::with_capacity(normalized.len());
    let mut cursor: u64 = 0;
    for (id, slice_index, size, _) in normalized {
        eligible.push(EligibleEntry {
            id: id.clone(),
            slice_index: *slice_index,
            size: *size,
            start_byte: cursor,
            end_byte: cursor + size,
        });
        cursor += size;
    }
    let eligible_total_bytes = cursor;

    // Math.min(len, Math.max(1, Math.min(15, sampleCount)))
    let target_count = eligible.len().min(sample_count.clamp(1, 15) as usize);

    let mut picked_ids: Vec<String> = Vec::new();
    let mut picked: Vec<SelectedRandomSlice> = Vec::new();
    let max_attempts = target_count * 32 + 64;
    for attempt in 0..max_attempts {
        if picked.len() >= target_count {
            break;
        }
        let digest = sha256_hex(&format!(
            "hashwick:sample-pick:v1\n{block_hash}\n{listing_id}\n{attempt}"
        ));
        let rand64 = u64::from_str_radix(&digest[..16], 16).unwrap_or(0);
        let byte_offset = rand64 % eligible_total_bytes;
        if let Some(hit) = eligible
            .iter()
            .find(|entry| byte_offset >= entry.start_byte && byte_offset < entry.end_byte)
        {
            if !picked_ids.contains(&hit.id) {
                picked_ids.push(hit.id.clone());
                picked.push(SelectedRandomSlice {
                    artifact_id: hit.id.clone(),
                    slice_index: hit.slice_index,
                    byte_offset,
                    plaintext_size_bytes: hit.size,
                });
            }
        }
    }

    // Deterministic tie-breaker fill if extreme byte skew prevented reaching the target.
    if picked.len() < target_count {
        let mut remaining: Vec<&EligibleEntry> = eligible
            .iter()
            .filter(|entry| !picked_ids.contains(&entry.id))
            .collect();
        remaining.sort_by_key(|entry| {
            sha256_hex(&format!(
                "hashwick:sample-fill:v1\n{block_hash}\n{listing_id}\n{}",
                entry.id
            ))
        });
        for entry in remaining {
            if picked.len() >= target_count {
                break;
            }
            picked_ids.push(entry.id.clone());
            picked.push(SelectedRandomSlice {
                artifact_id: entry.id.clone(),
                slice_index: entry.slice_index,
                byte_offset: entry.start_byte,
                plaintext_size_bytes: entry.size,
            });
        }
    }

    picked
}

/// Slices of one source file inside the per-file selection mode.
struct FileSlice {
    id: String,
    slice_index: u32,
    size: u64,
}

/// All slices belonging to one file group, in group registration order.
struct FileGroupSlices {
    name: String,
    slices: Vec<FileSlice>,
}

struct FilePool {
    group_id: String,
    eligible: Vec<EligibleEntry>,
    eligible_total_bytes: u64,
    max_picks: usize,
    picked_count: usize,
}

fn select_per_file(
    block_hash: &str,
    listing_id: &str,
    normalized: &[(String, u32, u64, Option<&str>)],
    sample_count: u32,
) -> Vec<SelectedRandomSlice> {
    let ids: Vec<String> = normalized.iter().map(|(id, _, _, _)| id.clone()).collect();
    let fallback_groups = assign_slice_file_groups(&ids, None);

    let mut group_order: Vec<String> = Vec::new();
    let mut grouped: Vec<FileGroupSlices> = Vec::new();
    for (index, (id, slice_index, size, file_group)) in normalized.iter().enumerate() {
        let gid = file_group
            .filter(|group| !group.is_empty())
            .unwrap_or(&fallback_groups[index])
            .to_string();
        let slice = FileSlice {
            id: id.clone(),
            slice_index: *slice_index,
            size: *size,
        };
        if let Some(existing) = grouped.iter_mut().find(|group| group.name == gid) {
            existing.slices.push(slice);
        } else {
            group_order.push(gid.clone());
            grouped.push(FileGroupSlices {
                name: gid,
                slices: vec![slice],
            });
        }
    }

    let mut file_pools: Vec<FilePool> = Vec::new();
    for group_id in &group_order {
        let file_slices = &grouped
            .iter()
            .find(|group| &group.name == group_id)
            .expect("group registered above")
            .slices;
        let mut eligible: Vec<EligibleEntry> = Vec::with_capacity(file_slices.len());
        let mut cursor: u64 = 0;
        for slice in file_slices {
            eligible.push(EligibleEntry {
                id: slice.id.clone(),
                slice_index: slice.slice_index,
                size: slice.size,
                start_byte: cursor,
                end_byte: cursor + slice.size,
            });
            cursor += slice.size;
        }
        let eligible_total_bytes = cursor;
        let max_picks = eligible
            .len()
            .min((file_slices.len() / 2).max(1));
        file_pools.push(FilePool {
            group_id: group_id.clone(),
            eligible,
            eligible_total_bytes,
            max_picks,
            picked_count: 0,
        });
    }

    let total_safe_cap: usize = file_pools.iter().map(|pool| pool.max_picks).sum();
    // Math.min(totalSafeCap, Math.max(1, Math.min(15, sampleCount)))
    let target_count = total_safe_cap.min(sample_count.clamp(1, 15) as usize).max(1);

    let mut picked_ids: Vec<String> = Vec::new();
    let mut picked: Vec<SelectedRandomSlice> = Vec::new();
    let mut round: u32 = 0;
    while picked.len() < target_count {
        let available: Vec<usize> = (0..file_pools.len())
            .filter(|&index| {
                let pool = &file_pools[index];
                pool.picked_count < pool.max_picks
                    && pool.eligible.iter().any(|entry| !picked_ids.contains(&entry.id))
            })
            .collect();
        if available.is_empty() {
            break;
        }

        let mut ranked: Vec<(String, usize)> = available
            .into_iter()
            .map(|index| {
                let pool = &file_pools[index];
                let rank = sha256_hex(&format!(
                    "hashwick:sample-file:v2\n{block_hash}\n{listing_id}\n{round}\n{}",
                    pool.group_id
                ));
                (rank, index)
            })
            .collect::<Vec<_>>();
        ranked.sort_by(|a, b| a.0.cmp(&b.0));

        for (_, pool_index) in ranked {
            if picked.len() >= target_count {
                break;
            }
            let pool = &file_pools[pool_index];
            let mut chosen: Option<SelectedRandomSlice> = None;
            for attempt in 0..64u32 {
                let digest = sha256_hex(&format!(
                    "hashwick:sample-pick:v2\n{block_hash}\n{listing_id}\n{round}\n{}\n{attempt}",
                    pool.group_id
                ));
                let rand64 = u64::from_str_radix(&digest[..16], 16).unwrap_or(0);
                let byte_offset = rand64 % pool.eligible_total_bytes;
                if let Some(hit) = pool
                    .eligible
                    .iter()
                    .find(|entry| byte_offset >= entry.start_byte && byte_offset < entry.end_byte)
                {
                    if !picked_ids.contains(&hit.id) {
                        chosen = Some(SelectedRandomSlice {
                            artifact_id: hit.id.clone(),
                            slice_index: hit.slice_index,
                            byte_offset,
                            plaintext_size_bytes: hit.size,
                        });
                        break;
                    }
                }
            }
            if chosen.is_none() {
                let mut remaining: Vec<&EligibleEntry> = pool
                    .eligible
                    .iter()
                    .filter(|entry| !picked_ids.contains(&entry.id))
                    .collect();
                remaining.sort_by_key(|entry| {
                    sha256_hex(&format!(
                        "hashwick:sample-fill:v2\n{block_hash}\n{listing_id}\n{}\n{}",
                        pool.group_id, entry.id
                    ))
                });
                if let Some(first) = remaining.first() {
                    chosen = Some(SelectedRandomSlice {
                        artifact_id: first.id.clone(),
                        slice_index: first.slice_index,
                        byte_offset: first.start_byte,
                        plaintext_size_bytes: first.size,
                    });
                }
            }
            if let Some(slice) = chosen {
                picked_ids.push(slice.artifact_id.clone());
                picked.push(slice);
                file_pools[pool_index].picked_count += 1;
            }
        }
        round += 1;
    }

    picked
}

/// Convenience wrapper selecting over a listing's `artifacts[]` + sampling commitment.
pub fn select_random_sample_artifacts(
    anchor_block_hash: &str,
    listing_id: &str,
    artifacts: &[ListingArtifact],
    random_sampling: &RandomSamplingSpec,
) -> Result<Vec<SelectedRandomSlice>, ProtocolError> {
    let by_id = artifacts
        .iter()
        .map(|artifact| (artifact.id.as_str(), artifact))
        .collect::<std::collections::HashMap<_, _>>();
    let file_groups = assign_slice_file_groups(
        &random_sampling.slice_artifact_ids,
        random_sampling.file_statuses.as_deref(),
    );

    let mut slices: Vec<RandomSampleSliceInput> = Vec::new();
    for (index, id) in random_sampling.slice_artifact_ids.iter().enumerate() {
        let artifact = by_id.get(id.as_str()).ok_or_else(|| {
            ProtocolError::InvalidJson(format!(
                "RandomSamplingSpec references missing artifact \"{id}\""
            ))
        })?;
        slices.push(RandomSampleSliceInput {
            id: artifact.id.clone(),
            plaintext_size_bytes: artifact.plaintext_size_bytes,
            file_group: file_groups.get(index).cloned(),
        });
    }

    select_random_sample_slices(
        anchor_block_hash,
        listing_id,
        &slices,
        random_sampling.sample_count,
        random_sampling.selection_mode,
    )
}

/// Map each slice artifact ID (in `slice_artifact_ids` order) to its source filename.
///
/// Uses the signed `fileStatuses` when they cover every slice; otherwise falls back to the
/// container's `originalFilename` for non-bundle listings. Slices with no known source file
/// map to `None`.
pub fn slice_source_filenames(spec: &RandomSamplingSpec) -> Vec<Option<String>> {
    let ids = &spec.slice_artifact_ids;
    let mut out: Vec<Option<String>> = vec![None; ids.len()];

    if let Some(statuses) = spec.file_statuses.as_deref().filter(|l| !l.is_empty()) {
        let sampled: Vec<&RandomSamplingFileStatus> =
            statuses.iter().filter(|f| f.sampled && f.slice_count > 0).collect();
        let total: u32 = sampled.iter().map(|f| f.slice_count).sum();
        if total as usize == ids.len() {
            let mut cursor = 0usize;
            for status in sampled {
                for _ in 0..status.slice_count {
                    if cursor < out.len() {
                        out[cursor] = Some(status.filename.clone());
                        cursor += 1;
                    }
                }
            }
            return out;
        }
    }

    if spec.container_format != "bundle" && !spec.original_filename.trim().is_empty() {
        for slot in out.iter_mut() {
            *slot = Some(spec.original_filename.clone());
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Signed reveal sidecar (`GET /api/listings/:id/random-samples`)
// ---------------------------------------------------------------------------------------------

/// Anchor transaction confirmation state reported by the storefront.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorBlockInfo {
    pub listing_id: String,
    pub anchor_tx_id: String,
    pub confirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_block_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_block_height: Option<u64>,
    pub confirmations: u64,
}

/// One revealed slice with its public item tag, derived subkey, and proof blob hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomSampleRevealEntry {
    pub artifact_id: String,
    pub slice_index: u32,
    pub title: String,
    pub mime_type: String,
    pub tag16_hex: String,
    pub k_item_hex: String,
    pub pi_sample_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi_sample_mirrors: Option<Vec<String>>,
}

/// Typed view over the signed reveal sidecar body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomSampleSetBody {
    pub version: u32,
    pub listing_id: String,
    pub revision: u32,
    pub anchor_block_hash: String,
    pub anchor_block_height: u64,
    pub samples: Vec<RandomSampleRevealEntry>,
    pub created_at: String,
}

/// Verified signed reveal sidecar: the typed body plus the raw JSON it was signed over.
#[derive(Debug, Clone)]
pub struct SignedRandomSampleSet {
    pub body: RandomSampleSetBody,
    /// Raw signed body value, preserved so future optional fields never break signatures.
    pub body_raw: Value,
    pub creator_public_key_hex: String,
    pub signature_hex: String,
}

/// Verify the ML-DSA-65 reveal sidecar signature and creator identity.
///
/// The signature covers the UTF-8 bytes of
/// `format!("hashwick:random-samples:v1\n{}", canonical_json(&raw_body))`, exactly like
/// `SignedListing`: canonicalization runs over the raw JSON value, so unknown extra fields
/// cannot invalidate otherwise-valid signatures. The signing key must derive the listing's
/// creator ID and match the listing's pinned `creatorPublicKeyHex`.
pub fn verify_signed_random_sample_set_value(
    value: &Value,
    expected_creator_id: &str,
    expected_creator_public_key_hex: &str,
) -> Result<SignedRandomSampleSet, ProtocolError> {
    let body_raw = value
        .get("body")
        .filter(|body| body.is_object())
        .ok_or_else(|| ProtocolError::MissingField("body".to_string()))?
        .clone();
    let body: RandomSampleSetBody = serde_json::from_value(body_raw.clone())
        .map_err(|error| ProtocolError::InvalidJson(error.to_string()))?;

    let creator_public_key_hex = value
        .get("creatorPublicKeyHex")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::MissingField("creatorPublicKeyHex".to_string()))?
        .trim()
        .to_string();
    let signature_hex = value
        .get("signatureHex")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::MissingField("signatureHex".to_string()))?
        .trim()
        .to_string();

    if !creator_public_key_hex
        .trim()
        .eq_ignore_ascii_case(expected_creator_public_key_hex.trim())
    {
        return Err(ProtocolError::InvalidJson(
            "sample set creator public key does not match the listing's creator key".to_string(),
        ));
    }

    let public_key = decode_hex("creatorPublicKeyHex", &creator_public_key_hex)?;
    let signature = decode_hex("signatureHex", &signature_hex)?;
    let message = domain_bytes(RANDOM_SAMPLES_SIGNING_DOMAIN, &body_raw);
    if !verify_signature(&public_key, &message, &signature)? {
        return Err(ProtocolError::SignatureVerificationFailed);
    }
    let derived_creator_id = encode_creator_id(&creator_id_hash(&public_key))?;
    if derived_creator_id != expected_creator_id {
        return Err(ProtocolError::CreatorIdMismatch {
            expected: expected_creator_id.to_string(),
            actual: derived_creator_id,
        });
    }

    Ok(SignedRandomSampleSet {
        body,
        body_raw,
        creator_public_key_hex,
        signature_hex,
    })
}

// ---------------------------------------------------------------------------------------------
// Preview helpers
// ---------------------------------------------------------------------------------------------

const TEXT_PREVIEW_EXTENSIONS: &[&str] = &[
    "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml", "log", "srt",
    "vtt", "ini", "toml", "css", "scss", "less", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py",
    "rs", "go", "c", "cpp", "cc", "h", "hpp", "java", "kt", "rb", "php", "sql", "sh", "bash",
    "zsh", "tex", "rst",
];

/// Derive the preview MIME type of a sample's plaintext from the SIGNED artifact filename.
///
/// Never trust unverified storefront headers: the seller-signed filename is the only
/// committed source of the plaintext's type.
pub fn guess_preview_mime(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".html") || lower.ends_with(".htm") || lower.ends_with(".xhtml") {
        return "text/html";
    }
    match extension(&lower).as_deref() {
        Some("jpg") | Some("jpeg") => return "image/jpeg",
        Some("png") => return "image/png",
        Some("webp") => return "image/webp",
        Some("gif") => return "image/gif",
        Some("bmp") => return "image/bmp",
        Some("avif") => return "image/avif",
        Some("svg") => return "image/svg+xml",
        Some("mp3") => return "audio/mpeg",
        Some("wav") => return "audio/wav",
        Some("flac") => return "audio/flac",
        Some("ogg") | Some("oga") => return "audio/ogg",
        Some("opus") => return "audio/opus",
        Some("aac") => return "audio/aac",
        Some("m4a") => return "audio/mp4",
        Some("mp4") | Some("m4v") => return "video/mp4",
        Some("webm") => return "video/webm",
        Some("pdf") => return "application/pdf",
        _ => {}
    }
    if let Some(extension) = extension(&lower) {
        if TEXT_PREVIEW_EXTENSIONS.contains(&extension.as_str()) {
            return "text/plain";
        }
    }
    "application/octet-stream"
}

fn extension(lower: &str) -> Option<String> {
    let stem = lower.rsplit_once('/').map(|(_, name)| name).unwrap_or(lower);
    stem.rsplit_once('.').map(|(_, extension)| extension.to_string())
}

// ---------------------------------------------------------------------------------------------
// Tests (golden vectors generated from packages/protocol/src/sampling.ts)
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const BLOCK_HASH_A: &str =
        "000000000000000002a9f4c8e1d7b3a560f9c2e4a7d183b5c9e0142738495a6b";
    const BLOCK_HASH_B: &str =
        "000000000000000009f1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f607";

    fn even_slices() -> Vec<RandomSampleSliceInput> {
        (1..=40)
            .map(|index| RandomSampleSliceInput {
                id: format!("slice-{:03}", index),
                plaintext_size_bytes: 3_000,
                file_group: None,
            })
            .collect()
    }

    fn golden_even_a() -> Vec<(&'static str, u32, u64)> {
        vec![
            ("slice-008", 7, 23268),
            ("slice-013", 12, 38040),
            ("slice-016", 15, 47371),
            ("slice-030", 29, 87574),
            ("slice-036", 35, 105005),
        ]
    }

    fn golden_even_b() -> Vec<(&'static str, u32, u64)> {
        vec![
            ("slice-002", 1, 4546),
            ("slice-011", 10, 32144),
            ("slice-017", 16, 49486),
            ("slice-030", 29, 88846),
            ("slice-033", 32, 96939),
        ]
    }

    fn assert_matches_golden(
        picked: &[SelectedRandomSlice],
        golden: &[(&'static str, u32, u64)],
    ) {
        assert_eq!(picked.len(), golden.len());
        for (slice, (id, index, offset)) in picked.iter().zip(golden) {
            assert_eq!(slice.artifact_id, *id);
            assert_eq!(slice.slice_index, *index);
            assert_eq!(slice.byte_offset, *offset);
            assert_eq!(slice.plaintext_size_bytes, 3_000);
        }
    }

    #[test]
    fn byte_weighted_selection_matches_typescript_golden_vectors() {
        let picked = select_random_sample_slices(
            BLOCK_HASH_A,
            "novel-01",
            &even_slices(),
            5,
            None,
        )
        .expect("selection");
        assert_matches_golden(&picked, &golden_even_a());

        // Deterministic: the same inputs pick the same slices.
        let repeat = select_random_sample_slices(
            BLOCK_HASH_A,
            "novel-01",
            &even_slices(),
            5,
            None,
        )
        .expect("selection");
        assert_eq!(picked, repeat);

        // A different confirmed block hash picks a different set.
        let other = select_random_sample_slices(
            BLOCK_HASH_B,
            "novel-01",
            &even_slices(),
            5,
            None,
        )
        .expect("selection");
        assert_matches_golden(&other, &golden_even_b());
        let ids_a: Vec<&str> = picked.iter().map(|s| s.artifact_id.as_str()).collect();
        let ids_b: Vec<&str> = other.iter().map(|s| s.artifact_id.as_str()).collect();
        assert_ne!(ids_a, ids_b);
    }

    #[test]
    fn byte_weighted_selection_defeats_size_skew_cheating() {
        let mut skewed: Vec<RandomSampleSliceInput> = (0..99)
            .map(|index| RandomSampleSliceInput {
                id: format!("tiny-{index}"),
                plaintext_size_bytes: 100,
                file_group: None,
            })
            .collect();
        skewed.push(RandomSampleSliceInput {
            id: "giant-garbage".to_string(),
            plaintext_size_bytes: 10_000_000,
            file_group: None,
        });

        let picked = select_random_sample_slices(
            BLOCK_HASH_A,
            "scam-attempt",
            &skewed,
            3,
            None,
        )
        .expect("selection");
        // Golden vector from the TypeScript implementation.
        assert_eq!(picked.len(), 3);
        let flat: Vec<(&str, u32, u64)> = picked
            .iter()
            .map(|s| (s.artifact_id.as_str(), s.slice_index, s.byte_offset))
            .collect();
        assert_eq!(
            flat,
            vec![
                ("tiny-72", 72, 7200),
                ("tiny-95", 95, 9500),
                ("giant-garbage", 99, 1637328),
            ]
        );
        // The byte-weighted pick must include the giant slice.
        assert!(picked.iter().any(|s| s.artifact_id == "giant-garbage"));
    }

    fn mixed_slices() -> Vec<RandomSampleSliceInput> {
        let mut slices: Vec<RandomSampleSliceInput> = (0..8)
            .map(|index| RandomSampleSliceInput {
                id: format!("f0-audio-{index}"),
                plaintext_size_bytes: 5_000_000,
                file_group: Some("file-0".to_string()),
            })
            .collect();
        slices.extend((0..3).map(|index| RandomSampleSliceInput {
            id: format!("f1-imgstrip-{index}"),
            plaintext_size_bytes: 500_000,
            file_group: Some("file-1".to_string()),
        }));
        slices.extend((0..4).map(|index| RandomSampleSliceInput {
            id: format!("f2-text-{index}"),
            plaintext_size_bytes: 2_500,
            file_group: Some("file-2".to_string()),
        }));
        slices
    }

    #[test]
    fn per_file_selection_matches_typescript_golden_vectors() {
        let picked3 = select_random_sample_slices(
            BLOCK_HASH_A,
            "mixed-album",
            &mixed_slices(),
            3,
            Some(RandomSamplingSelectionMode::PerFile),
        )
        .expect("selection");
        let flat: Vec<(&str, u32, u64)> = picked3
            .iter()
            .map(|s| (s.artifact_id.as_str(), s.slice_index, s.byte_offset))
            .collect();
        assert_eq!(
            flat,
            vec![
                ("f0-audio-4", 4, 22668346),
                ("f1-imgstrip-0", 8, 341039),
                ("f2-text-2", 13, 6119),
            ]
        );
        // One slice from each of the three distinct files.
        assert_eq!(picked3.iter().filter(|s| s.artifact_id.starts_with("f0-")).count(), 1);
        assert_eq!(picked3.iter().filter(|s| s.artifact_id.starts_with("f1-")).count(), 1);
        assert_eq!(picked3.iter().filter(|s| s.artifact_id.starts_with("f2-")).count(), 1);

        // Requesting 10 hits the 50% per-file reveal caps: 4 + 1 + 2 = 7 slices.
        let picked10 = select_random_sample_slices(
            BLOCK_HASH_A,
            "mixed-album",
            &mixed_slices(),
            10,
            Some(RandomSamplingSelectionMode::PerFile),
        )
        .expect("selection");
        let flat10: Vec<(&str, u32, u64)> = picked10
            .iter()
            .map(|s| (s.artifact_id.as_str(), s.slice_index, s.byte_offset))
            .collect();
        assert_eq!(
            flat10,
            vec![
                ("f0-audio-0", 0, 2277400),
                ("f0-audio-4", 4, 22668346),
                ("f0-audio-5", 5, 29085568),
                ("f0-audio-7", 7, 35959860),
                ("f1-imgstrip-0", 8, 341039),
                ("f2-text-2", 13, 6119),
                ("f2-text-3", 14, 8364),
            ]
        );
        // The 3-slice image file is capped at a single revealed band.
        assert_eq!(picked10.iter().filter(|s| s.artifact_id.starts_with("f1-")).count(), 1);
    }

    #[test]
    fn per_file_selection_gives_every_file_roughly_equal_odds() {
        let slices = mixed_slices();
        let mut f0 = 0usize;
        let mut f1 = 0usize;
        let mut f2 = 0usize;
        for round in 0..120u32 {
            let hash = sha256_hex(&format!("block-{round}"));
            let picked = select_random_sample_slices(
                &hash,
                "mixed-album",
                &slices,
                1,
                Some(RandomSamplingSelectionMode::PerFile),
            )
            .expect("selection");
            let id = picked[0].artifact_id.as_str();
            if id.starts_with("f0-") {
                f0 += 1;
            } else if id.starts_with("f1-") {
                f1 += 1;
            } else {
                f2 += 1;
            }
        }
        for count in [f0, f1, f2] {
            assert!(
                (25..=55).contains(&count),
                "unexpected distribution {f0}/{f1}/{f2}"
            );
        }
    }

    #[test]
    fn assign_slice_file_groups_uses_signed_statuses_then_id_prefixes() {
        let ids: Vec<String> = ["f0-a-0", "f0-a-1", "f1-b-0", "f1-b-1", "f1-b-2"]
            .iter()
            .map(ToString::to_string)
            .collect();
        let statuses = vec![
            RandomSamplingFileStatus {
                filename: "a.mp3".to_string(),
                mime_type: "audio/mpeg".to_string(),
                sampled: true,
                kind: "audio".to_string(),
                slice_count: 2,
                reason: None,
            },
            RandomSamplingFileStatus {
                filename: "b.svg".to_string(),
                mime_type: "image/svg+xml".to_string(),
                sampled: false,
                kind: "unsupported".to_string(),
                slice_count: 0,
                reason: Some("vector".to_string()),
            },
            RandomSamplingFileStatus {
                filename: "c.txt".to_string(),
                mime_type: "text/plain".to_string(),
                sampled: true,
                kind: "text".to_string(),
                slice_count: 3,
                reason: None,
            },
        ];
        // Golden vector from the TypeScript implementation.
        assert_eq!(
            assign_slice_file_groups(&ids, Some(&statuses)),
            vec!["file-0", "file-0", "file-1", "file-1", "file-1"]
        );
        // Mismatched totals fall back to ID prefixes; no prefix becomes file-0.
        assert_eq!(
            assign_slice_file_groups(&["f3-x".to_string(), "f4-y".to_string(), "zzz".to_string()], None),
            vec!["f3", "f4", "file-0"]
        );
    }

    #[test]
    fn rejects_malformed_block_hashes_and_empty_slices() {
        assert!(select_random_sample_slices("zz", "l", &even_slices(), 5, None).is_err());
        assert!(select_random_sample_slices("", "l", &even_slices(), 5, None).is_err());
        assert!(select_random_sample_slices(
            BLOCK_HASH_A,
            "l",
            &[],
            5,
            None
        )
        .unwrap()
        .is_empty());
    }

    #[test]
    fn slice_source_filenames_resolves_via_statuses_and_container_fallback() {
        let mut spec = serde_json::from_value::<RandomSamplingSpec>(serde_json::json!({
            "version": 1,
            "containerFormat": "epub",
            "originalFilename": "novel.epub",
            "originalMimeType": "application/epub+zip",
            "sliceArtifactIds": ["a", "b"],
            "sampleCount": 3
        }))
        .expect("spec");
        // No fileStatuses: non-bundle containers fall back to the original filename.
        assert_eq!(
            slice_source_filenames(&spec),
            vec![Some("novel.epub".to_string()), Some("novel.epub".to_string())]
        );

        // Bundle containers without statuses stay unknown.
        spec.container_format = "bundle".to_string();
        assert_eq!(slice_source_filenames(&spec), vec![None, None]);

        // Covering statuses map slices in order.
        spec.container_format = "bundle".to_string();
        spec.file_statuses = Some(vec![
            RandomSamplingFileStatus {
                filename: "one.mp3".to_string(),
                mime_type: "audio/mpeg".to_string(),
                sampled: true,
                kind: "audio".to_string(),
                slice_count: 1,
                reason: None,
            },
            RandomSamplingFileStatus {
                filename: "skip.svg".to_string(),
                mime_type: "image/svg+xml".to_string(),
                sampled: false,
                kind: "unsupported".to_string(),
                slice_count: 0,
                reason: None,
            },
            RandomSamplingFileStatus {
                filename: "two.txt".to_string(),
                mime_type: "text/plain".to_string(),
                sampled: true,
                kind: "text".to_string(),
                slice_count: 1,
                reason: None,
            },
        ]);
        assert_eq!(
            slice_source_filenames(&spec),
            vec![Some("one.mp3".to_string()), Some("two.txt".to_string())]
        );
    }

    #[test]
    fn guess_preview_mime_uses_signed_filename_extensions() {
        assert_eq!(guess_preview_mime("chapter-001.xhtml"), "text/html");
        assert_eq!(guess_preview_mime("Page12.PNG"), "image/png");
        assert_eq!(guess_preview_mime("clip.mp3"), "audio/mpeg");
        assert_eq!(guess_preview_mime("trailer.M4V"), "video/mp4");
        assert_eq!(guess_preview_mime("paper.pdf"), "application/pdf");
        assert_eq!(guess_preview_mime("notes.md"), "text/plain");
        assert_eq!(guess_preview_mime("cover.svg"), "image/svg+xml");
        assert_eq!(guess_preview_mime("weird.bin"), "application/octet-stream");
        assert_eq!(guess_preview_mime("no-extension"), "application/octet-stream");
    }

    #[test]
    fn spec_parses_from_raw_listing_json() {
        let raw = serde_json::json!({
            "version": 1,
            "containerFormat": "bundle",
            "originalFilename": "album.zip",
            "originalMimeType": "application/zip",
            "sliceArtifactIds": ["f0-slice-001", "f1-slice-001"],
            "containerShellArtifactId": "container-shell",
            "sampleCount": 3,
            "selectionMode": "per-file",
            "fileStatuses": [
                {
                    "filename": "track01.mp3",
                    "mimeType": "audio/mpeg",
                    "sampled": true,
                    "kind": "audio",
                    "sliceCount": 1
                }
            ],
            "futureExtraField": { "ignored": true }
        });
        let spec = RandomSamplingSpec::from_value(&raw).expect("spec");
        assert_eq!(spec.selection_mode, Some(RandomSamplingSelectionMode::PerFile));
        assert_eq!(spec.sample_count, 3);
        assert_eq!(spec.container_shell_artifact_id.as_deref(), Some("container-shell"));
        assert_eq!(spec.file_statuses.as_ref().expect("statuses").len(), 1);
    }
}
