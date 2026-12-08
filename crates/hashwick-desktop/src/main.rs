//! `hashwick-desktop`: native GTK4 Hashwick buyer client (Bitcoin-Qt / Electrum style).
//!
//! All storefront I/O, cryptographic verification, and disk writes run on background worker
//! threads; the GTK main loop only owns the window, the vault handle, and the UI state.

#![forbid(unsafe_code)]
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod model;
mod qr;
mod rows;
mod theme;
mod ui;
mod worker;

use std::path::PathBuf;

use gtk4::glib;
use gtk4::prelude::*;
use hashwick_client::BuyerVault;

const USAGE: &str = "\
Hashwick - native desktop client for verified, post-quantum digital goods

USAGE:
    hashwick-desktop [--vault <PATH>] [--storefront <URL>]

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

fn main() -> glib::ExitCode {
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

    let app = ui::HashwickDesktop::application();
    glib::set_application_name("Hashwick");
    app.connect_activate(move |app| {
        ui::HashwickDesktop::build(app, vault.clone(), args.storefront.clone());
    });

    // GTK must not see Hashwick's own CLI flags; run with a clean argument vector.
    app.run_with_args(&["hashwick-desktop"])
}
