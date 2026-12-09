//! Serde types matching `packages/protocol/src/types.ts` plus signature/proof verification
//! helpers that operate on raw `serde_json::Value` bodies for forwards compatibility.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use hashwick_crypto::{
    creator_id_hash, encode_creator_id, verify_signature, SealedEnvelope,
};
use hashwick_zk::{verify_wrap, WrapProof, WrapStatement};

use crate::canonical::{
    canonical_creator_profile_bytes, canonical_listing_bytes, canonical_offer_bytes,
};
use crate::error::ProtocolError;
use crate::util::{decode_array, decode_hex};

// ---------------------------------------------------------------------------------------------
// Chains, networks, discovery
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HashwickChain {
    #[serde(rename = "bch")]
    Bch,
    #[serde(rename = "kaspa")]
    Kaspa,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HashwickNetwork {
    #[serde(rename = "chipnet")]
    Chipnet,
    #[serde(rename = "testnet-10")]
    Testnet10,
    #[serde(rename = "mainnet")]
    Mainnet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum IndexerPolicy {
    #[serde(rename = "fee")]
    Fee,
    #[serde(rename = "free")]
    Free,
    #[serde(rename = "burn")]
    Burn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum IndexerUnitLabel {
    #[serde(rename = "blocks")]
    Blocks,
    #[serde(rename = "daa")]
    Daa,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum IndexerTicker {
    #[serde(rename = "BCH")]
    Bch,
    #[serde(rename = "KAS")]
    Kas,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum IndexerMinorUnitName {
    #[serde(rename = "satoshis")]
    Satoshis,
    #[serde(rename = "sompi")]
    Sompi,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexerCapabilities {
    pub chain_helper: bool,
    pub sse: bool,
    pub random_sampling: bool,
    pub pagination: bool,
    /// Always `hashwick.swap.v1` for v1 storefronts.
    pub swap_export_format: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexerChainDefaults {
    pub instant_refund_timeout_units: u64,
    pub default_manual_refund_hours: u64,
    pub unit_label: IndexerUnitLabel,
    pub ticker: IndexerTicker,
    pub minor_unit_name: IndexerMinorUnitName,
    pub atomic_units_per_coin: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexerInfo {
    pub name: String,
    #[serde(default)]
    pub chain: Option<HashwickChain>,
    pub network: HashwickNetwork,
    pub policy: IndexerPolicy,
    #[serde(default)]
    pub fee_address: Option<String>,
    pub min_fee_sats: u64,
    pub sales_cut_percent: u64,
    pub approval_required: bool,
    pub non_refundable_if_moderated: bool,
    pub max_upload_bytes: u64,
    #[serde(default)]
    pub moderator_kem_pubkey_hex: Option<String>,
    #[serde(default)]
    pub api_version: Option<u32>,
    #[serde(default)]
    pub protocol_version: Option<String>,
    #[serde(default)]
    pub capabilities: Option<IndexerCapabilities>,
    #[serde(default)]
    pub chain_defaults: Option<IndexerChainDefaults>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthStatus {
    pub ok: bool,
    pub chain: HashwickChain,
    pub network: HashwickNetwork,
    #[serde(default)]
    pub api_version: Option<u32>,
    pub chain_provider_ready: bool,
    pub uptime_sec: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorBody {
    pub error: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub retry_after: Option<u32>,
}

// ---------------------------------------------------------------------------------------------
// Content & listings
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSource {
    pub sha256: String,
    pub size_bytes: u64,
    pub mime_type: String,
    #[serde(default)]
    pub mirrors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingArtifact {
    pub id: String,
    pub label: String,
    pub filename: String,
    pub key_salt_hex: String,
    pub plaintext_sha256: String,
    pub plaintext_size_bytes: u64,
    pub source: ContentSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvableSample {
    pub artifact_id: String,
    pub title: String,
    pub mime_type: String,
    pub tag16_hex: String,
    pub k_item_hex: String,
    pub pi_sample_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingPreview {
    pub title: String,
    pub source: ContentSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FulfillmentMode {
    Instant,
    #[serde(rename = "next-block")]
    NextBlock,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FulfillmentSpec {
    pub mode: FulfillmentMode,
    #[serde(default)]
    pub daemon_endpoint: Option<String>,
    pub typical_wait_label: String,
    pub refund_timeout_blocks: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FiatCurrencyCode {
    #[serde(rename = "USD")]
    Usd,
    #[serde(rename = "EUR")]
    Eur,
    #[serde(rename = "GBP")]
    Gbp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiatPricingSpec {
    pub display_currency: FiatCurrencyCode,
    pub target_cents: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreatorProfileLink {
    pub label: String,
    pub url: String,
}

/// Alias kept for callers that call these creator links.
pub type CreatorExternalLink = CreatorProfileLink;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NostrIdentityAttestation {
    pub id: String,
    pub pubkey: String,
    pub created_at: u64,
    pub kind: u64,
    #[serde(default)]
    pub tags: Vec<Vec<String>>,
    pub content: String,
    pub sig: String,
}

pub type NostrAttestation = NostrIdentityAttestation;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatorProfileBody {
    pub version: u32,
    pub creator_id: String,
    pub revision: u64,
    pub creator_name: String,
    #[serde(default)]
    pub verified_domain: Option<String>,
    #[serde(default)]
    pub nostr_npub: Option<String>,
    #[serde(default)]
    pub nostr_attestation: Option<NostrIdentityAttestation>,
    #[serde(default)]
    pub creator_links: Vec<CreatorProfileLink>,
    #[serde(default)]
    pub tip_address: Option<String>,
    #[serde(default)]
    pub expected_reply_hours: Option<u32>,
    #[serde(default)]
    pub manual_refund_hours: Option<u32>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedCreatorProfile {
    pub body: CreatorProfileBody,
    pub creator_public_key_hex: String,
    pub signature_hex: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ListingStatus {
    Active,
    Delisted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ListingCategory {
    #[serde(rename = "Music")]
    Music,
    #[serde(rename = "Books & Zines")]
    BooksAndZines,
    #[serde(rename = "Software")]
    Software,
    #[serde(rename = "Datasets")]
    Datasets,
    #[serde(rename = "Audio & Samples")]
    AudioAndSamples,
    #[serde(rename = "Video")]
    Video,
    #[serde(other)]
    #[serde(rename = "Other")]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingBody {
    pub version: u32,
    pub listing_id: String,
    pub revision: u64,
    pub status: ListingStatus,
    pub creator_id: String,
    pub creator_name: String,
    #[serde(default)]
    pub verified_domain: Option<String>,
    #[serde(default)]
    pub nostr_npub: Option<String>,
    #[serde(default)]
    pub nostr_attestation: Option<NostrIdentityAttestation>,
    #[serde(default)]
    pub creator_links: Vec<CreatorProfileLink>,
    #[serde(default)]
    pub seller_kem_pubkey_hex: Option<String>,
    #[serde(default)]
    pub tip_address: Option<String>,
    #[serde(default)]
    pub seller_bch_pubkey_hex: Option<String>,
    #[serde(default)]
    pub payout_address: Option<String>,
    pub title: String,
    pub subtitle: String,
    pub description: String,
    pub category: ListingCategory,
    pub format_summary: String,
    #[serde(default)]
    pub contents: Vec<String>,
    pub price_sats: u64,
    #[serde(default)]
    pub allow_pay_what_you_want: Option<bool>,
    #[serde(default)]
    pub is_free_release: Option<bool>,
    #[serde(default)]
    pub pricing: Option<FiatPricingSpec>,
    pub fulfillment: FulfillmentSpec,
    pub master_key_commitment: String,
    pub archive: ContentSource,
    #[serde(default)]
    pub artifacts: Vec<ListingArtifact>,
    #[serde(default)]
    pub cover: Option<ContentSource>,
    #[serde(default)]
    pub previews: Vec<ListingPreview>,
    #[serde(default)]
    pub provable_samples: Vec<ProvableSample>,
    /// Kept as raw JSON: newer listings may add fields this crate does not know yet.
    #[serde(default)]
    pub random_sampling: Option<Value>,
    pub published_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedListing {
    pub body: ListingBody,
    pub creator_public_key_hex: String,
    pub signature_hex: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrichedListing {
    pub listing_id: String,
    pub creator_id: String,
    pub revision: u64,
    pub status: ListingStatus,
    pub approval_status: ApprovalStatus,
    pub anchor_tx_id: String,
    #[serde(default)]
    pub initial_anchor_tx_id: Option<String>,
    #[serde(default)]
    pub anchor_block_hash: Option<String>,
    #[serde(default)]
    pub anchor_block_height: Option<u64>,
    pub fee_paid_sats: u64,
    pub listing_sha256: String,
    pub signed_listing: SignedListing,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub creator_profile: Option<SignedCreatorProfile>,
    #[serde(default)]
    pub seller_online: bool,
    pub live_fulfillment_mode: FulfillmentMode,
    #[serde(default)]
    pub pending_requests_count: u64,
    #[serde(default)]
    pub defect_report_count: u64,
    #[serde(default)]
    pub random_sampling_status: Option<String>,
    #[serde(default)]
    pub random_sample_revealed_count: Option<u64>,
    #[serde(default)]
    pub auto_hidden: bool,
    #[serde(default)]
    pub auto_hide_threshold_hours: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingsPage {
    pub listings: Vec<EnrichedListing>,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestsPage {
    pub requests: Vec<PurchaseRequestRecord>,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub has_more: bool,
}

// ---------------------------------------------------------------------------------------------
// Offers & funding notices
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrappedOfferBody {
    pub version: u32,
    pub offer_id: String,
    pub listing_id: String,
    pub revision: u64,
    pub hash_lock_hex: String,
    pub wrapped_key_hex: String,
    pub pi_wrap_hex: String,
    pub seller_bch_pubkey_hex: String,
    #[serde(default)]
    pub payout_address: Option<String>,
    #[serde(default)]
    pub seller_kem_pubkey_hex: Option<String>,
    #[serde(default)]
    pub quantity: Option<u32>,
    pub price_sats: u64,
    #[serde(default)]
    pub purchase_mode: Option<FulfillmentMode>,
    pub refund_timeout_blocks: u64,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedWrappedOffer {
    pub body: WrappedOfferBody,
    pub creator_public_key_hex: String,
    pub signature_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FundedEscrowNotice {
    pub version: u32,
    pub request_id: String,
    pub offer_id: String,
    pub escrow_address: String,
    pub escrow_tx_id: String,
    pub escrow_vout: u32,
    pub buyer_pubkey_hex: String,
    #[serde(default)]
    pub buyer_change_pkh_hex: Option<String>,
    pub hash_lock_hex: String,
    pub amount_sats: u64,
    pub refund_timeout_blocks: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedEscrowNotice {
    pub version: u32,
    pub request_id: String,
    pub offer_id: String,
    pub claim_tx_id: String,
    pub claim_tx_hex: String,
}

// ---------------------------------------------------------------------------------------------
// Purchase requests
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PurchaseRequestStatus {
    Requested,
    Offered,
    Cancelled,
    Funded,
    WaitingConfirm,
    Claimed,
    Refunded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PurchaseRequestKind {
    Escrow,
    DirectInvoice,
}

fn default_fulfillment_mode() -> FulfillmentMode {
    FulfillmentMode::Manual
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseRequestRecord {
    pub request_id: String,
    pub listing_id: String,
    pub creator_id: String,
    pub buyer_kem_pubkey_hex: String,
    #[serde(default = "default_fulfillment_mode")]
    pub purchase_mode: FulfillmentMode,
    #[serde(default)]
    pub quantity: Option<u32>,
    #[serde(default)]
    pub offer_sats: Option<u64>,
    #[serde(default)]
    pub request_kind: Option<PurchaseRequestKind>,
    #[serde(default)]
    pub offer_deadline_at: Option<String>,
    pub status: PurchaseRequestStatus,
    #[serde(default)]
    pub offer_id: Option<String>,
    #[serde(default)]
    pub sealed_offer_envelope: Option<SealedEnvelope>,
    #[serde(default)]
    pub sealed_funding_envelope: Option<SealedEnvelope>,
    #[serde(default)]
    pub sealed_claim_envelope: Option<SealedEnvelope>,
    #[serde(default)]
    pub escrow_address: Option<String>,
    #[serde(default)]
    pub escrow_tx_id: Option<String>,
    #[serde(default)]
    pub escrow_vout: Option<u32>,
    #[serde(default)]
    pub buyer_pubkey_hex: Option<String>,
    #[serde(default)]
    pub hash_lock_hex: Option<String>,
    #[serde(default)]
    pub amount_sats: Option<u64>,
    #[serde(default)]
    pub refund_timeout_blocks: Option<u64>,
    #[serde(default)]
    pub claim_tx_id: Option<String>,
    #[serde(default)]
    pub claim_tx_hex: Option<String>,
    #[serde(default)]
    pub status_note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

// ---------------------------------------------------------------------------------------------
// Portable swap backup
// ---------------------------------------------------------------------------------------------

pub const SWAP_BACKUP_SCHEMA: &str = "hashwick.swap.v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashwickSwapBackup {
    pub schema: String,
    pub storefront_url: String,
    pub chain: HashwickChain,
    pub network: HashwickNetwork,
    pub request_id: String,
    pub listing_id: String,
    pub creator_id: String,
    pub listing_title: String,
    pub master_key_commitment: String,
    pub buyer_kem_pubkey_hex: String,
    pub buyer_kem_secret_key_hex: String,
    pub buyer_escrow_private_key_hex: String,
    pub buyer_escrow_pubkey_hex: String,
    #[serde(default)]
    pub cancel_token_hex: Option<String>,
    #[serde(default)]
    pub signed_offer: Option<SignedWrappedOffer>,
    #[serde(default)]
    pub escrow_address: Option<String>,
    #[serde(default)]
    pub escrow_tx_id: Option<String>,
    #[serde(default)]
    pub escrow_vout: Option<u32>,
    #[serde(default)]
    pub amount_sats: Option<u64>,
    #[serde(default)]
    pub refund_timeout_blocks: Option<u64>,
    #[serde(default)]
    pub buyer_change_pkh_hex: Option<String>,
    #[serde(default)]
    pub claim_tx_id: Option<String>,
    #[serde(default)]
    pub preimage_t_hex: Option<String>,
    #[serde(default)]
    pub k_master_hex: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

// ---------------------------------------------------------------------------------------------
// Portable buyer receipt (the canonical cross-client recovery format)
// ---------------------------------------------------------------------------------------------

pub const RECEIPT_SCHEMA: &str = "hashwick.receipt.v1";
pub const ENCRYPTED_RECEIPT_SCHEMA: &str = "hashwick.receipt.encrypted.v1";
/// PBKDF2-SHA256 iteration count for passphrase-encrypted receipts (matches the web client).
pub const RECEIPT_PBKDF2_ITERATIONS: u32 = 250_000;

/// Portable buyer receipt (`.hashwick-receipt`): a human-readable summary of one purchase
/// plus the full recovery payload — a canonical `hashwick.swap.v1` backup (`swapV1`) or,
/// for older web exports, the legacy web-shaped `swap` record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableReceipt {
    pub schema: String,
    /// "escrow" or "direct" (direct extra-copy invoices are web-only).
    pub settlement: String,
    pub listing_id: String,
    pub listing_title: String,
    #[serde(default)]
    pub creator_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator_name: Option<String>,
    #[serde(default)]
    pub quantity: u32,
    #[serde(default)]
    pub unit_price_sats: u64,
    #[serde(default)]
    pub amount_sats: u64,
    #[serde(default)]
    pub txid: String,
    #[serde(default)]
    pub vout: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chain: Option<HashwickChain>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<HashwickNetwork>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storefront_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k_master_hex: Option<String>,
    #[serde(default)]
    pub h_master_hex: String,
    #[serde(default)]
    pub mirrors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed_offer: Option<SignedWrappedOffer>,
    /// Web-only direct invoices, kept verbatim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed_invoice: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swap_v1: Option<HashwickSwapBackup>,
    /// Legacy web `StoredBuyerSwap` record; kept for importing older receipts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swap: Option<serde_json::Value>,
    #[serde(default)]
    pub created_at: String,
}

/// Passphrase-encrypted receipt envelope: PBKDF2-SHA256 + AES-256-GCM, byte-compatible with
/// the web client's `hashwick.receipt.encrypted.v1`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedReceipt {
    pub schema: String,
    pub kdf: String,
    pub iterations: u32,
    pub salt_hex: String,
    pub iv_hex: String,
    pub ciphertext_hex: String,
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

fn required_str<'a>(value: &'a Value, field: &str) -> Result<&'a str, ProtocolError> {
    value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::MissingField(field.to_string()))
}

fn required_body(value: &Value) -> Result<&Value, ProtocolError> {
    let body = value
        .get("body")
        .ok_or_else(|| ProtocolError::MissingField("body".to_string()))?;
    if !body.is_object() {
        return Err(ProtocolError::InvalidJson(
            "'body' must be a JSON object".to_string(),
        ));
    }
    Ok(body)
}

/// Verify a creator's ML-DSA-65 signature over a raw signed-`body` value and return the
/// derived `hwk1...` creator ID. The raw value is canonicalized directly, so unknown extra
/// fields are preserved and cannot break verification.
fn verify_creator_signature(
    value: &Value,
    canonical_bytes: Vec<u8>,
) -> Result<String, ProtocolError> {
    let pk_hex = required_str(value, "creatorPublicKeyHex")?;
    let sig_hex = required_str(value, "signatureHex")?;
    let pk = decode_hex("creatorPublicKeyHex", pk_hex)?;
    let sig = decode_hex("signatureHex", sig_hex)?;

    let ok = verify_signature(&pk, &canonical_bytes, &sig)?;
    if !ok {
        return Err(ProtocolError::SignatureVerificationFailed);
    }
    Ok(encode_creator_id(&creator_id_hash(&pk))?)
}

/// Require that the signed body's `creatorId` equals the ID derived from the signing key.
fn require_creator_id(body: &Value, derived: &str) -> Result<(), ProtocolError> {
    let claim = body
        .get("creatorId")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::MissingField("body.creatorId".to_string()))?;
    if claim != derived {
        return Err(ProtocolError::CreatorIdMismatch {
            expected: derived.to_string(),
            actual: claim.to_string(),
        });
    }
    Ok(())
}

/// Verify and deserialize a `SignedListing` from its raw JSON representation.
///
/// The signature is checked over `canonical_listing_bytes(body)` using the raw body value.
pub fn verify_signed_listing_value(
    signed_listing_val: &Value,
) -> Result<SignedListing, ProtocolError> {
    let body = required_body(signed_listing_val)?;
    let canonical = canonical_listing_bytes(body);
    let derived = verify_creator_signature(signed_listing_val, canonical)?;
    require_creator_id(body, &derived)?;
    serde_json::from_value(signed_listing_val.clone())
        .map_err(|e| ProtocolError::InvalidJson(e.to_string()))
}

/// Verify and deserialize a `SignedCreatorProfile` from its raw JSON representation.
pub fn verify_signed_creator_profile_value(
    val: &Value,
) -> Result<SignedCreatorProfile, ProtocolError> {
    let body = required_body(val)?;
    let canonical = canonical_creator_profile_bytes(body);
    let derived = verify_creator_signature(val, canonical)?;
    require_creator_id(body, &derived)?;
    serde_json::from_value(val.clone()).map_err(|e| ProtocolError::InvalidJson(e.to_string()))
}

/// Verify a signed per-buyer wrapped-key offer:
///
/// 1. ML-DSA-65 signature over the raw canonical offer body + derived creator ID check.
/// 2. `body.listingId` matches `expected_listing_id`.
/// 3. KKW `pi_wrap` proves `h_t`, `h_master`, and `e` are consistent.
pub fn verify_signed_offer_value(
    val: &Value,
    expected_creator_id: &str,
    expected_listing_id: &str,
    expected_h_master_hex: &str,
) -> Result<SignedWrappedOffer, ProtocolError> {
    let body = required_body(val)?;

    let canonical = canonical_offer_bytes(body);
    let derived = verify_creator_signature(val, canonical)?;
    if derived != expected_creator_id {
        return Err(ProtocolError::CreatorIdMismatch {
            expected: expected_creator_id.to_string(),
            actual: derived,
        });
    }

    let signed: SignedWrappedOffer = serde_json::from_value(val.clone())
        .map_err(|e| ProtocolError::InvalidJson(e.to_string()))?;

    if signed.body.listing_id != expected_listing_id {
        return Err(ProtocolError::ListingIdMismatch {
            expected: expected_listing_id.to_string(),
            actual: signed.body.listing_id.clone(),
        });
    }

    let h_t = decode_array::<32>("body.hashLockHex", &signed.body.hash_lock_hex)?;
    let e = decode_array::<32>("body.wrappedKeyHex", &signed.body.wrapped_key_hex)?;
    let h_master = decode_array::<32>("expectedHMasterHex", expected_h_master_hex)?;
    let proof_bytes = decode_hex("body.piWrapHex", &signed.body.pi_wrap_hex)?;
    let proof = WrapProof::from_bytes(&proof_bytes)
        .map_err(|e| ProtocolError::ZkProof(format!("malformed pi_wrap: {e}")))?;
    let statement = WrapStatement { h_t, h_master, e };
    if !verify_wrap(&statement, &proof) {
        return Err(ProtocolError::ZkProof(
            "pi_wrap does not prove SHA256(t)=h_t and SHA256(K_master)=h_master".to_string(),
        ));
    }

    Ok(signed)
}
