//! `hashwick-qt`: native Qt6 Hashwick buyer client (CXX-Qt port of the GTK4 desktop app).
//!
//! The Rust `Backend` QObject owns the vault and spawns one background thread per
//! operation; the hand-written Qt Widgets UI in `src/qt/` only renders JSON payloads
//! emitted over signals and calls back through invokables. See `src/bridge.rs`.

mod backend;
mod bridge;
mod model;
mod qr;
mod theme;

use std::ffi::CString;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use cxx_qt::CxxQtType;
use hashwick_client::BuyerVault;

use bridge::ffi;

const USAGE: &str = "\
Hashwick - native desktop client for verified, post-quantum digital goods

USAGE:
    hashwick-qt [--vault <PATH>] [--storefront <URL>]

OPTIONS:
    --vault <PATH>        Buyer vault JSON file (default: OS config dir or $HASHWICK_VAULT_PATH)
    --storefront <URL>    Storefront to connect to on launch
    -h, --help            Print this help
";

#[derive(Debug, Default)]
struct Args {
    vault: Option<PathBuf>,
    storefront: Option<String>,
}

fn parse_args() -> Result<Args, String> {
    let mut args = std::env::args().skip(1);
    let mut parsed = Args::default();
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--vault" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--vault requires a file path".to_string())?;
                parsed.vault = Some(PathBuf::from(value));
            }
            "--storefront" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--storefront requires a URL".to_string())?;
                parsed.storefront = Some(value);
            }
            "-h" | "--help" => {
                print!("{USAGE}");
                std::process::exit(0);
            }
            other => {
                if let Some(value) = other.strip_prefix("--vault=") {
                    parsed.vault = Some(PathBuf::from(value));
                } else if let Some(value) = other.strip_prefix("--storefront=") {
                    parsed.storefront = Some(value.to_string());
                } else {
                    return Err(format!("unknown argument '{other}' (try --help)"));
                }
            }
        }
    }
    Ok(parsed)
}

/// Referencing a `cxx_qt_lib` type here is load-bearing: without it Cargo drops the
/// (otherwise unused) `cxx_qt_lib` rlib and its generated C++ archive from the link
/// line, leaving `cxx_qt_init_crate_cxx_qt_lib` undefined.
#[allow(dead_code)]
fn keep_cxx_qt_lib_linked() {
    let _ = core::mem::size_of::<cxx_qt_lib::QString>();
}

fn main() {
    // Registers the cxx-qt-lib types with the Qt meta-object system (required by the
    // generated C++ initializers at link time).
    cxx_qt::init_crate!(cxx_qt_lib);

    let args = match parse_args() {
        Ok(args) => args,
        Err(error) => {
            eprintln!("error: {error}");
            std::process::exit(2);
        }
    };

    let vault_path = args.vault.unwrap_or_else(BuyerVault::default_path);
    let vault = match BuyerVault::load_or_create(vault_path.clone()) {
        Ok(vault) => vault,
        Err(error) => {
            eprintln!(
                "error: failed to open vault {}: {error}",
                vault_path.display()
            );
            std::process::exit(1);
        }
    };

    // CXX-Qt backend object carrying the (thread-safe) vault handle. It must outlive
    // the Qt event loop, so it stays bound here until `hw_exec` returns.
    // CXX-Qt does not expose a Rust-side `Backend::new()` for this shape, so the
    // object is created by a tiny C++ factory and kept alive until the event loop ends.
    // SAFETY: the C++ factory returns a fresh heap Backend owned by this function.
    let backend_ptr = unsafe { ffi::hw_create_backend() };
    {
        let backend_pin =
            unsafe { Pin::new_unchecked(&mut *(backend_ptr as *mut ffi::Backend)) };
        let mut rust = backend_pin.rust_mut();
        rust.vault = Some(Arc::new(Mutex::new(vault)));
        rust.vault_path = vault_path;
        rust.initial_url = args.storefront;
    }

    // QApplication needs a writable, NUL-terminated argv that outlives the call.
    let mut argv_storage: Vec<CString> = std::env::args_os()
        .map(|arg| CString::new(arg.to_string_lossy().into_owned()).unwrap_or_default())
        .collect();
    if argv_storage.is_empty() {
        argv_storage.push(CString::new("hashwick-qt").expect("static argv"));
    }
    let mut argv: Vec<*mut std::ffi::c_char> =
        argv_storage.iter().map(|arg| arg.as_ptr() as *mut std::ffi::c_char).collect();
    argv.push(std::ptr::null_mut());
    let mut argc = (argv.len() - 1) as i32;

    // SAFETY: argc/argv storage outlives the application; backend_ptr stays valid
    // until after hw_exec returns and is then deleted exactly once.
    let application =
        unsafe { ffi::hw_create_application(&mut argc, argv.as_mut_ptr() as *mut *mut u8) };
    let _window = unsafe { ffi::hw_show_main_window(backend_ptr) };
    let code = unsafe { ffi::hw_exec(application) };
    unsafe { ffi::hw_delete_backend(backend_ptr) };
    std::process::exit(code);
}
