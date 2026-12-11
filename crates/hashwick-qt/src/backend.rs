//! Rust backend QObject: owns the vault handle and all UI-facing state, spawns a
//! `std::thread` per operation (mirroring the GTK app's `worker.rs`), and reports back
//! to the Qt event loop through CXX-Qt queued closures emitting JSON payloads.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};

use cxx_qt::{CxxQtType, Threading};
use hashwick_client::{
    download_and_decrypt_listing_with_progress, execute_refund, start_purchase, sync_swap, verify_random_samples,
    BuyerVault, ClientError, DecryptedOutput, FulfillmentMode, HashwickSwapBackup, IndexerInfo,
    ListListingsQuery, ListingSort, PinCheckResult, PurchaseRequestRecord, RandomSamplesResponse,
    RefundExecutionResult, StartPurchaseOptions, StorefrontClient, SwapSyncUpdate,
    VerifiedListing, VerifiedListingsPage, VerifiedRandomSamples,
};
use hashwick_protocol::{HashwickChain, ListingStatus};
use serde_json::{json, Value};

use crate::bridge::ffi;
use crate::{model, qr, theme};

pub type VaultHandle = Arc<Mutex<BuyerVault>>;

pub fn lock_vault(vault: &VaultHandle) -> MutexGuard<'_, BuyerVault> {
    vault.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
pub struct ConnectionState {
    pub url: String,
    pub info: IndexerInfo,
    pub api_version: Option<u32>,
}

impl ConnectionState {
    pub fn chain(&self) -> HashwickChain {
        self.info.chain.unwrap_or(HashwickChain::Bch)
    }
    pub fn per_coin(&self) -> u64 {
        self.info
            .chain_defaults
            .as_ref()
            .map(|defaults| defaults.atomic_units_per_coin)
            .filter(|value| *value > 0)
            .unwrap_or_else(|| theme::atomic_units_per_coin(self.chain()))
    }
    pub fn api_version_label(&self) -> String {
        match self.api_version.or(self.info.api_version) {
            Some(v) => format!("API v{v}"),
            None => "API v1 required".to_string(),
        }
    }
}

/// Random-samples panel state for the inspected listing (mirrors the GTK panel).
pub struct SamplesPanel {
    pub listing_id: String,
    pub anchor_hash: Option<String>,
    pub anchor_height: Option<u64>,
    pub anchor_confirmed: bool,
    pub sample_set_present: bool,
    pub fetch_note: Option<String>,
    pub verifying: bool,
    pub verified: Option<Box<VerifiedRandomSamples>>,
    pub verify_error: Option<String>,
}

impl SamplesPanel {
    fn fetching(listing_id: &str) -> Self {
        Self {
            listing_id: listing_id.to_string(),
            anchor_hash: None,
            anchor_height: None,
            anchor_confirmed: false,
            sample_set_present: false,
            fetch_note: None,
            verifying: false,
            verified: None,
            verify_error: None,
        }
    }
}

pub struct BackendRust {
    pub vault: Option<VaultHandle>,
    pub vault_path: PathBuf,
    pub initial_url: Option<String>,

    pub connection: Option<ConnectionState>,
    pub catalog_offset: u64,
    pub catalog_limit: u32,
    pub page: Option<VerifiedListingsPage>,
    pub filter_search: String,
    pub filter_category_index: i32,
    pub filter_sort_index: i32,
    pub inspected: Option<VerifiedListing>,
    pub purchase_mode: FulfillmentMode,
    pub samples_panel: Option<SamplesPanel>,
    pub pending_requests: Vec<(String, String)>, // (request_id, listing_id)

    pub selected_swap: Option<HashwickSwapBackup>,
    pub swap_update: Option<SwapSyncUpdate>,
    pub swap_listing_verified: Option<bool>,
    pub swap_cancelled: bool,
    pub swap_outputs: Vec<DecryptedOutput>,
    pub swap_refund: Option<RefundExecutionResult>,

    pub active_jobs: i32,
}

impl Default for BackendRust {
    fn default() -> Self {
        Self {
            vault: None,
            vault_path: PathBuf::new(),
            initial_url: None,
            connection: None,
            catalog_offset: 0,
            catalog_limit: 25,
            page: None,
            filter_search: String::new(),
            filter_category_index: 0,
            filter_sort_index: 0,
            inspected: None,
            purchase_mode: FulfillmentMode::Instant,
            samples_panel: None,
            pending_requests: Vec::new(),
            selected_swap: None,
            swap_update: None,
            swap_listing_verified: None,
            swap_cancelled: false,
            swap_outputs: Vec::new(),
            swap_refund: None,
            active_jobs: 0,
        }
    }
}

impl BackendRust {
    fn chain_context(&self) -> (HashwickChain, u64) {
        match &self.connection {
            Some(connection) => (connection.chain(), connection.per_coin()),
            None => (
                HashwickChain::Bch,
                theme::atomic_units_per_coin(HashwickChain::Bch),
            ),
        }
    }

    fn vault_handle(&self) -> Option<VaultHandle> {
        self.vault.clone()
    }

    fn list_query(&self, reset_offset: bool) -> ListListingsQuery {
        ListListingsQuery {
            q: (!self.filter_search.trim().is_empty())
                .then(|| self.filter_search.trim().to_string()),
            category: category_query(self.filter_category_index),
            creator_id: None,
            mode: None,
            include_auto_hidden: false,
            limit: Some(if self.catalog_limit == 0 {
                25
            } else {
                self.catalog_limit
            }),
            offset: Some(u32::try_from(if reset_offset {
                0
            } else {
                self.catalog_offset
            })
            .unwrap_or(u32::MAX)),
            sort: sort_choice(self.filter_sort_index).to_sort(),
        }
    }
}

fn category_query(selected: i32) -> Option<String> {
    match selected {
        1 => Some("Music".to_string()),
        2 => Some("Books & Zines".to_string()),
        3 => Some("Software".to_string()),
        4 => Some("Datasets".to_string()),
        5 => Some("Audio & Samples".to_string()),
        6 => Some("Video".to_string()),
        7 => Some("Other".to_string()),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SortChoice {
    Default,
    Newest,
    PriceAsc,
    PriceDesc,
}

impl SortChoice {
    fn to_sort(self) -> Option<ListingSort> {
        match self {
            SortChoice::Default => None,
            SortChoice::Newest => Some(ListingSort::Newest),
            SortChoice::PriceAsc => Some(ListingSort::PriceAsc),
            SortChoice::PriceDesc => Some(ListingSort::PriceDesc),
        }
    }
}

fn sort_choice(selected: i32) -> SortChoice {
    match selected {
        1 => SortChoice::Newest,
        2 => SortChoice::PriceAsc,
        3 => SortChoice::PriceDesc,
        _ => SortChoice::Default,
    }
}

fn category_label(category: hashwick_protocol::ListingCategory) -> &'static str {
    use hashwick_protocol::ListingCategory as Category;
    match category {
        Category::Music => "Music",
        Category::BooksAndZines => "Books & Zines",
        Category::Software => "Software",
        Category::Datasets => "Datasets",
        Category::AudioAndSamples => "Audio & Samples",
        Category::Video => "Video",
        Category::Other => "Other",
    }
}

fn listing_guard(verified: &VerifiedListing) -> Option<(String, &'static str)> {
    if verified.listing.status == ListingStatus::Delisted {
        return Some(("This listing has been delisted.".to_string(), "bad"));
    }
    if !verified.signature_verified {
        return Some((
            "Signature verification failed; buying is disabled for safety.".to_string(),
            "bad",
        ));
    }
    if verified.listing.auto_hidden {
        return Some((
            "This listing is paused while the seller is away. Check back soon.".to_string(),
            "warn",
        ));
    }
    None
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(TABLE[(b[0] >> 2) as usize] as char);
        out.push(TABLE[(((b[0] & 0x3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(((b[1] & 0xf) << 2) | (b[2] >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(b[2] & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

// -------------------------------------------------------------------------------------------
// JSON payload builders (GUI thread only; they briefly lock the vault for snapshots)
// -------------------------------------------------------------------------------------------

fn listings_json(state: &BackendRust) -> String {
    let (chain, per_coin) = state.chain_context();
    let Some(page) = &state.page else {
        return json!({
            "present": false,
            "rows": [],
            "total": 0, "offset": 0, "limit": 25, "has_more": false,
            "page_info": "Connect to a storefront to browse listings.",
        })
        .to_string();
    };
    let rows: Vec<Value> = page
        .listings
        .iter()
        .map(|listing| {
            let body = &listing.listing.signed_listing.body;
            let (price, price_detail) = if model::is_free_listing(listing) {
                ("Free".to_string(), "Free release".to_string())
            } else {
                (
                    theme::format_coins_compact(chain, body.price_sats, per_coin),
                    theme::format_coins_with(chain, body.price_sats, per_coin),
                )
            };
            let (status, status_class) = if !listing.signature_verified {
                ("Bad signature", "bad")
            } else if listing.listing.auto_hidden {
                ("Paused", "warn")
            } else if listing.listing.status == ListingStatus::Delisted {
                ("Delisted", "bad")
            } else {
                ("Verified", "ok")
            };
            let mode = if listing.listing.auto_hidden {
                "Paused".to_string()
            } else {
                model::mode_label(listing.listing.live_fulfillment_mode).to_string()
            };
            json!({
                "listing_id": body.listing_id,
                "title": body.title,
                "price": price,
                "price_detail": price_detail,
                "creator": body.creator_name,
                "status": status,
                "status_class": status_class,
                "mode": mode,
            })
        })
        .collect();
    let start = if page.listings.is_empty() {
        0
    } else {
        page.offset + 1
    };
    let end = page.offset + page.listings.len() as u64;
    let page_info = if page.total == 0 {
        "No listings match the current filters.".to_string()
    } else {
        format!("Showing {start} to {end} of {}", page.total)
    };
    json!({
        "present": true,
        "rows": rows,
        "total": page.total,
        "offset": page.offset,
        "limit": page.limit,
        "has_more": page.has_more,
        "page_info": page_info,
    })
    .to_string()
}

fn samples_json(state: &BackendRust, verified: &VerifiedListing) -> Value {
    let body = &verified.listing.signed_listing.body;
    let Some(spec_value) = body.random_sampling.as_ref() else {
        return json!({ "enabled": false });
    };
    let spec = match hashwick_protocol::RandomSamplingSpec::from_value(spec_value) {
        Ok(spec) => spec,
        Err(_) => {
            return json!({
                "enabled": true,
                "state": "invalid",
                "note": "Invalid sampling commitment. Samples cannot be verified.",
                "can_verify": false,
            });
        }
    };
    let scope = if spec.container_format == "bundle" {
        "the compatible files".to_string()
    } else {
        spec.original_filename.clone()
    };
    let excluded = spec
        .file_statuses
        .as_ref()
        .map(|statuses| {
            statuses
                .iter()
                .filter(|status| !status.sampled && status.kind == "unsupported")
                .map(|status| status.filename.clone())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();

    let base = json!({
        "enabled": true,
        "scope": scope,
        "sample_count": spec.sample_count,
        "excluded": excluded,
        "can_verify": false,
        "anchor_text": "",
        "note": "",
        "verify_error": "",
        "verified_samples": [],
    });
    let panel = state
        .samples_panel
        .as_ref()
        .filter(|panel| panel.listing_id == body.listing_id);
    let Some(panel) = panel else {
        return with_fields(base, json!({ "state": "fetching", "note": "Fetching random sample status..." }));
    };
    if let Some(done) = &panel.verified {
        let positions = sample_positions(&done.samples, verified);
        let mut entries: Vec<Value> = Vec::new();
        for (index, sample) in done.samples.iter().enumerate() {
            entries.push(sample_json(verified, index, sample, &positions[index]));
        }
        let anchor_text = format!(
            "{} ({})",
            done.anchor_block_height,
            model::short_hex(&done.anchor_block_hash, 10, 6)
        );
        return with_fields(
            base,
            json!({
                "state": "verified",
                "anchor_text": anchor_text,
                "verified_samples": entries,
            }),
        );
    }
    if panel.verifying {
        return with_fields(base, json!({ "state": "verifying", "note": "Verifying samples..." }));
    }
    let verify_error = panel.verify_error.clone().unwrap_or_default();
    if let Some(note) = &panel.fetch_note {
        return with_fields(
            base,
            json!({ "state": "note", "note": note.clone(), "verify_error": verify_error }),
        );
    }
    let anchor_text = match (&panel.anchor_hash, panel.anchor_height) {
        (Some(hash), Some(height)) => format!("{height} ({})", model::short_hex(hash, 10, 6)),
        _ => String::new(),
    };
    let (state_name, note, can_verify) = if !panel.anchor_confirmed && panel.anchor_height.is_some() {
        ("anchor_unconfirmed", "Waiting for the listing anchor to confirm.", false)
    } else if panel.sample_set_present {
        ("ready", "Ready to verify.", true)
    } else if panel.anchor_height.is_some() {
        ("waiting_proofs", "Anchor confirmed. Waiting for seller proofs.", false)
    } else {
        ("fetching", "Fetching random sample status...", false)
    };
    with_fields(
        base,
        json!({
            "state": state_name,
            "note": note,
            "anchor_text": anchor_text,
            "can_verify": can_verify,
            "verify_error": verify_error,
        }),
    )
}

fn with_fields(mut base: Value, extra: Value) -> Value {
    if let (Some(map), Some(extra_map)) = (base.as_object_mut(), extra.as_object()) {
        for (key, value) in extra_map {
            map.insert(key.clone(), value.clone());
        }
    }
    base
}

const INLINE_PREVIEW_MAX_BYTES: usize = 12 * 1024 * 1024;
const PREVIEW_TEXT_MAX_CHARS: usize = 100_000;

/// One revealed horizontal band of a sampled photo (mirrors web ImageBandRegion).
#[derive(Debug, Clone)]
struct ImageBandRegion {
    band_index: u32,
    y: u32,
    height: u32,
    src_y: u32,
}

/// Signed slice geometry parsed from an image-strip filename (mirrors web
/// parseImageStripFilename: interleaved *-imgbands-* and legacy *-imgstrip-*).
#[derive(Debug, Clone)]
struct ImageStripLayout {
    group_key: String,
    strip_index: u32,
    strip_count: u32,
    total_bands: u32,
    slice_height: u32,
    bands: Vec<ImageBandRegion>,
    width: u32,
    height: u32,
}

fn parse_u32_digits(s: &str) -> Option<u32> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn parse_of_count(s: &str) -> Option<(u32, u32)> {
    let (a, b) = s.split_once("of")?;
    Some((parse_u32_digits(a)?, parse_u32_digits(b)?))
}

fn parse_dimensions(s: &str) -> Option<(u32, u32)> {
    let (w, h) = s.split_once('x')?;
    Some((parse_u32_digits(w)?, parse_u32_digits(h)?))
}

fn valid_entry_key(entry: &str) -> bool {
    !entry.is_empty()
        && entry
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn strip_bands(height: u32, count: u32) -> Vec<(u32, u32)> {
    let mut bands = Vec::new();
    for i in 0..count {
        let y0 = ((i as u64 * height as u64) / count as u64) as u32;
        let y1 = if i == count - 1 {
            height
        } else {
            (((i + 1) as u64 * height as u64) / count as u64) as u32
        };
        bands.push((y0, y1 - y0));
    }
    bands
}

fn parse_image_strip_layout(filename: &str) -> Option<ImageStripLayout> {
    let trimmed = filename.trim();
    let (stem, ext) = trimmed.rsplit_once('.')?;
    if ext.is_empty() || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    if let Some(idx) = stem.rfind("-imgbands-") {
        let entry = &stem[..idx];
        if !valid_entry_key(entry) {
            return None;
        }
        let parts: Vec<&str> = stem[idx + 10..].split('-').collect();
        if parts.len() != 3 {
            return None;
        }
        let (slice_num, slice_count) = parse_of_count(parts[0])?;
        let total_bands = parse_u32_digits(parts[1].strip_prefix('b')?)?;
        let (width, height) = parse_dimensions(parts[2])?;
        if slice_num < 1 || slice_num > slice_count || total_bands < slice_count || width == 0 || height == 0 {
            return None;
        }
        let slice_index = slice_num - 1;
        let all_bands = strip_bands(height, total_bands);
        let mut bands = Vec::new();
        let mut src_y = 0u32;
        let mut band_index = slice_index;
        while (band_index as usize) < all_bands.len() {
            let (y, strip_height) = all_bands[band_index as usize];
            bands.push(ImageBandRegion {
                band_index,
                y,
                height: strip_height,
                src_y,
            });
            src_y += strip_height;
            band_index += slice_count;
        }
        if bands.is_empty() || src_y == 0 {
            return None;
        }
        return Some(ImageStripLayout {
            group_key: entry.to_string(),
            strip_index: slice_index,
            strip_count: slice_count,
            total_bands,
            slice_height: src_y,
            bands,
            width,
            height,
        });
    }
    let idx = stem.rfind("-imgstrip-")?;
    let entry = &stem[..idx];
    if !valid_entry_key(entry) {
        return None;
    }
    let parts: Vec<&str> = stem[idx + 10..].split('-').collect();
    if parts.len() != 4 {
        return None;
    }
    let (strip_num, strip_count) = parse_of_count(parts[0])?;
    let y = parse_u32_digits(parts[1].strip_prefix('y')?)?;
    let strip_height = parse_u32_digits(parts[2].strip_prefix('h')?)?;
    let (width, height) = parse_dimensions(parts[3])?;
    if strip_num < 1
        || strip_num > strip_count
        || width == 0
        || height == 0
        || strip_height == 0
        || y + strip_height > height
    {
        return None;
    }
    let strip_index = strip_num - 1;
    Some(ImageStripLayout {
        group_key: entry.to_string(),
        strip_index,
        strip_count,
        total_bands: strip_count,
        slice_height: strip_height,
        bands: vec![ImageBandRegion {
            band_index: strip_index,
            y,
            height: strip_height,
            src_y: 0,
        }],
        width,
        height,
    })
}

fn capitalize_sample_part_label(detail: &str) -> String {
    let lower = detail.to_lowercase();
    for cand in ["pages", "page", "clip", "excerpt", "band"] {
        if let Some(rest) = lower.strip_prefix(cand) {
            let boundary_ok = rest.is_empty()
                || !rest.chars().next().map(|c| c.is_alphanumeric() || c == '_').unwrap_or(false);
            if boundary_ok {
                let mut out = String::new();
                let mut first = true;
                for ch in cand.chars() {
                    if first {
                        out.extend(ch.to_uppercase());
                        first = false;
                    } else {
                        out.extend(ch.to_lowercase());
                    }
                }
                out.push_str(&detail[cand.len()..]);
                return out;
            }
        }
    }
    detail.to_string()
}

/// Split a sample title into (primary, detail) like web formatSampleTitleParts, so
/// headers can show the source filename once plus a short suffix (Page/Band/...).
fn format_sample_title_parts(title: &str, source_filename: Option<&str>) -> (String, String) {
    let trimmed = title.trim();
    let clean_source = source_filename.map(str::trim).filter(|s| !s.is_empty());
    let sep = " \u{00b7} ";
    if let Some(clean) = clean_source {
        if let Some(rest) = trimmed.strip_prefix(&format!("{clean}{sep}")) {
            let detail = rest.trim();
            if detail.is_empty() {
                return (clean.to_string(), String::new());
            }
            return (clean.to_string(), capitalize_sample_part_label(detail));
        }
    }
    // Legacy "Page 66" / "Page 66 · internal_id" titles.
    {
        let lower = trimmed.to_lowercase();
        if let Some(rest) = lower.strip_prefix("page ") {
            let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits_len > 0 {
                let after = &rest[digits_len..];
                if after.is_empty() || after.starts_with(" \u{00b7} ") || after.starts_with('\u{00b7}') {
                    let page_label = capitalize_sample_part_label(&trimmed[..5 + digits_len]);
                    return match clean_source {
                        Some(clean) => (clean.to_string(), page_label),
                        None => (page_label, String::new()),
                    };
                }
            }
        }
    }
    if let Some(sep_idx) = trimmed.rfind(sep) {
        if sep_idx > 0 {
            let left = trimmed[..sep_idx].trim();
            let right = trimmed[sep_idx + sep.len()..].trim();
            if !right.is_empty() {
                let detail = capitalize_sample_part_label(right);
                if let Some(clean) = clean_source {
                    let source_base = match clean.rfind('.') {
                        Some(dot) if dot > 0 && !clean[dot + 1..].contains('/') => &clean[..dot],
                        _ => clean,
                    };
                    if left == clean || left == source_base {
                        return (clean.to_string(), detail);
                    }
                }
                return (left.to_string(), detail);
            }
        }
    }
    let primary = if !trimmed.is_empty() {
        trimmed.to_string()
    } else if let Some(clean) = clean_source {
        clean.to_string()
    } else {
        "Sample".to_string()
    };
    (primary, String::new())
}

/// Pure whole-file position math (mirrors web `computeSampleFilePosition`):
/// offsets are byte-weighted over **all** slices of each source file.
/// Returns None if any requested artifact is not a committed slice.
fn whole_file_positions_for(
    slice_ids: &[String],
    file_groups: &[String],
    sizes: &[usize],
    artifact_ids: &[&str],
) -> Option<Vec<Value>> {
    debug_assert_eq!(slice_ids.len(), file_groups.len());
    debug_assert_eq!(slice_ids.len(), sizes.len());
    let mut group_total: std::collections::HashMap<&str, usize> = Default::default();
    let mut group_count: std::collections::HashMap<&str, usize> = Default::default();
    for (idx, id) in slice_ids.iter().enumerate() {
        let group = file_groups.get(idx).map(String::as_str).unwrap_or("file-0");
        *group_total.entry(group).or_default() += sizes[idx];
        *group_count.entry(group).or_default() += 1;
        let _ = id;
    }
    let mut group_offset: std::collections::HashMap<&str, usize> = Default::default();
    let mut group_seen: std::collections::HashMap<&str, usize> = Default::default();
    let mut by_artifact: std::collections::HashMap<&str, Value> = Default::default();
    for (idx, id) in slice_ids.iter().enumerate() {
        let group = file_groups.get(idx).map(String::as_str).unwrap_or("file-0");
        let size = sizes[idx];
        let total = group_total.get(group).copied().unwrap_or(0);
        let count = group_count.get(group).copied().unwrap_or(1).max(1);
        let seen_slot = group_seen.entry(group).or_insert(0);
        let index_in_file = *seen_slot;
        *seen_slot += 1;
        let offset_slot = group_offset.entry(group).or_insert(0);
        let offset = *offset_slot;
        *offset_slot += size;
        let (start_fraction, width_fraction) = if total > 0 {
            (offset as f64 / total as f64, size as f64 / total as f64)
        } else {
            (index_in_file as f64 / count as f64, 1.0 / count as f64)
        };
        by_artifact.insert(
            id.as_str(),
            json!({
                "slice_index_in_file": index_in_file,
                "total_slices_in_file": count,
                "start_fraction": start_fraction,
                "width_fraction": width_fraction,
            }),
        );
    }
    let mut out = Vec::with_capacity(artifact_ids.len());
    for id in artifact_ids {
        out.push(by_artifact.get(id)?.clone());
    }
    Some(out)
}

/// Byte-weighted position of each sample within its source file (mirrors web
/// computeSampleFilePosition) for the coverage bar.
///
/// Offsets are computed over **all** slices of the source file from the
/// signed random-sampling spec (web parity): the bar represents the whole
/// file and a segment sits at its slice's true offset in it. The previous
/// revealed-samples-only grouping normalized over just the revealed parts,
/// so segments always tiled from 0% — kept only as a fallback when the
/// signed spec or a committed artifact is unavailable.
fn sample_positions(
    samples: &[hashwick_client::VerifiedRandomSample],
    verified: &VerifiedListing,
) -> Vec<Value> {
    let body = &verified.listing.signed_listing.body;
    let whole_file_positions = || -> Option<Vec<Value>> {
        let spec = hashwick_protocol::RandomSamplingSpec::from_listing_body(body).ok()??;
        let file_groups = hashwick_protocol::assign_slice_file_groups(
            &spec.slice_artifact_ids,
            spec.file_statuses.as_deref(),
        );
        // Every committed slice must be present; otherwise fall back below.
        let mut sizes: Vec<usize> = Vec::with_capacity(spec.slice_artifact_ids.len());
        for id in &spec.slice_artifact_ids {
            let artifact = body.artifacts.iter().find(|a| &a.id == id)?;
            sizes.push(artifact.plaintext_size_bytes as usize);
        }
        let artifact_ids: Vec<&str> = samples.iter().map(|s| s.artifact_id.as_str()).collect();
        whole_file_positions_for(&spec.slice_artifact_ids, &file_groups, &sizes, &artifact_ids)
    };

    if let Some(positions) = whole_file_positions() {
        return positions;
    }

    // Fallback: group the revealed samples by source filename (legacy path).
    let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
    for (i, sample) in samples.iter().enumerate() {
        let key = sample
            .source_filename
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("__single_file__")
            .to_string();
        match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, idxs)) => idxs.push(i),
            None => groups.push((key, vec![i])),
        }
    }
    let mut out = vec![Value::Null; samples.len()];
    for (_, idxs) in groups {
        let total_bytes: usize = idxs.iter().map(|&i| samples[i].plaintext.len()).sum();
        let mut offset = 0usize;
        for (index_in_file, &i) in idxs.iter().enumerate() {
            let len = samples[i].plaintext.len();
            let (start_fraction, width_fraction) = if total_bytes > 0 {
                (offset as f64 / total_bytes as f64, len as f64 / total_bytes as f64)
            } else {
                (
                    index_in_file as f64 / idxs.len() as f64,
                    1.0 / idxs.len() as f64,
                )
            };
            out[i] = json!({
                "slice_index_in_file": index_in_file,
                "total_slices_in_file": idxs.len(),
                "start_fraction": start_fraction,
                "width_fraction": width_fraction,
            });
            offset += len;
        }
    }
    out
}

fn staging_download_dir() -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "hashwick-qt-staging-{}-{nanos}",
        std::process::id()
    ))
}

fn cleanup_staging_dir(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

fn download_ready_json(
    request_id: &str,
    listing_id: &str,
    staging_dir: &Path,
    outputs: &[DecryptedOutput],
) -> String {
    json!({
        "request_id": request_id,
        "listing_id": listing_id,
        "staging_dir": staging_dir.to_string_lossy(),
        "outputs": outputs
            .iter()
            .map(|o| json!({
                "filename": o.filename,
                "staged_path": o.path.to_string_lossy(),
                "size_bytes": o.size_bytes,
            }))
            .collect::<Vec<_>>(),
    })
    .to_string()
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = 0u32.wrapping_sub(crc & 1);
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

/// Write a STORE-only ZIP (no compression) of `(entry_name, bytes)` pairs to `target`.
fn write_store_zip(target: &Path, entries: &[(String, Vec<u8>)]) -> Result<(), String> {
    use std::io::Write as _;
    if entries.len() > 0xFFFF {
        return Err("too many files for one archive".to_string());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    for (name, data) in entries {
        let name_bytes = name.as_bytes();
        let crc = crc32_ieee(data);
        let offset = out.len() as u32;
        // Local file header (version 2.0, UTF-8 name flag, store, DOS epoch 2024-01-01).
        out.extend(0x0403_4B50u32.to_le_bytes());
        out.extend(20u16.to_le_bytes());
        out.extend(0x0800u16.to_le_bytes());
        out.extend(0u16.to_le_bytes());
        out.extend(0u16.to_le_bytes());
        out.extend(0x5421u16.to_le_bytes());
        out.extend(crc.to_le_bytes());
        out.extend((data.len() as u32).to_le_bytes());
        out.extend((data.len() as u32).to_le_bytes());
        out.extend((name_bytes.len() as u16).to_le_bytes());
        out.extend(0u16.to_le_bytes());
        out.extend(name_bytes);
        out.extend(data);
        // Central directory entry.
        central.extend(0x0201_4B50u32.to_le_bytes());
        central.extend(20u16.to_le_bytes());
        central.extend(20u16.to_le_bytes());
        central.extend(0x0800u16.to_le_bytes());
        central.extend(0u16.to_le_bytes());
        central.extend(0u16.to_le_bytes());
        central.extend(0x5421u16.to_le_bytes());
        central.extend(crc.to_le_bytes());
        central.extend((data.len() as u32).to_le_bytes());
        central.extend((data.len() as u32).to_le_bytes());
        central.extend((name_bytes.len() as u16).to_le_bytes());
        central.extend(0u16.to_le_bytes());
        central.extend(0u16.to_le_bytes());
        central.extend(0u16.to_le_bytes());
        central.extend(0u16.to_le_bytes());
        central.extend(0u32.to_le_bytes());
        central.extend(offset.to_le_bytes());
        central.extend(name_bytes);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend(central);
    out.extend(0x0605_4B50u32.to_le_bytes());
    out.extend(0u16.to_le_bytes());
    out.extend(0u16.to_le_bytes());
    out.extend((entries.len() as u16).to_le_bytes());
    out.extend((entries.len() as u16).to_le_bytes());
    out.extend(cd_size.to_le_bytes());
    out.extend(cd_offset.to_le_bytes());
    out.extend(0u16.to_le_bytes());
    std::fs::write(target, &out).map_err(|e| e.to_string())
}

fn sample_json(
    verified: &VerifiedListing,
    index: usize,
    sample: &hashwick_client::VerifiedRandomSample,
    position: &Value,
) -> Value {
    let mime = sample.mime_type.as_str();
    let (preview_kind, preview_text, preview_image_path, preview_hint) =
        if sample.plaintext.len() > INLINE_PREVIEW_MAX_BYTES {
            ("none", String::new(), String::new(), "Large sample. Save or open externally.".to_string())
        } else if mime.starts_with("image/") {
            let dir = std::env::temp_dir().join("hashwick-qt-samples");
            let name = model::sanitize_component(&format!(
                "{}-{}-{}",
                verified.listing.signed_listing.body.listing_id, sample.artifact_id, sample.filename
            ));
            let path = dir.join(name);
            let ok = std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&path, &sample.plaintext).is_ok();
            if ok {
                ("image", String::new(), path.to_string_lossy().to_string(), String::new())
            } else {
                ("none", String::new(), String::new(), "Preview unavailable. Save or open externally.".to_string())
            }
        } else if mime == "text/html" {
            let text: String = model::html_to_text(&String::from_utf8_lossy(&sample.plaintext))
                .chars()
                .take(PREVIEW_TEXT_MAX_CHARS)
                .collect();
            if text.is_empty() {
                ("none", String::new(), String::new(), "This excerpt has no readable text.".to_string())
            } else {
                ("text", text, String::new(), String::new())
            }
        } else if mime == "text/plain" {
            let text: String = String::from_utf8_lossy(&sample.plaintext)
                .chars()
                .take(PREVIEW_TEXT_MAX_CHARS)
                .collect();
            ("text", text, String::new(), String::new())
        } else {
            (
                "none",
                String::new(),
                String::new(),
                format!("Type {mime}. Save or open externally."),
            )
        };
    let (title_primary, title_detail) =
        format_sample_title_parts(&sample.title, sample.source_filename.as_deref());
    let image_layout = parse_image_strip_layout(&sample.filename)
        .map(|layout| {
            json!({
                "group_key": layout.group_key,
                "strip_index": layout.strip_index,
                "strip_count": layout.strip_count,
                "total_bands": layout.total_bands,
                "slice_height": layout.slice_height,
                "width": layout.width,
                "height": layout.height,
                "bands": layout
                    .bands
                    .iter()
                    .map(|band| json!({
                        "band_index": band.band_index,
                        "y": band.y,
                        "height": band.height,
                        "src_y": band.src_y,
                    }))
                    .collect::<Vec<_>>(),
            })
        })
        .unwrap_or(Value::Null);
    json!({
        "index": index,
        "title": sample.title,
        "title_primary": title_primary,
        "title_detail": title_detail,
        "source_filename": sample.source_filename.clone().unwrap_or_default(),
        "filename": sample.filename,
        "mime_type": sample.mime_type,
        "size_text": model::format_bytes(sample.plaintext.len() as u64),
        "sha256_short": model::short_hex(&sample.plaintext_sha256, 10, 6),
        "position": position.clone(),
        "image_layout": image_layout,
        "preview_kind": preview_kind,
        "preview_text": preview_text,
        "preview_image_path": preview_image_path,
        "preview_hint": preview_hint,
    })
}

fn inspector_json(state: &BackendRust) -> String {
    let Some(verified) = &state.inspected else {
        let hint = if state.connection.is_some() {
            "Select a listing."
        } else {
            "Connect to a storefront to browse listings."
        };
        return json!({ "present": false, "hint": hint }).to_string();
    };
    let listing = &verified.listing;
    let body = &listing.signed_listing.body;
    let (chain, per_coin) = state.chain_context();
    let free = model::is_free_listing(verified);
    let price = if free {
        "Free".to_string()
    } else {
        theme::format_coins_with(chain, body.price_sats, per_coin)
    };

    // Files overview.
    let mut files: Vec<Value> = Vec::new();
    if let Some(spec_value) = body.random_sampling.as_ref() {
        match hashwick_protocol::RandomSamplingSpec::from_value(spec_value) {
            Ok(spec) => {
                let artifacts: Vec<model::ArtifactLite> = body
                    .artifacts
                    .iter()
                    .map(|artifact| model::ArtifactLite {
                        id: artifact.id.clone(),
                        filename: artifact.filename.clone(),
                        label: artifact.label.clone(),
                        plaintext_size_bytes: artifact.plaintext_size_bytes,
                    })
                    .collect();
                for row in model::sampling_overview_rows(&spec, &artifacts) {
                    files.push(json!({ "name": row.name, "detail": row.detail() }));
                }
            }
            Err(_) => files.push(json!({ "name": "Files", "detail": "Invalid sampling commitment." })),
        }
    } else {
        for artifact in &body.artifacts {
            files.push(json!({
                "name": format!("Artifact '{}'", artifact.label),
                "detail": format!("{} ({})", artifact.filename, model::format_bytes(artifact.plaintext_size_bytes)),
            }));
        }
    }

    // Pin state.
    let pins: BTreeMap<String, hashwick_client::PinnedCreator> = state
        .vault_handle()
        .map(|vault| lock_vault(&vault).pinned_creators().clone())
        .unwrap_or_default();
    let (pin_state, pin_pinned_sha, pin_actual_sha, pin_button_label) =
        match model::pin_state_for(&pins, &body.creator_id, &listing.signed_listing.creator_public_key_hex) {
            PinCheckResult::Matches => ("matched", String::new(), String::new(), String::new()),
            PinCheckResult::NotPinned => (
                "not_pinned",
                String::new(),
                String::new(),
                "Pin Creator Key".to_string(),
            ),
            PinCheckResult::Mismatch {
                pinned_sha256,
                actual_sha256,
            } => (
                "mismatch",
                pinned_sha256,
                actual_sha256,
                "Overwrite Pin".to_string(),
            ),
        };

    let modes: Vec<&str> = if listing.seller_online {
        vec!["Instant", "Manual"]
    } else {
        vec!["Manual"]
    };
    let default_mode_index = if listing.seller_online {
        0
    } else {
        modes
            .iter()
            .position(|label| *label == model::mode_label(state.purchase_mode))
            .unwrap_or(0)
    };
    let (guard, guard_class) = listing_guard(verified)
        .map(|(text, class)| (text, class.to_string()))
        .unwrap_or_default();
    let pending_request_id = state
        .pending_requests
        .iter()
        .find(|(_, listing_id)| listing_id == &body.listing_id)
        .map(|(request_id, _)| request_id.clone())
        .unwrap_or_default();

    json!({
        "present": true,
        "title": body.title,
        "subtitle": body.subtitle,
        "description": body.description,
        "creator_name": body.creator_name,
        "creator_id": body.creator_id,
        "verified_domain": body.verified_domain.clone().unwrap_or_default(),
        "signature_verified": verified.signature_verified,
        "profile_verified": verified.profile_verified,
        "verification_error": verified.verification_error.clone().unwrap_or_default(),
        "listing_id": body.listing_id,
        "price_detail": price,
        "price_sats": body.price_sats,
        "per_coin": per_coin,
        "chain_label": theme::coin_label(chain),
        "minor_label": theme::minor_label(chain),
        "is_bch": chain == HashwickChain::Bch,
        "category": category_label(body.category),
        "fulfillment": model::mode_label(listing.live_fulfillment_mode),
        "format_summary": body.format_summary,
        "archive_detail": format!(
            "{} {} (SHA-256 {})",
            model::format_bytes(body.archive.size_bytes),
            body.archive.mime_type,
            model::short_hex(&body.archive.sha256, 10, 6)
        ),
        "archive_sha256": body.archive.sha256,
        "master_key_commitment": body.master_key_commitment,
        "files": files,
        "pin_state": pin_state,
        "pin_pinned_sha256": pin_pinned_sha,
        "pin_actual_sha256": pin_actual_sha,
        "pin_button_label": pin_button_label,
        "free": free,
        "guard": guard,
        "guard_class": guard_class,
        "seller_online": listing.seller_online,
        "modes": modes,
        "default_mode_index": default_mode_index,
        "allow_pwyw": body.allow_pay_what_you_want == Some(true),
        "pending_request_id": pending_request_id,
        "samples": samples_json(state, verified),
    })
    .to_string()
}

fn swaps_json(state: &BackendRust) -> String {
    let swaps: Vec<HashwickSwapBackup> = state
        .vault_handle()
        .map(|vault| lock_vault(&vault).list_swaps().to_vec())
        .unwrap_or_default();
    let mut swaps = swaps;
    swaps.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    let rows: Vec<Value> = swaps
        .iter()
        .map(|swap| {
            let stage = model::swap_stage(swap);
            let amount = swap
                .signed_offer
                .as_ref()
                .map(|offer| offer.body.price_sats)
                .or(swap.amount_sats)
                .map(|atomic| theme::format_coins(swap.chain, atomic))
                .unwrap_or_else(|| "-".to_string());
            json!({
                "request_id": swap.request_id,
                "listing_id": swap.listing_id,
                "listing_title": swap.listing_title,
                "chain": theme::chain_network_label(Some(swap.chain), swap.network),
                "stage": stage.label(),
                "stage_class": match stage {
                    model::SwapStage::Unlocked => "ok",
                    model::SwapStage::Funded => "warn",
                    _ => "",
                },
                "amount": amount,
                "updated": model::timestamp_short(&swap.updated_at),
            })
        })
        .collect();
    json!({ "rows": rows }).to_string()
}

fn escrow_status_json(state: &BackendRust, swap: &HashwickSwapBackup) -> Value {
    let Some(status) = state
        .swap_update
        .as_ref()
        .and_then(|update| update.escrow_status.clone())
    else {
        return Value::Null;
    };
    json!({
        "confirmations": status.confirmations,
        "blocks_remaining": status.blocks_remaining,
        "unit_label": theme::timeout_unit_label(swap.chain),
        "claim_pending": status.claim_pending,
        "claim_tx_id": status.claim_tx_id.clone().unwrap_or_default(),
        "spent": status.spent,
        "can_refund": status.can_refund,
    })
}

fn swap_inspector_json(state: &BackendRust) -> String {
    let Some(swap) = &state.selected_swap else {
        return json!({
            "present": false,
            "hint": "No swap selected. Pick one above or start a purchase in Catalog.",
        })
        .to_string();
    };
    let update = state.swap_update.as_ref();
    let checklist = model::checklist_for(swap, update, state.swap_listing_verified);
    let cancelled = state.swap_cancelled;
    let stage_label = if cancelled {
        "Cancelled".to_string()
    } else {
        model::swap_stage(swap).label().to_string()
    };
    let request_status = update
        .map(|update| format!("{:?}", update.request.status))
        .unwrap_or_default();
    let per_coin = match &state.connection {
        Some(connection) if connection.url == swap.storefront_url => connection.per_coin(),
        _ => theme::atomic_units_per_coin(swap.chain),
    };

    let funding_state = if cancelled {
        "cancelled"
    } else if swap.k_master_hex.is_some() {
        "unlocked"
    } else if swap.signed_offer.is_some() {
        "pay"
    } else {
        "waiting_offer"
    };
    let (escrow_address, amount_detail, payment_uri, timeout_text, funded_outpoint) =
        if let Some(offer) = swap.signed_offer.as_ref() {
            let amount = swap.amount_sats.unwrap_or(offer.body.price_sats);
            let address = swap.escrow_address.clone().unwrap_or_default();
            let timeout = swap
                .refund_timeout_blocks
                .unwrap_or(offer.body.refund_timeout_blocks);
            (
                address.clone(),
                theme::format_coins_with(swap.chain, amount, per_coin),
                model::payment_uri(swap.chain, &address, amount, per_coin),
                format!("{timeout} {}", theme::timeout_unit_label(swap.chain)),
                swap.escrow_tx_id
                    .as_ref()
                    .map(|txid| format!("Funded outpoint {txid}:{}", swap.escrow_vout.unwrap_or(0)))
                    .unwrap_or_default(),
            )
        } else {
            (
                String::new(),
                String::new(),
                String::new(),
                String::new(),
                String::new(),
            )
        };

    let escrow_status = escrow_status_json(state, swap);
    let claim_detected = escrow_status.is_object()
        && (escrow_status["claim_pending"].as_bool().unwrap_or(false)
            || !escrow_status["claim_tx_id"].as_str().unwrap_or("").is_empty());
    let refund_visible =
        swap.escrow_tx_id.is_some() && swap.k_master_hex.is_none() && !claim_detected && !cancelled;
    let refund_matured = escrow_status
        .as_object()
        .map(|status| status["can_refund"].as_bool().unwrap_or(false) && !status["spent"].as_bool().unwrap_or(true))
        .unwrap_or(true);

    let outputs: Vec<Value> = state
        .swap_outputs
        .iter()
        .map(|output| {
            json!({
                "label": output.label.clone().unwrap_or_else(|| output.filename.clone()),
                "filename": output.filename,
                "path": output.path.to_string_lossy(),
                "sha256_short": model::short_hex(&output.sha256, 10, 6),
                "size_text": model::format_bytes(output.size_bytes),
            })
        })
        .collect();

    let refund_result = state.swap_refund.as_ref().map(|result| {
        json!({
            "dry_run": result.dry_run,
            "refund_tx_id": result.refund_tx_id.clone().unwrap_or_default(),
            "amount_detail": theme::format_coins(result.chain, result.refund_amount),
            "refund_address": result.refund_address,
            "signed_tx": model::pretty_signed_transaction(&result.refund_tx_hex),
            "notes": result.notes,
        })
    });

    json!({
        "present": true,
        "listing_title": swap.listing_title,
        "chain_network": theme::chain_network_label(Some(swap.chain), swap.network),
        "stage_label": stage_label,
        "request_status": request_status,
        "storefront_url": swap.storefront_url,
        "request_id": swap.request_id,
        "listing_id": swap.listing_id,
        "funding_state": funding_state,
        "escrow_address": escrow_address,
        "amount_detail": amount_detail,
        "payment_uri": payment_uri,
        "timeout_text": timeout_text,
        "funded_outpoint": funded_outpoint,
        "checklist": {
            "listing_sig": checklist.listing_sig,
            "offer": checklist.offer,
            "zk_wrap": checklist.zk_wrap,
            "escrow": checklist.escrow,
            "funded": checklist.funded,
            "claimed": checklist.claimed,
        },
        "sync_note": update.and_then(|update| update.notes.last().cloned()).unwrap_or_default(),
        "k_master_hex": swap.k_master_hex.clone().unwrap_or_default(),
        "claim_tx_id": swap.claim_tx_id.clone().unwrap_or_default(),
        "preimage_t_hex": swap.preimage_t_hex.clone().unwrap_or_default(),
        "outputs": outputs,
        "claim_detected": claim_detected,
        "escrow_status": escrow_status,
        "refund_visible": refund_visible,
        "refund_matured": refund_matured,
        "refund_result": refund_result,
        "cancelled": cancelled,
    })
    .to_string()
}

fn connection_json(state: &BackendRust) -> String {
    let Some(connection) = &state.connection else {
        return json!({ "connected": false }).to_string();
    };
    let info = &connection.info;
    let capabilities = match info.capabilities.as_ref() {
        Some(capabilities) => {
            let mut parts: Vec<&str> = Vec::new();
            if capabilities.chain_helper {
                parts.push("chain helper");
            }
            if capabilities.sse {
                parts.push("live updates (SSE)");
            }
            if capabilities.random_sampling {
                parts.push("random sampling");
            }
            if capabilities.pagination {
                parts.push("pagination");
            }
            parts.push(&capabilities.swap_export_format);
            parts.join(", ")
        }
        None => "API v1 required: capabilities not advertised".to_string(),
    };
    json!({
        "connected": true,
        "url": connection.url,
        "host": model::storefront_host(&connection.url),
        "name": info.name,
        "chain_network": theme::chain_network_label(info.chain, info.network),
        "chain": theme::chain_label(info.chain),
        "network": theme::network_label(info.network),
        "api_version_label": connection.api_version_label(),
        "chain_helper_ready": true,
        "capabilities": capabilities,
    })
    .to_string()
}

fn vault_json(state: &BackendRust) -> String {
    let (path, saved, pinned, swaps_count) = match state.vault_handle() {
        Some(vault) => {
            let guard = lock_vault(&vault);
            (
                guard.path().to_path_buf(),
                guard.data().saved_storefronts.clone(),
                guard.pinned_creators().values().cloned().collect::<Vec<_>>(),
                guard.list_swaps().len(),
            )
        }
        None => (
            state.vault_path.clone(),
            Vec::new(),
            Vec::new(),
            0,
        ),
    };
    json!({
        "vault_path": path.to_string_lossy(),
        "swaps_count": swaps_count,
        "saved_storefronts": saved,
        "pinned": pinned.iter().map(|creator| json!({
            "creator_id": creator.creator_id,
            "creator_name": creator.creator_name,
            "public_key_sha256": creator.public_key_sha256,
            "verified_domain": creator.verified_domain.clone().unwrap_or_default(),
            "pinned_at": creator.pinned_at,
        })).collect::<Vec<_>>(),
    })
    .to_string()
}

/// Emit one or more view refreshes. The QR payload is emitted right after the swap
/// inspector whenever the selected swap is payable.
fn emit_swap_inspector(q: &mut Pin<&mut ffi::Backend>) {
    let (payload, qr_payload) = {
        let state = q.rust();
        let payload = swap_inspector_json(state);
        let qr_payload = match &state.selected_swap {
            Some(swap) if swap.signed_offer.is_some() && swap.k_master_hex.is_none() && !state.swap_cancelled => {
                let per_coin = match &state.connection {
                    Some(connection) if connection.url == swap.storefront_url => connection.per_coin(),
                    _ => theme::atomic_units_per_coin(swap.chain),
                };
                let amount = swap
                    .signed_offer
                    .as_ref()
                    .map(|offer| swap.amount_sats.unwrap_or(offer.body.price_sats));
                let address = swap.escrow_address.clone().unwrap_or_default();
                match amount {
                    Some(amount) if !address.trim().is_empty() => {
                        let uri = model::payment_uri(swap.chain, &address, amount, per_coin);
                        qr::render_qr_rgba(&uri, 4)
                            .ok()
                            .map(|image| (image.width() as i32, image.height() as i32, base64_encode(image.pixels())))
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        (payload, qr_payload)
    };
    q.as_mut().swap_inspector_changed(payload);
    if let Some((width, height, data)) = qr_payload {
        q.as_mut().qr_changed(width, height, data);
    }
}

fn emit_catalog_views(q: &mut Pin<&mut ffi::Backend>) {
    let (listings, inspector, connection) = {
        let state = q.rust();
        (
            listings_json(state),
            inspector_json(state),
            connection_json(state),
        )
    };
    q.as_mut().connection_changed(connection);
    q.as_mut().listings_changed(listings);
    q.as_mut().inspector_changed(inspector);
}

fn emit_vault_views(q: &mut Pin<&mut ffi::Backend>) {
    let (swaps, vault) = {
        let state = q.rust();
        (swaps_json(state), vault_json(state))
    };
    q.as_mut().swaps_changed(swaps);
    q.as_mut().vault_changed(vault);
}

// -------------------------------------------------------------------------------------------
// Background work (std::thread bodies; each returns a user-facing error string on failure)
// -------------------------------------------------------------------------------------------

type JobResult<T> = Result<T, String>;

fn client_for(url: &str) -> JobResult<StorefrontClient> {
    StorefrontClient::new(url).map_err(|error| error.to_string())
}

fn do_connect(
    raw_url: &str,
    query: ListListingsQuery,
) -> JobResult<(String, IndexerInfo, Option<u32>, VerifiedListingsPage)> {
    let client = client_for(raw_url)?;
    let (info, api_version) = client.fetch_info().map_err(|e| e.to_string())?;
    model::require_api_v1(&info, api_version).map_err(|message| message)?;
    if let Ok(health) = client.fetch_health() {
        if !health.chain_provider_ready {
            return Err(
                "The storefront's chain helper is not ready. Try again once its chain provider is connected."
                    .to_string(),
            );
        }
    }
    let page = client.list_listings(&query).map_err(|e| e.to_string())?;
    Ok((client.base_url().to_string(), info, api_version, page))
}

fn do_list(url: &str, query: ListListingsQuery) -> JobResult<VerifiedListingsPage> {
    let client = client_for(url)?;
    client.list_listings(&query).map_err(|e| e.to_string())
}

fn do_inspect(url: &str, listing_id: &str) -> JobResult<VerifiedListing> {
    let client = client_for(url)?;
    client.get_listing(listing_id).map_err(|e| e.to_string())
}

fn do_fetch_samples(
    url: &str,
    listing_id: &str,
) -> Result<Box<RandomSamplesResponse>, String> {
    let client = match client_for(url) {
        Ok(client) => client,
        Err(error) => return Err(error),
    };
    match client.fetch_random_samples(listing_id) {
        Ok(response) => Ok(Box::new(response)),
        Err(ClientError::Api { status: 404, .. }) => Err(format!(
            "this storefront does not serve random samples for {listing_id} (HTTP 404)"
        )),
        Err(error) => Err(error.to_string()),
    }
}

fn do_verify_samples(url: &str, listing_id: &str) -> JobResult<Box<VerifiedRandomSamples>> {
    let client = client_for(url)?;
    let listing = client.get_listing(listing_id).map_err(|e| e.to_string())?;
    let response = client
        .fetch_random_samples(listing_id)
        .map_err(|e| e.to_string())?;
    let verified = verify_random_samples(&client, &listing, &response).map_err(|e| e.to_string())?;
    Ok(Box::new(verified))
}

fn do_pin(
    vault: &VaultHandle,
    url: &str,
    creator_id: &str,
) -> JobResult<hashwick_client::PinnedCreator> {
    let client = client_for(url)?;
    let profile = client
        .get_creator_profile(creator_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("storefront has no creator profile for {creator_id}"))?;
    let mut guard = lock_vault(vault);
    let pinned = guard
        .pin_creator(
            &profile.body.creator_id,
            &profile.body.creator_name,
            &profile.creator_public_key_hex,
            profile.body.verified_domain.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    guard.save().map_err(|e| e.to_string())?;
    Ok(pinned)
}

fn do_start_purchase(
    vault: &VaultHandle,
    url: &str,
    listing_id: &str,
    options: StartPurchaseOptions,
) -> JobResult<HashwickSwapBackup> {
    let client = client_for(url)?;
    let (info, _) = client.fetch_info().map_err(|e| e.to_string())?;
    let verified = client.get_listing(listing_id).map_err(|e| e.to_string())?;
    let mut guard = lock_vault(vault);
    start_purchase(&client, &info, &mut guard, &verified, options).map_err(|e| e.to_string())
}

fn do_cancel(vault: &VaultHandle, url: &str, request_id: &str) -> JobResult<PurchaseRequestRecord> {
    let token = {
        let guard = lock_vault(vault);
        guard
            .get_swap(request_id)
            .and_then(|swap| swap.cancel_token_hex.clone())
    }
    .ok_or_else(|| format!("swap {request_id} has no cancel token saved"))?;
    let client = client_for(url)?;
    client
        .cancel_request(request_id, &token)
        .map_err(|e| e.to_string())
}

fn do_sync(
    vault: &VaultHandle,
    url: &str,
    request_id: &str,
) -> JobResult<(SwapSyncUpdate, HashwickSwapBackup, Option<bool>)> {
    let client = client_for(url)?;
    let (info, _) = client.fetch_info().map_err(|e| e.to_string())?;
    let (update, updated_swap) = {
        let mut guard = lock_vault(vault);
        let update = sync_swap(&client, &info, &mut guard, request_id).map_err(|e| e.to_string())?;
        let swap = guard
            .get_swap(request_id)
            .cloned()
            .ok_or_else(|| format!("swap {request_id} disappeared from the vault"))?;
        (update, swap)
    };
    let listing_verified = client
        .get_listing(&updated_swap.listing_id)
        .ok()
        .map(|verified| verified.signature_verified);
    Ok((update, updated_swap, listing_verified))
}

/// Throttled download-progress emitter for worker threads (at most ~12/s).
fn progress_emitter(
    qt_thread: cxx_qt::CxxQtThread<ffi::Backend>,
) -> Arc<dyn Fn(f64) + Send + Sync> {
    let last_emit = Arc::new(std::sync::Mutex::new(
        std::time::Instant::now() - std::time::Duration::from_millis(200),
    ));
    Arc::new(move |fraction: f64| {
        let Ok(mut last) = last_emit.lock() else {
            return;
        };
        let now = std::time::Instant::now();
        if fraction < 1.0 && now.duration_since(*last) < std::time::Duration::from_millis(80) {
            return;
        }
        *last = now;
        drop(last);
        let json = json!({ "fraction": fraction }).to_string();
        let _ = qt_thread.queue(move |mut q| {
            q.as_mut().download_progress(json);
        });
    })
}

fn do_decrypt(
    vault: &VaultHandle,
    url: &str,
    request_id: &str,
    dest_dir: &Path,
    progress: &dyn Fn(f64),
) -> JobResult<(Vec<DecryptedOutput>, String)> {
    let client = client_for(url)?;
    let (info, _) = client.fetch_info().map_err(|e| e.to_string())?;
    let (k_master, listing_id) = {
        let mut guard = lock_vault(vault);
        let update = sync_swap(&client, &info, &mut guard, request_id).map_err(|e| e.to_string())?;
        let swap = guard
            .get_swap(request_id)
            .cloned()
            .ok_or_else(|| format!("swap {request_id} disappeared from the vault"))?;
        (
            swap.k_master_hex.clone().or(update.k_master_hex),
            swap.listing_id.clone(),
        )
    };
    let k_master = k_master.ok_or_else(|| {
        "swap is not unlocked yet; wait for the seller claim to reveal the preimage".to_string()
    })?;
    let verified = client.get_listing(&listing_id).map_err(|e| e.to_string())?;
    let outputs = download_and_decrypt_listing_with_progress(
        &client,
        &verified,
        Some(&k_master),
        dest_dir,
        progress,
    )
    .map_err(|e| e.to_string())?;
    Ok((outputs, listing_id))
}

fn do_download_free(
    url: &str,
    listing_id: &str,
    dest_dir: &Path,
    progress: &dyn Fn(f64),
) -> JobResult<Vec<DecryptedOutput>> {
    let client = client_for(url)?;
    let verified = client.get_listing(listing_id).map_err(|e| e.to_string())?;
    let body = &verified.listing.signed_listing.body;
    if body.is_free_release != Some(true) && body.price_sats != 0 {
        return Err(format!(
            "listing {listing_id} is paid; use the escrow purchase flow instead"
        ));
    }
    download_and_decrypt_listing_with_progress(&client, &verified, None, dest_dir, progress)
        .map_err(|e| e.to_string())
}

fn do_refund(
    vault: &VaultHandle,
    url: &str,
    request_id: &str,
    refund_address: &str,
    dry_run: bool,
) -> JobResult<(RefundExecutionResult, HashwickSwapBackup)> {
    let client = client_for(url)?;
    let (info, _) = client.fetch_info().map_err(|e| e.to_string())?;
    let result = {
        let mut guard = lock_vault(vault);
        execute_refund(&client, &info, &mut guard, request_id, refund_address, dry_run)
            .map_err(|e| e.to_string())?
    };
    let updated_swap = {
        let guard = lock_vault(vault);
        guard
            .get_swap(request_id)
            .cloned()
            .ok_or_else(|| format!("swap {request_id} disappeared from the vault"))?
    };
    Ok((result, updated_swap))
}

enum ImportOutcome {
    Ok(HashwickSwapBackup),
    PassphraseRequired,
}

fn do_import_receipt(
    vault: &VaultHandle,
    path: &Path,
    passphrase: Option<&str>,
) -> Result<ImportOutcome, String> {
    let result = {
        let mut guard = lock_vault(vault);
        guard.import_receipt_file(path, passphrase)
    };
    match result {
        Ok(swap) => Ok(ImportOutcome::Ok(swap)),
        Err(ClientError::PassphraseRequired) => Ok(ImportOutcome::PassphraseRequired),
        Err(error) => Err(error.to_string()),
    }
}

// -------------------------------------------------------------------------------------------
// QObject invokables
// -------------------------------------------------------------------------------------------

impl cxx_qt::Initialize for ffi::Backend {
    fn initialize(self: Pin<&mut Self>) {}
}

impl ffi::Backend {
    pub fn initialize(mut self: Pin<&mut Self>) {
        let (vault_path, initial) = {
            let state = self.rust();
            let initial = state.initial_url.clone().filter(|url| !url.trim().is_empty()).or_else(|| {
                state.vault_handle().and_then(|vault| {
                    lock_vault(&vault)
                        .data()
                        .saved_storefronts
                        .first()
                        .cloned()
                })
            });
            (state.vault_path.clone(), initial)
        };
        emit_catalog_views(&mut self);
        emit_vault_views(&mut self);
        emit_swap_inspector(&mut self);
        self.as_mut().status_changed(
            format!("Vault loaded from {}", vault_path.to_string_lossy()),
            "normal".to_string(),
        );
        let url = initial.unwrap_or_else(|| "https://hashwick.org".to_string());
        self.connect_storefront(url);
    }

    pub fn connect_storefront(mut self: Pin<&mut Self>, url: String) {
        let url = url.trim().to_string();
        if url.is_empty() {
            self.as_mut().status_changed("Storefront URL cannot be empty".to_string(), "bad".to_string());
            return;
        }
        let query = {
            let mut state = self.as_mut().rust_mut();
            state.connection = None;
            state.catalog_offset = 0;
            state.page = None;
            state.inspected = None;
            state.samples_panel = None;
            state.list_query(true)
        };
        emit_catalog_views(&mut self);
        self.as_mut().status_changed(format!("Connecting to {url}..."), "normal".to_string());

        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_connect(&url, query)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (connection_json_str, listings, inspector, vault_payload, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    match outcome {
                        Ok((normalized_url, info, api_version, page)) => {
                            state.catalog_offset = page.offset;
                            state.page = Some(page);
                            state.connection = Some(ConnectionState {
                                url: normalized_url.clone(),
                                info,
                                api_version,
                            });
                            // Remember successfully connected storefronts for the picker.
                            if let Some(vault) = state.vault_handle() {
                                let mut guard = lock_vault(&vault);
                                if !guard.data().saved_storefronts.contains(&normalized_url) {
                                    guard.data_mut().saved_storefronts.push(normalized_url.clone());
                                    let _ = guard.save();
                                }
                            }
                            (
                                connection_json(&state),
                                listings_json(&state),
                                inspector_json(&state),
                                vault_json(&state),
                                (
                                    format!("Connected to {}", model::storefront_host(&normalized_url)),
                                    "ok".to_string(),
                                ),
                            )
                        }
                        Err(message) => (
                            connection_json(&state),
                            listings_json(&state),
                            inspector_json(&state),
                            vault_json(&state),
                            (format!("Connect: {message}"), "bad".to_string()),
                        ),
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().connection_changed(connection_json_str);
                q.as_mut().listings_changed(listings);
                q.as_mut().inspector_changed(inspector);
                q.as_mut().vault_changed(vault_payload);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    fn load_current_catalog(mut self: Pin<&mut Self>) {
        let (url, query) = {
            let state = self.rust();
            let Some(connection) = &state.connection else {
                return;
            };
            (connection.url.clone(), state.list_query(false))
        };
        self.as_mut().status_changed("Loading catalog...".to_string(), "normal".to_string());
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_list(&url, query)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (payload, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    match outcome {
                        Ok(page) => {
                            state.catalog_offset = page.offset;
                            let text = {
                                let start = if page.listings.is_empty() { 0 } else { page.offset + 1 };
                                let end = page.offset + page.listings.len() as u64;
                                if page.total == 0 {
                                    "No listings match the current filters.".to_string()
                                } else {
                                    format!("Showing {start} to {end} of {}", page.total)
                                }
                            };
                            state.page = Some(page);
                            (listings_json(&state), (text, "normal".to_string()))
                        }
                        Err(message) => (
                            listings_json(&state),
                            (format!("Catalog: {message}"), "bad".to_string()),
                        ),
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().listings_changed(payload);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn refresh_listings(
        mut self: Pin<&mut Self>,
        reset_offset: bool,
        search: String,
        category_index: i32,
        sort_index: i32,
    ) {
        {
            let mut state = self.as_mut().rust_mut();
            state.filter_search = search;
            state.filter_category_index = category_index;
            state.filter_sort_index = sort_index;
            if reset_offset {
                state.catalog_offset = 0;
            }
        }
        if self.rust().connection.is_none() {
            self.as_mut().status_changed(
                "Connect to a storefront before loading the catalog".to_string(),
                "warn".to_string(),
            );
            return;
        }
        self.load_current_catalog();
    }

    pub fn next_page(mut self: Pin<&mut Self>) {
        let next = {
            let mut state = self.as_mut().rust_mut();
            let Some(page) = &state.page else { return };
            if !page.has_more {
                return;
            }
            let value = page.offset + page.limit.max(1);
            state.catalog_offset = value;
            value
        };
        let _ = next;
        self.load_current_catalog();
    }

    pub fn prev_page(mut self: Pin<&mut Self>) {
        {
            let mut state = self.as_mut().rust_mut();
            let Some(page) = &state.page else { return };
            state.catalog_offset = page.offset.saturating_sub(page.limit.max(1));
        }
        self.load_current_catalog();
    }

    pub fn select_listing(mut self: Pin<&mut Self>, listing_id: String) {
        let listing_id = listing_id.trim().to_string();
        if listing_id.is_empty() {
            return;
        }
        let (url, cached) = {
            let mut state = self.as_mut().rust_mut();
            if state
                .inspected
                .as_ref()
                .map(|listing| listing.listing.listing_id == listing_id)
                .unwrap_or(false)
            {
                return;
            }
            let cached = state
                .page
                .as_ref()
                .and_then(|page| page.listings.iter().find(|l| l.listing.listing_id == listing_id).cloned());
            if let Some(verified) = &cached {
                state.samples_panel = if verified.listing.signed_listing.body.random_sampling.is_some() {
                    Some(SamplesPanel::fetching(&listing_id))
                } else {
                    None
                };
                state.inspected = cached.clone();
            } else {
                state.inspected = None;
                state.samples_panel = None;
            }
            (state.connection.as_ref().map(|c| c.url.clone()), cached)
        };
        let _ = cached;
        emit_catalog_views(&mut self);
        let Some(url) = url else { return };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let verified = do_inspect(&url, &listing_id)?;
                let samples = if verified.listing.signed_listing.body.random_sampling.is_some() {
                    Some(do_fetch_samples(&url, &listing_id))
                } else {
                    None
                };
                Ok::<_, String>((verified, samples))
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (inspector, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let still_selected = state
                        .inspected
                        .as_ref()
                        .map(|listing| listing.listing.listing_id == listing_id)
                        .unwrap_or(false)
                        || state.page.as_ref().map(|page| {
                            page.listings.iter().any(|l| l.listing.listing_id == listing_id)
                        }).unwrap_or(false);
                    match outcome {
                        Ok((verified, samples)) => {
                            if still_selected {
                                state.inspected = Some(verified);
                                if let Some(fetch) = samples {
                                    let mut panel = SamplesPanel::fetching(&listing_id);
                                    match fetch {
                                        Ok(response) => {
                                            panel.anchor_hash = response.anchor_block.anchor_block_hash.clone();
                                            panel.anchor_height = response.anchor_block.anchor_block_height;
                                            panel.anchor_confirmed = response.anchor_block.confirmed;
                                            panel.sample_set_present = response.sample_set.is_some();
                                        }
                                        Err(note) => panel.fetch_note = Some(note),
                                    }
                                    state.samples_panel = Some(panel);
                                }
                            }
                            (inspector_json(&state), None)
                        }
                        Err(message) => (
                            inspector_json(&state),
                            Some((format!("Inspect listing: {message}"), "bad".to_string())),
                        ),
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().inspector_changed(inspector);
                if let Some((message, kind)) = status {
                    q.as_mut().status_changed(message, kind);
                }
            });
        });
    }

    pub fn fetch_samples(mut self: Pin<&mut Self>, listing_id: String) {
        let Some(url) = self.rust().connection.as_ref().map(|c| c.url.clone()) else {
            return;
        };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = do_fetch_samples(&url, &listing_id);
            let _ = qt_thread.queue(move |mut q| {
                let inspector = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let mut panel = SamplesPanel::fetching(&listing_id);
                    match outcome {
                        Ok(response) => {
                            panel.anchor_hash = response.anchor_block.anchor_block_hash.clone();
                            panel.anchor_height = response.anchor_block.anchor_block_height;
                            panel.anchor_confirmed = response.anchor_block.confirmed;
                            panel.sample_set_present = response.sample_set.is_some();
                        }
                        Err(note) => panel.fetch_note = Some(note),
                    }
                    state.samples_panel = Some(panel);
                    inspector_json(&state)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().inspector_changed(inspector);
            });
        });
    }

    pub fn verify_samples(mut self: Pin<&mut Self>, listing_id: String) {
        let Some(url) = self.rust().connection.as_ref().map(|c| c.url.clone()) else {
            return;
        };
        {
            let mut state = self.as_mut().rust_mut();
            if let Some(panel) = state.samples_panel.as_mut() {
                if panel.listing_id == listing_id {
                    panel.verifying = true;
                    panel.verify_error = None;
                }
            }
        }
        emit_catalog_views(&mut self);
        self.as_mut().status_changed(
            format!("Verifying random samples for {listing_id}..."),
            "normal".to_string(),
        );
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_verify_samples(&url, &listing_id)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (inspector, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    if state
                        .samples_panel
                        .as_ref()
                        .map(|panel| panel.listing_id == listing_id)
                        .unwrap_or(false)
                    {
                        let panel = state.samples_panel.as_mut().expect("checked above");
                        panel.verifying = false;
                        match outcome {
                            Ok(verified) => {
                                panel.verified = Some(verified);
                                panel.verify_error = None;
                            }
                            Err(message) => panel.verify_error = Some(message),
                        }
                    }
                    let status = state
                        .samples_panel
                        .as_ref()
                        .and_then(|panel| panel.verify_error.clone())
                        .map(|message| (format!("Verify samples: {message}"), "bad".to_string()));
                    (inspector_json(&state), status)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().inspector_changed(inspector);
                if let Some((message, kind)) = status {
                    q.as_mut().status_changed(message, kind);
                }
            });
        });
    }

    pub fn save_sample(mut self: Pin<&mut Self>, index: i32, dest_path: String) {
        let sample = {
            let state = self.rust();
            state
                .samples_panel
                .as_ref()
                .and_then(|panel| panel.verified.as_ref())
                .and_then(|verified| verified.samples.get(index.max(0) as usize).cloned())
        };
        let Some(sample) = sample else {
            self.as_mut().status_changed("No verified sample is loaded".to_string(), "warn".to_string());
            return;
        };
        let title = sample.title.clone();
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::fs::write(&dest_path, &sample.plaintext).map_err(|e| e.to_string());
            let _ = qt_thread.queue(move |mut q| {
                { let mut state = q.as_mut().rust_mut(); state.active_jobs = (state.active_jobs - 1).max(0); }
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                match outcome {
                    Ok(()) => q.as_mut().status_changed(
                        format!(
                            "Saved sample {title} to {dest_path} (SHA-256 {})",
                            model::short_hex(&sample.plaintext_sha256, 10, 6)
                        ),
                        "ok".to_string(),
                    ),
                    Err(message) => {
                        q.as_mut().status_changed(format!("failed to save sample: {message}"), "bad".to_string())
                    }
                }
            });
        });
    }

    pub fn open_sample(mut self: Pin<&mut Self>, index: i32) {
        let sample = {
            let state = self.rust();
            state
                .samples_panel
                .as_ref()
                .and_then(|panel| panel.verified.as_ref())
                .and_then(|verified| verified.samples.get(index.max(0) as usize).cloned())
        };
        let Some(sample) = sample else {
            self.as_mut().status_changed("No verified sample is loaded".to_string(), "warn".to_string());
            return;
        };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let dir = std::env::temp_dir().join("hashwick-qt-samples");
            let path = dir.join(model::sanitize_component(&format!(
                "{}-{}",
                sample.artifact_id, sample.filename
            )));
            let outcome = std::fs::create_dir_all(&dir)
                .and_then(|()| std::fs::write(&path, &sample.plaintext))
                .map_err(|e| e.to_string());
            let _ = qt_thread.queue(move |mut q| {
                { let mut state = q.as_mut().rust_mut(); state.active_jobs = (state.active_jobs - 1).max(0); }
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                match outcome {
                    Ok(()) => q.as_mut().file_open_requested(path.to_string_lossy().to_string()),
                    Err(message) => q.as_mut().status_changed(
                        format!("failed to stage sample for viewing: {message}"),
                        "bad".to_string(),
                    ),
                }
            });
        });
    }

    pub fn pin_creator(mut self: Pin<&mut Self>, creator_id: String) {
        let creator_id = creator_id.trim().to_string();
        let (url, vault) = {
            let state = self.rust();
            (
                state.connection.as_ref().map(|c| c.url.clone()),
                state.vault_handle(),
            )
        };
        let (Some(url), Some(vault)) = (url, vault) else {
            self.as_mut().status_changed(
                "Connect to the listing's storefront before pinning a creator".to_string(),
                "warn".to_string(),
            );
            return;
        };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_pin(&vault, &url, &creator_id)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (inspector, vault_payload, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let status = match &outcome {
                        Ok(_) => (format!("Pinned creator {creator_id}"), "ok".to_string()),
                        Err(message) => (format!("Pin creator: {message}"), "bad".to_string()),
                    };
                    (
                        inspector_json(&state),
                        vault_json(&state),
                        status,
                    )
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().inspector_changed(inspector);
                q.as_mut().vault_changed(vault_payload);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn unpin_creator(mut self: Pin<&mut Self>, creator_id: String) {
        let creator_id = creator_id.trim().to_string();
        let Some(vault) = self.rust().vault_handle() else { return };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = {
                let mut guard = lock_vault(&vault);
                guard.data_mut().pinned_creators.remove(&creator_id);
                guard.save().map_err(|e| e.to_string())
            };
            let _ = qt_thread.queue(move |mut q| {
                let (inspector, vault_payload, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let status = match &outcome {
                        Ok(()) => (format!("Unpinned creator {creator_id}"), "ok".to_string()),
                        Err(message) => (format!("Unpin creator: {message}"), "bad".to_string()),
                    };
                    (inspector_json(&state), vault_json(&state), status)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().inspector_changed(inspector);
                q.as_mut().vault_changed(vault_payload);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn start_purchase(
        mut self: Pin<&mut Self>,
        listing_id: String,
        mode: String,
        quantity: i32,
        pwyw_extra: String,
        change_address: String,
    ) {
        let listing_id = listing_id.trim().to_string();
        let (url, vault) = {
            let state = self.rust();
            (
                state.connection.as_ref().map(|c| c.url.clone()),
                state.vault_handle(),
            )
        };
        let (Some(url), Some(vault)) = (url, vault) else {
            self.as_mut().status_changed(
                "Connect to the listing's storefront before starting a swap".to_string(),
                "warn".to_string(),
            );
            return;
        };
        let mode = match mode.trim() {
            "Instant" => FulfillmentMode::Instant,
            "Next-block" | "NextBlock" => FulfillmentMode::NextBlock,
            _ => FulfillmentMode::Manual,
        };
        {
            self.as_mut().rust_mut().purchase_mode = mode;
        }
        let quantity = quantity.clamp(1, 100) as u32;
        self.as_mut().status_changed(
            format!("Creating escrow purchase request for {listing_id}..."),
            "normal".to_string(),
        );
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let client = client_for(&url)?;
                let (info, _) = client.fetch_info().map_err(|e| e.to_string())?;
                let verified = client.get_listing(&listing_id).map_err(|e| e.to_string())?;
                let body = &verified.listing.signed_listing.body;
                let offer_sats = if body.allow_pay_what_you_want == Some(true) {
                    let extra = pwyw_extra.trim();
                    if extra.is_empty() {
                        None
                    } else {
                        let extra: u64 = extra.parse().map_err(|_| {
                            format!(
                                "Extra amount is not a valid {} number",
                                theme::minor_label(info.chain.unwrap_or(HashwickChain::Bch))
                            )
                        })?;
                        Some(body.price_sats.saturating_mul(quantity as u64).saturating_add(extra))
                    }
                } else {
                    None
                };
                let options = StartPurchaseOptions {
                    purchase_mode: Some(mode),
                    quantity: Some(quantity),
                    offer_sats,
                    buyer_change_address: Some(change_address)
                        .map(|address| address.trim().to_string())
                        .filter(|address| !address.is_empty()),
                    request_kind: None,
                };
                let mut guard = lock_vault(&vault);
                start_purchase(&client, &info, &mut guard, &verified, options)
                    .map_err(|e| e.to_string())
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (swaps, vault_payload, inspector, started, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    match outcome {
                        Ok(swap) => {
                            let request_id = swap.request_id.clone();
                            state
                                .pending_requests
                                .retain(|(existing, _)| existing != &request_id);
                            state
                                .pending_requests
                                .push((request_id.clone(), swap.listing_id.clone()));
                            state.selected_swap = Some(swap);
                            state.swap_update = None;
                            state.swap_listing_verified = None;
                            state.swap_cancelled = false;
                            state.swap_outputs.clear();
                            state.swap_refund = None;
                            (
                                swaps_json(&state),
                                vault_json(&state),
                                inspector_json(&state),
                                Some(request_id),
                                (
                                    format!("Purchase request created for {listing_id}"),
                                    "ok".to_string(),
                                ),
                            )
                        }
                        Err(message) => (
                            swaps_json(&state),
                            vault_json(&state),
                            inspector_json(&state),
                            None,
                            (format!("Purchase: {message}"), "bad".to_string()),
                        ),
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().swaps_changed(swaps);
                q.as_mut().vault_changed(vault_payload);
                q.as_mut().inspector_changed(inspector);
                emit_swap_inspector(&mut q);
                if let Some(request_id) = started {
                    q.as_mut().purchase_started(request_id);
                }
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn cancel_request(mut self: Pin<&mut Self>, request_id: String) {
        let request_id = request_id.trim().to_string();
        if request_id.is_empty() {
            return;
        }
        let (url, vault) = {
            let state = self.rust();
            let url = state
                .selected_swap
                .as_ref()
                .filter(|swap| swap.request_id == request_id)
                .map(|swap| swap.storefront_url.clone())
                .or_else(|| state.connection.as_ref().map(|c| c.url.clone()));
            (url, state.vault_handle())
        };
        let (Some(url), Some(vault)) = (url, vault) else {
            self.as_mut().status_changed(
                "Connect to a storefront before cancelling a request".to_string(),
                "warn".to_string(),
            );
            return;
        };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_cancel(&vault, &url, &request_id)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (inspector, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let status = match &outcome {
                        Ok(record) => {
                            state.pending_requests.retain(|(id, _)| id != &request_id);
                            if state
                                .selected_swap
                                .as_ref()
                                .map(|swap| swap.request_id == request_id)
                                .unwrap_or(false)
                            {
                                state.swap_cancelled = true;
                            }
                            (
                                format!("Request {request_id} cancelled ({:?})", record.status),
                                "ok".to_string(),
                            )
                        }
                        Err(message) => (format!("Cancel request: {message}"), "bad".to_string()),
                    };
                    (inspector_json(&state), status)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                emit_swap_inspector(&mut q);
                q.as_mut().inspector_changed(inspector);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn select_swap(mut self: Pin<&mut Self>, request_id: String) {
        let request_id = request_id.trim().to_string();
        if request_id.is_empty() {
            return;
        }
        let already = self
            .rust()
            .selected_swap
            .as_ref()
            .map(|swap| swap.request_id == request_id)
            .unwrap_or(false);
        if already {
            // Already open (e.g. right after a purchase): refresh the cockpit and
            // kick a sync so the seller offer/escrow address appear promptly.
            emit_swap_inspector(&mut self);
            self.sync_swap(request_id);
            return;
        }
        let swap = {
            let state = self.rust();
            state.vault_handle().and_then(|vault| {
                lock_vault(&vault).get_swap(&request_id).cloned()
            })
        };
        let Some(swap) = swap else {
            self.as_mut().status_changed(
                format!("Swap {request_id} is not in the vault"),
                "bad".to_string(),
            );
            return;
        };
        {
            let mut state = self.as_mut().rust_mut();
            state.selected_swap = Some(swap);
            state.swap_update = None;
            state.swap_listing_verified = None;
            state.swap_cancelled = false;
            state.swap_outputs.clear();
            state.swap_refund = None;
        }
        emit_swap_inspector(&mut self);
        self.sync_swap(request_id);
    }

    pub fn sync_swap(mut self: Pin<&mut Self>, request_id: String) {
        let request_id = request_id.trim().to_string();
        if request_id.is_empty() {
            return;
        }
        let (url, vault) = {
            let state = self.rust();
            let url = state
                .selected_swap
                .as_ref()
                .filter(|swap| swap.request_id == request_id)
                .map(|swap| swap.storefront_url.clone())
                .or_else(|| {
                    state.vault_handle().and_then(|vault| {
                        lock_vault(&vault)
                            .get_swap(&request_id)
                            .map(|swap| swap.storefront_url.clone())
                    })
                })
                .or_else(|| state.connection.as_ref().map(|c| c.url.clone()));
            (url, state.vault_handle())
        };
        let (Some(url), Some(vault)) = (url, vault) else {
            self.as_mut().status_changed(
                "Connect to a storefront before syncing a swap".to_string(),
                "warn".to_string(),
            );
            return;
        };
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_sync(&vault, &url, &request_id)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (swaps, vault_payload, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let status = match outcome {
                        Ok((update, updated_swap, listing_verified)) => {
                            let selected = state
                                .selected_swap
                                .as_ref()
                                .map(|swap| swap.request_id == request_id)
                                .unwrap_or(false);
                            if selected {
                                match update.request.status {
                                    hashwick_client::PurchaseRequestStatus::Cancelled
                                    | hashwick_client::PurchaseRequestStatus::Refunded => {
                                        state.swap_cancelled = true;
                                    }
                                    _ => {}
                                }
                                state.selected_swap = Some(updated_swap);
                                state.swap_update = Some(update);
                                state.swap_listing_verified = listing_verified;
                            }
                            None
                        }
                        Err(message) => Some((format!("Sync swap: {message}"), "bad".to_string())),
                    };
                    (swaps_json(&state), vault_json(&state), status)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().swaps_changed(swaps);
                q.as_mut().vault_changed(vault_payload);
                emit_swap_inspector(&mut q);
                if let Some((message, kind)) = status {
                    q.as_mut().status_changed(message, kind);
                }
            });
        });
    }

    pub fn decrypt_swap(mut self: Pin<&mut Self>, request_id: String) {
        let request_id = request_id.trim().to_string();
        let (url, vault, _listing_id) = {
            let state = self.rust();
            let swap = state
                .selected_swap
                .as_ref()
                .filter(|swap| swap.request_id == request_id)
                .cloned()
                .or_else(|| {
                    state.vault_handle().and_then(|vault| {
                        lock_vault(&vault).get_swap(&request_id).cloned()
                    })
                });
            (
                swap.as_ref().map(|swap| swap.storefront_url.clone()),
                state.vault_handle(),
                swap.map(|swap| swap.listing_id.clone()),
            )
        };
        let (Some(url), Some(vault)) = (url, vault) else {
            self.as_mut().status_changed(
                "Select a swap before downloading".to_string(),
                "warn".to_string(),
            );
            return;
        };
        // Decrypt into a staging dir first; the UI then prompts for the final
        // destination (Save File for one output, Save archive for several).
        let dest = staging_download_dir();
        let _ = std::fs::create_dir_all(&dest);
        self.as_mut().status_changed(
            format!("Downloading and decrypting {request_id}..."),
            "normal".to_string(),
        );
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        let progress = progress_emitter(qt_thread.clone());
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_decrypt(&vault, &url, &request_id, &dest, &*progress)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (status, vault_payload, ready) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let mut ready: Option<String> = None;
                    let status = match outcome {
                        Ok((outputs, done_listing_id)) => {
                            let selected = state
                                .selected_swap
                                .as_ref()
                                .map(|swap| swap.request_id == request_id)
                                .unwrap_or(false);
                            if selected {
                                state.swap_outputs = outputs.clone();
                                if let Some(swap) = state.vault_handle().and_then(|vault| {
                                    lock_vault(&vault).get_swap(&request_id).cloned()
                                }) {
                                    state.selected_swap = Some(swap);
                                }
                            }
                            ready = Some(download_ready_json(
                                &request_id,
                                &done_listing_id,
                                &dest,
                                &outputs,
                            ));
                            (
                                format!(
                                    "Decrypted {} file(s); choose where to save.",
                                    outputs.len()
                                ),
                                "ok".to_string(),
                            )
                        }
                        Err(message) => (format!("Decrypt: {message}"), "bad".to_string()),
                    };
                    (status, vault_json(&state), ready)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().vault_changed(vault_payload);
                emit_swap_inspector(&mut q);
                q.as_mut().status_changed(status.0, status.1);
                q.as_mut()
                    .download_progress(json!({ "done": true }).to_string());
                if let Some(json) = ready {
                    q.as_mut().download_ready(json);
                }
            });
        });
    }

    pub fn download_free(mut self: Pin<&mut Self>, listing_id: String) {
        let listing_id = listing_id.trim().to_string();
        let Some(url) = self.rust().connection.as_ref().map(|c| c.url.clone()) else {
            self.as_mut().status_changed(
                "Connect to a storefront before downloading".to_string(),
                "warn".to_string(),
            );
            return;
        };
        // Stage first, prompt for the destination after decryption (see decrypt_swap).
        let dest = staging_download_dir();
        let _ = std::fs::create_dir_all(&dest);
        let listing_for_ready = listing_id.clone();
        self.as_mut().status_changed(
            format!("Downloading free release {listing_id}..."),
            "normal".to_string(),
        );
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        let progress = progress_emitter(qt_thread.clone());
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_download_free(&url, &listing_id, &dest, &*progress)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                { let mut state = q.as_mut().rust_mut(); state.active_jobs = (state.active_jobs - 1).max(0); }
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut()
                    .download_progress(json!({ "done": true }).to_string());
                match outcome {
                    Ok(outputs) => {
                        let ready = download_ready_json("", &listing_for_ready, &dest, &outputs);
                        q.as_mut().status_changed(
                            format!(
                                "Downloaded {} file(s); choose where to save.",
                                outputs.len()
                            ),
                            "ok".to_string(),
                        );
                        q.as_mut().download_ready(ready);
                    }
                    Err(message) => {
                        q.as_mut().status_changed(format!("Download: {message}"), "bad".to_string())
                    }
                }
            });
        });
    }

    pub fn save_download_file(
        mut self: Pin<&mut Self>,
        staging_dir: String,
        staged_name: String,
        target_path: String,
    ) {
        let staging_dir = PathBuf::from(staging_dir.trim());
        let staged_name = staged_name.trim().to_string();
        let target = PathBuf::from(target_path.trim());
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let staged_path = staging_dir.join(&staged_name);
            let outcome = (|| -> Result<(), String> {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                std::fs::copy(&staged_path, &target).map_err(|e| e.to_string())?;
                Ok(())
            })();
            cleanup_staging_dir(&staging_dir);
            let _ = qt_thread.queue(move |mut q| {
                let status = match outcome {
                    Ok(()) => {
                        let mut state = q.as_mut().rust_mut();
                        state.active_jobs = (state.active_jobs - 1).max(0);
                        for output in &mut state.swap_outputs {
                            if output.path == staged_path {
                                output.path = target.clone();
                            }
                        }
                        (
                            format!("Saved {} to {}", staged_name, target.to_string_lossy()),
                            "ok".to_string(),
                        )
                    }
                    Err(message) => {
                        let mut state = q.as_mut().rust_mut();
                        state.active_jobs = (state.active_jobs - 1).max(0);
                        (format!("Save: {message}"), "bad".to_string())
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                emit_swap_inspector(&mut q);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn save_download_zip(
        mut self: Pin<&mut Self>,
        staging_dir: String,
        target_path: String,
    ) {
        let staging_dir = PathBuf::from(staging_dir.trim());
        let target = PathBuf::from(target_path.trim());
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome: Result<usize, String> = (|| {
                let mut paths: Vec<PathBuf> = Vec::new();
                let read = std::fs::read_dir(&staging_dir).map_err(|e| e.to_string())?;
                for entry in read {
                    let entry = entry.map_err(|e| e.to_string())?;
                    let path = entry.path();
                    if path.is_file() {
                        paths.push(path);
                    }
                }
                paths.sort();
                let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
                for path in &paths {
                    let name = path
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
                    entries.push((name, bytes));
                }
                let count = entries.len();
                write_store_zip(&target, &entries)?;
                Ok(count)
            })();
            cleanup_staging_dir(&staging_dir);
            let _ = qt_thread.queue(move |mut q| {
                let status = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    state.swap_outputs.clear();
                    match outcome {
                        Ok(count) => (
                            format!(
                                "Saved archive {} ({count} file(s))",
                                target.to_string_lossy()
                            ),
                            "ok".to_string(),
                        ),
                        Err(message) => (format!("Save archive: {message}"), "bad".to_string()),
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                emit_swap_inspector(&mut q);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn cancel_download(mut self: Pin<&mut Self>, staging_dir: String) {
        cleanup_staging_dir(&PathBuf::from(staging_dir.trim()));
        self.as_mut()
            .status_changed("Download cancelled; nothing was saved.".to_string(), "normal".to_string());
    }

    pub fn refund_swap(
        mut self: Pin<&mut Self>,
        request_id: String,
        refund_address: String,
        dry_run: bool,
    ) {
        let request_id = request_id.trim().to_string();
        let refund_address = refund_address.trim().to_string();
        if refund_address.is_empty() {
            self.as_mut().status_changed(
                "Enter a refund address before building the refund".to_string(),
                "bad".to_string(),
            );
            return;
        }
        let (url, vault) = {
            let state = self.rust();
            let url = state
                .selected_swap
                .as_ref()
                .filter(|swap| swap.request_id == request_id)
                .map(|swap| swap.storefront_url.clone())
                .or_else(|| state.connection.as_ref().map(|c| c.url.clone()));
            (url, state.vault_handle())
        };
        let (Some(url), Some(vault)) = (url, vault) else {
            self.as_mut().status_changed(
                "Select a funded swap before refunding".to_string(),
                "warn".to_string(),
            );
            return;
        };
        self.as_mut().status_changed(
            format!(
                "{} refund for {request_id}...",
                if dry_run { "Dry-run" } else { "Broadcasting" }
            ),
            "normal".to_string(),
        );
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_refund(&vault, &url, &request_id, &refund_address, dry_run)
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (swaps, status) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    let status = match outcome {
                        Ok((result, updated_swap)) => {
                            let selected = state
                                .selected_swap
                                .as_ref()
                                .map(|swap| swap.request_id == request_id)
                                .unwrap_or(false);
                            if selected {
                                state.selected_swap = Some(updated_swap);
                                state.swap_refund = Some(result.clone());
                            }
                            (
                                if result.dry_run {
                                    format!("Dry-run refund built for {request_id}")
                                } else {
                                    format!(
                                        "Refund broadcast{} for {request_id}",
                                        result
                                            .refund_tx_id
                                            .as_ref()
                                            .map(|txid| format!(" ({txid})"))
                                            .unwrap_or_default()
                                    )
                                },
                                "ok".to_string(),
                            )
                        }
                        Err(message) => (format!("Refund: {message}"), "bad".to_string()),
                    };
                    (swaps_json(&state), status)
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().swaps_changed(swaps);
                emit_swap_inspector(&mut q);
                q.as_mut().status_changed(status.0, status.1);
            });
        });
    }

    pub fn export_receipt(
        mut self: Pin<&mut Self>,
        request_id: String,
        path: String,
        passphrase: String,
    ) {
        let request_id = request_id.trim().to_string();
        let path = PathBuf::from(path.trim());
        let Some(vault) = self.rust().vault_handle() else { return };
        let passphrase = (!passphrase.trim().is_empty()).then(|| passphrase.clone());
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = {
                let guard = lock_vault(&vault);
                guard
                    .export_receipt_file(&request_id, &path, passphrase.as_deref())
                    .map_err(|e| e.to_string())
            };
            let _ = qt_thread.queue(move |mut q| {
                { let mut state = q.as_mut().rust_mut(); state.active_jobs = (state.active_jobs - 1).max(0); }
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                match outcome {
                    Ok(()) => q.as_mut().status_changed(
                        format!("Saved receipt to {}", path.to_string_lossy()),
                        "ok".to_string(),
                    ),
                    Err(message) => q
                        .status_changed(format!("Save receipt: {message}"), "bad".to_string()),
                }
            });
        });
    }

    pub fn import_receipt(mut self: Pin<&mut Self>, path: String, passphrase: String) {
        let path_buf = PathBuf::from(path.trim());
        let Some(vault) = self.rust().vault_handle() else { return };
        let passphrase = (!passphrase.trim().is_empty()).then(|| passphrase.clone());
        self.as_mut().rust_mut().active_jobs += 1;
        let active = self.rust().active_jobs;
        self.as_mut().busy_changed(active);
        let qt_thread = self.qt_thread();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                do_import_receipt(&vault, &path_buf, passphrase.as_deref())
            }))
            .unwrap_or_else(|_| Err("worker panicked; the operation was aborted".to_string()));
            let _ = qt_thread.queue(move |mut q| {
                let (swaps, vault_payload, status, pass_path) = {
                    let mut state = q.as_mut().rust_mut();
                    state.active_jobs = (state.active_jobs - 1).max(0);
                    match outcome {
                        Ok(ImportOutcome::Ok(swap)) => {
                            let was_selected = state
                                .selected_swap
                                .as_ref()
                                .map(|current| current.request_id == swap.request_id)
                                .unwrap_or(false);
                            if was_selected || state.selected_swap.is_none() {
                                state.selected_swap = Some(swap.clone());
                                state.swap_cancelled = false;
                                state.swap_update = None;
                                state.swap_outputs.clear();
                                state.swap_refund = None;
                            }
                            (
                                swaps_json(&state),
                                vault_json(&state),
                                (
                                    format!("Imported receipt for {}", swap.listing_title),
                                    "ok".to_string(),
                                ),
                                None,
                            )
                        }
                        Ok(ImportOutcome::PassphraseRequired) => (
                            swaps_json(&state),
                            vault_json(&state),
                            (
                                "Receipt is passphrase-protected; enter its passphrase.".to_string(),
                                "warn".to_string(),
                            ),
                            Some(path_buf.to_string_lossy().to_string()),
                        ),
                        Err(message) => (
                            swaps_json(&state),
                            vault_json(&state),
                            (format!("Import receipt: {message}"), "bad".to_string()),
                            None,
                        ),
                    }
                };
                let active = q.rust().active_jobs;
                q.as_mut().busy_changed(active);
                q.as_mut().swaps_changed(swaps);
                q.as_mut().vault_changed(vault_payload);
                emit_swap_inspector(&mut q);
                q.as_mut().status_changed(status.0, status.1);
                if let Some(path) = pass_path {
                    q.as_mut().passphrase_required(path);
                }
            });
        });
    }

    pub fn save_storefront(mut self: Pin<&mut Self>, url: String) {
        let url = url.trim().to_string();
        if url.is_empty() {
            return;
        }
        if let Some(vault) = self.rust().vault_handle() {
            let outcome = {
                let mut guard = lock_vault(&vault);
                if !guard.data().saved_storefronts.contains(&url) {
                    guard.data_mut().saved_storefronts.push(url.clone());
                }
                guard.save().map_err(|e| e.to_string())
            };
            match outcome {
                Ok(()) => {
                    let payload = vault_json(self.rust());
                    self.as_mut().vault_changed(payload);
                    self.as_mut().status_changed(format!("Saved storefront {url}"), "ok".to_string());
                }
                Err(message) => self
                    .status_changed(format!("Save storefront: {message}"), "bad".to_string()),
            }
        }
    }

    pub fn remove_storefront(mut self: Pin<&mut Self>, url: String) {
        let url = url.trim().to_string();
        if let Some(vault) = self.rust().vault_handle() {
            let outcome = {
                let mut guard = lock_vault(&vault);
                guard.data_mut().saved_storefronts.retain(|saved| saved != &url);
                guard.save().map_err(|e| e.to_string())
            };
            match outcome {
                Ok(()) => {
                    let payload = vault_json(self.rust());
                    self.as_mut().vault_changed(payload);
                    self.as_mut().status_changed(format!("Removed storefront {url}"), "ok".to_string());
                }
                Err(message) => self
                    .status_changed(format!("Remove storefront: {message}"), "bad".to_string()),
            }
        }
    }

    pub fn refresh_vault(mut self: Pin<&mut Self>) {
        emit_vault_views(&mut self);
        emit_catalog_views(&mut self);
        emit_swap_inspector(&mut self);
    }
}

#[cfg(test)]
mod zip_tests {
    use super::*;

    #[test]
    fn crc32_matches_standard_check_value() {
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32_ieee(b""), 0);
    }

    #[test]
    fn store_zip_is_written_for_external_validation() {
        let target = PathBuf::from("/tmp/opencode/qt-test.zip");
        let entries = vec![
            ("hello.txt".to_string(), b"hello hashwick".to_vec()),
            ("docs/readme.md".to_string(), b"# readme\n".to_vec()),
        ];
        write_store_zip(&target, &entries).expect("zip write");
        let bytes = std::fs::read(&target).expect("read zip");
        assert_eq!(&bytes[0..4], b"PK\x03\x04");
        assert!(bytes.windows(4).any(|w| w == b"PK\x01\x02"));
        assert!(bytes.windows(4).any(|w| w == b"PK\x05\x06"));
    }
}

#[cfg(test)]
mod sample_position_tests {
    use super::*;

    #[test]
    fn whole_file_positions_use_true_offsets_not_revealed_only() {
        // One file, four slices of 100/200/300/400 bytes (total 1000).
        // Revealing only slice 3 must place it at 30%..60% of the whole file,
        // not at 0%..100% (the old revealed-only normalization).
        let ids: Vec<String> = ["f0-a", "f0-b", "f0-c", "f0-d"].iter().map(|s| s.to_string()).collect();
        let groups: Vec<String> = vec!["file-0".to_string(); 4];
        let sizes = vec![100usize, 200, 300, 400];
        let out = whole_file_positions_for(&ids, &groups, &sizes, &["f0-c"]).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["slice_index_in_file"], 2);
        assert_eq!(out[0]["total_slices_in_file"], 4);
        assert!((out[0]["start_fraction"].as_f64().unwrap() - 0.3).abs() < 1e-9);
        assert!((out[0]["width_fraction"].as_f64().unwrap() - 0.3).abs() < 1e-9);
    }

    #[test]
    fn whole_file_positions_are_per_file_group() {
        // Two files: file-0 = 2x100B, file-1 = 4x50B. Third slice of file-1
        // sits at 50%..75% of file-1 with index 2 of 4.
        let ids: Vec<String> = ["f0-a", "f0-b", "f1-a", "f1-b", "f1-c", "f1-d"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let groups: Vec<String> = ["file-0", "file-0", "file-1", "file-1", "file-1", "file-1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let sizes = vec![100usize, 100, 50, 50, 50, 50];
        let out = whole_file_positions_for(&ids, &groups, &sizes, &["f1-c", "f0-b"]).unwrap();
        assert_eq!(out[0]["slice_index_in_file"], 2);
        assert_eq!(out[0]["total_slices_in_file"], 4);
        assert!((out[0]["start_fraction"].as_f64().unwrap() - 0.5).abs() < 1e-9);
        assert!((out[0]["width_fraction"].as_f64().unwrap() - 0.25).abs() < 1e-9);
        assert_eq!(out[1]["slice_index_in_file"], 1);
        assert!((out[1]["start_fraction"].as_f64().unwrap() - 0.5).abs() < 1e-9);
    }

    #[test]
    fn whole_file_positions_missing_artifact_falls_back() {
        let ids = vec!["f0-a".to_string()];
        let groups = vec!["file-0".to_string()];
        assert!(whole_file_positions_for(&ids, &groups, &[10], &["nope"]).is_none());
    }
}
