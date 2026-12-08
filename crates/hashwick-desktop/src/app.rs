//! Hashwick Buyer desktop shell: dense Bitcoin-Qt/Electrum-style catalog, atomic swap cockpit,
//! vault manager, and TOFU creator pinning — all verification and key custody stays local.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use eframe::egui::{self, Align, CornerRadius, Layout, Margin, RichText, Stroke, TextEdit, Ui};
use hashwick_client::{
    BuyerVault, DecryptedOutput, FulfillmentMode, HashwickChain, HashwickSwapBackup, IndexerInfo,
    ListListingsQuery, ListingSort, PinCheckResult, PinnedCreator, PurchaseRequestStatus,
    RefundExecutionResult, SwapSyncUpdate, VerifiedListing, VerifiedListingsPage,
};
use hashwick_protocol::HealthStatus;

use crate::qr::render_qr_color_image;
use crate::theme;
use crate::worker::{self, VaultHandle, WorkerEvent, WorkerMessage};

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit-tested headlessly)
// ---------------------------------------------------------------------------------------------

/// Coarse lifecycle stage shown in `My Swaps`.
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
            SwapStage::AwaitingFunding => "Awaiting Funding",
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
    update: Option<&SwapSyncUpdate>,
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

fn mode_label(mode: FulfillmentMode) -> &'static str {
    match mode {
        FulfillmentMode::Instant => "Instant",
        FulfillmentMode::NextBlock => "Next-Block",
        FulfillmentMode::Manual => "Manual",
    }
}

fn is_free_listing(listing: &VerifiedListing) -> bool {
    let body = &listing.listing.signed_listing.body;
    body.is_free_release == Some(true) || body.price_sats == 0
}

fn short_hex(value: &str, head: usize, tail: usize) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= head + tail + 1 {
        return value.to_string();
    }
    let prefix: String = chars.iter().take(head).collect();
    let suffix: String = chars.iter().skip(chars.len() - tail).collect();
    format!("{prefix}…{suffix}")
}

fn storefront_host(url: &str) -> String {
    let without_scheme = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    without_scheme.trim_end_matches('/').to_string()
}

fn timestamp_short(value: &str) -> String {
    let normalized = value.replace('T', " ");
    normalized.chars().take(16).collect()
}

fn format_bytes(bytes: u64) -> String {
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
fn pretty_signed_transaction(raw: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(raw.trim()) {
        Ok(value) => serde_json::to_string_pretty(&value).unwrap_or_else(|_| raw.to_string()),
        Err(_) => raw.to_string(),
    }
}

fn section<R>(ui: &mut Ui, title: &str, add: impl FnOnce(&mut Ui) -> R) -> R {
    egui::Frame::NONE
        .fill(theme::PANEL_ALT)
        .stroke(Stroke::new(1.0, theme::BORDER))
        .corner_radius(CornerRadius::same(8))
        .inner_margin(Margin::same(10))
        .show(ui, |ui| {
            ui.label(RichText::new(title).color(theme::AMBER).strong().size(13.0));
            ui.add_space(4.0);
            add(ui)
        })
        .inner
}

fn copyable_mono(ui: &mut Ui, label: &str, value: &str) {
    ui.horizontal_wrapped(|ui| {
        ui.label(RichText::new(label).color(theme::MUTED).size(11.5));
        ui.label(
            RichText::new(value)
                .monospace()
                .color(theme::TEXT)
                .size(11.5),
        );
        if ui.small_button("Copy").clicked() {
            ui.ctx().copy_text(value.to_string());
        }
    });
}

// ---------------------------------------------------------------------------------------------
// UI state
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tab {
    Catalog,
    Swap,
    Swaps,
    Vault,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SortChoice {
    Default,
    Newest,
    PriceAsc,
    PriceDesc,
}

impl SortChoice {
    const ALL: [SortChoice; 4] = [
        SortChoice::Default,
        SortChoice::Newest,
        SortChoice::PriceAsc,
        SortChoice::PriceDesc,
    ];

    fn label(self) -> &'static str {
        match self {
            SortChoice::Default => "Default",
            SortChoice::Newest => "Newest",
            SortChoice::PriceAsc => "Price ↑",
            SortChoice::PriceDesc => "Price ↓",
        }
    }

    fn to_sort(self) -> Option<ListingSort> {
        match self {
            SortChoice::Default => None,
            SortChoice::Newest => Some(ListingSort::Newest),
            SortChoice::PriceAsc => Some(ListingSort::PriceAsc),
            SortChoice::PriceDesc => Some(ListingSort::PriceDesc),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CategoryChoice {
    All,
    Music,
    BooksAndZines,
    Software,
    Datasets,
    AudioAndSamples,
    Other,
}

impl CategoryChoice {
    const ALL: [CategoryChoice; 7] = [
        CategoryChoice::All,
        CategoryChoice::Music,
        CategoryChoice::BooksAndZines,
        CategoryChoice::Software,
        CategoryChoice::Datasets,
        CategoryChoice::AudioAndSamples,
        CategoryChoice::Other,
    ];

    fn label(self) -> &'static str {
        match self {
            CategoryChoice::All => "All",
            CategoryChoice::Music => "Music",
            CategoryChoice::BooksAndZines => "Books & Zines",
            CategoryChoice::Software => "Software",
            CategoryChoice::Datasets => "Datasets",
            CategoryChoice::AudioAndSamples => "Audio & Samples",
            CategoryChoice::Other => "Other",
        }
    }

    fn query(self) -> Option<&'static str> {
        match self {
            CategoryChoice::All => None,
            CategoryChoice::Music => Some("Music"),
            CategoryChoice::BooksAndZines => Some("Books & Zines"),
            CategoryChoice::Software => Some("Software"),
            CategoryChoice::Datasets => Some("Datasets"),
            CategoryChoice::AudioAndSamples => Some("Audio & Samples"),
            CategoryChoice::Other => Some("Other"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BannerKind {
    Info,
    Success,
    Error,
}

#[derive(Debug, Clone)]
struct Banner {
    kind: BannerKind,
    text: String,
}

#[derive(Debug, Clone)]
struct LogEntry {
    timestamp: String,
    message: String,
}

#[derive(Debug, Clone)]
struct Connection {
    url: String,
    info: IndexerInfo,
    api_version: Option<u32>,
    health: Option<HealthStatus>,
    chain_helper_ready: bool,
}

impl Connection {
    fn api_version_label(&self) -> String {
        match self.api_version.or(self.info.api_version) {
            Some(v) => format!("API v{v}"),
            None => "API legacy".to_string(),
        }
    }

    fn chain_helper_ready(&self) -> bool {
        self.chain_helper_ready
            || self
                .health
                .as_ref()
                .map(|health| health.chain_provider_ready)
                .unwrap_or(false)
    }

    fn per_coin(&self) -> u64 {
        self.info
            .chain_defaults
            .as_ref()
            .map(|defaults| defaults.atomic_units_per_coin)
            .filter(|value| *value > 0)
            .unwrap_or_else(|| {
                theme::atomic_units_per_coin(self.info.chain.unwrap_or(HashwickChain::Bch))
            })
    }
}

#[derive(Clone, Default)]
struct VaultSnapshot {
    saved_storefronts: Vec<String>,
    pinned: BTreeMap<String, PinnedCreator>,
    swaps: Vec<HashwickSwapBackup>,
}

impl VaultSnapshot {
    fn from_vault(vault: &BuyerVault) -> Self {
        Self {
            saved_storefronts: vault.data().saved_storefronts.clone(),
            pinned: vault.pinned_creators().clone(),
            swaps: vault.list_swaps().to_vec(),
        }
    }
}

struct CatalogState {
    query: String,
    category: CategoryChoice,
    sort: SortChoice,
    offset: u64,
    limit: u32,
    page: Option<VerifiedListingsPage>,
    selected: Option<String>,
}

impl Default for CatalogState {
    fn default() -> Self {
        Self {
            query: String::new(),
            category: CategoryChoice::All,
            sort: SortChoice::Default,
            offset: 0,
            limit: 25,
            page: None,
            selected: None,
        }
    }
}

struct InspectorState {
    listing: VerifiedListing,
    out_dir: String,
    quantity: u32,
    mode: FulfillmentMode,
    offer_sats: String,
    change_address: String,
}

struct ActiveSwapState {
    swap: HashwickSwapBackup,
    update: Option<SwapSyncUpdate>,
    auto_poll: bool,
    last_poll: Instant,
    syncing: bool,
    out_dir: String,
    outputs: Vec<DecryptedOutput>,
    refund_address: String,
    refund: Option<RefundExecutionResult>,
    export_path: String,
    listing_verified: Option<bool>,
    cancelled: bool,
}

struct QrCache {
    data: String,
    texture: egui::TextureHandle,
}

enum Action {
    SelectTab(Tab),
    DismissBanner,
    Connect(String),
    LoadListings {
        reset_offset: bool,
    },
    NextPage,
    PrevPage,
    Inspect(String),
    PinCreator {
        storefront: String,
        creator_id: String,
    },
    DownloadFree {
        storefront: String,
        listing_id: String,
        out_dir: PathBuf,
    },
    StartPurchase {
        storefront: String,
        listing_id: String,
        mode: FulfillmentMode,
        quantity: u32,
        offer_sats: Option<u64>,
        change_address: Option<String>,
    },
    SyncSwap,
    CancelSwap,
    DecryptSwap,
    Refund {
        address: String,
        dry_run: bool,
    },
    ExportSwap,
    ImportSwap,
    AddStorefront(String),
    RemoveStorefront(String),
    UnpinCreator(String),
    OpenSwap(String),
}

// ---------------------------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------------------------

pub struct HashwickDesktopApp {
    vault: VaultHandle,
    vault_path: PathBuf,
    snapshot: VaultSnapshot,
    snapshot_dirty: bool,
    tx: Sender<WorkerMessage>,
    rx: Receiver<WorkerMessage>,
    next_job_id: u64,
    jobs: BTreeMap<u64, String>,
    tab: Tab,
    url_input: String,
    connection: Option<Connection>,
    catalog: CatalogState,
    inspector: Option<InspectorState>,
    active: Option<ActiveSwapState>,
    banner: Option<Banner>,
    log: VecDeque<LogEntry>,
    qr: Option<QrCache>,
    new_storefront: String,
    import_path: String,
}

impl HashwickDesktopApp {
    pub fn new(
        cc: &eframe::CreationContext<'_>,
        vault: BuyerVault,
        initial_storefront: Option<String>,
    ) -> Self {
        theme::apply(&cc.egui_ctx);
        let snapshot = VaultSnapshot::from_vault(&vault);
        let vault_path = vault.path().to_path_buf();
        let (tx, rx) = channel();
        let initial_url = initial_storefront
            .map(|url| url.trim().to_string())
            .filter(|url| !url.is_empty())
            .or_else(|| snapshot.saved_storefronts.first().cloned())
            .unwrap_or_else(|| "https://hashwick.org".to_string());

        let mut app = Self {
            vault: Arc::new(Mutex::new(vault)),
            vault_path,
            snapshot,
            snapshot_dirty: false,
            tx,
            rx,
            next_job_id: 0,
            jobs: BTreeMap::new(),
            tab: Tab::Catalog,
            url_input: initial_url.clone(),
            connection: None,
            catalog: CatalogState::default(),
            inspector: None,
            active: None,
            banner: None,
            log: VecDeque::new(),
            qr: None,
            new_storefront: String::new(),
            import_path: String::new(),
        };
        app.log(format!(
            "Vault loaded from {}",
            app.vault_path.to_string_lossy()
        ));
        let ctx = cc.egui_ctx.clone();
        app.connect(&ctx, initial_url);
        app
    }

    // -----------------------------------------------------------------------------------------
    // Worker plumbing
    // -----------------------------------------------------------------------------------------

    fn dispatch<F>(&mut self, label: String, ctx: &egui::Context, task: F)
    where
        F: FnOnce(&worker::JobContext, &VaultHandle) + Send + 'static,
    {
        self.next_job_id += 1;
        let job_id = self.next_job_id;
        self.jobs.insert(job_id, label);
        worker::launch(
            job_id,
            ctx.clone(),
            self.tx.clone(),
            self.vault.clone(),
            task,
        );
    }

    fn job_in_flight(&self, prefix: &str) -> bool {
        self.jobs.values().any(|label| label.starts_with(prefix))
    }

    fn connect(&mut self, ctx: &egui::Context, raw_url: String) {
        let url = raw_url.trim().to_string();
        if url.is_empty() {
            self.error_banner("Storefront URL cannot be empty");
            return;
        }
        let query = self.list_query();
        self.catalog.page = None;
        self.catalog.selected = None;
        self.inspector = None;
        self.banner_info(format!("Connecting to {url}…"));
        self.dispatch(format!("Connect {url}"), ctx, move |job, _vault| {
            worker::connect(job, &url, query);
        });
    }

    fn list_query(&self) -> ListListingsQuery {
        ListListingsQuery {
            q: Some(self.catalog.query.trim().to_string()).filter(|q| !q.is_empty()),
            category: self.catalog.category.query().map(ToString::to_string),
            creator_id: None,
            mode: None,
            include_auto_hidden: false,
            limit: Some(self.catalog.limit),
            offset: Some(u32::try_from(self.catalog.offset).unwrap_or(u32::MAX)),
            sort: self.catalog.sort.to_sort(),
        }
    }

    fn dispatch_catalog(&mut self, ctx: &egui::Context) {
        let Some(connection) = &self.connection else {
            self.error_banner("Connect to a storefront before loading the catalog");
            return;
        };
        let url = connection.url.clone();
        let query = self.list_query();
        self.dispatch(format!("Catalog {url}"), ctx, move |job, _vault| {
            worker::load_listings(job, &url, query);
        });
    }

    fn request_sync(&mut self, ctx: &egui::Context) {
        let Some(active) = &mut self.active else {
            return;
        };
        if active.syncing {
            return;
        }
        active.syncing = true;
        active.last_poll = Instant::now();
        let request_id = active.swap.request_id.clone();
        let storefront = active.swap.storefront_url.clone();
        self.dispatch(format!("Sync {request_id}"), ctx, move |job, vault| {
            worker::sync_swap_job(job, vault, &storefront, &request_id);
        });
    }

    fn request_inspection(&mut self, ctx: &egui::Context, listing_id: String) {
        let Some(connection) = &self.connection else {
            return;
        };
        let url = connection.url.clone();
        let label = format!("Inspect {listing_id}");
        if self.job_in_flight(&label) {
            return;
        }
        self.dispatch(label, ctx, move |job, _vault| {
            worker::inspect_listing(job, &url, &listing_id);
        });
    }

    fn open_swap(&mut self, ctx: &egui::Context, swap: HashwickSwapBackup) {
        let storefront = swap.storefront_url.clone();
        let listing_id = swap.listing_id.clone();
        let same_storefront = self
            .connection
            .as_ref()
            .map(|connection| connection.url == storefront)
            .unwrap_or(false);
        self.active = Some(ActiveSwapState {
            out_dir: default_download_dir(&swap.listing_id)
                .to_string_lossy()
                .to_string(),
            export_path: default_export_path(&swap.listing_id)
                .to_string_lossy()
                .to_string(),
            swap,
            update: None,
            auto_poll: true,
            last_poll: Instant::now(),
            syncing: false,
            outputs: Vec::new(),
            refund_address: String::new(),
            refund: None,
            listing_verified: None,
            cancelled: false,
        });
        self.tab = Tab::Swap;
        self.log(format!("Opened swap {listing_id}"));
        if same_storefront {
            self.request_sync(ctx);
            self.request_inspection(ctx, listing_id);
        } else {
            self.connect(ctx, storefront);
        }
    }

    fn refresh_snapshot(&mut self) {
        match self.vault.try_lock() {
            Ok(guard) => {
                self.snapshot = VaultSnapshot::from_vault(&guard);
                self.snapshot_dirty = false;
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                self.snapshot_dirty = true;
            }
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                let guard = poisoned.into_inner();
                self.snapshot = VaultSnapshot::from_vault(&guard);
                self.snapshot_dirty = false;
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------------------------

    fn drain_events(&mut self, ctx: &egui::Context) {
        let mut finished = Vec::new();
        while let Ok(message) = self.rx.try_recv() {
            if matches!(message.event, WorkerEvent::Finished) {
                finished.push(message.job_id);
                continue;
            }
            self.handle_event(ctx, message.event);
        }
        for job_id in finished {
            self.jobs.remove(&job_id);
        }
    }

    fn handle_event(&mut self, ctx: &egui::Context, event: WorkerEvent) {
        match event {
            WorkerEvent::Connected {
                url,
                info,
                api_version,
                health,
                chain_helper_ready,
            } => {
                let name = info.name.clone();
                self.connection = Some(Connection {
                    url: url.clone(),
                    info,
                    api_version,
                    health,
                    chain_helper_ready,
                });
                self.url_input = url.clone();
                self.snapshot_dirty = true;
                self.log(format!("Connected to {name} ({url})"));
                self.success_banner(format!("Connected to {name}"));
                if let Some(active) = &self.active {
                    if active.swap.storefront_url == url {
                        let listing_id = active.swap.listing_id.clone();
                        self.request_sync(ctx);
                        self.request_inspection(ctx, listing_id);
                    }
                }
            }
            WorkerEvent::ListingsLoaded(page) => {
                let count = page.listings.len();
                self.log(format!(
                    "Catalog: {count} verified listing(s) of {} total",
                    page.total
                ));
                self.catalog.offset = page.offset;
                self.catalog.page = Some(page);
            }
            WorkerEvent::ListingInspected(verified) => {
                let listing_id = verified.listing.listing_id.clone();
                let ok = verified.signature_verified;
                self.log(format!(
                    "Verified listing {listing_id}: ML-DSA-65 {}",
                    if ok { "OK" } else { "FAILED" }
                ));
                if let Some(active) = &mut self.active {
                    if active.swap.listing_id == listing_id {
                        active.listing_verified = Some(ok);
                    }
                }
                self.catalog.selected = Some(listing_id.clone());
                let previous = self.inspector.take();
                let (out_dir, quantity, mode, offer_sats, change_address) = match previous {
                    Some(inspector) if inspector.listing.listing.listing_id == listing_id => (
                        inspector.out_dir,
                        inspector.quantity,
                        inspector.mode,
                        inspector.offer_sats,
                        inspector.change_address,
                    ),
                    _ => (
                        default_download_dir(&listing_id)
                            .to_string_lossy()
                            .to_string(),
                        1,
                        if verified.listing.seller_online {
                            FulfillmentMode::Instant
                        } else {
                            FulfillmentMode::Manual
                        },
                        String::new(),
                        String::new(),
                    ),
                };
                self.inspector = Some(InspectorState {
                    listing: verified,
                    out_dir,
                    quantity,
                    mode,
                    offer_sats,
                    change_address,
                });
            }
            WorkerEvent::PurchaseStarted(swap) => {
                let request_id = swap.request_id.clone();
                let listing_id = swap.listing_id.clone();
                self.log(format!("Purchase request created: {request_id}"));
                self.success_banner(format!("Purchase request {request_id} created"));
                self.snapshot_dirty = true;
                self.open_swap(ctx, swap);
                self.request_inspection(ctx, listing_id);
            }
            WorkerEvent::SwapSynced {
                request_id,
                update,
                updated_swap,
            } => {
                for note in &update.notes {
                    self.log(format!("Swap {request_id}: {note}"));
                }
                self.log(format!(
                    "Swap {request_id} synced: {:?} (offer={} escrow={} funded={} claimed={})",
                    update.request.status,
                    update.offer_verified,
                    update.escrow_derived,
                    update.funding_submitted,
                    update.claim_processed
                ));
                if update.unlocked() {
                    self.success_banner(format!("Swap {request_id} unlocked — K_master verified"));
                }
                if let Some(active) = &mut self.active {
                    if active.swap.request_id == request_id {
                        active.syncing = false;
                        active.last_poll = Instant::now();
                        active.update = Some(update);
                        active.swap = updated_swap;
                    }
                }
                self.snapshot_dirty = true;
            }
            WorkerEvent::SwapCancelled { request_id, record } => {
                self.log(format!(
                    "Swap {request_id} cancelled by storefront (status {:?})",
                    record.status
                ));
                self.banner_info(format!("Request {request_id} cancelled"));
                if let Some(active) = &mut self.active {
                    if active.swap.request_id == request_id {
                        active.cancelled = true;
                        active.syncing = false;
                    }
                }
            }
            WorkerEvent::FilesDecrypted {
                request_id,
                listing_id,
                outputs,
            } => {
                let count = outputs.len();
                let where_to = outputs
                    .first()
                    .and_then(|output| output.path.parent())
                    .map(|parent| parent.to_string_lossy().to_string())
                    .unwrap_or_default();
                if let Some(request_id) = &request_id {
                    if let Some(active) = &mut self.active {
                        if &active.swap.request_id == request_id {
                            active.outputs = outputs;
                        }
                    }
                }
                self.log(format!(
                    "Decrypted {count} file(s) for {listing_id} into {where_to}"
                ));
                self.success_banner(format!("Wrote {count} verified file(s)"));
            }
            WorkerEvent::RefundCompleted {
                result,
                updated_swap,
            } => {
                let mode = if result.dry_run {
                    "Dry-run refund signed locally"
                } else {
                    "Refund broadcast"
                };
                self.log(format!(
                    "{mode}: {} ({} {})",
                    result.request_id, result.refund_amount, result.escrow_address
                ));
                self.success_banner(format!("{mode} for {}", result.request_id));
                if let Some(active) = &mut self.active {
                    if active.swap.request_id == result.request_id {
                        active.refund = Some(result);
                        active.swap = updated_swap;
                    }
                }
                self.snapshot_dirty = true;
            }
            WorkerEvent::CreatorPinned(pinned) => {
                self.log(format!(
                    "Pinned creator {} ({}) key {}",
                    pinned.creator_name, pinned.creator_id, pinned.public_key_sha256
                ));
                self.success_banner(format!("Pinned creator {}", pinned.creator_name));
                self.snapshot_dirty = true;
            }
            WorkerEvent::CreatorUnpinned(creator_id) => {
                self.log(format!("Unpinned creator {creator_id}"));
                self.banner_info(format!("Unpinned creator {creator_id}"));
                self.snapshot_dirty = true;
            }
            WorkerEvent::StorefrontAdded(url) => {
                self.log(format!("Saved storefront {url}"));
                self.success_banner(format!("Saved storefront {url}"));
                self.new_storefront.clear();
                self.snapshot_dirty = true;
            }
            WorkerEvent::StorefrontsUpdated(storefronts) => {
                self.snapshot.saved_storefronts = storefronts;
                self.snapshot_dirty = true;
            }
            WorkerEvent::SwapImported(swap) => {
                self.log(format!(
                    "Imported swap {} ({})",
                    swap.request_id, swap.listing_title
                ));
                self.success_banner(format!("Imported swap {}", swap.request_id));
                self.snapshot_dirty = true;
                self.import_path.clear();
                self.open_swap(ctx, swap);
            }
            WorkerEvent::SwapExported { request_id, path } => {
                self.log(format!("Exported swap {request_id} to {}", path.display()));
                self.success_banner(format!("Exported backup to {}", path.display()));
            }
            WorkerEvent::Error { context, message } => {
                self.log(format!("{context}: {message}"));
                if matches!(context.as_str(), "Sync swap" | "background task") {
                    if let Some(active) = &mut self.active {
                        active.syncing = false;
                    }
                }
                self.error_banner(format!("{context}: {message}"));
            }
            WorkerEvent::Finished => {}
        }
    }

    // -----------------------------------------------------------------------------------------
    // Timers
    // -----------------------------------------------------------------------------------------

    fn tick_auto_poll(&mut self, ctx: &egui::Context) {
        let Some(active) = &self.active else {
            return;
        };
        if active.auto_poll
            && !active.syncing
            && !Self::is_terminal(active)
            && active.last_poll.elapsed() >= Duration::from_secs(5)
        {
            self.request_sync(ctx);
        }
    }

    fn is_terminal(active: &ActiveSwapState) -> bool {
        if active.cancelled || active.swap.k_master_hex.is_some() {
            return true;
        }
        active
            .update
            .as_ref()
            .map(|update| {
                matches!(
                    update.request.status,
                    PurchaseRequestStatus::Refunded | PurchaseRequestStatus::Cancelled
                )
            })
            .unwrap_or(false)
    }

    // -----------------------------------------------------------------------------------------
    // Banners + activity log
    // -----------------------------------------------------------------------------------------

    fn log(&mut self, message: impl Into<String>) {
        self.log.push_back(LogEntry {
            timestamp: chrono::Local::now().format("%H:%M:%S").to_string(),
            message: message.into(),
        });
        while self.log.len() > 200 {
            self.log.pop_front();
        }
    }

    fn banner_info(&mut self, text: impl Into<String>) {
        self.banner = Some(Banner {
            kind: BannerKind::Info,
            text: text.into(),
        });
    }

    fn success_banner(&mut self, text: impl Into<String>) {
        self.banner = Some(Banner {
            kind: BannerKind::Success,
            text: text.into(),
        });
    }

    fn error_banner(&mut self, text: impl Into<String>) {
        self.banner = Some(Banner {
            kind: BannerKind::Error,
            text: text.into(),
        });
    }

    // -----------------------------------------------------------------------------------------
    // Actions -> worker jobs
    // -----------------------------------------------------------------------------------------

    fn process_actions(&mut self, ctx: &egui::Context, actions: Vec<Action>) {
        for action in actions {
            match action {
                Action::SelectTab(tab) => self.tab = tab,
                Action::DismissBanner => self.banner = None,
                Action::Connect(url) => self.connect(ctx, url),
                Action::LoadListings { reset_offset } => {
                    if reset_offset {
                        self.catalog.offset = 0;
                    }
                    self.dispatch_catalog(ctx);
                }
                Action::NextPage => {
                    if let Some(page) = &self.catalog.page {
                        if page.has_more {
                            self.catalog.offset = page.offset + page.limit.max(1);
                            self.dispatch_catalog(ctx);
                        }
                    }
                }
                Action::PrevPage => {
                    if let Some(page) = &self.catalog.page {
                        self.catalog.offset = page.offset.saturating_sub(page.limit.max(1));
                        self.dispatch_catalog(ctx);
                    }
                }
                Action::Inspect(listing_id) => {
                    self.catalog.selected = Some(listing_id.clone());
                    self.request_inspection(ctx, listing_id);
                }
                Action::PinCreator {
                    storefront,
                    creator_id,
                } => {
                    self.dispatch(format!("Pin {creator_id}"), ctx, move |job, vault| {
                        worker::pin_creator(job, vault, &storefront, &creator_id);
                    });
                }
                Action::DownloadFree {
                    storefront,
                    listing_id,
                    out_dir,
                } => {
                    self.log(format!(
                        "Downloading free release {listing_id} into {}",
                        out_dir.display()
                    ));
                    self.dispatch(format!("Download {listing_id}"), ctx, move |job, _vault| {
                        worker::download_free(job, &storefront, &listing_id, out_dir);
                    });
                }
                Action::StartPurchase {
                    storefront,
                    listing_id,
                    mode,
                    quantity,
                    offer_sats,
                    change_address,
                } => {
                    let options =
                        worker::purchase_options(mode, quantity, offer_sats, change_address);
                    self.log(format!(
                        "Starting {} escrow purchase for {listing_id}",
                        mode_label(mode)
                    ));
                    self.banner_info("Creating purchase request…");
                    self.dispatch(format!("Buy {listing_id}"), ctx, move |job, vault| {
                        worker::start_purchase_job(job, vault, &storefront, &listing_id, options);
                    });
                }
                Action::SyncSwap => self.request_sync(ctx),
                Action::CancelSwap => {
                    let Some(active) = &self.active else {
                        continue;
                    };
                    let request_id = active.swap.request_id.clone();
                    let storefront = active.swap.storefront_url.clone();
                    self.dispatch(format!("Cancel {request_id}"), ctx, move |job, vault| {
                        worker::cancel_request_job(job, vault, &storefront, &request_id);
                    });
                }
                Action::DecryptSwap => {
                    let Some(active) = &self.active else {
                        continue;
                    };
                    let request_id = active.swap.request_id.clone();
                    let storefront = active.swap.storefront_url.clone();
                    let out_dir = PathBuf::from(active.out_dir.trim());
                    self.dispatch(format!("Decrypt {request_id}"), ctx, move |job, vault| {
                        worker::decrypt_job(job, vault, &storefront, &request_id, out_dir);
                    });
                }
                Action::Refund { address, dry_run } => {
                    let Some(active) = &self.active else {
                        continue;
                    };
                    let request_id = active.swap.request_id.clone();
                    let storefront = active.swap.storefront_url.clone();
                    self.log(format!(
                        "{} refund for {request_id}",
                        if dry_run { "Dry-run" } else { "Broadcasting" }
                    ));
                    self.dispatch(format!("Refund {request_id}"), ctx, move |job, vault| {
                        worker::refund_job(job, vault, &storefront, &request_id, &address, dry_run);
                    });
                }
                Action::ExportSwap => {
                    let Some(active) = &self.active else {
                        continue;
                    };
                    let request_id = active.swap.request_id.clone();
                    let path = PathBuf::from(active.export_path.trim());
                    self.dispatch(format!("Export {request_id}"), ctx, move |job, vault| {
                        worker::export_swap_job(job, vault, &request_id, path);
                    });
                }
                Action::ImportSwap => {
                    let path = PathBuf::from(self.import_path.trim());
                    if self.import_path.trim().is_empty() {
                        self.error_banner("Choose a .hashwick-swap.json file to import");
                        continue;
                    }
                    self.dispatch("Import swap".to_string(), ctx, move |job, vault| {
                        worker::import_swap_job(job, vault, path);
                    });
                }
                Action::AddStorefront(raw) => {
                    self.dispatch("Add storefront".to_string(), ctx, move |job, vault| {
                        worker::add_storefront_job(job, vault, &raw);
                    });
                }
                Action::RemoveStorefront(url) => {
                    self.dispatch("Remove storefront".to_string(), ctx, move |job, vault| {
                        worker::remove_storefront_job(job, vault, &url);
                    });
                }
                Action::UnpinCreator(creator_id) => {
                    self.dispatch(format!("Unpin {creator_id}"), ctx, move |job, vault| {
                        worker::unpin_creator(job, vault, &creator_id);
                    });
                }
                Action::OpenSwap(request_id) => {
                    let swap = self
                        .snapshot
                        .swaps
                        .iter()
                        .find(|swap| swap.request_id == request_id)
                        .cloned();
                    match swap {
                        Some(swap) => self.open_swap(ctx, swap),
                        None => self.error_banner(format!("Swap {request_id} is not in the vault")),
                    }
                }
            }
        }
    }

    fn qr_texture(&mut self, ctx: &egui::Context, data: &str) -> Option<egui::TextureHandle> {
        if let Some(cache) = &self.qr {
            if cache.data == data {
                return Some(cache.texture.clone());
            }
        }
        match render_qr_color_image(data, 4) {
            Ok(image) => {
                let texture =
                    ctx.load_texture("hashwick_escrow_qr", image, egui::TextureOptions::NEAREST);
                self.qr = Some(QrCache {
                    data: data.to_string(),
                    texture: texture.clone(),
                });
                Some(texture)
            }
            Err(_) => None,
        }
    }

    // -----------------------------------------------------------------------------------------
    // Top bar + banner
    // -----------------------------------------------------------------------------------------

    fn top_bar_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        egui::Panel::top("hashwick_top_bar")
            .show_separator_line(false)
            .frame(
                egui::Frame::NONE
                    .fill(theme::PANEL)
                    .stroke(Stroke::new(1.0, theme::BORDER))
                    .inner_margin(Margin::symmetric(12, 8)),
            )
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(
                        RichText::new("HASHWICK")
                            .color(theme::AMBER)
                            .strong()
                            .size(17.0),
                    );
                    ui.label(RichText::new("BUYER").color(theme::MUTED).size(11.0));
                    ui.separator();

                    let saved = self.snapshot.saved_storefronts.clone();
                    egui::ComboBox::from_id_salt("saved_storefronts")
                        .width(170.0)
                        .selected_text("Saved storefronts…")
                        .show_ui(ui, |ui| {
                            if saved.is_empty() {
                                ui.label(RichText::new("none saved").color(theme::MUTED));
                            }
                            for url in &saved {
                                if ui.selectable_label(false, url.as_str()).clicked() {
                                    actions.push(Action::Connect(url.clone()));
                                }
                            }
                        });

                    let response = ui.add(
                        TextEdit::singleline(&mut self.url_input)
                            .desired_width(320.0)
                            .hint_text("https://hashwick.org"),
                    );
                    let enter = response.lost_focus()
                        && ui.input(|input| input.key_pressed(egui::Key::Enter));
                    if ui.button("Connect").clicked() || enter {
                        actions.push(Action::Connect(self.url_input.clone()));
                    }

                    if !self.jobs.is_empty() {
                        ui.spinner();
                        let running = self.jobs.len();
                        ui.label(
                            RichText::new(format!(
                                "{running} task{}",
                                if running == 1 { "" } else { "s" }
                            ))
                            .color(theme::MUTED)
                            .size(11.0),
                        );
                    }

                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if let Some(connection) = &self.connection {
                            let chain = connection.info.chain;
                            let network = connection.info.network;
                            let ready = connection.chain_helper_ready();
                            theme::status_pill(
                                ui,
                                if ready {
                                    "Chain Helper: Ready"
                                } else {
                                    "Chain Helper: Unavailable"
                                },
                                if ready { theme::EMERALD } else { theme::RED },
                            );
                            theme::status_pill(
                                ui,
                                &connection.api_version_label(),
                                theme::MUTED,
                            );
                            theme::status_pill(
                                ui,
                                &theme::chain_network_label(chain, network),
                                theme::AMBER,
                            );
                            ui.label(
                                RichText::new(connection.info.name.as_str())
                                    .color(theme::TEXT)
                                    .strong(),
                            );
                        } else {
                            ui.label(RichText::new("Not connected").color(theme::MUTED));
                        }
                    });
                });

                ui.add_space(4.0);
                ui.horizontal(|ui| {
                    if let Some(connection) = &self.connection {
                        let chain = connection.info.chain;
                        let network = connection.info.network;
                        theme::status_pill(
                            ui,
                            &format!(
                                "{} · {} · {}",
                                connection.info.name,
                                theme::chain_label(chain),
                                theme::network_label(network)
                            ),
                            theme::AMBER,
                        );
                        if let Some(health) = &connection.health {
                            theme::status_pill(
                                ui,
                                if health.ok {
                                    "Storefront healthy"
                                } else {
                                    "Storefront degraded"
                                },
                                if health.ok {
                                    theme::EMERALD
                                } else {
                                    theme::AMBER
                                },
                            );
                        }
                    }
                    ui.separator();
                    let swaps = self.snapshot.swaps.len();
                    for tab in [Tab::Catalog, Tab::Swap, Tab::Swaps, Tab::Vault] {
                        let label = match tab {
                            Tab::Catalog => "Catalog".to_string(),
                            Tab::Swap => "Active Swap".to_string(),
                            Tab::Swaps => format!("My Swaps ({swaps})"),
                            Tab::Vault => "Vault & Settings".to_string(),
                        };
                        if ui.selectable_label(self.tab == tab, label).clicked() {
                            self.tab = tab;
                        }
                    }
                });
            });
    }

    fn banner_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        let Some(banner) = self.banner.clone() else {
            return;
        };
        let color = match banner.kind {
            BannerKind::Info => theme::AMBER,
            BannerKind::Success => theme::EMERALD,
            BannerKind::Error => theme::RED,
        };
        egui::Frame::NONE
            .fill(color.gamma_multiply(0.12))
            .stroke(Stroke::new(1.0, color.gamma_multiply(0.55)))
            .corner_radius(CornerRadius::same(6))
            .inner_margin(Margin::symmetric(10, 6))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(
                        RichText::new(banner.text.as_str())
                            .color(color)
                            .size(12.0)
                            .strong(),
                    );
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.small_button("✕").clicked() {
                            actions.push(Action::DismissBanner);
                        }
                    });
                });
            });
        ui.add_space(6.0);
    }

    // -----------------------------------------------------------------------------------------
    // Catalog tab
    // -----------------------------------------------------------------------------------------

    fn catalog_tab_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        egui::Panel::right("catalog_listing_inspector")
            .resizable(true)
            .default_size(440.0)
            .min_size(340.0)
            .frame(
                egui::Frame::NONE
                    .fill(theme::PANEL)
                    .stroke(Stroke::new(1.0, theme::BORDER))
                    .inner_margin(Margin::same(10)),
            )
            .show(ui, |ui| self.inspector_ui(ui, actions));
        self.catalog_table_ui(ui, actions);
    }

    fn catalog_table_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        ui.horizontal(|ui| {
            ui.label(RichText::new("Search").color(theme::MUTED).size(11.5));
            let response = ui.add(
                TextEdit::singleline(&mut self.catalog.query)
                    .desired_width(220.0)
                    .hint_text("title, creator, format…"),
            );
            if response.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter)) {
                actions.push(Action::LoadListings { reset_offset: true });
            }

            ui.separator();
            ui.label(RichText::new("Sort").color(theme::MUTED).size(11.5));
            egui::ComboBox::from_id_salt("catalog_sort")
                .width(110.0)
                .selected_text(self.catalog.sort.label())
                .show_ui(ui, |ui| {
                    for option in SortChoice::ALL {
                        if ui
                            .selectable_value(&mut self.catalog.sort, option, option.label())
                            .clicked()
                        {
                            actions.push(Action::LoadListings { reset_offset: true });
                        }
                    }
                });

            ui.label(RichText::new("Category").color(theme::MUTED).size(11.5));
            egui::ComboBox::from_id_salt("catalog_category")
                .width(140.0)
                .selected_text(self.catalog.category.label())
                .show_ui(ui, |ui| {
                    for option in CategoryChoice::ALL {
                        if ui
                            .selectable_value(&mut self.catalog.category, option, option.label())
                            .clicked()
                        {
                            actions.push(Action::LoadListings { reset_offset: true });
                        }
                    }
                });

            if ui.button("Refresh").clicked() {
                actions.push(Action::LoadListings {
                    reset_offset: false,
                });
            }
        });
        ui.add_space(6.0);

        let per_coin = self
            .connection
            .as_ref()
            .map(Connection::per_coin)
            .unwrap_or(theme::SATS_PER_BCH);
        let chain = self
            .connection
            .as_ref()
            .and_then(|connection| connection.info.chain)
            .unwrap_or(HashwickChain::Bch);
        let pinned: Vec<String> = self.snapshot.pinned.keys().cloned().collect();
        let selected = self.catalog.selected.clone();
        let page = self.catalog.page.clone();

        match page {
            None => {
                ui.vertical_centered(|ui| {
                    ui.add_space(48.0);
                    ui.label(
                        RichText::new(if self.connection.is_some() {
                            "Loading catalog…"
                        } else {
                            "Connect to a storefront to browse verified listings."
                        })
                        .color(theme::MUTED),
                    );
                });
            }
            Some(page) => {
                egui::ScrollArea::vertical()
                    .id_salt("catalog_scroll")
                    .auto_shrink([false, false])
                    .max_height(ui.available_height() - 34.0)
                    .show(ui, |ui| {
                        egui::Grid::new("catalog_grid")
                            .num_columns(5)
                            .spacing([14.0, 4.0])
                            .striped(true)
                            .min_col_width(8.0)
                            .show(ui, |ui| {
                                ui.label(RichText::new("Sig").color(theme::MUTED).size(11.0));
                                ui.label(RichText::new("Title").color(theme::MUTED).size(11.0));
                                ui.label(RichText::new("Creator").color(theme::MUTED).size(11.0));
                                ui.label(RichText::new("Price").color(theme::MUTED).size(11.0));
                                ui.label(
                                    RichText::new("Fulfillment").color(theme::MUTED).size(11.0),
                                );
                                ui.end_row();

                                for verified in &page.listings {
                                    let listing = &verified.listing;
                                    let body = &listing.signed_listing.body;
                                    let is_selected =
                                        selected.as_deref() == Some(listing.listing_id.as_str());
                                    if verified.signature_verified {
                                        ui.label(RichText::new("✓").color(theme::EMERALD));
                                    } else {
                                        ui.label(RichText::new("✗").color(theme::RED));
                                    }
                                    if ui
                                        .selectable_label(is_selected, body.title.as_str())
                                        .clicked()
                                    {
                                        actions.push(Action::Inspect(listing.listing_id.clone()));
                                    }
                                    let is_pinned = pinned.iter().any(|id| id == &body.creator_id);
                                    if is_pinned {
                                        ui.label(format!("{} ✓", body.creator_name));
                                    } else {
                                        ui.label(body.creator_name.as_str());
                                    }
                                    if body.is_free_release == Some(true) || body.price_sats == 0 {
                                        ui.label(RichText::new("FREE").color(theme::EMERALD));
                                    } else {
                                        ui.label(
                                            RichText::new(theme::format_coins_with(
                                                chain,
                                                body.price_sats,
                                                per_coin,
                                            ))
                                            .monospace()
                                            .size(11.5),
                                        );
                                    }
                                    if listing.auto_hidden {
                                        ui.label(RichText::new("Paused").color(theme::AMBER));
                                    } else {
                                        ui.label(mode_label(listing.live_fulfillment_mode));
                                    }
                                    ui.end_row();
                                }
                            });
                    });

                ui.add_space(4.0);
                ui.horizontal(|ui| {
                    if ui
                        .add_enabled(page.offset > 0, egui::Button::new("Prev"))
                        .clicked()
                    {
                        actions.push(Action::PrevPage);
                    }
                    let start = if page.listings.is_empty() {
                        0
                    } else {
                        page.offset + 1
                    };
                    let end = page.offset + page.listings.len() as u64;
                    ui.label(
                        RichText::new(format!("Showing {start}–{end} of {}", page.total))
                            .color(theme::MUTED)
                            .size(11.5),
                    );
                    if ui
                        .add_enabled(page.has_more, egui::Button::new("Next"))
                        .clicked()
                    {
                        actions.push(Action::NextPage);
                    }
                });
            }
        }
    }

    fn inspector_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        if self.inspector.is_none() {
            ui.vertical_centered(|ui| {
                ui.add_space(60.0);
                ui.label(
                    RichText::new("Select a listing to inspect it locally.").color(theme::MUTED),
                );
            });
            return;
        }

        let pins = self.snapshot.pinned.clone();
        let (storefront, chain, per_coin) = match &self.connection {
            Some(connection) => (
                connection.url.clone(),
                connection.info.chain.unwrap_or(HashwickChain::Bch),
                connection.per_coin(),
            ),
            None => (String::new(), HashwickChain::Bch, theme::SATS_PER_BCH),
        };

        let inspector = self.inspector.as_mut().expect("checked above");
        let listing = inspector.listing.clone();
        let body = &listing.listing.signed_listing.body;
        let free = is_free_listing(&listing);
        let pin_state = pin_state_for(
            &pins,
            &body.creator_id,
            &listing.listing.signed_listing.creator_public_key_hex,
        );

        egui::ScrollArea::vertical()
            .id_salt("inspector_scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.heading(body.title.as_str());
                    theme::verified_badge(ui, listing.signature_verified);
                });
                ui.label(RichText::new(body.subtitle.as_str()).color(theme::MUTED));
                ui.add_space(4.0);

                ui.horizontal_wrapped(|ui| {
                    ui.label(
                        RichText::new(format!("by {}", body.creator_name))
                            .color(theme::TEXT)
                            .strong(),
                    );
                    ui.label(
                        RichText::new(body.creator_id.as_str())
                            .monospace()
                            .color(theme::MUTED)
                            .size(11.0),
                    );
                    if ui.small_button("Copy").clicked() {
                        ui.ctx().copy_text(body.creator_id.clone());
                    }
                    if let Some(domain) = &body.verified_domain {
                        theme::status_pill(ui, domain, theme::EMERALD);
                    }
                });
                ui.add_space(2.0);
                ui.label(RichText::new(body.description.as_str()).color(theme::TEXT));

                ui.add_space(4.0);
                ui.horizontal_wrapped(|ui| match pin_state {
                    PinCheckResult::NotPinned => {
                        if ui.button("Pin Creator Key (TOFU)").clicked() {
                            actions.push(Action::PinCreator {
                                storefront: storefront.clone(),
                                creator_id: body.creator_id.clone(),
                            });
                        }
                    }
                    PinCheckResult::Matches => {
                        theme::status_pill(ui, "Pinned ✓", theme::EMERALD);
                    }
                    PinCheckResult::Mismatch {
                        pinned_sha256,
                        actual_sha256,
                    } => {
                        theme::status_pill(ui, "⚠ Creator key changed!", theme::RED);
                        ui.label(
                            RichText::new(format!(
                                "pinned {pinned_sha256} · current {actual_sha256}"
                            ))
                            .monospace()
                            .color(theme::RED)
                            .size(10.5),
                        );
                        if ui.button("Overwrite Pin").clicked() {
                            actions.push(Action::PinCreator {
                                storefront: storefront.clone(),
                                creator_id: body.creator_id.clone(),
                            });
                        }
                    }
                });

                ui.add_space(8.0);
                section(ui, "Local verification (ML-DSA-65)", |ui| {
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Listing signature").color(theme::MUTED));
                        if listing.signature_verified {
                            theme::status_pill(ui, "verified", theme::EMERALD);
                        } else {
                            theme::status_pill(ui, "FAILED", theme::RED);
                        }
                    });
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Creator profile").color(theme::MUTED));
                        match listing.profile_verified {
                            Some(true) => {
                                theme::status_pill(ui, "verified", theme::EMERALD);
                            }
                            Some(false) => {
                                theme::status_pill(ui, "TAMPERED", theme::RED);
                            }
                            None => {
                                ui.label(RichText::new("not provided").color(theme::MUTED));
                            }
                        }
                    });
                    copyable_mono(ui, "h_master", &body.master_key_commitment);
                    if let Some(error) = &listing.verification_error {
                        ui.label(RichText::new(error).color(theme::RED).size(11.0));
                    }

                    ui.add_space(4.0);
                    if body.artifacts.is_empty() {
                        ui.label(
                            RichText::new(format!(
                                "Single archive · {} · {}",
                                format_bytes(body.archive.size_bytes),
                                short_hex(&body.archive.sha256, 12, 8)
                            ))
                            .color(theme::MUTED)
                            .size(11.0),
                        );
                    } else {
                        egui::Grid::new("artifacts_grid")
                            .num_columns(3)
                            .spacing([10.0, 3.0])
                            .show(ui, |ui| {
                                ui.label(RichText::new("Artifact").color(theme::MUTED).size(10.5));
                                ui.label(RichText::new("Filename").color(theme::MUTED).size(10.5));
                                ui.label(RichText::new("Plaintext").color(theme::MUTED).size(10.5));
                                ui.end_row();
                                for artifact in &body.artifacts {
                                    ui.label(RichText::new(artifact.label.as_str()).size(11.0));
                                    ui.label(
                                        RichText::new(artifact.filename.as_str())
                                            .monospace()
                                            .size(10.5),
                                    );
                                    ui.label(
                                        RichText::new(format_bytes(artifact.plaintext_size_bytes))
                                            .size(11.0),
                                    );
                                    ui.end_row();
                                }
                            });
                    }
                });

                ui.add_space(8.0);
                section(ui, "Action", |ui| {
                    if listing.listing.status == hashwick_protocol::ListingStatus::Delisted {
                        ui.label(
                            RichText::new("This listing has been delisted.").color(theme::RED),
                        );
                        return;
                    }
                    if !listing.signature_verified {
                        ui.label(
                            RichText::new(
                                "Signature verification failed — buying is disabled for safety.",
                            )
                            .color(theme::RED),
                        );
                        return;
                    }
                    if listing.listing.auto_hidden {
                        ui.label(
                            RichText::new(
                                "This listing is paused while the seller is away. Check back soon.",
                            )
                            .color(theme::AMBER),
                        );
                        return;
                    }

                    if free {
                        ui.label(
                            RichText::new(
                                "Free release — verify the SHA-256 and write files locally.",
                            )
                            .color(theme::EMERALD)
                            .size(11.5),
                        );
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Output directory").color(theme::MUTED));
                            ui.add(
                                TextEdit::singleline(&mut inspector.out_dir)
                                    .desired_width(ui.available_width() - 90.0)
                                    .font(egui::TextStyle::Monospace),
                            );
                        });
                        if ui.button("Download & Verify Free Release").clicked() {
                            actions.push(Action::DownloadFree {
                                storefront: storefront.clone(),
                                listing_id: body.listing_id.clone(),
                                out_dir: PathBuf::from(inspector.out_dir.trim()),
                            });
                        }
                        return;
                    }

                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Mode").color(theme::MUTED));
                        egui::ComboBox::from_id_salt("buy_mode")
                            .width(120.0)
                            .selected_text(mode_label(inspector.mode))
                            .show_ui(ui, |ui| {
                                if listing.listing.seller_online {
                                    ui.selectable_value(
                                        &mut inspector.mode,
                                        FulfillmentMode::Instant,
                                        "Instant",
                                    );
                                }
                                ui.selectable_value(
                                    &mut inspector.mode,
                                    FulfillmentMode::Manual,
                                    "Manual",
                                );
                            });
                        if !listing.listing.seller_online {
                            ui.label(
                                RichText::new("seller offline · manual claims")
                                    .color(theme::MUTED)
                                    .size(10.5),
                            );
                        }

                        ui.add_space(10.0);
                        ui.label(RichText::new("Quantity").color(theme::MUTED));
                        ui.add(
                            egui::DragValue::new(&mut inspector.quantity)
                                .range(1..=100)
                                .speed(0.2),
                        );

                        ui.add_space(10.0);
                        ui.label(
                            RichText::new(theme::format_coins_with(
                                chain,
                                body.price_sats
                                    .saturating_mul(u64::from(inspector.quantity)),
                                per_coin,
                            ))
                            .monospace()
                            .strong(),
                        );
                    });

                    let mut offer_invalid = false;
                    if body.allow_pay_what_you_want == Some(true) {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("PWYW amount (atomic)").color(theme::MUTED));
                            let response = ui.add(
                                TextEdit::singleline(&mut inspector.offer_sats)
                                    .desired_width(140.0)
                                    .hint_text("optional"),
                            );
                            offer_invalid = !inspector.offer_sats.trim().is_empty()
                                && inspector.offer_sats.trim().parse::<u64>().is_err();
                            if response.changed() && offer_invalid {
                                ui.label(
                                    RichText::new("not a number").color(theme::RED).size(10.5),
                                );
                            }
                        });
                    }

                    if chain == HashwickChain::Bch {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Surplus change CashAddr").color(theme::MUTED));
                            ui.add(
                                TextEdit::singleline(&mut inspector.change_address)
                                    .desired_width(ui.available_width())
                                    .font(egui::TextStyle::Monospace)
                                    .hint_text("optional · bitcoincash:… / bchtest:…"),
                            );
                        });
                    }

                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Output directory").color(theme::MUTED));
                        ui.add(
                            TextEdit::singleline(&mut inspector.out_dir)
                                .desired_width(ui.available_width())
                                .font(egui::TextStyle::Monospace),
                        );
                    });

                    ui.add_space(4.0);
                    let offer_sats = if body.allow_pay_what_you_want == Some(true) {
                        inspector.offer_sats.trim().parse::<u64>().ok()
                    } else {
                        None
                    };
                    let change = Some(inspector.change_address.trim().to_string())
                        .filter(|address| !address.is_empty());
                    let can_buy = !storefront.is_empty() && !offer_invalid;
                    if ui
                        .add_enabled(
                            can_buy,
                            egui::Button::new(
                                RichText::new("Buy (Start Atomic Escrow)")
                                    .color(theme::BG)
                                    .strong(),
                            )
                            .fill(theme::AMBER),
                        )
                        .clicked()
                    {
                        actions.push(Action::StartPurchase {
                            storefront: storefront.clone(),
                            listing_id: body.listing_id.clone(),
                            mode: inspector.mode,
                            quantity: inspector.quantity.clamp(1, 100),
                            offer_sats,
                            change_address: change,
                        });
                    }
                });
            });
    }

    // -----------------------------------------------------------------------------------------
    // Active swap tab
    // -----------------------------------------------------------------------------------------

    fn active_swap_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        if self.active.is_none() {
            ui.vertical_centered(|ui| {
                ui.add_space(80.0);
                ui.label(
                    RichText::new("No active swap")
                        .size(18.0)
                        .color(theme::TEXT),
                );
                ui.label(
                    RichText::new("Pick a listing in Catalog, or open a saved swap from My Swaps.")
                        .color(theme::MUTED),
                );
                ui.add_space(8.0);
                if ui.button("Browse Catalog").clicked() {
                    actions.push(Action::SelectTab(Tab::Catalog));
                }
            });
            return;
        }

        let (swap, update, listing_verified, cancelled, refund, outputs) = {
            let active = self.active.as_ref().expect("checked above");
            (
                active.swap.clone(),
                active.update.clone(),
                active.listing_verified,
                active.cancelled,
                active.refund.clone(),
                active.outputs.clone(),
            )
        };
        let qr_address = swap
            .escrow_address
            .as_deref()
            .filter(|address| !address.is_empty())
            .map(ToString::to_string);
        let qr = qr_address
            .as_deref()
            .and_then(|address| self.qr_texture(ui.ctx(), address));
        let checklist = checklist_for(&swap, update.as_ref(), listing_verified);
        let stage = if cancelled {
            "Cancelled"
        } else {
            swap_stage(&swap).label()
        };
        let status = update.as_ref().map(|update| update.request.status);
        let escrow_status = update
            .as_ref()
            .and_then(|update| update.escrow_status.clone());
        let price = swap
            .signed_offer
            .as_ref()
            .map(|offer| offer.body.price_sats)
            .or(swap.amount_sats);
        let timeout = swap.refund_timeout_blocks.or_else(|| {
            swap.signed_offer
                .as_ref()
                .map(|offer| offer.body.refund_timeout_blocks)
        });
        let timeout_unit = theme::timeout_unit_label(swap.chain);

        let active = self.active.as_mut().expect("checked above");
        egui::ScrollArea::vertical()
            .id_salt("active_swap_scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.heading(swap.listing_title.as_str());
                    theme::status_pill(
                        ui,
                        &theme::chain_network_label(Some(swap.chain), swap.network),
                        theme::AMBER,
                    );
                    theme::status_pill(ui, stage, theme::EMERALD);
                    if let Some(status) = status {
                        theme::status_pill(ui, &format!("{status:?}"), theme::MUTED);
                    }
                });

                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new("Storefront").color(theme::MUTED).size(11.0));
                    ui.label(
                        RichText::new(swap.storefront_url.as_str())
                            .monospace()
                            .color(theme::TEXT)
                            .size(11.5),
                    );
                    ui.separator();
                    ui.label(RichText::new("Request").color(theme::MUTED).size(11.0));
                    ui.label(
                        RichText::new(swap.request_id.as_str())
                            .monospace()
                            .color(theme::TEXT)
                            .size(11.5),
                    );
                    if ui.small_button("Copy").clicked() {
                        ui.ctx().copy_text(swap.request_id.clone());
                    }
                });

                ui.horizontal(|ui| {
                    ui.checkbox(&mut active.auto_poll, "Auto-poll (5s)");
                    if ui
                        .add_enabled(!active.syncing, egui::Button::new("Sync Now"))
                        .clicked()
                    {
                        actions.push(Action::SyncSwap);
                    }
                    if active.syncing {
                        ui.spinner();
                        ui.label(RichText::new("syncing…").color(theme::MUTED));
                    }
                });

                ui.add_space(6.0);
                section(ui, "Local Cryptographic Verification Checklist", |ui| {
                    theme::checklist_item(
                        ui,
                        "Listing ML-DSA-65 signature verified",
                        checklist.listing_sig,
                    );
                    theme::checklist_item(
                        ui,
                        "Seller offer envelope opened (ML-KEM-768) & ML-DSA-65 verified",
                        checklist.offer,
                    );
                    theme::checklist_item(
                        ui,
                        "KKW pi_wrap zero-knowledge proof verified against h_master",
                        checklist.zk_wrap,
                    );
                    theme::checklist_item(
                        ui,
                        "HTLC escrow address derived locally",
                        checklist.escrow,
                    );
                    theme::checklist_item(
                        ui,
                        "Escrow UTXO funded on-chain & blind funding notice sealed",
                        checklist.funded,
                    );
                    theme::checklist_item(
                        ui,
                        "Seller claim preimage t extracted locally & K_master unwrapped",
                        checklist.claimed,
                    );
                    if let Some(error) = update.as_ref().and_then(|update| update.notes.last()) {
                        ui.label(RichText::new(error.as_str()).color(theme::MUTED).size(10.5));
                    }
                });

                ui.add_space(8.0);

                if !checklist.offer {
                    section(ui, "Payment / Funding", |ui| {
                        ui.label(
                            RichText::new(
                                "Waiting for the seller's sealed offer (ML-KEM-768)… auto-polling every 5s.",
                            )
                            .color(theme::MUTED),
                        );
                    });
                } else if swap.k_master_hex.is_none() && !cancelled {
                    if let Some(address) = &qr_address {
                        section(ui, "Payment / Funding", |ui| {
                            ui.horizontal(|ui| {
                                if let Some(texture) = &qr {
                                    ui.add(
                                        egui::Image::from_texture(texture)
                                            .fit_to_exact_size(egui::vec2(190.0, 190.0)),
                                    );
                                }
                                ui.vertical(|ui| {
                                    ui.horizontal_wrapped(|ui| {
                                        ui.label(
                                            RichText::new("HTLC escrow address")
                                                .color(theme::MUTED)
                                                .size(11.5),
                                        );
                                        ui.label(
                                            RichText::new(address)
                                                .monospace()
                                                .color(theme::TEXT)
                                                .size(11.5),
                                        );
                                        if ui.small_button("Copy Address").clicked() {
                                            ui.ctx().copy_text(address.clone());
                                        }
                                    });
                                    if let Some(price) = price {
                                        ui.label(
                                            RichText::new(format!(
                                                "Exact amount: {}",
                                                theme::format_coins(swap.chain, price)
                                            ))
                                            .color(theme::TEXT)
                                            .strong(),
                                        );
                                    }
                                    if let Some(timeout) = timeout {
                                        ui.label(
                                            RichText::new(format!(
                                                "Refund timeout: {timeout} {timeout_unit}"
                                            ))
                                            .color(theme::MUTED),
                                        );
                                    }
                                    ui.label(
                                        RichText::new(
                                            "Address and amount derived locally from the verified offer.",
                                        )
                                        .color(theme::MUTED)
                                        .size(10.5),
                                    );
                                    if swap.escrow_tx_id.is_none() {
                                        ui.add_space(4.0);
                                        if ui.button("Cancel Request").clicked() {
                                            actions.push(Action::CancelSwap);
                                        }
                                    } else {
                                        ui.add_space(4.0);
                                        ui.label(
                                            RichText::new(format!(
                                                "Funded: {}:{}",
                                                swap.escrow_tx_id.clone().unwrap_or_default(),
                                                swap.escrow_vout.unwrap_or_default()
                                            ))
                                            .monospace()
                                            .color(theme::EMERALD)
                                            .size(11.0),
                                        );
                                    }
                                });
                            });
                        });
                    }
                }

                if let Some(k_master) = &swap.k_master_hex {
                    ui.add_space(8.0);
                    section(ui, "Unlock & Decrypt", |ui| {
                        theme::status_pill(ui, "K_master verified against h_master", theme::EMERALD);
                        copyable_mono(ui, "K_master", k_master);
                        if let Some(txid) = &swap.claim_tx_id {
                            copyable_mono(ui, "claimTxId", txid);
                        }
                        if let Some(preimage) = &swap.preimage_t_hex {
                            copyable_mono(ui, "preimage t", preimage);
                        }
                        ui.add_space(4.0);
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Output directory").color(theme::MUTED));
                            ui.add(
                                TextEdit::singleline(&mut active.out_dir)
                                    .desired_width(ui.available_width() - 90.0)
                                    .font(egui::TextStyle::Monospace),
                            );
                        });
                        if ui.button("Download, Verify & Decrypt").clicked() {
                            actions.push(Action::DecryptSwap);
                        }
                        if !outputs.is_empty() {
                            ui.add_space(4.0);
                            for output in &outputs {
                                ui.horizontal_wrapped(|ui| {
                                    ui.label(
                                        RichText::new(
                                            output
                                                .label
                                                .clone()
                                                .unwrap_or_else(|| output.filename.clone()),
                                        )
                                        .color(theme::EMERALD)
                                        .strong(),
                                    );
                                    ui.label(
                                        RichText::new(output.path.to_string_lossy().to_string())
                                            .monospace()
                                            .color(theme::TEXT)
                                            .size(10.5),
                                    );
                                    ui.label(
                                        RichText::new(format!(
                                            "SHA-256 {} · {}",
                                            short_hex(&output.sha256, 10, 6),
                                            format_bytes(output.size_bytes)
                                        ))
                                        .monospace()
                                        .color(theme::MUTED)
                                        .size(10.0),
                                    );
                                });
                            }
                        }
                    });
                }

                if swap.escrow_tx_id.is_some() && swap.k_master_hex.is_none() && !cancelled {
                    ui.add_space(8.0);
                    section(ui, "Timeout Refund", |ui| {
                        if let Some(status) = &escrow_status {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(
                                    RichText::new(format!(
                                        "confirmations: {}",
                                        status.confirmations
                                    ))
                                    .monospace(),
                                );
                                ui.label(
                                    RichText::new(format!(
                                        "remaining: {} {timeout_unit}",
                                        status.blocks_remaining
                                    ))
                                    .monospace(),
                                );
                                if status.can_refund {
                                    theme::status_pill(ui, "refund matured", theme::EMERALD);
                                } else {
                                    theme::status_pill(ui, "timelock pending", theme::AMBER);
                                }
                                if status.spent {
                                    theme::status_pill(ui, "escrow spent", theme::RED);
                                }
                            });
                        } else {
                            ui.label(
                                RichText::new(
                                    "Maturity data unavailable — Sync Now with a chain helper.",
                                )
                                .color(theme::MUTED)
                                .size(11.0),
                            );
                        }
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Refund address").color(theme::MUTED));
                            ui.add(
                                TextEdit::singleline(&mut active.refund_address)
                                    .desired_width(ui.available_width() - 90.0)
                                    .font(egui::TextStyle::Monospace)
                                    .hint_text("bitcoincash:… / bchtest:… / kaspa:…"),
                            );
                        });
                        let address = active.refund_address.trim().to_string();
                        let matured = escrow_status
                            .as_ref()
                            .map(|status| status.can_refund && !status.spent)
                            .unwrap_or(true);
                        ui.horizontal(|ui| {
                            if ui
                                .add_enabled(
                                    !address.is_empty(),
                                    egui::Button::new("Dry-Run Refund (Sign Locally)"),
                                )
                                .clicked()
                            {
                                actions.push(Action::Refund {
                                    address: address.clone(),
                                    dry_run: true,
                                });
                            }
                            if ui
                                .add_enabled(
                                    !address.is_empty() && matured,
                                    egui::Button::new("Sign & Broadcast Refund"),
                                )
                                .on_hover_text(if matured {
                                    "Broadcast the locally signed timeout refund"
                                } else {
                                    "Wait for the CSV timelock to mature"
                                })
                                .clicked()
                            {
                                actions.push(Action::Refund {
                                    address: address.clone(),
                                    dry_run: false,
                                });
                            }
                        });
                        if let Some(result) = &refund {
                            ui.add_space(4.0);
                            ui.label(
                                RichText::new(if result.dry_run {
                                    "Dry-run result (not broadcast)"
                                } else {
                                    "Broadcast result"
                                })
                                .color(if result.dry_run {
                                    theme::AMBER
                                } else {
                                    theme::EMERALD
                                })
                                .strong(),
                            );
                            if let Some(txid) = &result.refund_tx_id {
                                copyable_mono(ui, "refundTxId", txid);
                            }
                            copyable_mono(
                                ui,
                                "refund amount",
                                &theme::format_coins(result.chain, result.refund_amount),
                            );
                            let mut raw = pretty_signed_transaction(&result.refund_tx_hex);
                            ui.add(
                                TextEdit::multiline(&mut raw)
                                    .font(egui::TextStyle::Monospace)
                                    .desired_rows(6)
                                    .desired_width(f32::INFINITY),
                            );
                            if ui.small_button("Copy signed transaction").clicked() {
                                ui.ctx().copy_text(raw.clone());
                            }
                            for note in &result.notes {
                                ui.label(
                                    RichText::new(note.as_str()).color(theme::MUTED).size(10.5),
                                );
                            }
                        }
                    });
                }

                ui.add_space(8.0);
                section(ui, "Backup Export", |ui| {
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Output path").color(theme::MUTED));
                        ui.add(
                            TextEdit::singleline(&mut active.export_path)
                                .desired_width(ui.available_width())
                                .font(egui::TextStyle::Monospace),
                        );
                    });
                    if ui.button("Export .hashwick-swap.json").clicked() {
                        actions.push(Action::ExportSwap);
                    }
                });
            });
    }

    // -----------------------------------------------------------------------------------------
    // My swaps tab
    // -----------------------------------------------------------------------------------------

    fn swaps_tab_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        let mut swaps = self.snapshot.swaps.clone();
        swaps.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));

        ui.horizontal(|ui| {
            ui.heading("My Swaps");
            theme::status_pill(ui, &format!("{} saved", swaps.len()), theme::AMBER);
        });
        ui.horizontal(|ui| {
            ui.label(RichText::new("Import .hashwick-swap.json").color(theme::MUTED));
            ui.add(
                TextEdit::singleline(&mut self.import_path)
                    .desired_width(380.0)
                    .font(egui::TextStyle::Monospace)
                    .hint_text("/path/to/listing.hashwick-swap.json"),
            );
            if ui.button("Import").clicked() && !self.import_path.trim().is_empty() {
                actions.push(Action::ImportSwap);
            }
        });
        ui.separator();

        if swaps.is_empty() {
            ui.vertical_centered(|ui| {
                ui.add_space(60.0);
                ui.label(
                    RichText::new(
                        "No saved swaps yet. Start an escrow purchase or import a web backup.",
                    )
                    .color(theme::MUTED),
                );
            });
            return;
        }

        egui::ScrollArea::vertical()
            .id_salt("swaps_scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                egui::Grid::new("swaps_grid")
                    .num_columns(7)
                    .spacing([14.0, 6.0])
                    .striped(true)
                    .show(ui, |ui| {
                        for heading in [
                            "Storefront",
                            "Listing",
                            "Chain",
                            "Stage",
                            "Amount",
                            "Updated",
                            "",
                        ] {
                            ui.label(RichText::new(heading).color(theme::MUTED).size(11.0));
                        }
                        ui.end_row();

                        for swap in &swaps {
                            ui.label(
                                RichText::new(storefront_host(&swap.storefront_url))
                                    .monospace()
                                    .size(11.0),
                            );
                            ui.label(swap.listing_title.as_str());
                            ui.label(
                                RichText::new(theme::chain_network_label(
                                    Some(swap.chain),
                                    swap.network,
                                ))
                                .size(11.0),
                            );
                            theme::status_pill(ui, swap_stage(swap).label(), theme::AMBER);
                            match swap.amount_sats.or_else(|| {
                                swap.signed_offer
                                    .as_ref()
                                    .map(|offer| offer.body.price_sats)
                            }) {
                                Some(amount) => ui.label(
                                    RichText::new(theme::format_coins(swap.chain, amount))
                                        .monospace()
                                        .size(11.0),
                                ),
                                None => ui.label(RichText::new("—").color(theme::MUTED)),
                            };
                            ui.label(
                                RichText::new(timestamp_short(&swap.updated_at))
                                    .monospace()
                                    .color(theme::MUTED)
                                    .size(10.5),
                            );
                            if ui.small_button("Open").clicked() {
                                actions.push(Action::OpenSwap(swap.request_id.clone()));
                            }
                            ui.end_row();
                        }
                    });
            });
    }

    // -----------------------------------------------------------------------------------------
    // Vault & settings tab
    // -----------------------------------------------------------------------------------------

    fn vault_tab_ui(&mut self, ui: &mut Ui, actions: &mut Vec<Action>) {
        egui::ScrollArea::vertical()
            .id_salt("vault_scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.heading("Vault & Settings");
                ui.add_space(6.0);

                section(ui, "Vault file", |ui| {
                    copyable_mono(ui, "Path", self.vault_path.to_string_lossy().as_ref());
                    ui.label(
                        RichText::new(
                            "Saved swaps, storefronts and creator pins live here (0600 on Unix).",
                        )
                        .color(theme::MUTED)
                        .size(10.5),
                    );
                });

                ui.add_space(8.0);
                section(ui, "Saved storefronts", |ui| {
                    if self.snapshot.saved_storefronts.is_empty() {
                        ui.label(RichText::new("No storefronts saved.").color(theme::MUTED));
                    }
                    let storefronts = self.snapshot.saved_storefronts.clone();
                    for url in &storefronts {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new(url.as_str()).monospace().size(11.5));
                            if ui.small_button("Connect").clicked() {
                                actions.push(Action::Connect(url.clone()));
                            }
                            if ui.small_button("Remove").clicked() {
                                actions.push(Action::RemoveStorefront(url.clone()));
                            }
                        });
                    }
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        ui.add(
                            TextEdit::singleline(&mut self.new_storefront)
                                .desired_width(320.0)
                                .hint_text("https://hashwick.org"),
                        );
                        if ui.button("Add URL").clicked() && !self.new_storefront.trim().is_empty()
                        {
                            actions.push(Action::AddStorefront(
                                self.new_storefront.trim().to_string(),
                            ));
                        }
                    });
                });

                ui.add_space(8.0);
                section(ui, "Pinned creators (TOFU)", |ui| {
                    if self.snapshot.pinned.is_empty() {
                        ui.label(
                            RichText::new(
                                "No pinned creators yet. Pin a key from a listing inspector.",
                            )
                            .color(theme::MUTED),
                        );
                    }
                    let pinned: Vec<PinnedCreator> =
                        self.snapshot.pinned.values().cloned().collect();
                    for creator in &pinned {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(
                                RichText::new(creator.creator_name.as_str())
                                    .color(theme::TEXT)
                                    .strong(),
                            );
                            ui.label(
                                RichText::new(creator.creator_id.as_str())
                                    .monospace()
                                    .color(theme::MUTED)
                                    .size(10.5),
                            );
                            ui.label(
                                RichText::new(creator.public_key_sha256.as_str())
                                    .monospace()
                                    .color(theme::AMBER)
                                    .size(10.0),
                            );
                            if ui.small_button("Copy fingerprint").clicked() {
                                ui.ctx().copy_text(creator.public_key_sha256.clone());
                            }
                            if let Some(domain) = &creator.verified_domain {
                                ui.label(RichText::new(domain).color(theme::EMERALD).size(10.5));
                            }
                            if ui.small_button("Unpin").clicked() {
                                actions.push(Action::UnpinCreator(creator.creator_id.clone()));
                            }
                        });
                    }
                });

                ui.add_space(8.0);
                section(ui, "Activity log (last 200 events)", |ui| {
                    egui::ScrollArea::vertical()
                        .id_salt("activity_scroll")
                        .max_height(320.0)
                        .auto_shrink([false, false])
                        .show(ui, |ui| {
                            for entry in self.log.iter().rev() {
                                ui.horizontal_wrapped(|ui| {
                                    ui.label(
                                        RichText::new(entry.timestamp.as_str())
                                            .monospace()
                                            .color(theme::MUTED)
                                            .size(10.5),
                                    );
                                    ui.label(
                                        RichText::new(entry.message.as_str())
                                            .color(theme::TEXT)
                                            .size(11.5),
                                    );
                                });
                            }
                        });
                });
            });
    }
}

impl eframe::App for HashwickDesktopApp {
    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.drain_events(&ctx);
        if self.snapshot_dirty {
            self.refresh_snapshot();
        }
        self.tick_auto_poll(&ctx);

        let mut actions = Vec::new();
        self.top_bar_ui(ui, &mut actions);
        egui::CentralPanel::default()
            .frame(
                egui::Frame::NONE
                    .fill(theme::BG)
                    .inner_margin(Margin::same(12)),
            )
            .show(ui, |ui| {
                self.banner_ui(ui, &mut actions);
                match self.tab {
                    Tab::Catalog => self.catalog_tab_ui(ui, &mut actions),
                    Tab::Swap => self.active_swap_ui(ui, &mut actions),
                    Tab::Swaps => self.swaps_tab_ui(ui, &mut actions),
                    Tab::Vault => self.vault_tab_ui(ui, &mut actions),
                }
            });
        self.process_actions(&ctx, actions);

        if !self.jobs.is_empty() {
            ctx.request_repaint_after(Duration::from_millis(200));
        }
        let polling = self
            .active
            .as_ref()
            .map(|active| active.auto_poll && !Self::is_terminal(active))
            .unwrap_or(false);
        if polling {
            ctx.request_repaint_after(Duration::from_secs(1));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_swap() -> HashwickSwapBackup {
        HashwickSwapBackup {
            schema: "hashwick.swap.v1".to_string(),
            storefront_url: "https://hashwick.org".to_string(),
            chain: HashwickChain::Bch,
            network: hashwick_protocol::HashwickNetwork::Chipnet,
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
    fn shortens_hashes_and_storefront_urls() {
        assert_eq!(short_hex("abcdef0123456789", 4, 4), "abcd…6789");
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
}
