//! Blocking HTTP client for Hashwick storefronts with local cryptographic verification.
//!
//! The client never trusts a storefront row blindly: every listing and creator profile is
//! re-verified against its ML-DSA-65 signature locally before it reaches the buyer workflow.

use std::io::Read as _;
use std::time::Duration;

use hashwick_protocol::{
    verify_signed_creator_profile_value, verify_signed_listing_value, EnrichedListing,
    FulfillmentMode, HealthStatus, IndexerInfo, PurchaseRequestKind, PurchaseRequestRecord,
    SignedCreatorProfile,
};
use reqwest::blocking::{Client, Response};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::ClientError;

/// One catalog row plus the local ML-DSA-65 verification result.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedListing {
    pub listing: EnrichedListing,
    pub signature_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_verified: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_error: Option<String>,
}

/// Verified catalog page returned by [`StorefrontClient::list_listings`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedListingsPage {
    pub listings: Vec<VerifiedListing>,
    pub total: u64,
    pub limit: u64,
    pub offset: u64,
    pub has_more: bool,
}

/// Body for `POST /api/requests` (matches `apps/indexer/src/server.ts` exactly).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePurchaseRequest {
    pub listing_id: String,
    pub buyer_kem_pubkey_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purchase_mode: Option<FulfillmentMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quantity: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer_sats: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_kind: Option<PurchaseRequestKind>,
}

/// Default timeout for small JSON API calls.
pub const API_TIMEOUT: Duration = Duration::from_secs(15);
/// Timeout for content-addressed blob downloads (may be large).
pub const BLOB_TIMEOUT: Duration = Duration::from_secs(300);

/// Sort order supported by `GET /api/listings`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListingSort {
    Newest,
    PriceAsc,
    PriceDesc,
}

impl ListingSort {
    pub fn as_str(self) -> &'static str {
        match self {
            ListingSort::Newest => "newest",
            ListingSort::PriceAsc => "price_asc",
            ListingSort::PriceDesc => "price_desc",
        }
    }
}

/// Query parameters for `GET /api/listings`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListListingsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub q: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator_id: Option<String>,
    /// `instant`, `next-block`, or `manual`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default)]
    pub include_auto_hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<ListingSort>,
}

/// Response envelope for `POST /api/requests`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePurchaseResponse {
    pub request: PurchaseRequestRecord,
    #[serde(default)]
    pub seller_online: bool,
}

/// Funding payload accepted by `POST /api/requests/:id/fund`.
///
/// Blind mode sends only `sealedFundingEnvelope` (plus timeout and cancel token). Legacy
/// storefronts/offers use the plaintext escrow fields.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitFundingPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_funding_envelope: Option<hashwick_crypto::SealedEnvelope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_tx_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_vout: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buyer_pubkey_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash_lock_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount_sats: Option<u64>,
    pub refund_timeout_blocks: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_token: Option<String>,
}

/// Chain status returned by `GET /api/chain/status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainStatusResponse {
    pub chain: hashwick_protocol::HashwickChain,
    pub network: hashwick_protocol::HashwickNetwork,
    pub block_height: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub virtual_daa_score: Option<u64>,
}

/// One unspent output at an escrow address (`GET /api/chain/utxos`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainUtxo {
    pub txid: String,
    pub vout: u32,
    pub satoshis: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_daa_score: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_public_key_hex: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UtxosResponse {
    #[serde(default)]
    utxos: Vec<ChainUtxo>,
}

/// Escrow maturity/confirmation state from `POST /api/chain/escrow-status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscrowChainStatus {
    pub block_height: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub virtual_daa_score: Option<u64>,
    pub confirmations: u64,
    pub blocks_remaining: u64,
    pub can_refund: bool,
    pub spent: bool,
    /// True when an unconfirmed (mempool) seller claim is known.
    #[serde(default)]
    pub claim_pending: bool,
    /// The claim transaction id when a seller claim is known (pending or confirmed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_tx_id: Option<String>,
    /// The revealed preimage when the indexer could extract it from the claim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preimage_hex: Option<String>,
    #[serde(default)]
    pub utxos: Vec<ChainUtxo>,
}

/// Broadcast payload for BCH (`{ rawTxHex }`) or Kaspa (`{ transaction }`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_tx_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction: Option<Value>,
}

impl BroadcastPayload {
    pub fn bch(raw_tx_hex: impl Into<String>) -> Self {
        Self {
            raw_tx_hex: Some(raw_tx_hex.into()),
            transaction: None,
        }
    }

    pub fn kaspa(transaction: Value) -> Self {
        Self {
            raw_tx_hex: None,
            transaction: Some(transaction),
        }
    }
}

/// Pluggable chain-helper surface. A future native Fulcrum/Kaspa RPC client can implement
/// this trait and be injected instead of the storefront's `/api/chain/*` proxy.
pub trait ChainHelper {
    fn chain_status(&self) -> Result<ChainStatusResponse, ClientError>;
    fn chain_utxos(&self, address: &str) -> Result<Vec<ChainUtxo>, ClientError>;
    fn chain_escrow_status(
        &self,
        escrow_address: &str,
        fund_tx_id: Option<&str>,
        refund_timeout_blocks: u64,
        hash_lock_hex: Option<&str>,
    ) -> Result<EscrowChainStatus, ClientError>;
    fn chain_extract_preimage(
        &self,
        claim_tx_id: Option<&str>,
        claim_tx_hex: Option<&str>,
        hash_lock_hex: &str,
    ) -> Result<String, ClientError>;
    fn chain_broadcast(&self, payload: &BroadcastPayload) -> Result<String, ClientError>;
    fn chain_fee_estimate(&self) -> Result<f64, ClientError>;
}

/// Blocking storefront client. All constructors normalize the base URL first.
#[derive(Debug, Clone)]
pub struct StorefrontClient {
    http: Client,
    blob_http: Client,
    base_url: String,
}

impl StorefrontClient {
    /// Create a client from a user-supplied storefront URL/domain.
    pub fn new(raw_url: &str) -> Result<Self, ClientError> {
        let base_url = normalize_storefront_url(raw_url)?;
        let http = Client::builder()
            .timeout(API_TIMEOUT)
            .user_agent(concat!("hashwick-buyer/", env!("CARGO_PKG_VERSION")))
            .build()?;
        let blob_http = Client::builder()
            .timeout(BLOB_TIMEOUT)
            .user_agent(concat!("hashwick-buyer/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            http,
            blob_http,
            base_url,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    // -------------------------------------------------------------------------------------
    // Discovery
    // -------------------------------------------------------------------------------------

    pub fn fetch_info(&self) -> Result<(IndexerInfo, Option<u32>), ClientError> {
        let response = self.send(Method::GET, "/api/indexer-info", None)?;
        let header_version = response
            .headers()
            .get("x-hashwick-api-version")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u32>().ok());
        let info: IndexerInfo = response.json()?;
        let api_version = header_version.or(info.api_version);
        Ok((info, api_version))
    }

    pub fn fetch_health(&self) -> Result<HealthStatus, ClientError> {
        self.get_json("/api/health")
    }

    // -------------------------------------------------------------------------------------
    // Catalog
    // -------------------------------------------------------------------------------------

    pub fn list_listings(
        &self,
        query: &ListListingsQuery,
    ) -> Result<VerifiedListingsPage, ClientError> {
        let mut params: Vec<(String, String)> = Vec::new();
        if let Some(q) = query.q.as_deref().filter(|q| !q.trim().is_empty()) {
            params.push(("q".to_string(), q.to_string()));
        }
        if let Some(category) = query.category.as_deref().filter(|c| !c.trim().is_empty()) {
            params.push(("category".to_string(), category.to_string()));
        }
        if let Some(creator) = query.creator_id.as_deref().filter(|c| !c.trim().is_empty()) {
            params.push(("creatorId".to_string(), creator.to_string()));
        }
        if let Some(mode) = query.mode.as_deref().filter(|m| !m.trim().is_empty()) {
            params.push(("mode".to_string(), mode.to_string()));
        }
        if query.include_auto_hidden {
            params.push(("includeAutoHidden".to_string(), "true".to_string()));
        }
        if let Some(limit) = query.limit {
            params.push(("limit".to_string(), limit.to_string()));
        }
        if let Some(offset) = query.offset {
            params.push(("offset".to_string(), offset.to_string()));
        }
        if let Some(sort) = query.sort {
            params.push(("sort".to_string(), sort.as_str().to_string()));
        }

        let path = if params.is_empty() {
            "/api/listings".to_string()
        } else {
            let mut encoded = String::from("/api/listings?");
            for (index, (key, value)) in params.iter().enumerate() {
                if index > 0 {
                    encoded.push('&');
                }
                encoded.push_str(&percent_encode(key));
                encoded.push('=');
                encoded.push_str(&percent_encode(value));
            }
            encoded
        };

        let raw: Value = self.get_json(&path)?;
        let listings_value = raw
            .get("listings")
            .and_then(Value::as_array)
            .ok_or_else(|| ClientError::InvalidInput("missing 'listings' array".to_string()))?;
        let mut verified = Vec::with_capacity(listings_value.len());
        for value in listings_value {
            verified.push(verify_enriched_listing(value.clone())?);
        }
        let total = require_page_field(&raw, "total")?;
        let offset = require_page_field(&raw, "offset")?;
        let limit = require_page_field(&raw, "limit")?;
        let has_more = raw
            .get("hasMore")
            .and_then(Value::as_bool)
            .ok_or_else(|| {
                ClientError::InvalidInput(
                    "storefront response is missing required pagination field 'hasMore'"
                        .to_string(),
                )
            })?;
        Ok(VerifiedListingsPage {
            listings: verified,
            total,
            limit,
            offset,
            has_more,
        })
    }

    pub fn get_listing(&self, listing_id: &str) -> Result<VerifiedListing, ClientError> {
        let raw: Value = self.get_json(&format!("/api/listings/{}", percent_encode(listing_id)))?;
        let value = raw
            .get("listing")
            .cloned()
            .ok_or_else(|| ClientError::InvalidInput("missing 'listing' object".to_string()))?;
        verify_enriched_listing(value)
    }

    pub fn get_creator_profile(
        &self,
        creator_id: &str,
    ) -> Result<Option<SignedCreatorProfile>, ClientError> {
        let raw: Value = self.get_json(&format!(
            "/api/creators/{}/profile",
            percent_encode(creator_id)
        ))?;
        let Some(profile) = raw.get("profile") else {
            return Ok(None);
        };
        if profile.is_null() {
            return Ok(None);
        }
        verify_signed_creator_profile_value(profile)
            .map(Some)
            .map_err(|error| {
                ClientError::VerificationFailed(format!(
                    "creator profile {creator_id} ML-DSA-65 verification failed: {error}"
                ))
            })
    }

    // -------------------------------------------------------------------------------------
    // Purchase requests
    // -------------------------------------------------------------------------------------

    pub fn create_purchase_request(
        &self,
        request: &CreatePurchaseRequest,
    ) -> Result<CreatePurchaseResponse, ClientError> {
        self.post_json("/api/requests", &serde_json::to_value(request)?)
    }

    pub fn get_request(&self, request_id: &str) -> Result<PurchaseRequestRecord, ClientError> {
        let raw: Value = self.get_json(&format!("/api/requests/{}", percent_encode(request_id)))?;
        let request = raw
            .get("request")
            .cloned()
            .ok_or_else(|| ClientError::InvalidInput("missing 'request' object".to_string()))?;
        Ok(serde_json::from_value(request)?)
    }

    pub fn submit_funding(
        &self,
        request_id: &str,
        payload: &SubmitFundingPayload,
    ) -> Result<PurchaseRequestRecord, ClientError> {
        let raw: Value = self.post_json(
            &format!("/api/requests/{}/fund", percent_encode(request_id)),
            &serde_json::to_value(payload)?,
        )?;
        let request = raw
            .get("request")
            .cloned()
            .ok_or_else(|| ClientError::InvalidInput("missing 'request' object".to_string()))?;
        Ok(serde_json::from_value(request)?)
    }

    pub fn cancel_request(
        &self,
        request_id: &str,
        cancel_token_hex: &str,
    ) -> Result<PurchaseRequestRecord, ClientError> {
        let raw: Value = self.post_json(
            &format!("/api/requests/{}/cancel", percent_encode(request_id)),
            &serde_json::json!({ "cancelToken": cancel_token_hex }),
        )?;
        let request = raw
            .get("request")
            .cloned()
            .ok_or_else(|| ClientError::InvalidInput("missing 'request' object".to_string()))?;
        Ok(serde_json::from_value(request)?)
    }

    pub fn mark_refunded(
        &self,
        request_id: &str,
        refund_tx_id: Option<&str>,
        cancel_token_hex: Option<&str>,
    ) -> Result<PurchaseRequestRecord, ClientError> {
        let mut body = serde_json::Map::new();
        if let Some(txid) = refund_tx_id {
            body.insert("refundTxId".to_string(), Value::String(txid.to_string()));
        }
        if let Some(token) = cancel_token_hex {
            body.insert("cancelToken".to_string(), Value::String(token.to_string()));
        }
        let raw: Value = self.post_json(
            &format!("/api/requests/{}/refund", percent_encode(request_id)),
            &Value::Object(body),
        )?;
        let request = raw
            .get("request")
            .cloned()
            .ok_or_else(|| ClientError::InvalidInput("missing 'request' object".to_string()))?;
        Ok(serde_json::from_value(request)?)
    }

    // -------------------------------------------------------------------------------------
    // Blobs
    // -------------------------------------------------------------------------------------

    /// Build deduplicated download URLs for a content-addressed blob, trying this storefront's
    /// local `/blobs/<sha256>` endpoint first so mirrored listings stay fast and work even when
    /// the original storefront in `mirrors[]` is offline, then falling through to explicit mirrors.
    pub fn blob_mirror_candidates(
        base_url: &str,
        expected_sha256: &str,
        mirrors: &[String],
    ) -> Vec<String> {
        let base = base_url.trim_end_matches('/');
        let expected = expected_sha256.trim().to_ascii_lowercase();
        let mut candidates: Vec<String> = Vec::new();
        if expected.len() == 64 && expected.bytes().all(|b| b.is_ascii_hexdigit()) && !base.is_empty()
        {
            candidates.push(format!("{base}/blobs/{expected}"));
        }
        for mirror in mirrors {
            let mirror = mirror.trim();
            if mirror.is_empty() {
                continue;
            }
            let candidate = if mirror.starts_with("http://") || mirror.starts_with("https://") {
                mirror.to_string()
            } else if mirror.starts_with('/') {
                format!("{base}{mirror}")
            } else {
                format!("{base}/{mirror}")
            };
            if !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
        candidates
    }

    /// Download an encrypted/plaintext blob from mirrors or this storefront, verifying
    /// `SHA256(bytes) == sha256` locally before returning it.
    pub fn download_verified_blob(
        &self,
        sha256: &str,
        mirrors: &[String],
    ) -> Result<Vec<u8>, ClientError> {
        self.download_verified_blob_with_progress(sha256, mirrors, &|_, _| {})
    }

    /// Like [`Self::download_verified_blob`], but reports `(downloaded, total)` byte
    /// counts as the blob streams in (totals are 0 when the server sent no length).
    /// Progress resets to 0 when falling through to the next mirror.
    pub fn download_verified_blob_with_progress(
        &self,
        sha256: &str,
        mirrors: &[String],
        progress: &dyn Fn(u64, u64),
    ) -> Result<Vec<u8>, ClientError> {
        let expected = sha256.trim().to_ascii_lowercase();
        if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ClientError::InvalidInput(format!(
                "blob SHA-256 must be 64 hex characters, got '{sha256}'"
            )));
        }

        let candidates = Self::blob_mirror_candidates(&self.base_url, &expected, mirrors);

        let mut errors: Vec<String> = Vec::new();
        for url in candidates {
            match self.blob_http.get(&url).send() {
                Ok(mut response) => {
                    let status = response.status();
                    if !status.is_success() {
                        errors.push(format!("{url}: HTTP {status}"));
                        continue;
                    }
                    let total = response.content_length().unwrap_or(0);
                    progress(0, total);
                    let mut bytes: Vec<u8> = Vec::new();
                    let mut buf = [0u8; 65536];
                    let mut read_error: Option<String> = None;
                    loop {
                        match response.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                bytes.extend_from_slice(&buf[..n]);
                                progress(bytes.len() as u64, total);
                            }
                            Err(error) => {
                                read_error = Some(error.to_string());
                                break;
                            }
                        }
                    }
                    if let Some(error) = read_error {
                        errors.push(format!("{url}: {error}"));
                        continue;
                    }
                    let actual = hex::encode(sha256_bytes(&bytes));
                    if actual != expected {
                        errors.push(format!(
                            "{url}: SHA-256 mismatch (expected {expected}, got {actual})"
                        ));
                        continue;
                    }
                    return Ok(bytes);
                }
                Err(error) => errors.push(format!("{url}: {error}")),
            }
        }

        Err(ClientError::Blob(if errors.is_empty() {
            "no blob mirrors available and no storefront fallback could be built".to_string()
        } else {
            errors.join("; ")
        }))
    }

    // -------------------------------------------------------------------------------------
    // Chain helpers (inherent wrappers; also available through `ChainHelper`)
    // -------------------------------------------------------------------------------------

    pub fn chain_status(&self) -> Result<ChainStatusResponse, ClientError> {
        self.get_json("/api/chain/status")
    }

    pub fn chain_utxos(&self, address: &str) -> Result<Vec<ChainUtxo>, ClientError> {
        let path = format!("/api/chain/utxos?address={}", percent_encode(address));
        let response: UtxosResponse = self.get_json(&path)?;
        Ok(response.utxos)
    }

    pub fn chain_escrow_status(
        &self,
        escrow_address: &str,
        fund_tx_id: Option<&str>,
        refund_timeout_blocks: u64,
        hash_lock_hex: Option<&str>,
    ) -> Result<EscrowChainStatus, ClientError> {
        let mut body = serde_json::Map::new();
        body.insert(
            "escrowAddress".to_string(),
            Value::String(escrow_address.to_string()),
        );
        if let Some(txid) = fund_tx_id {
            body.insert("fundTxId".to_string(), Value::String(txid.to_string()));
        }
        if let Some(hash_lock) = hash_lock_hex {
            body.insert(
                "hashLockHex".to_string(),
                Value::String(hash_lock.to_string()),
            );
        }
        body.insert(
            "refundTimeoutBlocks".to_string(),
            Value::Number(refund_timeout_blocks.into()),
        );
        self.post_json("/api/chain/escrow-status", &Value::Object(body))
    }

    pub fn chain_extract_preimage(
        &self,
        claim_tx_id: Option<&str>,
        claim_tx_hex: Option<&str>,
        hash_lock_hex: &str,
    ) -> Result<String, ClientError> {
        let mut body = serde_json::Map::new();
        if let Some(txid) = claim_tx_id {
            body.insert("claimTxId".to_string(), Value::String(txid.to_string()));
        }
        if let Some(hex) = claim_tx_hex {
            body.insert("claimTxHex".to_string(), Value::String(hex.to_string()));
        }
        body.insert(
            "hashLockHex".to_string(),
            Value::String(hash_lock_hex.to_string()),
        );
        let raw: Value = self.post_json("/api/chain/extract-preimage", &Value::Object(body))?;
        raw.get("preimageTHex")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .ok_or_else(|| {
                ClientError::InvalidInput(
                    "missing 'preimageTHex' in chain helper response".to_string(),
                )
            })
    }

    pub fn chain_broadcast(&self, payload: &BroadcastPayload) -> Result<String, ClientError> {
        let raw: Value = self.post_json("/api/chain/broadcast", &serde_json::to_value(payload)?)?;
        raw.get("txid")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .ok_or_else(|| {
                ClientError::InvalidInput("missing 'txid' in broadcast response".to_string())
            })
    }

    /// Storefront fee estimate. Kaspa storefronts expose this as `POST /api/chain/fee-estimate`;
    /// a `GET` fallback keeps compatibility with future/minimal proxy implementations.
    pub fn chain_fee_estimate(&self) -> Result<f64, ClientError> {
        let response = self
            .http
            .post(format!("{}/api/chain/fee-estimate", self.base_url))
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .body("{}")
            .send()?;
        if response.status().is_success() {
            let raw: Value = response.json()?;
            return parse_fee_estimate(&raw);
        }
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            let raw: Value = self.get_json("/api/chain/fee-estimate")?;
            return parse_fee_estimate(&raw);
        }
        let status = response.status().as_u16();
        let body = response.text().unwrap_or_default();
        Err(ClientError::api_error(status, &body))
    }

    // -------------------------------------------------------------------------------------
    // Internals
    // -------------------------------------------------------------------------------------

    fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Response, ClientError> {
        let url = if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else {
            format!("{}{}", self.base_url, path)
        };
        let mut request = self
            .http
            .request(method, &url)
            .header("accept", "application/json");
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(serde_json::to_string(&body)?);
        }
        let response = request.send()?;
        if response.status().is_success() {
            Ok(response)
        } else {
            let status = response.status().as_u16();
            let text = response.text().unwrap_or_default();
            Err(ClientError::api_error(status, &text))
        }
    }

    pub(crate) fn get_json<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T, ClientError> {
        let response = self.send(Method::GET, path, None)?;
        Ok(response.json()?)
    }

    fn post_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body: &Value,
    ) -> Result<T, ClientError> {
        let response = self.send(Method::POST, path, Some(body.clone()))?;
        Ok(response.json()?)
    }
}

impl ChainHelper for StorefrontClient {
    fn chain_status(&self) -> Result<ChainStatusResponse, ClientError> {
        StorefrontClient::chain_status(self)
    }

    fn chain_utxos(&self, address: &str) -> Result<Vec<ChainUtxo>, ClientError> {
        StorefrontClient::chain_utxos(self, address)
    }

    fn chain_escrow_status(
        &self,
        escrow_address: &str,
        fund_tx_id: Option<&str>,
        refund_timeout_blocks: u64,
        hash_lock_hex: Option<&str>,
    ) -> Result<EscrowChainStatus, ClientError> {
        StorefrontClient::chain_escrow_status(
            self,
            escrow_address,
            fund_tx_id,
            refund_timeout_blocks,
            hash_lock_hex,
        )
    }

    fn chain_extract_preimage(
        &self,
        claim_tx_id: Option<&str>,
        claim_tx_hex: Option<&str>,
        hash_lock_hex: &str,
    ) -> Result<String, ClientError> {
        StorefrontClient::chain_extract_preimage(self, claim_tx_id, claim_tx_hex, hash_lock_hex)
    }

    fn chain_broadcast(&self, payload: &BroadcastPayload) -> Result<String, ClientError> {
        StorefrontClient::chain_broadcast(self, payload)
    }

    fn chain_fee_estimate(&self) -> Result<f64, ClientError> {
        StorefrontClient::chain_fee_estimate(self)
    }
}

/// Normalize a user-entered storefront host into an HTTP(S) base URL.
///
/// * `"hashwick.org"` / `"kas.hashwick.org"` -> `"https://..."`
/// * `"localhost:3000"` / `"127.0.0.1:8080"` -> `"http://..."`
/// * Trailing slashes are removed.
pub fn normalize_storefront_url(raw: &str) -> Result<String, ClientError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ClientError::InvalidUrl(
            "storefront URL cannot be empty".to_string(),
        ));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(ClientError::InvalidUrl(
            "storefront URL cannot contain whitespace".to_string(),
        ));
    }

    let combined = if let Some((scheme, rest)) = trimmed.split_once("://") {
        let scheme_lower = scheme.to_ascii_lowercase();
        if scheme_lower != "http" && scheme_lower != "https" {
            return Err(ClientError::InvalidUrl(format!(
                "unsupported scheme '{scheme}' (expected http or https)"
            )));
        }
        if rest.is_empty() {
            return Err(ClientError::InvalidUrl(
                "storefront URL is missing its host".to_string(),
            ));
        }
        format!("{scheme_lower}://{rest}")
    } else {
        let host = trimmed.split('/').next().unwrap_or("");
        let host_lower = host.to_ascii_lowercase();
        let is_local = host_lower == "localhost"
            || host_lower.starts_with("localhost:")
            || host_lower == "127.0.0.1"
            || host_lower.starts_with("127.0.0.1:")
            || host_lower == "[::1]"
            || host_lower.starts_with("[::1]:")
            || host_lower.ends_with(".localhost");
        let scheme = if is_local { "http" } else { "https" };
        format!("{scheme}://{trimmed}")
    };

    let without_trailing = combined.trim_end_matches('/');
    let rest = without_trailing
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or("");
    if rest.is_empty() {
        return Err(ClientError::InvalidUrl(
            "storefront URL is missing its host".to_string(),
        ));
    }
    // Validate that reqwest can parse the resulting URL and has a host.
    let parsed = reqwest::Url::parse(without_trailing)
        .map_err(|error| ClientError::InvalidUrl(error.to_string()))?;
    if parsed.host_str().is_none() {
        return Err(ClientError::InvalidUrl(
            "storefront URL is missing its host".to_string(),
        ));
    }
    Ok(without_trailing.to_string())
}

fn verify_enriched_listing(value: Value) -> Result<VerifiedListing, ClientError> {
    let listing: EnrichedListing = serde_json::from_value(value.clone())?;
    let mut verification_error: Option<String> = None;

    let (signature_verified, maybe_listing) = match value.get("signedListing") {
        Some(signed) => match verify_signed_listing_value(signed) {
            Ok(verified) => {
                let mut consistent = true;
                if verified.body.listing_id != listing.listing_id {
                    consistent = false;
                    verification_error = Some(format!(
                        "signed listingId '{}' does not match enriched row '{}'",
                        verified.body.listing_id, listing.listing_id
                    ));
                } else if verified.body.creator_id != listing.creator_id {
                    consistent = false;
                    verification_error = Some(format!(
                        "signed creatorId '{}' does not match enriched row '{}'",
                        verified.body.creator_id, listing.creator_id
                    ));
                }
                (consistent, Some(verified))
            }
            Err(error) => {
                verification_error = Some(format!(
                    "listing {} ML-DSA-65 verification failed: {error}",
                    listing.listing_id
                ));
                (false, None)
            }
        },
        None => {
            verification_error = Some(format!(
                "listing {} is missing signedListing",
                listing.listing_id
            ));
            (false, None)
        }
    };

    // Use the locally-verified signed body when available, otherwise keep the row's parsed body
    // so callers can display/flag tampered data without silently trusting it.
    let listing = match maybe_listing {
        Some(verified) => EnrichedListing {
            signed_listing: verified,
            ..listing
        },
        None => listing,
    };

    let (listing, profile_verified) = match value.get("creatorProfile") {
        Some(profile) if !profile.is_null() => match verify_signed_creator_profile_value(profile) {
            Ok(verified) => (
                EnrichedListing {
                    creator_profile: Some(verified),
                    ..listing
                },
                Some(true),
            ),
            Err(error) => {
                verification_error = Some(match verification_error {
                    Some(existing) => format!(
                        "{existing}; creator profile ML-DSA-65 verification failed: {error}"
                    ),
                    None => format!("creator profile ML-DSA-65 verification failed: {error}"),
                });
                // Never expose an unverified profile as if it came from the seller.
                (
                    EnrichedListing {
                        creator_profile: None,
                        ..listing
                    },
                    Some(false),
                )
            }
        },
        _ => (listing, None),
    };

    Ok(VerifiedListing {
        listing,
        signature_verified,
        profile_verified,
        verification_error,
    })
}

fn parse_fee_estimate(raw: &Value) -> Result<f64, ClientError> {
    if let Some(feerate) = raw.get("feerate").and_then(Value::as_f64) {
        return Ok(feerate);
    }
    if let Some(fee) = raw.get("feeSompi").and_then(Value::as_f64) {
        return Ok(fee);
    }
    Err(ClientError::InvalidInput(
        "fee estimate response missing 'feerate' or 'feeSompi'".to_string(),
    ))
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

fn require_page_field(raw: &Value, field: &str) -> Result<u64, ClientError> {
    match raw.get(field) {
        Some(value) => value.as_u64().ok_or_else(|| {
            ClientError::InvalidInput(format!(
                "storefront response field '{field}' is not an unsigned integer"
            ))
        }),
        None => Err(ClientError::InvalidInput(format!(
            "storefront response is missing required pagination field '{field}'"
        ))),
    }
}

/// Percent-encode a path segment (also used by the samples module).
pub fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{EscrowChainStatus, StorefrontClient};
    use serde_json::json;

    #[test]
    fn escrow_status_deserializes_without_claim_fields() {
        let status: EscrowChainStatus = serde_json::from_value(json!({
            "blockHeight": 100,
            "confirmations": 3,
            "blocksRemaining": 9,
            "canRefund": false,
            "spent": false,
            "utxos": []
        }))
        .expect("old indexer payload must deserialize");
        assert!(!status.claim_pending);
        assert!(status.claim_tx_id.is_none());
        assert!(status.preimage_hex.is_none());
    }

    #[test]
    fn escrow_status_deserializes_claim_detection_fields() {
        let claim_tx_id = "ab".repeat(32);
        let preimage = "cd".repeat(32);
        let status: EscrowChainStatus = serde_json::from_value(json!({
            "blockHeight": 100,
            "confirmations": 3,
            "blocksRemaining": 0,
            "canRefund": false,
            "spent": true,
            "claimPending": true,
            "claimTxId": claim_tx_id,
            "preimageHex": preimage,
            "utxos": []
        }))
        .expect("new indexer payload must deserialize");
        assert!(status.claim_pending);
        assert_eq!(status.claim_tx_id.as_deref(), Some(claim_tx_id.as_str()));
        assert_eq!(status.preimage_hex.as_deref(), Some(preimage.as_str()));
    }

    #[test]
    fn blob_mirror_candidates_prefers_local_storefront_and_deduplicates() {
        let sha = "ab".repeat(32);
        let mirrors = vec![
            format!("https://origin-a.example/blobs/{sha}"),
            format!("https://storefront-b.example/blobs/{sha}"),
            format!("/blobs/{sha}"),
            "https://arweave.example/blob123".to_string(),
        ];
        let candidates = StorefrontClient::blob_mirror_candidates(
            "https://storefront-b.example/",
            &sha,
            &mirrors,
        );
        assert_eq!(
            candidates,
            vec![
                format!("https://storefront-b.example/blobs/{sha}"),
                format!("https://origin-a.example/blobs/{sha}"),
                "https://arweave.example/blob123".to_string(),
            ]
        );
    }
}
