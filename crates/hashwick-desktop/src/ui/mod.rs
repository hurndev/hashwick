//! GTK4 application shell: classic menu bar, compact toolbar, three-tab notebook
//! (Catalog / Swaps / Vault & Trust) and a native bottom status bar, in the style of
//! Bitcoin-Qt / Electrum.
//!
//! The UI thread never performs blocking work: `hashwick-client` calls all run on background
//! worker threads and report typed [`WorkerEvent`](crate::worker::WorkerEvent)s over an mpsc
//! channel that the main loop drains on a short local timer.

pub(crate) mod catalog;
pub(crate) mod common;
pub(crate) mod samples;
pub(crate) mod swaps;
pub(crate) mod vault;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gtk4::{gdk, gio, glib};
use gtk4::prelude::*;

use hashwick_client::{
    BuyerVault, DecryptedOutput, FulfillmentMode, HashwickChain, HashwickSwapBackup, IndexerInfo,
    ListListingsQuery, ListingSort, PinnedCreator, PinCheckResult, PurchaseRequestStatus,
    RefundExecutionResult, SwapSyncUpdate, VerifiedListing, VerifiedListingsPage,
    VerifiedRandomSamples,
};
use hashwick_protocol::{AnchorBlockInfo, ListingStatus};

use crate::model;
use crate::rows::{CatalogRow, SwapRow};
use crate::theme;
use crate::worker::{self, VaultHandle, WorkerEvent, WorkerMessage};

/// Application / window title.
const APP_TITLE: &str = "Hashwick";
/// Application ID used for GTK app registration and desktop integration.
const APP_ID: &str = "org.hashwick.Desktop";

// ---------------------------------------------------------------------------------------------
// UI state
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StatusKind {
    Normal,
    Ok,
    Warn,
    Bad,
}

impl StatusKind {
    fn css_class(self) -> &'static str {
        match self {
            StatusKind::Normal => "",
            StatusKind::Ok => "hw-ok",
            StatusKind::Warn => "hw-warn",
            StatusKind::Bad => "hw-bad",
        }
    }
}

/// Live storefront connection facts (never trusted blindly; all listing rows re-verify
/// signatures locally before display).
#[derive(Debug, Clone)]
pub(crate) struct Connection {
    pub url: String,
    pub info: IndexerInfo,
    pub api_version: Option<u32>,
    pub chain_helper_ready: bool,
}

impl Connection {
    pub fn api_version_label(&self) -> String {
        match self.api_version.or(self.info.api_version) {
            Some(v) => format!("API v{v}"),
            None => "API v1 required".to_string(),
        }
    }

    pub fn chain_helper_ready(&self) -> bool {
        self.chain_helper_ready
    }

    pub fn chain(&self) -> HashwickChain {
        self.info.chain.unwrap_or(HashwickChain::Bch)
    }

    /// Storefront-advertised atomic units per coin, falling back to the chain default.
    pub fn per_coin(&self) -> u64 {
        self.info
            .chain_defaults
            .as_ref()
            .map(|defaults| defaults.atomic_units_per_coin)
            .filter(|value| *value > 0)
            .unwrap_or_else(|| theme::atomic_units_per_coin(self.chain()))
    }
}

/// Read-only copy of the vault shown by the UI (refreshed from the worker threads).
#[derive(Debug, Clone, Default)]
pub(crate) struct VaultSnapshot {
    pub pinned: BTreeMap<String, PinnedCreator>,
    pub swaps: Vec<HashwickSwapBackup>,
}

impl VaultSnapshot {
    fn from_vault(vault: &BuyerVault) -> Self {
        Self {
            pinned: vault.pinned_creators().clone(),
            swaps: vault.list_swaps().to_vec(),
        }
    }
}

/// Live state of the Random Samples panel for the inspected listing.
#[derive(Clone)]
pub(crate) struct RandomSamplesPanelState {
    pub listing_id: String,
    pub anchor: Option<AnchorBlockInfo>,
    pub sample_set_present: bool,
    /// Graceful unavailability note (older storefronts answer HTTP 404).
    pub fetch_note: Option<String>,
    pub verifying: bool,
    pub verified: Option<Arc<VerifiedRandomSamples>>,
    pub verify_error: Option<String>,
}

impl RandomSamplesPanelState {
    fn new(listing_id: &str) -> Self {
        Self {
            listing_id: listing_id.to_string(),
            anchor: None,
            sample_set_present: false,
            fetch_note: None,
            verifying: false,
            verified: None,
            verify_error: None,
        }
    }
}

/// Catalog tab state (pagination, selection and the purchase form's live values).
pub(crate) struct CatalogUi {
    pub offset: u64,
    pub limit: u32,
    pub page: Option<VerifiedListingsPage>,
    pub selected_listing: Option<String>,
    pub inspected: VerifiedListingSlot,
    pub pwyw: String,
    pub change_address: String,
    pub quantity: u32,
    pub mode: FulfillmentMode,
    pub samples: Option<RandomSamplesPanelState>,
}

impl Default for CatalogUi {
    fn default() -> Self {
        Self {
            offset: 0,
            limit: 25,
            page: None,
            selected_listing: None,
            inspected: VerifiedListingSlot::default(),
            pwyw: String::new(),
            change_address: String::new(),
            quantity: 1,
            mode: FulfillmentMode::Instant,
            samples: None,
        }
    }
}

/// The locally inspected listing plus a revision counter so pin changes re-render the panel.
#[derive(Default)]
pub(crate) struct VerifiedListingSlot {
    pub value: Option<VerifiedListing>,
    pub revision: u64,
}

/// Inspector state for the swap currently opened in the Swaps tab.
#[derive(Clone)]
pub(crate) struct SwapCockpit {
    pub swap: HashwickSwapBackup,
    pub update: Option<SwapSyncUpdate>,
    pub listing_verified: Option<bool>,
    pub cancelled: bool,
    pub outputs: Vec<DecryptedOutput>,
    pub refund: Option<RefundExecutionResult>,
    pub syncing: bool,
    pub last_poll: Instant,
    pub revision: u64,
    pub refund_address: String,
}

impl SwapCockpit {
    fn new(swap: HashwickSwapBackup) -> Self {
        Self {
            swap,
            update: None,
            listing_verified: None,
            cancelled: false,
            outputs: Vec::new(),
            refund: None,
            syncing: false,
            last_poll: Instant::now(),
            revision: 0,
            refund_address: String::new(),
        }
    }

    fn is_terminal(&self) -> bool {
        if self.cancelled || self.swap.k_master_hex.is_some() {
            return true;
        }
        self.update
            .as_ref()
            .map(|update| {
                matches!(
                    update.request.status,
                    PurchaseRequestStatus::Refunded | PurchaseRequestStatus::Cancelled
                )
            })
            .unwrap_or(false)
    }
}

/// Freshly decrypted files staged in a temp directory, waiting for the save prompt.
#[derive(Debug, Clone)]
pub(crate) struct PendingStagedDownload {
    pub request_id: Option<String>,
    pub listing_id: String,
    pub outputs: Vec<DecryptedOutput>,
    pub staging_dir: PathBuf,
}

pub(crate) struct UiState {
    pub connection: Option<Connection>,
    pub catalog: CatalogUi,
    pub snapshot: VaultSnapshot,
    pub snapshot_dirty: bool,
    pub selected_swap: Option<SwapCockpit>,
    pub pending_staged: Option<PendingStagedDownload>,
    pub next_job: u64,
    pub jobs: BTreeMap<u64, String>,
    pub status: (StatusKind, String),
}

impl UiState {
    fn new(snapshot: VaultSnapshot) -> Self {
        Self {
            connection: None,
            catalog: CatalogUi::default(),
            snapshot,
            snapshot_dirty: false,
            selected_swap: None,
            pending_staged: None,
            next_job: 0,
            jobs: BTreeMap::new(),
            status: (StatusKind::Normal, String::new()),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Frequently updated widget handles
// ---------------------------------------------------------------------------------------------

pub(crate) struct Widgets {
    pub window: gtk4::ApplicationWindow,
    pub notebook: gtk4::Notebook,
    pub url_entry: gtk4::Entry,
    pub status_host: gtk4::Label,
    pub status_chain: gtk4::Label,
    pub status_helper: gtk4::Label,
    pub status_vault: gtk4::Label,
    pub status_message: gtk4::Label,
    pub spinner: gtk4::Spinner,
    pub catalog_store: gio::ListStore,
    pub catalog_selection: gtk4::SingleSelection,
    pub catalog_search: gtk4::Entry,
    pub catalog_category: gtk4::DropDown,
    pub catalog_sort: gtk4::DropDown,
    pub catalog_page_info: gtk4::Label,
    pub catalog_scroll: gtk4::ScrolledWindow,
    pub catalog_inspector: gtk4::Box,
    pub swaps_store: gio::ListStore,
    pub swaps_selection: gtk4::SingleSelection,
    pub swap_inspector: gtk4::Box,
    pub vault_container: gtk4::Box,
}

/// Everything the UI closures need, cheaply cloneable through `Rc` + `mpsc::Sender`.
#[derive(Clone)]
pub(crate) struct Shell {
    pub state: Rc<RefCell<UiState>>,
    pub w: Rc<Widgets>,
    pub tx: Sender<WorkerMessage>,
    pub vault: VaultHandle,
    pub vault_path: Rc<PathBuf>,
}

// ---------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------

pub struct HashwickDesktop;

impl HashwickDesktop {
    pub fn application() -> gtk4::Application {
        gtk4::Application::new(Some(APP_ID), Default::default())
    }

    pub fn build(app: &gtk4::Application, vault: BuyerVault, initial_storefront: Option<String>) {
        let display = gdk::Display::default().expect("GTK display required");
        theme::apply(&display);

        let vault_path = vault.path().to_path_buf();
        let vault: VaultHandle = Arc::new(Mutex::new(vault));
        let snapshot = {
            let guard = worker::lock_vault(&vault);
            VaultSnapshot::from_vault(&guard)
        };
        let (tx, rx) = channel::<WorkerMessage>();

        let window = gtk4::ApplicationWindow::new(app);
        window.set_title(Some(APP_TITLE));
        // The bundled Unbounded wordmark font can only be registered once the window's
        // pango context exists; realize is the earliest reliable point.
        window.connect_realize(|window| {
            common::register_brand_font(window);
        });
        common::install_desktop_integration();
        common::register_window_icon(&display, window.upcast_ref());
        window.set_default_size(1280, 840);
        // Sane floor: both split panes keep their children's minimums, so the window
        // itself must stay wide enough for the table plus the inspector to be usable.
        window.set_size_request(960, 600);

        // Model stores + selections for the two dense tables.
        let catalog_store = gio::ListStore::new::<CatalogRow>();
        let catalog_selection = gtk4::SingleSelection::new(Some(catalog_store.clone()));
        catalog_selection.set_autoselect(false);
        let swaps_store = gio::ListStore::new::<SwapRow>();
        let swaps_selection = gtk4::SingleSelection::new(Some(swaps_store.clone()));
        swaps_selection.set_autoselect(false);

        let notebook = gtk4::Notebook::new();

        let widgets = Rc::new(Widgets {
            window: window.clone(),
            notebook: notebook.clone(),
            url_entry: gtk4::Entry::new(),
            status_host: status_strip_label(),
            status_chain: status_strip_label(),
            status_helper: status_strip_label(),
            status_vault: status_strip_label(),
            status_message: gtk4::Label::new(None),
            spinner: gtk4::Spinner::new(),
            catalog_store,
            catalog_selection,
            catalog_search: gtk4::Entry::new(),
            catalog_category: catalog_dropdown(&[
                "All",
                "Music",
                "Books & Zines",
                "Software",
                "Datasets",
                "Audio & Samples",
                "Video",
                "Other",
            ]),
            catalog_sort: catalog_dropdown(&["Default", "Newest", "Price Asc", "Price Desc"]),
            catalog_page_info: gtk4::Label::new(None),
            catalog_scroll: gtk4::ScrolledWindow::new(),
            catalog_inspector: gtk4::Box::new(gtk4::Orientation::Vertical, 10),
            swaps_store,
            swaps_selection,
            swap_inspector: gtk4::Box::new(gtk4::Orientation::Vertical, 10),
            vault_container: gtk4::Box::new(gtk4::Orientation::Vertical, 10),
        });

        let shell = Rc::new(Shell {
            state: Rc::new(RefCell::new(UiState::new(snapshot))),
            w: widgets,
            tx,
            vault,
            vault_path: Rc::new(vault_path),
        });

        // Tab pages.
        let catalog_page = shell.catalog_page();
        let swaps_page = shell.swaps_page();
        let vault_page = shell.vault_page();
        notebook.append_page(&catalog_page, Some(&tab_label("Catalog")));
        notebook.append_page(&swaps_page, Some(&tab_label("Swaps")));
        notebook.append_page(&vault_page, Some(&tab_label("Vault & Trust")));

        // Classic shell: menu bar, toolbar, tabs, status bar.
        let root = gtk4::Box::new(gtk4::Orientation::Vertical, 0);
        root.append(&build_menu_bar(app, &window));
        root.append(&build_toolbar(&shell));
        root.append(&notebook);
        root.append(&build_status_bar(&shell));
        window.set_child(Some(&root));

        register_actions(app, &shell);
        window.present();

        // Initial storefront: --storefront flag, else first saved storefront, else BCH.
        let initial_url = initial_storefront
            .map(|url| url.trim().to_string())
            .filter(|url| !url.is_empty())
            .or_else(|| first_saved_storefront(&shell))
            .unwrap_or_else(|| "https://hashwick.org".to_string());
        shell.w.url_entry.set_text(&initial_url);
        shell.connect_storefront(&initial_url);

        // Drain worker events on the main loop; auto-poll lives here too.
        let timer_shell = shell.clone();
        glib::source::timeout_add_local(Duration::from_millis(120), move || {
            drain(&timer_shell, &rx)
        });

        // Vault-loaded status line, Bitcoin-Qt style.
        shell.set_status(
            StatusKind::Normal,
            format!(
                "Vault loaded from {}",
                shell.vault_path.to_string_lossy()
            ),
        );
    }
}

fn status_strip_label() -> gtk4::Label {
    let label = gtk4::Label::new(None);
    label.add_css_class("hw-status-label");
    label.set_valign(gtk4::Align::Center);
    label.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    label
}

fn tab_label(text: &str) -> gtk4::Label {
    let label = gtk4::Label::new(Some(text));
    label.set_margin_top(2);
    label.set_margin_bottom(2);
    label
}

fn catalog_dropdown(items: &[&str]) -> gtk4::DropDown {
    let strings = gtk4::StringList::new(items);
    let expression = gtk4::PropertyExpression::new(
        gtk4::StringObject::static_type(),
        None::<&gtk4::Expression>,
        "string",
    );
    gtk4::DropDown::new(Some(strings), Some(expression))
}

fn first_saved_storefront(shell: &Shell) -> Option<String> {
    let guard = worker::lock_vault(&shell.vault);
    guard.data().saved_storefronts.first().cloned()
}

// ---------------------------------------------------------------------------------------------
// Menu bar / toolbar / status bar
// ---------------------------------------------------------------------------------------------

fn build_menu_bar(app: &gtk4::Application, window: &gtk4::ApplicationWindow) -> gtk4::Widget {
    let menubar = gio::Menu::new();

    let file_menu = gio::Menu::new();
    file_menu.append_item(&gio::MenuItem::new(
        Some("Import Receipt..."),
        Some("app.import-swap"),
    ));
    file_menu.append_item(&gio::MenuItem::new(
        Some("Save Receipt..."),
        Some("app.export-swap"),
    ));
    file_menu.append_item(&gio::MenuItem::new(Some("Quit"), Some("app.quit")));
    menubar.append_submenu(Some("File"), &file_menu);

    let storefront_menu = gio::Menu::new();
    storefront_menu.append_item(&gio::MenuItem::new(Some("Refresh"), Some("app.refresh")));
    storefront_menu.append_item(&gio::MenuItem::new(
        Some("Connect to BCH (https://hashwick.org)"),
        Some("app.connect-bch"),
    ));
    storefront_menu.append_item(&gio::MenuItem::new(
        Some("Connect to Kaspa (https://kas.hashwick.org)"),
        Some("app.connect-kaspa"),
    ));
    menubar.append_submenu(Some("Storefront"), &storefront_menu);

    let view_menu = gio::Menu::new();
    view_menu.append_item(&gio::MenuItem::new(Some("Catalog"), Some("app.view-catalog")));
    view_menu.append_item(&gio::MenuItem::new(Some("Swaps"), Some("app.view-swaps")));
    view_menu.append_item(&gio::MenuItem::new(
        Some("Vault & Trust"),
        Some("app.view-vault"),
    ));
    menubar.append_submenu(Some("View"), &view_menu);

    let help_menu = gio::Menu::new();
    help_menu.append_item(&gio::MenuItem::new(
        Some("About Hashwick"),
        Some("app.about"),
    ));
    menubar.append_submenu(Some("Help"), &help_menu);

    app.set_accels_for_action("app.quit", &["<Primary>Q"]);
    app.set_accels_for_action("app.refresh", &["<Primary>R"]);
    app.set_accels_for_action("app.import-swap", &["<Primary>O"]);
    app.set_accels_for_action("app.export-swap", &["<Primary>E"]);
    app.set_accels_for_action("app.view-catalog", &["<Primary>1"]);
    app.set_accels_for_action("app.view-swaps", &["<Primary>2"]);
    app.set_accels_for_action("app.view-vault", &["<Primary>3"]);
    let _ = window;

    gtk4::PopoverMenuBar::from_model(Some(&menubar)).upcast::<gtk4::Widget>()
}

fn build_toolbar(shell: &Shell) -> gtk4::Widget {
    let bar = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
    bar.add_css_class("hw-toolbar");

    bar.append(&common::brand_image(22));

    let brand = gtk4::Label::new(Some("hashwick"));
    brand.add_css_class("hw-brand");
    brand.set_valign(gtk4::Align::Center);
    bar.append(&brand);

    bar.append(&gtk4::Separator::new(gtk4::Orientation::Vertical));

    let url_entry = &shell.w.url_entry;
    url_entry.set_hexpand(true);
    url_entry.set_valign(gtk4::Align::Center);
    url_entry.set_placeholder_text(Some("Storefront URL (https://hashwick.org)"));
    let connect_shell = shell.clone();
    let connect_text = url_entry.buffer().clone();
    url_entry.connect_activate(move |_| {
        let url = connect_text.text().to_string();
        connect_shell.connect_storefront(&url);
    });
    bar.append(url_entry);

    let connect_button = gtk4::Button::with_label("Connect");
    connect_button.set_valign(gtk4::Align::Center);
    let connect_shell = shell.clone();
    let connect_text = url_entry.buffer().clone();
    connect_button.connect_clicked(move |_| {
        let url = connect_text.text().to_string();
        connect_shell.connect_storefront(&url);
    });
    bar.append(&connect_button);

    // Known storefronts: pick one to fill the URL bar, then press Connect.
    let presets = gtk4::MenuButton::new();
    presets.set_label("Storefronts");
    presets.set_valign(gtk4::Align::Center);
    presets.set_tooltip_text(Some("Fill in a known storefront URL"));
    let popover = gtk4::Popover::new();
    let list = gtk4::Box::new(gtk4::Orientation::Vertical, 2);
    list.set_margin_top(6);
    list.set_margin_bottom(6);
    list.set_margin_start(6);
    list.set_margin_end(6);
    for (label, url) in [
        ("hashwick.org (BCH)", "https://hashwick.org"),
        ("kas.hashwick.org (Kaspa)", "https://kas.hashwick.org"),
    ] {
        let item = gtk4::Button::with_label(label);
        item.add_css_class("flat");
        item.set_halign(gtk4::Align::Fill);
        let entry = url_entry.clone();
        let popover_clone = popover.clone();
        let preset_url = url.to_string();
        item.connect_clicked(move |_| {
            entry.set_text(&preset_url);
            entry.grab_focus();
            popover_clone.popdown();
        });
        list.append(&item);
    }
    popover.set_child(Some(&list));
    presets.set_popover(Some(&popover));
    bar.append(&presets);

    bar.upcast::<gtk4::Widget>()
}

fn build_status_bar(shell: &Shell) -> gtk4::Widget {
    let bar = gtk4::Box::new(gtk4::Orientation::Horizontal, 6);
    bar.add_css_class("hw-statusbar");

    let host = shell.w.status_host.clone();
    let chain = shell.w.status_chain.clone();
    let helper = shell.w.status_helper.clone();
    let vault = shell.w.status_vault.clone();
    for (label, tooltip) in [
        (&host, "Storefront currently connected"),
        (&chain, "Chain and network of the connected storefront"),
        (&helper, "Storefront chain helper capability"),
    ] {
        bar.append(&vertical_separator());
        label.set_tooltip_text(Some(tooltip));
        bar.append(label);
    }
    bar.append(&vertical_separator());
    vault.set_tooltip_text(Some("Swaps saved in the local vault"));
    bar.append(&vault);
    bar.append(&vertical_separator());

    let message = &shell.w.status_message;
    message.set_hexpand(true);
    message.set_xalign(0.0);
    message.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    bar.append(message);

    let spinner = &shell.w.spinner;
    spinner.set_valign(gtk4::Align::Center);
    bar.append(spinner);

    bar.upcast::<gtk4::Widget>()
}

fn vertical_separator() -> gtk4::Separator {
    gtk4::Separator::new(gtk4::Orientation::Vertical)
}

// ---------------------------------------------------------------------------------------------
// Actions (menu entries + accelerators)
// ---------------------------------------------------------------------------------------------

fn register_actions(app: &gtk4::Application, shell: &Shell) {
    let quit = gio::SimpleAction::new("quit", None);
    let quit_app = app.clone();
    quit.connect_activate(move |_, _| quit_app.quit());
    app.add_action(&quit);

    let refresh = gio::SimpleAction::new("refresh", None);
    let refresh_shell = shell.clone();
    refresh.connect_activate(move |_, _| {
        refresh_shell.load_catalog(false);
    });
    app.add_action(&refresh);

    for (name, url) in [("connect-bch", "https://hashwick.org"), ("connect-kaspa", "https://kas.hashwick.org")] {
        let connect_action = gio::SimpleAction::new(name, None);
        let connect_shell = shell.clone();
        let connect_url = url.to_string();
        connect_action.connect_activate(move |_, _| {
            connect_shell.w.url_entry.set_text(&connect_url);
            connect_shell.connect_storefront(&connect_url);
        });
        app.add_action(&connect_action);
    }

    for (name, page) in [
        ("view-catalog", 0u32),
        ("view-swaps", 1),
        ("view-vault", 2),
    ] {
        let view_action = gio::SimpleAction::new(name, None);
        let view_shell = shell.clone();
        view_action.connect_activate(move |_, _| {
            view_shell.w.notebook.set_current_page(Some(page));
        });
        app.add_action(&view_action);
    }

    let import = gio::SimpleAction::new("import-swap", None);
    let import_shell = shell.clone();
    import.connect_activate(move |_, _| {
        import_shell.pick_and_import_receipt();
    });
    app.add_action(&import);

    let export = gio::SimpleAction::new("export-swap", None);
    let export_shell = shell.clone();
    export.connect_activate(move |_, _| {
        export_shell.save_selected_receipt();
    });
    app.add_action(&export);

    let about = gio::SimpleAction::new("about", None);
    let about_shell = shell.clone();
    about.connect_activate(move |_, _| {
        show_about_dialog(&about_shell);
    });
    app.add_action(&about);
}

fn show_about_dialog(shell: &Shell) {
    let about = gtk4::AboutDialog::new();
    about.set_program_name(Some(APP_TITLE));
    about.set_version(Some(env!("CARGO_PKG_VERSION")));
    about.set_website(Some("https://hashwick.org"));
    about.set_comments(Some(
        "Trust-minimized desktop client for verified digital goods. Signatures, offers and \
         proofs are verified locally; buyer keys and swap backups stay in your vault.",
    ));
    about.set_copyright(Some("Hashwick Contributors"));
    if let Some(texture) = common::brand_texture() {
        about.set_logo(Some(&texture));
    }
    about.set_transient_for(Some(&shell.w.window));
    about.set_modal(true);
    about.present();
}

// ---------------------------------------------------------------------------------------------
// Shell behavior: worker dispatch, storefront connection, catalog queries
// ---------------------------------------------------------------------------------------------

impl Shell {
    pub(crate) fn dispatch(
        &self,
        label: String,
        task: impl FnOnce(&worker::JobContext, &VaultHandle) + Send + 'static,
    ) {
        let job_id = {
            let mut state = self.state.borrow_mut();
            state.next_job += 1;
            let id = state.next_job;
            state.jobs.insert(id, label);
            id
        };
        worker::launch(job_id, self.tx.clone(), self.vault.clone(), task);
    }

    pub(crate) fn job_in_flight(&self, prefix: &str) -> bool {
        let state = self.state.borrow();
        state.jobs.values().any(|label| label.starts_with(prefix))
    }

    pub(crate) fn set_status(&self, kind: StatusKind, message: impl Into<String>) {
        let message = message.into();
        {
            let mut state = self.state.borrow_mut();
            state.status = (kind, message.clone());
        }
        let label = &self.w.status_message;
        for class in ["hw-ok", "hw-bad", "hw-warn"] {
            label.remove_css_class(class);
        }
        let class = kind.css_class();
        if !class.is_empty() {
            label.add_css_class(class);
        }
        label.set_tooltip_text(Some(&message));
        label.set_text(&message);
    }

    /// Connect to a storefront: clears catalog state and dispatches the connect worker,
    /// which also fetches the first catalog page with the current filters.
    pub(crate) fn connect_storefront(&self, raw_url: &str) {
        let url = raw_url.trim().to_string();
        if url.is_empty() {
            self.set_status(StatusKind::Bad, "Storefront URL cannot be empty");
            return;
        }
        let query = self.list_query();
        {
            let mut state = self.state.borrow_mut();
            state.connection = None;
            state.catalog.offset = 0;
            state.catalog.page = None;
            state.catalog.selected_listing = None;
            state.catalog.inspected = VerifiedListingSlot::default();
        }
        self.w.catalog_store.remove_all();
        self.w.catalog_page_info.set_text("Loading catalog...");
        self.rebuild_catalog_inspector();
        self.set_status(StatusKind::Normal, format!("Connecting to {url}..."));
        let connect_url = url.clone();
        self.dispatch(format!("Connect {url}"), move |job, _vault| {
            worker::connect(job, &connect_url, query);
        });
    }

    /// Current catalog query built from the filter bar plus pagination state.
    pub(crate) fn list_query(&self) -> ListListingsQuery {
        let state = self.state.borrow();
        let search = self.w.catalog_search.text().trim().to_string();
        ListListingsQuery {
            q: (!search.is_empty()).then_some(search),
            category: category_query(self.w.catalog_category.selected()),
            creator_id: None,
            mode: None,
            include_auto_hidden: false,
            limit: Some(state.catalog.limit),
            offset: Some(u32::try_from(state.catalog.offset).unwrap_or(u32::MAX)),
            sort: sort_choice(self.w.catalog_sort.selected()).to_sort(),
        }
    }

    /// (Re)load the catalog with the current filters. `reset_offset` restarts at page one.
    pub(crate) fn load_catalog(&self, reset_offset: bool) {
        let url = {
            let mut state = self.state.borrow_mut();
            if reset_offset {
                state.catalog.offset = 0;
            }
            state.connection.as_ref().map(|c| c.url.clone())
        };
        let Some(url) = url else {
            self.set_status(
                StatusKind::Warn,
                "Connect to a storefront before loading the catalog",
            );
            return;
        };
        let query = self.list_query();
        self.set_status(StatusKind::Normal, "Loading catalog...");
        self.dispatch(format!("Catalog {url}"), move |job, _vault| {
            worker::load_listings(job, &url, query);
        });
    }

    /// Fetch the random-samples sidecar for a sampling-enabled listing in the background.
    pub(crate) fn fetch_random_samples(&self, listing_id: &str) {
        let Some(connection) = self.state.borrow().connection.clone() else {
            return;
        };
        let label = format!("Fetch samples {listing_id}");
        if self.job_in_flight(&label) {
            return;
        }
        let url = connection.url;
        let id = listing_id.to_string();
        self.dispatch(label, move |job, _vault| {
            worker::fetch_random_samples_job(job, &url, &id);
        });
    }

    /// Run the full local verification + decryption pipeline for a listing's samples.
    pub(crate) fn verify_random_samples(&self, listing_id: &str) {
        let Some(connection) = self.state.borrow().connection.clone() else {
            return;
        };
        {
            let mut state = self.state.borrow_mut();
            if let Some(panel) = state.catalog.samples.as_mut() {
                if panel.listing_id == listing_id {
                    panel.verifying = true;
                    panel.verify_error = None;
                }
            }
        }
        self.rebuild_catalog_inspector_keep_scroll();
        let url = connection.url;
        let id = listing_id.to_string();
        self.set_status(
            StatusKind::Normal,
            format!("Verifying random samples for {id}..."),
        );
        self.dispatch(format!("Verify samples {listing_id}"), move |job, _vault| {
            worker::verify_random_samples_job(job, &url, &id);
        });
    }

    pub(crate) fn inspect_listing(&self, listing_id: &str) {
        let Some(connection) = self.state.borrow().connection.clone() else {
            return;
        };
        let label = format!("Inspect {listing_id}");
        if self.job_in_flight(&label) {
            return;
        }
        let url = connection.url;
        let id = listing_id.to_string();
        self.dispatch(label, move |job, _vault| {
            worker::inspect_listing(job, &url, &id);
        });
    }

    /// Refresh the vault snapshot and rebuild every vault-backed view.
    pub(crate) fn refresh_snapshot(&self) {
        let guard = match self.vault.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => {
                // A worker is mid-update; retry on the next tick.
                self.state.borrow_mut().snapshot_dirty = true;
                return;
            }
            Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        let snapshot = VaultSnapshot::from_vault(&guard);
        drop(guard);
        {
            let mut state = self.state.borrow_mut();
            state.snapshot = snapshot;
            state.snapshot_dirty = false;
        }
        self.rebuild_swaps_table();
        self.rebuild_vault();
        self.update_status_bar();
    }

    /// Open a swap from the vault into the Swaps tab inspector.
    pub(crate) fn open_cockpit(&self, swap: HashwickSwapBackup) {
        {
            let state = self.state.borrow();
            if let Some(cockpit) = &state.selected_swap {
                if cockpit.swap.request_id == swap.request_id {
                    return;
                }
            }
        }
        let storefront = swap.storefront_url.clone();
        let listing_id = swap.listing_id.clone();
        let request_id = swap.request_id.clone();
        {
            let mut state = self.state.borrow_mut();
            state.selected_swap = Some(SwapCockpit::new(swap));
        }
        self.rebuild_swap_inspector();
        self.w.notebook.set_current_page(Some(1));
        let same_storefront = self
            .state
            .borrow()
            .connection
            .as_ref()
            .map(|connection| connection.url == storefront)
            .unwrap_or(false);
        if same_storefront {
            self.request_sync(&request_id);
            self.inspect_listing(&listing_id);
        } else {
            self.connect_storefront(&storefront);
        }
    }

    /// Poll/advance one swap (worker job; never blocks the UI thread).
    pub(crate) fn request_sync(&self, request_id: &str) {        let storefront = {
            let mut state = self.state.borrow_mut();
            let Some(cockpit) = state.selected_swap.as_mut() else {
                return;
            };
            if cockpit.syncing || cockpit.swap.request_id != request_id {
                return;
            }
            cockpit.syncing = true;
            cockpit.last_poll = Instant::now();
            cockpit.swap.storefront_url.clone()
        };
        let request_id = request_id.to_string();
        self.dispatch(format!("Sync {request_id}"), move |job, vault| {
            worker::sync_swap_job(job, vault, &storefront, &request_id);
        });
        self.rebuild_swap_inspector();
    }

    /// Ask where to save freshly decrypted files: a native Save prompt for one file
    /// (pre-filled with the real filename), or a folder prompt for multi-file listings.
    pub(crate) fn prompt_save_staged_download(&self) {
        let pending = {
            let mut state = self.state.borrow_mut();
            state.pending_staged.take()
        };
        let Some(pending) = pending else {
            return;
        };
        let initial_folder = model::default_download_dir(&pending.listing_id)
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .map(gio::File::for_path);

        if pending.outputs.len() == 1 {
            let filename = pending.outputs[0].filename.clone();
            let dialog = gtk4::FileDialog::new();
            dialog.set_title("Save File");
            dialog.set_initial_name(Some(&filename));
            if let Some(folder) = initial_folder.as_ref() {
                dialog.set_initial_folder(Some(folder));
            }
            let shell = self.clone();
            glib::MainContext::default().spawn_local(async move {
                match dialog.save_future(Some(&shell.w.window)).await {
                    Ok(file) => {
                        let Some(path) = file.path() else {
                            shell.cancel_staged_download(pending.staging_dir);
                            return;
                        };
                        shell.set_status(
                            StatusKind::Normal,
                            format!("Saving {}...", path.display()),
                        );
                        shell.dispatch(
                            format!("Save {filename}"),
                            move |job, _vault| {
                                worker::finalize_download_job(
                                    job,
                                    pending.request_id,
                                    pending.listing_id,
                                    pending.outputs,
                                    worker::SaveTarget::SingleFile(path),
                                    pending.staging_dir,
                                );
                            },
                        );
                    }
                    Err(_cancelled) => {
                        shell.cancel_staged_download(pending.staging_dir);
                    }
                }
            });
            return;
        }

        let count = pending.outputs.len();
        let dialog = gtk4::FileDialog::new();
        dialog.set_title("Choose a Folder");
        if let Some(folder) = initial_folder.as_ref() {
            dialog.set_initial_folder(Some(folder));
        }
        let shell = self.clone();
        glib::MainContext::default().spawn_local(async move {
            match dialog.select_folder_future(Some(&shell.w.window)).await {
                Ok(folder) => {
                    let Some(path) = folder.path() else {
                        shell.cancel_staged_download(pending.staging_dir);
                        return;
                    };
                    shell.set_status(
                        StatusKind::Normal,
                        format!("Saving {count} files into {}...", path.display()),
                    );
                    shell.dispatch(
                        format!("Save {count} files"),
                        move |job, _vault| {
                            worker::finalize_download_job(
                                job,
                                pending.request_id,
                                pending.listing_id,
                                pending.outputs,
                                worker::SaveTarget::Directory(path),
                                pending.staging_dir,
                            );
                        },
                    );
                }
                Err(_cancelled) => {
                    shell.cancel_staged_download(pending.staging_dir);
                }
            }
        });
    }

    /// Drop a staged download when the save prompt is dismissed without a destination.
    fn cancel_staged_download(&self, staging_dir: PathBuf) {
        self.set_status(StatusKind::Normal, "Download cancelled; nothing was saved.");
        self.dispatch("Discard staged download".to_string(), move |job, _vault| {
            worker::cleanup_staging_job(job, staging_dir);
        });
    }

    pub(crate) fn import_receipt_file(&self, path: PathBuf, passphrase: Option<String>) {
        self.set_status(
            StatusKind::Normal,
            format!("Importing receipt {}...", path.display()),
        );
        self.dispatch("Import receipt".to_string(), move |job, vault| {
            worker::import_receipt_job(job, vault, path, passphrase);
        });
    }

    pub(crate) fn export_receipt_file(
        &self,
        request_id: &str,
        path: PathBuf,
        passphrase: Option<String>,
    ) {
        self.set_status(
            StatusKind::Normal,
            format!("Saving receipt for {request_id} to {}...", path.display()),
        );
        let request_id = request_id.to_string();
        self.dispatch(
            format!("Save receipt {request_id}"),
            move |job, vault| worker::export_receipt_job(job, vault, &request_id, path, passphrase),
        );
    }

    /// Modal passphrase prompt. `require` forces a non-empty value (receipt decryption);
    /// otherwise an empty entry exports a plain receipt.
    pub(crate) fn prompt_passphrase(
        &self,
        title: &str,
        require: bool,
        on_done: impl Fn(Option<String>) + 'static,
    ) {
        let window = gtk4::Window::new();
        window.set_title(Some(title));
        window.set_transient_for(Some(&self.w.window));
        window.set_modal(true);
        window.set_resizable(false);

        let content = gtk4::Box::new(gtk4::Orientation::Vertical, 10);
        content.set_margin_top(14);
        content.set_margin_bottom(14);
        content.set_margin_start(16);
        content.set_margin_end(16);
        let hint = gtk4::Label::new(Some(if require {
            "Enter the passphrase this receipt was encrypted with."
        } else {
            "Optional passphrase — leave empty to save a plain receipt."
        }));
        hint.set_halign(gtk4::Align::Start);
        hint.add_css_class("hw-hint");
        content.append(&hint);

        let entry = gtk4::Entry::new();
        entry.set_visibility(false);
        entry.set_hexpand(true);
        content.append(&entry);

        let buttons = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        buttons.set_halign(gtk4::Align::End);
        let cancel = gtk4::Button::with_label("Cancel");
        let ok = gtk4::Button::with_label("OK");
        ok.add_css_class("suggested-action");
        buttons.append(&cancel);
        buttons.append(&ok);
        content.append(&buttons);
        window.set_child(Some(&content));

        if require {
            ok.set_sensitive(false);
            let ok_button = ok.clone();
            entry.buffer().connect_text_notify(move |buffer| {
                ok_button.set_sensitive(!buffer.text().trim().is_empty());
            });
        }

        let entry_buffer = entry.buffer().clone();
        let on_done = std::rc::Rc::new(on_done);
        let window_for_ok = window.clone();
        let on_done_ok = on_done.clone();
        ok.connect_clicked(move |_| {
            let passphrase = entry_buffer.text().to_string();
            window_for_ok.close();
            on_done_ok(Some(passphrase));
        });
        let window_for_cancel = window.clone();
        let on_done_cancel = on_done.clone();
        cancel.connect_clicked(move |_| {
            window_for_cancel.close();
            on_done_cancel(None);
        });
        // Enter confirms when the value is acceptable (the OK button handles the rest).
        entry.connect_activate(move |_| {
            if ok.is_sensitive() {
                ok.emit_clicked();
            }
        });

        window.present();
        entry.grab_focus();
    }

    /// Native open-file dialog for a `.hashwick-receipt`.
    pub(crate) fn pick_and_import_receipt(&self) {
        let dialog = gtk4::FileDialog::new();
        dialog.set_title("Import Receipt...");
        let shell = self.clone();
        glib::MainContext::default().spawn_local(async move {
            match dialog.open_future(Some(&shell.w.window)).await {
                Ok(file) => {
                    if let Some(path) = file.path() {
                        shell.import_receipt_file(path, None);
                    }
                }
                Err(_cancelled) => {}
            }
        });
    }

    /// Native save-file dialog writing a receipt for the swap selected in the Swaps tab,
    /// with an optional passphrase prompt (empty = plain receipt).
    pub(crate) fn save_selected_receipt(&self) {
        let Some(cockpit) = self.state.borrow().selected_swap.clone() else {
            self.set_status(
                StatusKind::Warn,
                "Select a swap in the Swaps tab before saving a receipt",
            );
            return;
        };
        let listing_title = cockpit.swap.listing_title.clone();
        let request_id = cockpit.swap.request_id.clone();
        let export_default = model::default_export_path(&cockpit.swap.listing_id);
        let file_name = export_default
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "receipt.hashwick-receipt".to_string());
        let dialog = gtk4::FileDialog::new();
        dialog.set_title("Save Receipt...");
        dialog.set_initial_name(Some(&file_name));
        if let Some(parent) = export_default
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
        {
            let folder = gio::File::for_path(parent);
            dialog.set_initial_folder(Some(&folder));
        }
        let shell = self.clone();
        glib::MainContext::default().spawn_local(async move {
            match dialog.save_future(Some(&shell.w.window)).await {
                Ok(file) => {
                    let Some(path) = file.path() else {
                        return;
                    };
                    // Optional passphrase: empty keeps the receipt plain JSON.
                    let shell_for_prompt = shell.clone();
                    let path = path.clone();
                    let request_id_prompt = request_id.clone();
                    shell.prompt_passphrase(
                        &format!("Passphrase for “{listing_title}”"),
                        false,
                        move |passphrase| {
                            if let Some(passphrase) = passphrase {
                                shell_for_prompt.export_receipt_file(
                                    &request_id_prompt,
                                    path.clone(),
                                    Some(passphrase),
                                );
                            }
                        },
                    );
                }
                Err(_cancelled) => {}
            }
        });
    }

    pub(crate) fn update_status_bar(&self) {
        let (host, chain, helper, helper_class, vault, jobs) = {
            let state = self.state.borrow();
            let connection = state.connection.as_ref();
            let host = connection
                .map(|c| model::storefront_host(&c.url))
                .unwrap_or_else(|| "Not connected".to_string());
            let chain = connection
                .map(|c| theme::chain_network_label(c.info.chain, c.info.network))
                .unwrap_or_else(|| "No chain".to_string());
            let ready = connection.map(Connection::chain_helper_ready);
            let helper = match ready {
                Some(true) => "Chain Helper: Ready".to_string(),
                Some(false) => "Chain Helper: Unavailable".to_string(),
                None => "Chain Helper: Unknown".to_string(),
            };
            let helper_class = match ready {
                Some(true) => "hw-ok",
                _ => "hw-bad",
            };
            let vault = format!("Vault: {} swaps", state.snapshot.swaps.len());
            (host, chain, helper, helper_class, vault, state.jobs.len())
        };
        self.w.status_host.set_text(&host);
        self.w.status_chain.set_text(&chain);
        self.w.status_helper.set_text(&helper);
        for class in ["hw-ok", "hw-bad"] {
            self.w.status_helper.remove_css_class(class);
        }
        if !helper_class.is_empty() {
            self.w.status_helper.add_css_class(helper_class);
        }
        self.w.status_vault.set_text(&vault);
        if jobs > 0 {
            self.w.spinner.start();
        } else {
            self.w.spinner.stop();
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Filter bar mappings (kept pure so the UI code stays declarative)
// ---------------------------------------------------------------------------------------------

fn category_query(selected: u32) -> Option<String> {
    match selected {
        0 => None,
        1 => Some("Music".to_string()),
        2 => Some("Books & Zines".to_string()),
        3 => Some("Software".to_string()),
        4 => Some("Datasets".to_string()),
        5 => Some("Audio & Samples".to_string()),
        6 => Some("Video".to_string()),
        _ => Some("Other".to_string()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SortChoice {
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

fn sort_choice(selected: u32) -> SortChoice {
    match selected {
        1 => SortChoice::Newest,
        2 => SortChoice::PriceAsc,
        3 => SortChoice::PriceDesc,
        _ => SortChoice::Default,
    }
}

// ---------------------------------------------------------------------------------------------
// Main-loop worker event drain + auto-poll
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct RebuildFlags {
    catalog_table: bool,
    catalog_inspector: bool,
    swap_inspector: bool,
    vault: bool,
    status: bool,
}

fn drain(shell: &Shell, rx: &Receiver<WorkerMessage>) -> glib::ControlFlow {
    let mut flags = RebuildFlags::default();
    let mut jobs_changed = false;

    // Refresh the vault snapshot when a worker mutated it.
    if shell.state.borrow().snapshot_dirty {
        shell.refresh_snapshot();
        flags.vault = true;
    }

    // Auto-poll the selected swap every 5s until it reaches a terminal state.
    let due_sync = {
        let mut state = shell.state.borrow_mut();
        state
            .selected_swap
            .as_mut()
            .filter(|cockpit| {
                !cockpit.syncing
                    && !cockpit.is_terminal()
                    && cockpit.last_poll.elapsed() >= Duration::from_secs(5)
            })
            .map(|cockpit| {
                cockpit.syncing = true;
                cockpit.last_poll = Instant::now();
                (
                    cockpit.swap.request_id.clone(),
                    cockpit.swap.storefront_url.clone(),
                )
            })
    };
    if let Some((request_id, storefront)) = due_sync {
        shell.dispatch(format!("Sync {request_id}"), move |job, vault| {
            worker::sync_swap_job(job, vault, &storefront, &request_id);
        });
        flags.swap_inspector = true;
    }

    // Drain every completed worker message.
    while let Ok(message) = rx.try_recv() {
        let job_id = message.job_id;
        match message.event {
            WorkerEvent::Finished => {
                let label = {
                    let mut state = shell.state.borrow_mut();
                    state.jobs.remove(&job_id)
                };
                jobs_changed = true;
                if let Some(label) = label.as_deref() {
                    if label.starts_with("Sync") {
                        if let Some(cockpit) = shell.state.borrow_mut().selected_swap.as_mut() {
                            cockpit.syncing = false;
                        }
                        flags.swap_inspector = true;
                    }
                }
            }
            event => handle_event(shell, event, &mut flags),
        }
    }

    if flags.catalog_table {
        shell.rebuild_catalog_table();
    }
    if flags.catalog_inspector {
        shell.rebuild_catalog_inspector_keep_scroll();
    }
    if flags.swap_inspector {
        shell.rebuild_swap_inspector();
    }
    if flags.vault {
        shell.rebuild_vault();
    }
    if jobs_changed || flags.status || flags.vault {
        shell.update_status_bar();
    }

    glib::ControlFlow::Continue
}

fn handle_event(shell: &Shell, event: WorkerEvent, flags: &mut RebuildFlags) {
    match event {
        WorkerEvent::Connected {
            url,
            info,
            api_version,
            chain_helper_ready,
        } => {
            let name = info.name.clone();
            let follow = {
                let mut state = shell.state.borrow_mut();
                state.connection = Some(Connection {
                    url: url.clone(),
                    info,
                    api_version,
                    chain_helper_ready,
                });
                state
                    .selected_swap
                    .as_ref()
                    .filter(|cockpit| cockpit.swap.storefront_url == url)
                    .map(|cockpit| {
                        (
                            cockpit.swap.request_id.clone(),
                            cockpit.swap.listing_id.clone(),
                        )
                    })
            };
            shell.w.url_entry.set_text(&url);
            shell.set_status(StatusKind::Ok, format!("Connected to {name}"));
            flags.vault = true;
            flags.status = true;
            if let Some((request_id, listing_id)) = follow {
                shell.request_sync(&request_id);
                shell.inspect_listing(&listing_id);
            }
        }
        WorkerEvent::ListingsLoaded(page) => {
            let total = page.total;
            let count = page.listings.len();
            {
                let mut state = shell.state.borrow_mut();
                state.catalog.offset = page.offset;
                state.catalog.page = Some(page);
            }
            flags.catalog_table = true;
            shell.set_status(
                StatusKind::Ok,
                format!("Catalog: {count} verified listing(s) of {total} total"),
            );
        }
        WorkerEvent::ListingInspected(verified) => {
            let listing_id = verified.listing.listing_id.clone();
            let ok = verified.signature_verified;
            let (swap_match, fetch_samples) = {
                let mut state = shell.state.borrow_mut();
                if let Some(cockpit) = state.selected_swap.as_mut() {
                    if cockpit.swap.listing_id == listing_id {
                        cockpit.listing_verified = Some(ok);
                    }
                }
                if state.catalog.selected_listing.as_deref() != Some(listing_id.as_str()) {
                    state.catalog.selected_listing = Some(listing_id.clone());
                }
                // Reset (or initialize) the Random Samples panel state for this listing and
                // fetch the sidecar in the background when the listing enables sampling.
                let fetch_samples = verified
                    .listing
                    .signed_listing
                    .body
                    .random_sampling
                    .is_some();
                if fetch_samples {
                    let existing = state
                        .catalog
                        .samples
                        .as_ref()
                        .map(|panel| panel.listing_id == listing_id)
                        .unwrap_or(false);
                    if !existing {
                        state.catalog.samples =
                            Some(RandomSamplesPanelState::new(&listing_id));
                    }
                } else {
                    state.catalog.samples = None;
                }
                state.catalog.inspected.value = Some(verified);
                state.catalog.inspected.revision += 1;
                let swap_match = state
                    .selected_swap
                    .as_ref()
                    .map(|cockpit| cockpit.swap.listing_id == listing_id)
                    .unwrap_or(false);
                (swap_match, fetch_samples)
            };
            flags.catalog_inspector = true;
            if swap_match {
                flags.swap_inspector = true;
            }
            if fetch_samples {
                shell.fetch_random_samples(&listing_id);
            }
            shell.set_status(
                if ok { StatusKind::Ok } else { StatusKind::Bad },
                format!(
                    "Listing {listing_id}: ML-DSA-65 signature {}",
                    if ok { "verified" } else { "failed" }
                ),
            );
        }
        WorkerEvent::PurchaseStarted(swap) => {
            let listing_id = swap.listing_id.clone();
            let request_id = swap.request_id.clone();
            shell.state.borrow_mut().snapshot_dirty = true;
            shell.set_status(
                StatusKind::Ok,
                format!("Purchase request {request_id} created"),
            );
            shell.open_cockpit(swap);
            shell.inspect_listing(&listing_id);
        }
        WorkerEvent::SwapSynced {
            request_id,
            update,
            updated_swap,
        } => {
            let unlocked = update.unlocked();
            let funding_submitted = update.funding_submitted;
            {
                let mut state = shell.state.borrow_mut();
                if let Some(cockpit) = state.selected_swap.as_mut() {
                    if cockpit.swap.request_id == request_id {
                        cockpit.syncing = false;
                        cockpit.last_poll = Instant::now();
                        cockpit.update = Some(update);
                        cockpit.swap = updated_swap;
                        cockpit.revision += 1;
                    }
                }
                state.snapshot_dirty = true;
            }
            flags.swap_inspector = true;
            if unlocked {
                shell.set_status(
                    StatusKind::Ok,
                    format!("Swap {request_id} unlocked: K_master verified against h_master"),
                );
            } else if funding_submitted {
                shell.set_status(
                    StatusKind::Ok,
                    format!(
                        "Escrow funding detected for {request_id}; waiting for the seller claim"
                    ),
                );
            }
        }
        WorkerEvent::SwapCancelled { request_id, record } => {
            {
                let mut state = shell.state.borrow_mut();
                if let Some(cockpit) = state.selected_swap.as_mut() {
                    if cockpit.swap.request_id == request_id {
                        cockpit.cancelled = true;
                        cockpit.syncing = false;
                    }
                }
            }
            flags.swap_inspector = true;
            shell.set_status(
                StatusKind::Warn,
                format!("Request {request_id} cancelled (status {:?})", record.status),
            );
        }
        WorkerEvent::FilesDecrypted {
            request_id,
            listing_id,
            outputs,
            staging_dir,
        } => {
            let count = outputs.len();
            {
                let mut state = shell.state.borrow_mut();
                state.pending_staged = Some(PendingStagedDownload {
                    request_id,
                    listing_id,
                    outputs,
                    staging_dir,
                });
            }
            shell.set_status(
                StatusKind::Normal,
                format!("Decrypted {count} file(s); choose where to save..."),
            );
            shell.prompt_save_staged_download();
        }
        WorkerEvent::FilesSaved {
            request_id,
            listing_id,
            outputs,
        } => {
            let count = outputs.len();
            let first_path = outputs
                .first()
                .map(|output| output.path.display().to_string())
                .unwrap_or_default();
            {
                let mut state = shell.state.borrow_mut();
                if let Some(id) = request_id.as_deref() {
                    if let Some(cockpit) = state.selected_swap.as_mut() {
                        if cockpit.swap.request_id == id {
                            cockpit.outputs = outputs;
                        }
                    }
                }
            }
            flags.swap_inspector = true;
            let message = if count == 1 {
                format!("Saved {first_path} (SHA-256 verified)")
            } else {
                format!("Saved {count} verified file(s) for listing {listing_id}")
            };
            shell.set_status(StatusKind::Ok, message);
        }
        WorkerEvent::RefundCompleted {
            result,
            updated_swap,
        } => {
            let request_id = result.request_id.clone();
            let dry_run = result.dry_run;
            {
                let mut state = shell.state.borrow_mut();
                if let Some(cockpit) = state.selected_swap.as_mut() {
                    if cockpit.swap.request_id == request_id {
                        cockpit.refund = Some(result);
                        cockpit.swap = updated_swap;
                        cockpit.revision += 1;
                    }
                }
                state.snapshot_dirty = true;
            }
            flags.swap_inspector = true;
            shell.set_status(
                StatusKind::Ok,
                format!(
                    "{} for {request_id}",
                    if dry_run {
                        "Dry-run refund signed locally"
                    } else {
                        "Refund broadcast"
                    }
                ),
            );
        }
        WorkerEvent::CreatorPinned(pinned) => {
            {
                let mut state = shell.state.borrow_mut();
                state.snapshot_dirty = true;
                state.catalog.inspected.revision += 1;
            }
            shell.set_status(
                StatusKind::Ok,
                format!(
                    "Pinned creator {} ({}) key {}",
                    pinned.creator_name, pinned.creator_id, pinned.public_key_sha256
                ),
            );
        }
        WorkerEvent::CreatorUnpinned(creator_id) => {
            {
                let mut state = shell.state.borrow_mut();
                state.snapshot_dirty = true;
                state.catalog.inspected.revision += 1;
            }
            shell.set_status(StatusKind::Normal, format!("Unpinned creator {creator_id}"));
        }
        WorkerEvent::SwapImported(swap) => {
            shell.state.borrow_mut().snapshot_dirty = true;
            shell.set_status(
                StatusKind::Ok,
                format!("Imported swap {} ({})", swap.request_id, swap.listing_title),
            );
            shell.open_cockpit(swap);
        }
        WorkerEvent::SwapExported { request_id, path } => {
            shell.set_status(
                StatusKind::Ok,
                format!("Saved receipt for {request_id} to {}", path.display()),
            );
        }
        WorkerEvent::PassphraseRequired { path } => {
            shell.set_status(
                StatusKind::Normal,
                format!("Receipt {} is passphrase-encrypted.", path.display()),
            );
            let shell_for_prompt = shell.clone();
            shell.prompt_passphrase("Receipt Passphrase", true, move |passphrase| {
                if let Some(passphrase) = passphrase {
                    let path = path.clone();
                    shell_for_prompt.import_receipt_file(path, Some(passphrase));
                }
            });
        }
        WorkerEvent::RandomSamplesFetched { listing_id, result } => {
            {
                let mut state = shell.state.borrow_mut();
                if let Some(panel) = state.catalog.samples.as_mut() {
                    if panel.listing_id == listing_id {
                        match result {
                            Ok(response) => {
                                panel.anchor = Some(response.anchor_block);
                                panel.sample_set_present = response.sample_set.is_some();
                                panel.fetch_note = None;
                            }
                            Err(note) => {
                                panel.anchor = None;
                                panel.sample_set_present = false;
                                panel.fetch_note = Some(note);
                            }
                        }
                        state.catalog.inspected.revision += 1;
                    }
                }
            }
            flags.catalog_inspector = true;
        }
        WorkerEvent::RandomSamplesVerified { listing_id, result } => {
            let message = match result {
                Ok(verified) => {
                    let count = verified.samples.len();
                    let mut state = shell.state.borrow_mut();
                    if let Some(panel) = state.catalog.samples.as_mut() {
                        if panel.listing_id == listing_id {
                            panel.verifying = false;
                            panel.verify_error = None;
                            panel.verified = Some(Arc::new(*verified));
                            state.catalog.inspected.revision += 1;
                        }
                    }
                    flags.catalog_inspector = true;
                    Some(format!(
                        "Random samples verified locally ({count} sample(s))"
                    ))
                }
                Err(error) => {
                    let mut state = shell.state.borrow_mut();
                    if let Some(panel) = state.catalog.samples.as_mut() {
                        if panel.listing_id == listing_id {
                            panel.verifying = false;
                            panel.verify_error = Some(error.clone());
                            state.catalog.inspected.revision += 1;
                        }
                    }
                    flags.catalog_inspector = true;
                    Some(error)
                }
            };
            if let Some(message) = message {
                let kind = if shell
                    .state
                    .borrow()
                    .catalog
                    .samples
                    .as_ref()
                    .and_then(|panel| panel.verified.as_ref())
                    .is_some()
                {
                    StatusKind::Ok
                } else {
                    StatusKind::Bad
                };
                shell.set_status(kind, message);
            }
        }
        WorkerEvent::Error { context, message } => {
            if context == "Sync swap" {
                if let Some(cockpit) = shell.state.borrow_mut().selected_swap.as_mut() {
                    cockpit.syncing = false;
                }
                flags.swap_inspector = true;
            }
            if context == "Connect" {
                shell
                    .w
                    .catalog_page_info
                    .set_text("Connection failed. Check the storefront URL.");
            }
            shell.set_status(StatusKind::Bad, format!("{context}: {message}"));
        }
        // `Finished` is intercepted by the drain loop before events reach this handler.
        WorkerEvent::Finished => {}
    }
}

// ---------------------------------------------------------------------------------------------
// Shared render helpers used by the tab modules
// ---------------------------------------------------------------------------------------------

impl Shell {
    /// Render the creator TOFU pin state into `parent` and return the pin action, if any.
    pub(crate) fn render_pin_state(
        &self,
        parent: &gtk4::Box,
        pins: &BTreeMap<String, PinnedCreator>,
        creator_id: &str,
        creator_public_key_hex: &str,
    ) -> PinUiState {
        match model::pin_state_for(pins, creator_id, creator_public_key_hex) {
            PinCheckResult::Matches => {
                parent.append(&common::pill("Pinned: key matches", "hw-pill-ok"));
                PinUiState::Pinned
            }
            PinCheckResult::NotPinned => {
                let hint = common::hint(
                    "Not pinned. Pinning alerts you if this creator's key changes.",
                );
                parent.append(&hint);
                PinUiState::NotPinned
            }
            PinCheckResult::Mismatch {
                pinned_sha256,
                actual_sha256,
            } => {
                parent.append(&common::pill(
                    "Warning: creator key changed since it was pinned",
                    "hw-pill-bad",
                ));
                common::kv_row(parent, "Pinned SHA-256", &pinned_sha256, true, true);
                common::kv_row(parent, "Current SHA-256", &actual_sha256, true, true);
                PinUiState::Mismatch
            }
        }
    }
}

/// TOFU pin state needed by the catalog inspector to render its Pin/Trust button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PinUiState {
    Pinned,
    NotPinned,
    Mismatch,
}

impl Shell {
    /// Chain and atomic units of the connected storefront (defaults for offline viewing).
    pub(crate) fn chain_context(&self) -> (HashwickChain, u64) {
        let state = self.state.borrow();
        match state.connection.as_ref() {
            Some(connection) => (connection.chain(), connection.per_coin()),
            None => (
                HashwickChain::Bch,
                theme::atomic_units_per_coin(HashwickChain::Bch),
            ),
        }
    }

    /// Listing-status guards shared by the catalog inspector (delisted / paused / unverified).
    pub(crate) fn listing_guard(&self, verified: &VerifiedListing) -> Option<String> {
        if verified.listing.status == ListingStatus::Delisted {
            return Some("This listing has been delisted.".to_string());
        }
        if !verified.signature_verified {
            return Some(
                "Signature verification failed; buying is disabled for safety.".to_string(),
            );
        }
        if verified.listing.auto_hidden {
            return Some(
                "This listing is paused while the seller is away. Check back soon.".to_string(),
            );
        }
        None
    }
}
