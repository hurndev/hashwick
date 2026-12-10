//! CXX-Qt bridge: the Rust `Backend` QObject (all Hashwick domain logic) plus the tiny
//! C++ application bootstrap. The Qt Widgets UI itself is hand-written C++
//! (`src/qt/main_window.cpp`); it talks to this object purely through its signals and
//! invokables, passing JSON payloads (`QString`) for the table/inspector models.
//!
//! Signal/invokable names are intentionally left in snake_case: CXX-Qt preserves the
//! Rust names in the Qt meta-object by default, and the C++ side connects/invokes by
//! those exact names.

pub use crate::backend::BackendRust;

#[cxx_qt::bridge(namespace = "hashwick_qt")]
pub mod ffi {
    #[namespace = ""]
    unsafe extern "C++" {
        include!(<QApplication>);
        include!(<QMainWindow>);
        include!(<QObject>);

        type QApplication;
        type QMainWindow;
        #[cxx_name = "QObject"]
        type QObjectOpaque;
    }

    unsafe extern "C++" {
        include!("qt_app.h");

        unsafe fn hw_create_application(argc: *mut i32, argv: *mut *mut u8) -> *mut QApplication;
        unsafe fn hw_exec(application: *mut QApplication) -> i32;
        unsafe fn hw_show_main_window(backend: *mut QObjectOpaque) -> *mut QMainWindow;
        unsafe fn hw_create_backend() -> *mut QObjectOpaque;
        unsafe fn hw_delete_backend(backend: *mut QObjectOpaque);
    }

    extern "RustQt" {
        #[qobject]
        type Backend = super::BackendRust;

        // -- lifecycle -------------------------------------------------------------
        #[qinvokable]
        fn initialize(self: Pin<&mut Self>);

        // -- storefront / catalog ----------------------------------------------------
        #[qinvokable]
        fn connect_storefront(self: Pin<&mut Self>, url: String);
        #[qinvokable]
        fn refresh_listings(
            self: Pin<&mut Self>,
            reset_offset: bool,
            search: String,
            category_index: i32,
            sort_index: i32,
        );
        #[qinvokable]
        fn next_page(self: Pin<&mut Self>);
        #[qinvokable]
        fn prev_page(self: Pin<&mut Self>);
        #[qinvokable]
        fn select_listing(self: Pin<&mut Self>, listing_id: String);
        #[qinvokable]
        fn start_purchase(
            self: Pin<&mut Self>,
            listing_id: String,
            mode: String,
            quantity: i32,
            pwyw_extra: String,
            change_address: String,
        );
        #[qinvokable]
        fn cancel_request(self: Pin<&mut Self>, request_id: String);

        // -- random samples ------------------------------------------------------------
        #[qinvokable]
        fn fetch_samples(self: Pin<&mut Self>, listing_id: String);
        #[qinvokable]
        fn verify_samples(self: Pin<&mut Self>, listing_id: String);
        #[qinvokable]
        fn save_sample(self: Pin<&mut Self>, index: i32, dest_path: String);
        #[qinvokable]
        fn open_sample(self: Pin<&mut Self>, index: i32);

        // -- creator pins ---------------------------------------------------------------
        #[qinvokable]
        fn pin_creator(self: Pin<&mut Self>, creator_id: String);
        #[qinvokable]
        fn unpin_creator(self: Pin<&mut Self>, creator_id: String);

        // -- swaps ----------------------------------------------------------------------
        #[qinvokable]
        fn select_swap(self: Pin<&mut Self>, request_id: String);
        #[qinvokable]
        fn sync_swap(self: Pin<&mut Self>, request_id: String);
        #[qinvokable]
        fn decrypt_swap(self: Pin<&mut Self>, request_id: String);
        #[qinvokable]
        fn download_free(self: Pin<&mut Self>, listing_id: String);
        #[qinvokable]
        fn save_download_file(
            self: Pin<&mut Self>,
            staging_dir: String,
            staged_name: String,
            target_path: String,
        );
        #[qinvokable]
        fn save_download_zip(self: Pin<&mut Self>, staging_dir: String, target_path: String);
        #[qinvokable]
        fn cancel_download(self: Pin<&mut Self>, staging_dir: String);
        #[qinvokable]
        fn refund_swap(
            self: Pin<&mut Self>,
            request_id: String,
            refund_address: String,
            dry_run: bool,
        );

        // -- backup / vault ---------------------------------------------------------------
        #[qinvokable]
        fn export_receipt(
            self: Pin<&mut Self>,
            request_id: String,
            path: String,
            passphrase: String,
        );
        #[qinvokable]
        fn import_receipt(self: Pin<&mut Self>, path: String, passphrase: String);
        #[qinvokable]
        fn save_storefront(self: Pin<&mut Self>, url: String);
        #[qinvokable]
        fn remove_storefront(self: Pin<&mut Self>, url: String);
        #[qinvokable]
        fn refresh_vault(self: Pin<&mut Self>);

        // -- signals ----------------------------------------------------------------------
        #[qsignal]
        fn status_changed(self: Pin<&mut Self>, message: String, kind: String);
        #[qsignal]
        fn busy_changed(self: Pin<&mut Self>, active_jobs: i32);
        #[qsignal]
        fn connection_changed(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn listings_changed(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn inspector_changed(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn swaps_changed(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn swap_inspector_changed(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn vault_changed(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn purchase_started(self: Pin<&mut Self>, request_id: String);
        #[qsignal]
        fn qr_changed(self: Pin<&mut Self>, width: i32, height: i32, rgba_base64: String);
        #[qsignal]
        fn passphrase_required(self: Pin<&mut Self>, path: String);
        #[qsignal]
        fn file_open_requested(self: Pin<&mut Self>, path: String);
        #[qsignal]
        fn download_ready(self: Pin<&mut Self>, json: String);
        #[qsignal]
        fn download_progress(self: Pin<&mut Self>, json: String);
    }

    impl cxx_qt::Threading for Backend {}
    impl cxx_qt::Initialize for Backend {}
}
