//! Trust-minimized verifiable random samples: full local verification of the seller's
//! post-confirmation reveal sidecar, from ML-DSA-65 signature through block-hash slice
//! selection, KKW `pi_sample` zero-knowledge proofs, and per-slice decryption.
//!
//! Nothing the storefront returns is trusted blindly:
//! 1. The signed sample set is verified against the listing's pinned creator key.
//! 2. The revealed slices are recomputed locally from the confirmed anchor block hash.
//! 3. Every `pi_sample` ZK proof ties the revealed `K_item` back to the listing's
//!    `h_master` commitment without exposing `K_master`.
//! 4. Every decrypted plaintext is checked against the committed plaintext SHA-256.

use crate::{ClientError, StorefrontClient, VerifiedListing};
use hashwick_crypto::{decrypt_archive, derive_item_tag, sha256};
use hashwick_protocol::{
    guess_preview_mime, select_random_sample_artifacts, slice_source_filenames,
    verify_signed_random_sample_set_value, AnchorBlockInfo, RandomSamplingSpec,
    SelectedRandomSlice, SignedRandomSampleSet,
};
use hashwick_zk::{SampleProof, SampleStatement, ZkError};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Response envelope of `GET /api/listings/{listingId}/random-samples`.
///
/// `sample_set` stays raw: callers verify it locally against their own pinned listing data.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomSamplesResponse {
    pub listing_id: String,
    pub anchor_block: AnchorBlockInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub random_sampling: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_slices: Option<Vec<SelectedRandomSlice>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_set: Option<Value>,
}

/// One fully verified, decrypted random sample ready for local preview.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedRandomSample {
    pub artifact_id: String,
    pub slice_index: u32,
    pub title: String,
    /// Source file the slice belongs to (from the signed `fileStatuses` / container name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_filename: Option<String>,
    /// The seller-signed artifact filename (the authoritative preview type source).
    pub filename: String,
    /// Preview MIME type derived from the signed filename, never from storefront headers.
    pub mime_type: String,
    pub plaintext: Vec<u8>,
    pub plaintext_sha256: String,
}

/// Facts about the verified sample set, for UI display.
#[derive(Debug, Clone)]
pub struct VerifiedRandomSamples {
    pub samples: Vec<VerifiedRandomSample>,
    pub anchor_block_hash: String,
    pub anchor_block_height: u64,
    pub selected_slices: Vec<SelectedRandomSlice>,
}

impl StorefrontClient {
    /// Fetch the random-samples sidecar for a listing (`GET /api/listings/:id/random-samples`).
    ///
    /// Older pre-sampling storefronts do not expose this endpoint and fail with an HTTP 404;
    /// callers should treat that (and the unauthenticated error surface) as "unavailable"
    /// rather than a hard failure.
    pub fn fetch_random_samples(
        &self,
        listing_id: &str,
    ) -> Result<RandomSamplesResponse, ClientError> {
        self.get_json(&format!(
            "/api/listings/{}/random-samples",
            crate::storefront::percent_encode(listing_id)
        ))
    }
}

/// Run the full local verification + decryption pipeline over a fetched sidecar.
///
/// All checks are performed against the locally ML-DSA-65-verified listing; the storefront
/// response only points at blobs and is never trusted for anything verifiable.
pub fn verify_random_samples(
    client: &StorefrontClient,
    listing: &VerifiedListing,
    response: &RandomSamplesResponse,
) -> Result<VerifiedRandomSamples, ClientError> {
    if !listing.signature_verified {
        return Err(ClientError::VerificationFailed(
            "refusing to verify random samples against an unverified listing".to_string(),
        ));
    }
    let body = &listing.listing.signed_listing.body;
    let spec_value = body.random_sampling.as_ref().ok_or_else(|| {
        ClientError::VerificationFailed(format!(
            "listing {} does not enable random sampling",
            listing.listing.listing_id
        ))
    })?;
    let spec = RandomSamplingSpec::from_value(spec_value)
        .map_err(|error| ClientError::VerificationFailed(error.to_string()))?;

    let sample_set_raw = response.sample_set.as_ref().ok_or_else(|| {
        ClientError::VerificationFailed(
            "the seller has not published the block-hash-selected sample proofs yet"
                .to_string(),
        )
    })?;

    // The anchor must already be confirmed in a block.
    if !response.anchor_block.confirmed {
        return Err(ClientError::VerificationFailed(
            "the listing anchor has not confirmed in a block yet; samples are chosen after confirmation"
                .to_string(),
        ));
    }
    let anchor_hash = response
        .anchor_block
        .anchor_block_hash
        .clone()
        .ok_or_else(|| {
            ClientError::VerificationFailed("anchor block hash is missing".to_string())
        })?;
    let anchor_height = response
        .anchor_block
        .anchor_block_height
        .ok_or_else(|| {
            ClientError::VerificationFailed("anchor block height is missing".to_string())
        })?;

    // 1. ML-DSA-65 signature over the raw sidecar body + creator identity/key match.
    let signed: SignedRandomSampleSet = verify_signed_random_sample_set_value(
        sample_set_raw,
        &body.creator_id,
        &listing.listing.signed_listing.creator_public_key_hex,
    )
    .map_err(|error| ClientError::VerificationFailed(error.to_string()))?;

    // 2. Anchor binding: the sidecar must be about THIS listing, revision 1, and the exact
    //    confirmed anchor block reported by the storefront.
    if signed.body.listing_id != listing.listing.listing_id {
        return Err(ClientError::VerificationFailed(format!(
            "sample set is for listing {}, not {}",
            signed.body.listing_id, listing.listing.listing_id
        )));
    }
    if signed.body.revision != 1 {
        return Err(ClientError::VerificationFailed(format!(
            "unsupported sample set revision {}",
            signed.body.revision
        )));
    }
    if signed.body.anchor_block_hash != anchor_hash
        || signed.body.anchor_block_height != anchor_height
    {
        return Err(ClientError::VerificationFailed(
            "sample set does not match the confirmed anchor block".to_string(),
        ));
    }

    // 3. Deterministic block-hash selection, recomputed locally from the verified listing.
    let selected = select_random_sample_artifacts(
        &anchor_hash,
        &listing.listing.listing_id,
        &body.artifacts,
        &spec,
    )
    .map_err(|error| ClientError::VerificationFailed(error.to_string()))?;

    if signed.body.samples.len() != selected.len() {
        return Err(ClientError::VerificationFailed(format!(
            "expected {} block-hash-selected samples, the seller revealed {}",
            selected.len(),
            signed.body.samples.len()
        )));
    }
    for (index, (revealed, expected)) in signed
        .body
        .samples
        .iter()
        .zip(selected.iter())
        .enumerate()
    {
        if revealed.artifact_id != expected.artifact_id
            || revealed.slice_index != expected.slice_index
        {
            return Err(ClientError::VerificationFailed(format!(
                "sample {} was not selected by the confirmed block hash",
                index + 1
            )));
        }
    }

    let source_filenames = slice_source_filenames(&spec);
    let h_master = decode_hex_32("masterKeyCommitment", &body.master_key_commitment)?;

    // 4. Per-sample tag, ZK proof, and decryption pipeline.
    let mut samples: Vec<VerifiedRandomSample> = Vec::with_capacity(selected.len());
    for (index, (revealed, expected)) in signed
        .body
        .samples
        .iter()
        .zip(selected.iter())
        .enumerate()
    {
        let label = format!("sample {} ({})", index + 1, revealed.title);
        let artifact = body
            .artifacts
            .iter()
            .find(|artifact| artifact.id == revealed.artifact_id)
            .ok_or_else(|| {
                ClientError::VerificationFailed(format!("{label} is not a committed artifact"))
            })?;

        // 4a. Public item tag must match the committed per-artifact salt.
        let salt = decode_hex_32("keySaltHex", &artifact.key_salt_hex)?;
        let tag16 = derive_item_tag(&artifact.id, &salt);
        if hex::encode(tag16) != revealed.tag16_hex.trim().to_ascii_lowercase() {
            return Err(ClientError::VerificationFailed(format!(
                "{label}: item tag does not match its committed salt"
            )));
        }

        // 4b. KKW pi_sample proves K_item derives from h_master without revealing K_master.
        let k_item = decode_hex_32("kItemHex", &revealed.k_item_hex)?;
        let proof_bytes = client.download_verified_blob(
            &revealed.pi_sample_sha256,
            &revealed.pi_sample_mirrors.clone().unwrap_or_default(),
        )?;
        let proof = SampleProof::from_sample_bytes(&proof_bytes)
            .map_err(|error: ZkError| ClientError::VerificationFailed(error.to_string()))?;
        let statement = SampleStatement {
            h_master,
            tag16,
            k_item,
        };
        if !hashwick_zk::verify_sample(&statement, &proof) {
            return Err(ClientError::VerificationFailed(format!(
                "{label}: pi_sample zero-knowledge proof verification failed"
            )));
        }

        // 4c. Decrypt the slice with the revealed K_item and check the committed plaintext hash.
        let ciphertext = client.download_verified_blob(
            &artifact.source.sha256,
            &artifact.source.mirrors,
        )?;
        let plaintext = decrypt_archive(&ciphertext, &k_item)?;
        let actual_sha = hex::encode(sha256(&plaintext));
        if actual_sha != artifact.plaintext_sha256.to_ascii_lowercase() {
            return Err(ClientError::VerificationFailed(format!(
                "{label}: decrypted plaintext SHA-256 mismatch"
            )));
        }

        let source_filename = spec
            .slice_artifact_ids
            .iter()
            .position(|id| id == &revealed.artifact_id)
            .and_then(|position| source_filenames.get(position))
            .cloned()
            .flatten();

        samples.push(VerifiedRandomSample {
            artifact_id: revealed.artifact_id.clone(),
            slice_index: expected.slice_index,
            title: revealed.title.clone(),
            source_filename,
            filename: artifact.filename.clone(),
            mime_type: guess_preview_mime(&artifact.filename).to_string(),
            plaintext,
            plaintext_sha256: actual_sha,
        });
    }

    Ok(VerifiedRandomSamples {
        samples,
        anchor_block_hash: anchor_hash,
        anchor_block_height: anchor_height,
        selected_slices: selected,
    })
}

fn decode_hex_32(field: &str, value: &str) -> Result<[u8; 32], ClientError> {
    let bytes = hex::decode(value.trim())
        .map_err(|error| ClientError::InvalidInput(format!("invalid {field} hex: {error}")))?;
    bytes.try_into().map_err(|bytes: Vec<u8>| {
        ClientError::InvalidInput(format!(
            "invalid {field} length: expected 32 bytes, got {}",
            bytes.len()
        ))
    })
}
