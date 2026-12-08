//! Pure, headless-testable application helpers: swap lifecycle stages, local verification
//! checklist derivation, path sanitization, TOFU pin state, chain-aware payment URIs and
//! display formatting shared by every tab.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use hashwick_client::{
    FulfillmentMode, HashwickChain, HashwickSwapBackup, IndexerInfo, PinCheckResult, PinnedCreator,
    VerifiedListing,
};

use crate::theme::atomic_to_decimal;

/// Coarse lifecycle stage shown in the Swaps table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwapStage {
    Requested,
    AwaitingFunding,
    Funded,
    Unlocked,
}

impl SwapStage {
    pub fn label(self) -> &'static str {
        match self {
            SwapStage::Requested => "Requested",
            SwapStage::AwaitingFunding => "Awaiting funding",
            SwapStage::Funded => "Funded",
            SwapStage::Unlocked => "Unlocked",
        }
    }
}

/// Derive a swap's stage from locally persisted state (never from storefront claims).
pub fn swap_stage(swap: &HashwickSwapBackup) -> SwapStage {
    if swap.k_master_hex.is_some() {
        SwapStage::Unlocked
    } else if swap.escrow_tx_id.is_some() {
        SwapStage::Funded
    } else if swap.signed_offer.is_some() {
        SwapStage::AwaitingFunding
    } else {
        SwapStage::Requested
    }
}

/// Local cryptographic verification checklist state for the active swap.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ChecklistState {
    pub listing_sig: bool,
    pub offer: bool,
    pub zk_wrap: bool,
    pub escrow: bool,
    pub funded: bool,
    pub claimed: bool,
}

/// Combine a swap backup with the latest sync/verification facts.
pub fn checklist_for(
    swap: &HashwickSwapBackup,
    update: Option<&hashwick_client::SwapSyncUpdate>,
    listing_verified: Option<bool>,
) -> ChecklistState {
    checklist_from_flags(
        swap,
        listing_verified,
        update.map(|update| update.offer_verified).unwrap_or(false),
        update
            .map(|update| update.funding_submitted)
            .unwrap_or(false),
        update.map(|update| update.claim_processed).unwrap_or(false),
    )
}

/// Pure checklist derivation (split out so it can be unit-tested without a `SwapSyncUpdate`).
pub fn checklist_from_flags(
    swap: &HashwickSwapBackup,
    listing_verified: Option<bool>,
    offer_verified: bool,
    funding_submitted: bool,
    claim_processed: bool,
) -> ChecklistState {
    let offer = swap.signed_offer.is_some() || offer_verified;
    ChecklistState {
        listing_sig: listing_verified.unwrap_or(false),
        offer,
        // Only a verified offer produced by this session's `sync_swap` proves pi_wrap; an
        // imported backup is re-checked on the first sync before this turns green.
        zk_wrap: offer_verified,
        escrow: swap.escrow_address.is_some(),
        funded: swap.escrow_tx_id.is_some() || funding_submitted,
        claimed: swap.k_master_hex.is_some() || claim_processed,
    }
}

/// Make one path component safe on every OS: alphanumerics, `-`, `_`, `.` are kept, everything
/// else (including `/`, `\`, `..` segments) collapses to `_`, and all leading/trailing punctuation
/// is stripped. Never returns an empty component.
pub fn sanitize_component(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for character in raw.trim().chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
            cleaned.push(character);
        } else {
            cleaned.push('_');
        }
    }
    let mut normalized = cleaned.trim_matches(|character| character == '.' || character == '_');
    while let Some(stripped) = normalized
        .strip_prefix('.')
        .or_else(|| normalized.strip_prefix('_'))
        .or_else(|| normalized.strip_suffix('.'))
        .or_else(|| normalized.strip_suffix('_'))
    {
        if stripped == normalized {
            break;
        }
        normalized = stripped;
    }
    if normalized.is_empty() {
        "listing".to_string()
    } else {
        normalized.to_string()
    }
}

/// `<base>/hashwick/<sanitized listing id>`.
pub fn download_dir_under(base: &Path, listing_id: &str) -> PathBuf {
    base.join("hashwick").join(sanitize_component(listing_id))
}

/// Default output directory: `~/Downloads/hashwick/<listing-id>` (falls back to the home dir).
pub fn default_download_dir(listing_id: &str) -> PathBuf {
    let base = dirs::download_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    download_dir_under(&base, listing_id)
}

/// Default portable swap backup path next to the downloads.
pub fn default_export_path(listing_id: &str) -> PathBuf {
    let mut path = default_download_dir(listing_id);
    path.set_file_name(format!(
        "{}.hashwick-swap.json",
        sanitize_component(listing_id)
    ));
    path
}

/// Compare a creator key against the local TOFU pin without touching disk.
pub fn pin_state_for(
    pins: &BTreeMap<String, PinnedCreator>,
    creator_id: &str,
    creator_public_key_hex: &str,
) -> PinCheckResult {
    let Some(pinned) = pins.get(creator_id) else {
        return PinCheckResult::NotPinned;
    };
    match hex::decode(creator_public_key_hex.trim()) {
        Ok(bytes) => {
            let actual = hex::encode(hashwick_crypto::sha256(&bytes));
            if actual == pinned.public_key_sha256 {
                PinCheckResult::Matches
            } else {
                PinCheckResult::Mismatch {
                    pinned_sha256: pinned.public_key_sha256.clone(),
                    actual_sha256: actual,
                }
            }
        }
        Err(_) => PinCheckResult::Mismatch {
            pinned_sha256: pinned.public_key_sha256.clone(),
            actual_sha256: "invalid-public-key-hex".to_string(),
        },
    }
}

/// Chain-aware wallet payment URI for the locally derived escrow address and exact amount.
///
/// BCH uses the CashAddr scheme (`bitcoincash:...` / `bchtest:...`), Kaspa uses `kaspa:...`.
/// The amount is encoded as an exact decimal in whole coins, never a hard-coded unit.
pub fn payment_uri(chain: HashwickChain, address: &str, atomic: u64, per_coin: u64) -> String {
    let trimmed = address.trim();
    let amount = atomic_to_decimal(atomic, per_coin);
    match chain {
        HashwickChain::Bch => {
            let with_scheme = if trimmed.starts_with("bitcoincash:")
                || trimmed.starts_with("bchtest:")
            {
                trimmed.to_string()
            } else {
                format!("bitcoincash:{trimmed}")
            };
            format!("{with_scheme}?amount={amount}")
        }
        HashwickChain::Kaspa => {
            let bare = trimmed.strip_prefix("kaspa:").unwrap_or(trimmed);
            format!("kaspa:{bare}?amount={amount}")
        }
    }
}

pub fn mode_label(mode: FulfillmentMode) -> &'static str {
    match mode {
        FulfillmentMode::Instant => "Instant",
        FulfillmentMode::NextBlock => "Next-block",
        FulfillmentMode::Manual => "Manual",
    }
}

pub fn is_free_listing(listing: &VerifiedListing) -> bool {
    let body = &listing.listing.signed_listing.body;
    body.is_free_release == Some(true) || body.price_sats == 0
}

pub fn short_hex(value: &str, head: usize, tail: usize) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= head + tail + 1 {
        return value.to_string();
    }
    let prefix: String = chars.iter().take(head).collect();
    let suffix: String = chars.iter().skip(chars.len() - tail).collect();
    format!("{prefix}...{suffix}")
}

pub fn storefront_host(url: &str) -> String {
    let without_scheme = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    without_scheme.trim_end_matches('/').to_string()
}

pub fn timestamp_short(value: &str) -> String {
    let normalized = value.replace('T', " ");
    normalized.chars().take(16).collect()
}

pub fn format_bytes(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * KIB;
    const GIB: u64 = 1024 * MIB;
    if bytes >= GIB {
        format!("{:.2} GiB", bytes as f64 / GIB as f64)
    } else if bytes >= MIB {
        format!("{:.2} MiB", bytes as f64 / MIB as f64)
    } else if bytes >= KIB {
        format!("{:.1} KiB", bytes as f64 / KIB as f64)
    } else {
        format!("{bytes} B")
    }
}

/// Kaspa refunds are JSON transactions while BCH refunds are raw hex; pretty-print JSON so the
/// signed payload is readable in the copyable monospace box.
pub fn pretty_signed_transaction(raw: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(raw.trim()) {
        Ok(value) => serde_json::to_string_pretty(&value).unwrap_or_else(|_| raw.to_string()),
        Err(_) => raw.to_string(),
    }
}

/// Reject storefronts that cannot support the current desktop workflow.
///
/// The desktop always detects escrow funding through the storefront's chain helper, so API v1
/// plus the `chainHelper` capability are hard requirements. Legacy (pre-v1) storefronts are not
/// supported.
pub fn require_api_v1(info: &IndexerInfo, api_version: Option<u32>) -> Result<(), String> {
    let version = api_version.or(info.api_version).unwrap_or(0);
    if version < 1 {
        return Err(
            "This storefront does not expose Hashwick API v1. Update it to a current Hashwick \
             storefront."
                .to_string(),
        );
    }
    let Some(capabilities) = info.capabilities.as_ref() else {
        return Err(
            "This storefront does not advertise Hashwick API v1 capabilities. Update it to a \
             current Hashwick storefront."
                .to_string(),
        );
    };
    if !capabilities.chain_helper {
        return Err(
            "This storefront does not provide the chain helper required to detect escrow \
             funding. Update it to a current Hashwick storefront."
                .to_string(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hashwick_protocol::HashwickNetwork;

    fn sample_swap() -> HashwickSwapBackup {
        HashwickSwapBackup {
            schema: "hashwick.swap.v1".to_string(),
            storefront_url: "https://hashwick.org".to_string(),
            chain: HashwickChain::Bch,
            network: HashwickNetwork::Chipnet,
            request_id: "req_test".to_string(),
            listing_id: "lst_test".to_string(),
            creator_id: "hwk1test".to_string(),
            listing_title: "Test Release".to_string(),
            master_key_commitment: "aa".repeat(32),
            buyer_kem_pubkey_hex: "bb".repeat(32),
            buyer_kem_secret_key_hex: "cc".repeat(32),
            buyer_escrow_private_key_hex: "dd".repeat(32),
            buyer_escrow_pubkey_hex: "ee".repeat(33),
            cancel_token_hex: Some("ff".repeat(32)),
            signed_offer: None,
            escrow_address: None,
            escrow_tx_id: None,
            escrow_vout: None,
            amount_sats: None,
            refund_timeout_blocks: None,
            buyer_change_pkh_hex: None,
            claim_tx_id: None,
            preimage_t_hex: None,
            k_master_hex: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn derives_swap_stages_from_local_state() {
        let mut swap = sample_swap();
        assert_eq!(swap_stage(&swap), SwapStage::Requested);

        swap.signed_offer = None;
        swap.escrow_address = Some("bchtest:qexample".to_string());
        assert_eq!(swap_stage(&swap), SwapStage::Requested);

        swap.escrow_tx_id = Some("tx_fund".to_string());
        assert_eq!(swap_stage(&swap), SwapStage::Funded);

        swap.k_master_hex = Some("11".repeat(32));
        assert_eq!(swap_stage(&swap), SwapStage::Unlocked);
    }

    #[test]
    fn derives_verification_checklist_from_swap_and_sync_facts() {
        let mut swap = sample_swap();
        let blank = checklist_from_flags(&swap, None, false, false, false);
        assert_eq!(blank, ChecklistState::default());

        let offered = checklist_from_flags(&swap, Some(true), true, false, false);
        assert!(offered.listing_sig);
        assert!(offered.offer);
        assert!(offered.zk_wrap);
        assert!(!offered.escrow);
        assert!(!offered.funded);

        swap.escrow_address = Some("bchtest:qescrow".to_string());
        swap.escrow_tx_id = Some("tx1".to_string());
        swap.k_master_hex = Some("22".repeat(32));
        let unlocked = checklist_from_flags(&swap, Some(true), true, true, true);
        assert!(unlocked.escrow);
        assert!(unlocked.funded);
        assert!(unlocked.claimed);
    }

    #[test]
    fn sanitizes_download_directory_components() {
        assert_eq!(sanitize_component("../../etc/passwd"), "etc_passwd");
        assert_eq!(sanitize_component(".."), "listing");
        assert_eq!(sanitize_component(""), "listing");
        assert_eq!(sanitize_component("   "), "listing");
        assert_eq!(sanitize_component("My Album: Vol. 2!"), "My_Album__Vol._2");

        let cleaned = sanitize_component("a/b\\c");
        assert!(!cleaned.contains('/') && !cleaned.contains('\\'));

        let dir = download_dir_under(Path::new("/tmp/downloads"), "../evil");
        assert_eq!(dir, Path::new("/tmp/downloads/hashwick/evil"));
        assert!(dir.ends_with("hashwick/evil"));
    }

    #[test]
    fn default_download_dir_is_under_hashwick() {
        let dir = default_download_dir("lst_123");
        assert_eq!(
            dir.file_name().and_then(|name| name.to_str()),
            Some("lst_123")
        );
        assert_eq!(
            dir.parent()
                .and_then(|parent| parent.file_name())
                .and_then(|name| name.to_str()),
            Some("hashwick")
        );

        let export = default_export_path("lst_123");
        assert_eq!(
            export.file_name().and_then(|name| name.to_str()),
            Some("lst_123.hashwick-swap.json")
        );
    }

    #[test]
    fn pin_state_detects_matches_and_mismatches() {
        let key_hex = "ab".repeat(32);
        let fingerprint = hex::encode(hashwick_crypto::sha256(&hex::decode(&key_hex).unwrap()));
        let mut pins = BTreeMap::new();
        assert_eq!(
            pin_state_for(&pins, "hwk1abc", &key_hex),
            PinCheckResult::NotPinned
        );
        pins.insert(
            "hwk1abc".to_string(),
            PinnedCreator {
                creator_id: "hwk1abc".to_string(),
                creator_name: "Creator".to_string(),
                public_key_sha256: fingerprint.clone(),
                verified_domain: None,
                pinned_at: "2026-01-01T00:00:00Z".to_string(),
            },
        );
        assert_eq!(
            pin_state_for(&pins, "hwk1abc", &key_hex),
            PinCheckResult::Matches
        );
        assert_eq!(
            pin_state_for(&pins, "hwk1abc", &"cd".repeat(32)),
            PinCheckResult::Mismatch {
                pinned_sha256: fingerprint,
                actual_sha256: hex::encode(hashwick_crypto::sha256(&[0xcd; 32])),
            }
        );
    }

    #[test]
    fn builds_chain_aware_payment_uris() {
        // BCH CashAddr keeps its scheme and gains an exact decimal amount.
        assert_eq!(
            payment_uri(
                HashwickChain::Bch,
                "bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a",
                100_000,
                100_000_000
            ),
            "bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a?amount=0.001"
        );
        // Testnet scheme is preserved untouched.
        assert!(payment_uri(
            HashwickChain::Bch,
            "bchtest:qqsample",
            5,
            100_000_000
        )
        .starts_with("bchtest:qqsample?amount=0.00000005"));
        // Kaspa addresses are normalized into the kaspa: scheme exactly once.
        assert_eq!(
            payment_uri(HashwickChain::Kaspa, "kaspa:qzsample", 250_000_000, 100_000_000),
            "kaspa:qzsample?amount=2.5"
        );
        assert_eq!(
            payment_uri(HashwickChain::Kaspa, "qzsample", 1, 100_000_000),
            "kaspa:qzsample?amount=0.00000001"
        );
    }

    #[test]
    fn shortens_hashes_and_storefront_urls() {
        assert_eq!(short_hex("abcdef0123456789", 4, 4), "abcd...6789");
        assert_eq!(short_hex("abc", 4, 4), "abc");
        assert_eq!(
            storefront_host("https://kas.hashwick.org/"),
            "kas.hashwick.org"
        );
        assert_eq!(storefront_host("https://hashwick.org"), "hashwick.org");
    }

    #[test]
    fn pretty_prints_kaspa_json_but_leaves_hex_untouched() {
        let hex = "0100000002abcdef";
        assert_eq!(pretty_signed_transaction(hex), hex);

        let pretty = pretty_signed_transaction(r#"{"version":0,"inputs":[{"index":1}]}"#);
        assert!(pretty.contains('\n'));
        assert!(pretty.contains("\"version\": 0"));
    }

    #[test]
    fn requires_api_v1_and_chain_helper() {
        use hashwick_protocol::{IndexerCapabilities, IndexerPolicy};

        fn info(capabilities: Option<IndexerCapabilities>, api_version: Option<u32>) -> IndexerInfo {
            IndexerInfo {
                name: "Test Storefront".to_string(),
                chain: Some(HashwickChain::Bch),
                network: HashwickNetwork::Chipnet,
                policy: IndexerPolicy::Free,
                fee_address: None,
                min_fee_sats: 0,
                sales_cut_percent: 0,
                approval_required: false,
                non_refundable_if_moderated: false,
                max_upload_bytes: 1024,
                moderator_kem_pubkey_hex: None,
                api_version,
                protocol_version: Some("1.2".to_string()),
                capabilities,
                chain_defaults: None,
            }
        }

        fn capabilities(chain_helper: bool) -> IndexerCapabilities {
            IndexerCapabilities {
                chain_helper,
                sse: true,
                random_sampling: true,
                pagination: true,
                swap_export_format: "hashwick.swap.v1".to_string(),
            }
        }

        assert!(require_api_v1(&info(None, None), None).is_err());
        assert!(require_api_v1(&info(Some(capabilities(true)), None), None).is_err());
        assert!(require_api_v1(&info(Some(capabilities(false)), Some(1)), Some(1)).is_err());
        assert!(require_api_v1(&info(Some(capabilities(true)), Some(1)), Some(1)).is_ok());
    }

    #[test]
    fn formats_byte_counts_compactly() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(2_048), "2.0 KiB");
        assert_eq!(format_bytes(5 * 1024 * 1024), "5.00 MiB");
        assert_eq!(format_bytes(3 * 1024 * 1024 * 1024), "3.00 GiB");
    }

    #[test]
    fn shortens_iso_timestamps_for_dense_tables() {
        assert_eq!(
            timestamp_short("2026-12-08T10:11:12.500Z"),
            "2026-12-08 10:11"
        );
    }
}

// ---------------------------------------------------------------------------------------------
// Random sampling overview helpers
// ---------------------------------------------------------------------------------------------

/// Minimal artifact facts needed for the Listing Overview file table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactLite {
    pub id: String,
    pub filename: String,
    pub label: String,
    pub plaintext_size_bytes: u64,
}

/// One compact "individual file" row for the Listing Overview.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileOverviewRow {
    /// Display name: the source filename, container shell, or standalone artifact filename.
    pub name: String,
    /// Number of encrypted parts this entry consists of.
    pub parts: u32,
    /// `sampled`, `excluded`, `shell`, or `standalone`.
    pub status: &'static str,
    /// Optional exclusion reason for non-sampled files.
    pub reason: Option<String>,
    /// Total plaintext size across all parts, when computable.
    pub total_size: Option<u64>,
}

impl FileOverviewRow {
    /// Render the row's right-hand detail: `12 parts, 1.2 MiB` / `excluded (reason)`.
    pub fn detail(&self) -> String {
        match self.status {
            "excluded" => match &self.reason {
                Some(reason) if !reason.trim().is_empty() => {
                    format!("excluded, not sampled ({reason})")
                }
                _ => "excluded, not sampled".to_string(),
            },
            "shell" => {
                let parts = if self.parts == 1 {
                    "1 part".to_string()
                } else {
                    format!("{} parts", self.parts)
                };
                match self.total_size {
                    Some(size) => format!("{parts}, encrypted non-slice assets ({})", format_bytes(size)),
                    None => format!("{parts}, encrypted non-slice assets"),
                }
            }
            _ => {
                let parts = if self.parts == 1 {
                    "1 part".to_string()
                } else {
                    format!("{} parts", self.parts)
                };
                match self.total_size {
                    Some(size) => format!("{parts}, {}", format_bytes(size)),
                    None => parts,
                }
            }
        }
    }
}

/// Build the Listing Overview file table for a random-sampling listing: one compact row per
/// individual source file (with its encrypted part count), instead of dumping every slice.
///
/// * `fileStatuses` covering every slice yield one row per file (sampled and excluded).
/// * Otherwise slices are grouped by their ID prefix (`f0-`, `f1-`, ...), with the container's
///   `originalFilename` used when the listing is a single epub/cbz container.
/// * The container shell and any standalone non-slice artifacts get their own rows.
pub fn sampling_overview_rows(
    spec: &hashwick_protocol::RandomSamplingSpec,
    artifacts: &[ArtifactLite],
) -> Vec<FileOverviewRow> {
    let by_id = |id: &str| artifacts.iter().find(|artifact| artifact.id == id);

    let slice_ids = &spec.slice_artifact_ids;
    let mut rows: Vec<FileOverviewRow> = Vec::new();

    // Preferred path: signed per-file statuses covering every slice.
    let status_rows: Option<Vec<FileOverviewRow>> = spec.file_statuses.as_ref().and_then(|statuses| {
        let sampled: Vec<&hashwick_protocol::RandomSamplingFileStatus> = statuses
            .iter()
            .filter(|status| status.sampled && status.slice_count > 0)
            .collect();
        let total: u32 = sampled.iter().map(|status| status.slice_count).sum();
        if total as usize != slice_ids.len() {
            return None;
        }
        let mut cursor = 0usize;
        let mut per_file: Vec<FileOverviewRow> = Vec::new();
        for status in sampled {
            let size: u64 = (cursor..cursor + status.slice_count as usize)
                .filter_map(|index| slice_ids.get(index))
                .filter_map(|id| by_id(id))
                .map(|artifact| artifact.plaintext_size_bytes)
                .sum();
            per_file.push(FileOverviewRow {
                name: status.filename.clone(),
                parts: status.slice_count,
                status: "sampled",
                reason: None,
                total_size: Some(size),
            });
            cursor += status.slice_count as usize;
        }
        for excluded in statuses.iter().filter(|status| !status.sampled) {
            per_file.push(FileOverviewRow {
                name: excluded.filename.clone(),
                parts: excluded.slice_count,
                status: "excluded",
                reason: excluded.reason.clone(),
                total_size: None,
            });
        }
        Some(per_file)
    });

    if let Some(per_file) = status_rows {
        rows.extend(per_file);
    } else {
        // Fallback: group by slice ID prefix, or the container name for single containers.
        let single_container = spec.container_format != "bundle";
        let mut groups: Vec<(String, u32, u64)> = Vec::new();
        for id in slice_ids {
            let prefix = id
                .split_once('-')
                .map(|(prefix, _)| prefix.to_ascii_lowercase())
                .unwrap_or_else(|| "file-0".to_string());
            let size = by_id(id).map(|artifact| artifact.plaintext_size_bytes).unwrap_or(0);
            if let Some((_, count, total)) = groups.iter_mut().find(|(name, _, _)| name == &prefix)
            {
                *count += 1;
                *total += size;
            } else {
                groups.push((prefix, 1, size));
            }
        }
        for (index, (prefix, count, total)) in groups.iter().enumerate() {
            let name = if single_container {
                spec.original_filename.clone()
            } else {
                format!("file {index} (group {prefix})")
            };
            rows.push(FileOverviewRow {
                name,
                parts: *count,
                status: "sampled",
                reason: None,
                total_size: Some(*total),
            });
            if single_container && index > 0 {
                // Keep the container name only on the first row for single containers.
                if let Some(row) = rows.last_mut() {
                    row.name = format!("{} (part set {})", spec.original_filename, index + 1);
                }
            }
        }
    }

    // Container shell, when committed.
    if let Some(shell_id) = spec.container_shell_artifact_id.as_deref() {
        rows.push(FileOverviewRow {
            name: "Container shell".to_string(),
            parts: 1,
            status: "shell",
            reason: None,
            total_size: by_id(shell_id).map(|artifact| artifact.plaintext_size_bytes),
        });
    }

    // Standalone non-slice, non-shell artifacts stay individually visible.
    for artifact in artifacts {
        if slice_ids.contains(&artifact.id) {
            continue;
        }
        if spec.container_shell_artifact_id.as_deref() == Some(artifact.id.as_str()) {
            continue;
        }
        rows.push(FileOverviewRow {
            name: if artifact.filename.trim().is_empty() {
                artifact.label.clone()
            } else {
                artifact.filename.clone()
            },
            parts: 1,
            status: "standalone",
            reason: None,
            total_size: Some(artifact.plaintext_size_bytes),
        });
    }

    rows
}

// ---------------------------------------------------------------------------------------------
// Safe HTML-to-text preview extraction
// ---------------------------------------------------------------------------------------------

/// Extract safe, readable text from a decrypted HTML/XHTML sample slice.
///
/// Scripts, styles, iframes, and embedded objects are removed entirely; block-level tags
/// become paragraph breaks; remaining tags are stripped and basic entities decoded. This
/// mirrors the web buyer's `extractSafeReadableBlocks` fallback path without ever executing
/// or fetching anything.
pub fn html_to_text(html: &str) -> String {
    let mut text = html.to_string();
    for tag in ["script", "style", "iframe", "object", "embed", "noscript"] {
        loop {
            let lower = text.to_ascii_lowercase();
            let Some(open) = lower.find(&format!("<{tag}")) else {
                break;
            };
            let Some(close) = lower[open..].find(&format!("</{tag}>")) else {
                // Unclosed element: drop everything from the opening tag onward.
                text.truncate(open);
                break;
            };
            let remove_end = open + close + format!("</{tag}>").len();
            text.replace_range(open..remove_end, "");
        }
    }

    // Block-level boundaries become line breaks so paragraphs stay readable.
    let mut with_breaks = String::with_capacity(text.len());
    let mut rest = text.as_str();
    while let Some(index) = rest.find('<') {
        with_breaks.push_str(&rest[..index]);
        let Some(close) = rest[index..].find('>') else {
            break;
        };
        let tag = rest[index..index + close + 1].to_ascii_lowercase();
        if tag.starts_with("</p") || tag.starts_with("</div") || tag.starts_with("</section")
            || tag.starts_with("</blockquote") || tag.starts_with("</li") || tag.starts_with("</pre")
            || tag.starts_with("</h")
        {
            with_breaks.push_str("\n\n");
        } else if tag.starts_with("<br") {
            with_breaks.push('\n');
        }
        rest = &rest[index + close + 1..];
    }
    with_breaks.push_str(rest);

    let stripped = strip_tags(&with_breaks);
    let decoded = decode_entities(&stripped);

    // Collapse horizontal whitespace and cap consecutive blank lines at one.
    let mut out = String::with_capacity(decoded.len());
    let mut blank_run = 0usize;
    for line in decoded.lines() {
        let trimmed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run <= 1 {
                out.push('\n');
            }
        } else {
            blank_run = 0;
            out.push_str(&trimmed);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

fn strip_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(index) = rest.find('<') {
        out.push_str(&rest[..index]);
        match rest[index..].find('>') {
            Some(close) => rest = &rest[index + close + 1..],
            None => {
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

fn decode_entities(input: &str) -> String {
    input
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

#[cfg(test)]
mod overview_tests {
    use super::*;
    use hashwick_protocol::RandomSamplingSpec;
    use serde_json::json;

    fn artifact(id: &str, filename: &str, size: u64) -> ArtifactLite {
        ArtifactLite {
            id: id.to_string(),
            filename: filename.to_string(),
            label: format!("label {id}"),
            plaintext_size_bytes: size,
        }
    }

    fn spec_from(value: serde_json::Value) -> RandomSamplingSpec {
        RandomSamplingSpec::from_value(&value).expect("valid spec")
    }

    #[test]
    fn overview_uses_one_row_per_file_with_part_counts() {
        let spec = spec_from(json!({
            "version": 1,
            "containerFormat": "bundle",
            "originalFilename": "album.zip",
            "originalMimeType": "application/zip",
            "sliceArtifactIds": ["f0-a", "f0-b", "f1-c"],
            "containerShellArtifactId": "container-shell",
            "sampleCount": 2,
            "selectionMode": "per-file",
            "fileStatuses": [
                { "filename": "track01.mp3", "mimeType": "audio/mpeg", "sampled": true, "kind": "audio", "sliceCount": 2 },
                { "filename": "cover.svg", "mimeType": "image/svg+xml", "sampled": false, "kind": "unsupported", "sliceCount": 0, "reason": "Vector SVG cannot be split" },
                { "filename": "notes.txt", "mimeType": "text/plain", "sampled": true, "kind": "text", "sliceCount": 1 }
            ]
        }));
        let artifacts = vec![
            artifact("f0-a", "clip1.mp3", 400),
            artifact("f0-b", "clip2.mp3", 100),
            artifact("f1-c", "excerpt.txt", 50),
            artifact("container-shell", "shell.zip", 900),
            artifact("extra-bonus", "bonus.pdf", 5_000),
        ];

        let rows = sampling_overview_rows(&spec, &artifacts);
        assert_eq!(rows.len(), 5);

        // Sampled files render first, in signed status order.
        let track = &rows[0];
        assert_eq!(track.name, "track01.mp3");
        assert_eq!(track.parts, 2);
        assert_eq!(track.status, "sampled");
        assert_eq!(track.total_size, Some(500));
        assert_eq!(track.detail(), "2 parts, 500 B");

        assert_eq!(rows[1].name, "notes.txt");
        assert_eq!(rows[1].parts, 1);
        assert_eq!(rows[1].detail(), "1 part, 50 B");

        // Excluded files follow, with their signed reason.
        let excluded = &rows[2];
        assert_eq!(excluded.name, "cover.svg");
        assert_eq!(excluded.status, "excluded");
        assert_eq!(
            excluded.detail(),
            "excluded, not sampled (Vector SVG cannot be split)"
        );

        let shell = &rows[3];
        assert_eq!(shell.status, "shell");
        assert_eq!(shell.total_size, Some(900));
        assert!(shell.detail().contains("encrypted non-slice assets"));

        let standalone = &rows[4];
        assert_eq!(standalone.name, "bonus.pdf");
        assert_eq!(standalone.status, "standalone");
        assert_eq!(standalone.detail(), "1 part, 4.9 KiB");
    }

    #[test]
    fn overview_falls_back_to_prefix_groups_for_legacy_specs() {
        let spec = spec_from(json!({
            "version": 1,
            "containerFormat": "bundle",
            "originalFilename": "pack.zip",
            "originalMimeType": "application/zip",
            "sliceArtifactIds": ["f0-1", "f0-2", "f1-3"],
            "sampleCount": 2
        }));
        let artifacts = vec![
            artifact("f0-1", "a.mp3", 10),
            artifact("f0-2", "b.mp3", 20),
            artifact("f1-3", "c.txt", 30),
        ];

        let rows = sampling_overview_rows(&spec, &artifacts);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "file 0 (group f0)");
        assert_eq!(rows[0].parts, 2);
        assert_eq!(rows[0].total_size, Some(30));
        assert_eq!(rows[0].detail(), "2 parts, 30 B");
        assert_eq!(rows[1].name, "file 1 (group f1)");
        assert_eq!(rows[1].parts, 1);
        assert_eq!(rows[1].status, "sampled");
    }

    #[test]
    fn overview_uses_container_name_for_single_container_fallback() {
        let spec = spec_from(json!({
            "version": 1,
            "containerFormat": "epub",
            "originalFilename": "novel.epub",
            "originalMimeType": "application/epub+zip",
            "sliceArtifactIds": ["slice-001", "slice-002"],
            "containerShellArtifactId": "container-shell",
            "sampleCount": 2
        }));
        let artifacts = vec![
            artifact("slice-001", "s1.html", 3_200),
            artifact("slice-002", "s2.html", 1_400),
            artifact("container-shell", "shell.zip", 64_000),
        ];

        let rows = sampling_overview_rows(&spec, &artifacts);
        // One grouped row for the container, one for the shell.
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "novel.epub");
        assert_eq!(rows[0].parts, 2);
        assert_eq!(rows[0].total_size, Some(4_600));
        assert_eq!(rows[1].status, "shell");
    }
}

#[cfg(test)]
mod html_tests {
    use super::*;

    #[test]
    fn extracts_readable_paragraphs_and_drops_scripts_and_styles() {
        let html = concat!(
            "<h2>Chapter 3</h2>",
            "<script>alert('evil')</script>",
            "<p>The &amp; sign is <b>bold</b>.</p>",
            "<style>p { color: red }</style>",
            "<blockquote>To be, or not...</blockquote><p>End.</p>"
        );
        let text = html_to_text(html);
        assert!(text.contains("Chapter 3"));
        assert!(text.contains("The & sign is bold."));
        assert!(text.contains("To be, or not..."));
        assert!(text.contains("End."));
        assert!(!text.contains("alert"));
        assert!(!text.contains("color: red"));
        assert!(!text.contains("<"));
    }

    #[test]
    fn breaks_paragraphs_and_decodes_entities() {
        let text = html_to_text("<p>one</p><br/><p>two</p><div>three&nbsp;&amp;&nbsp;four</div>");
        let lines: Vec<&str> = text.lines().collect();
        assert!(lines.contains(&"one"));
        assert!(lines.contains(&"two"));
        assert!(lines.contains(&"three & four"));
        // Paragraph breaks survive as single blank lines, never runs of blank lines.
        assert!(!text.contains("\n\n\n"));
    }

    #[test]
    fn handles_unclosed_and_malformed_markup() {
        assert_eq!(html_to_text("<p>no closing tag"), "no closing tag");
        assert_eq!(html_to_text("plain text only"), "plain text only");
        assert_eq!(html_to_text(""), "");
        // Stray angle-bracket pairs strip as pseudo-tags, exactly like the web buyer's
        // regex fallback (`replace(/<[^>]+>/g, ' ')`).
        assert_eq!(html_to_text("a < b and c > d"), "a d");
    }
}
