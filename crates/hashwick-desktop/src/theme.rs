//! Hashwick desktop visual language: light native GTK chrome with a restrained accent
//! palette taken from `apps/web/src/index.css`, crisp 1px borders, compact desktop density,
//! and monospace rendering for hashes, addresses and amounts.
//!
//! Light mode is forced: `gtk-application-prefer-dark-theme` is explicitly set to false.

use gtk4::gdk;
use gtk4::prelude::*;
use hashwick_protocol::{HashwickChain, HashwickNetwork};

/// Hashwick accent (web `--hw-accent`).
pub const ACCENT: &str = "#6A35FF";
/// Accent hover (web `--hw-accent-hover`).
pub const ACCENT_HOVER: &str = "#5724E6";
/// Subtle accent selection (web `--hw-accent-soft`).
pub const ACCENT_SOFT: &str = "#EDE6FF";
/// Verified green (web `--hw-verified`).
pub const VERIFIED: &str = "#0FB57F";
/// Soft verified background (web `--hw-verified-soft`).
pub const VERIFIED_SOFT: &str = "#DFF8EF";
/// Warning amber (web `--hw-warning`).
pub const WARNING: &str = "#A16207";
/// Soft warning background (web `--hw-warning-soft`).
pub const WARNING_SOFT: &str = "#FEF3C7";

/// Atomic units in one BCH (sats).
pub const SATS_PER_BCH: u64 = 100_000_000;
/// Atomic units in one KAS (sompi).
pub const SOMPI_PER_KAS: u64 = 100_000_000;

/// Restrained light-mode stylesheet built from the Hashwick brand palette. The wordmark font
/// itself is registered separately at window realize (see `common::register_brand_font`).
fn css() -> String {
    format!(
        "
@define-color hw_accent {ACCENT};
@define-color hw_accent_hover {ACCENT_HOVER};
@define-color hw_accent_soft {ACCENT_SOFT};
@define-color hw_verified {VERIFIED};
@define-color hw_verified_soft {VERIFIED_SOFT};
@define-color hw_warning {WARNING};
@define-color hw_warning_soft {WARNING_SOFT};
@define-color hw_danger #B42318;
@define-color hw_danger_soft #FDE8E8;
@define-color hw_muted #6E6A85;

/* Classic flat toolbar strip. */
.hw-toolbar {{
    background-color: #F7F6FB;
    border-bottom: 1px solid #D8D4E8;
    padding: 4px 8px;
}}
.hw-brand {{
    font-family: 'Unbounded', sans-serif;
    color: #140a33;
    font-size: 1.15em;
    font-weight: 700;
    letter-spacing: -0.03em;
}}

/* Compact native status bar strip. */
.hw-statusbar {{
    background-color: #F7F6FB;
    border-top: 1px solid #D8D4E8;
    padding: 2px 8px;
}}
.hw-status-label {{ color: @hw_muted; }}

/* Group-box section headers inside frames. */
frame > label {{
    font-weight: 700;
    color: @hw_accent_hover;
    font-size: 1.0em;
}}

/* Crisp 1px flat frames. */
frame {{ border-radius: 0; }}

/* Larger inspector heading. */
.hw-heading {{
    font-size: 11pt;
    font-weight: 700;
}}

/* Right-hand listing inspector: darker, slightly larger reading text. */
.hw-inspector {{
    color: #24203A;
    font-size: 10.5pt;
    padding-top: 4px;
}}
.hw-inspector .hw-hint {{ color: #4A4562; }}
.hw-inspector .hw-kv-key {{ color: #4A4562; font-weight: 600; }}
/* Keep group-box titles at their native size: larger frame labels clip in GTK. */
.hw-inspector frame > label {{ font-size: 1.0em; }}

/* Dense key/value rows. */
.hw-kv-key {{ color: @hw_muted; }}
.hw-hint {{ color: @hw_muted; font-size: 1.0em; }}

/* Status text colors. */
.hw-ok {{ color: #0B7A57; }}
.hw-bad {{ color: @hw_danger; }}
.hw-warn {{ color: @hw_warning; }}
.hw-strong {{ font-weight: 700; }}

/* Restrained status pills. */
.hw-pill-ok {{ background-color: @hw_verified_soft; color: #0B7A57; border-radius: 3px; padding: 0 6px; }}
.hw-pill-warn {{ background-color: @hw_warning_soft; color: @hw_warning; border-radius: 3px; padding: 0 6px; }}
.hw-pill-bad {{ background-color: @hw_danger_soft; color: @hw_danger; border-radius: 3px; padding: 0 6px; }}
.hw-pill-info {{ background-color: @hw_accent_soft; color: @hw_accent_hover; border-radius: 3px; padding: 0 6px; }}

/* Subtle Hashwick selection tint. */
listview row:selected, columnview row:selected {{ background-color: @hw_accent_soft; }}
"
    )
}

/// Force light mode and install the Hashwick accent stylesheet for a display.
pub fn apply(display: &gdk::Display) {
    if let Some(settings) = gtk4::Settings::default() {
        // Light mode only: never follow a dark system preference.
        settings.set_property("gtk-application-prefer-dark-theme", false);
    }
    let provider = gtk4::CssProvider::new();
    let stylesheet = css();
    provider.load_from_data(&stylesheet);
    gtk4::style_context_add_provider_for_display(
        display,
        &provider,
        gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
    );
}

/// Atomic units in one coin for a chain (used when a storefront advertises none).
pub fn atomic_units_per_coin(chain: HashwickChain) -> u64 {
    match chain {
        HashwickChain::Bch => SATS_PER_BCH,
        HashwickChain::Kaspa => SOMPI_PER_KAS,
    }
}

pub fn coin_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "BCH",
        HashwickChain::Kaspa => "KAS",
    }
}

pub fn minor_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "sats",
        HashwickChain::Kaspa => "sompi",
    }
}

pub fn chain_label(chain: Option<HashwickChain>) -> &'static str {
    match chain {
        Some(HashwickChain::Bch) => "BCH",
        Some(HashwickChain::Kaspa) => "KAS",
        None => "Unknown chain",
    }
}

pub fn network_label(network: HashwickNetwork) -> &'static str {
    match network {
        HashwickNetwork::Chipnet => "chipnet",
        HashwickNetwork::Testnet10 => "testnet-10",
        HashwickNetwork::Mainnet => "mainnet",
    }
}

/// e.g. `BCH mainnet`, `KAS testnet-10`.
pub fn chain_network_label(chain: Option<HashwickChain>, network: HashwickNetwork) -> String {
    format!("{} {}", chain_label(chain), network_label(network))
}

/// Timeout unit for refund timers: BCH blocks, Kaspa DAA scores.
pub fn timeout_unit_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "blocks",
        HashwickChain::Kaspa => "DAA scores",
    }
}

/// Render an atomic amount as a human decimal plus its exact atomic value.
pub fn format_coins(chain: HashwickChain, atomic: u64) -> String {
    format_coins_with(chain, atomic, atomic_units_per_coin(chain))
}

/// Like [`format_coins`] but with the storefront-advertised `atomic_units_per_coin`.
pub fn format_coins_with(chain: HashwickChain, atomic: u64, per_coin: u64) -> String {
    format!(
        "{} {} ({} {})",
        atomic_to_decimal(atomic, per_coin),
        coin_label(chain),
        group_thousands(atomic),
        minor_label(chain)
    )
}

/// Compact table-cell price: the decimal coin amount only, no atomic-unit suffix. The exact
/// atomic value belongs in the cell's tooltip / inspector, not the dense catalog row.
pub fn format_coins_compact(chain: HashwickChain, atomic: u64, per_coin: u64) -> String {
    format!("{} {}", atomic_to_decimal(atomic, per_coin), coin_label(chain))
}

/// Render an atomic quantity as an exact decimal string (trailing zeros trimmed).
pub fn atomic_to_decimal(atomic: u64, per_coin: u64) -> String {
    if per_coin == 0 {
        return atomic.to_string();
    }
    let whole = atomic / per_coin;
    let remainder = atomic % per_coin;
    if remainder == 0 {
        return whole.to_string();
    }
    let digits = per_coin.saturating_sub(1).to_string().len();
    let mut fraction = format!("{remainder:0width$}", width = digits);
    while fraction.ends_with('0') {
        fraction.pop();
    }
    format!("{whole}.{fraction}")
}

/// Insert `,` thousands separators into a non-negative integer string.
pub fn group_thousands(value: u64) -> String {
    let digits = value.to_string();
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, character) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(character);
    }
    grouped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_bch_sats_as_decimal_and_exact_sats() {
        assert_eq!(
            format_coins(HashwickChain::Bch, 123_456_789),
            "1.23456789 BCH (123,456,789 sats)"
        );
        assert_eq!(
            format_coins(HashwickChain::Bch, 100_000_000),
            "1 BCH (100,000,000 sats)"
        );
        assert_eq!(format_coins(HashwickChain::Bch, 0), "0 BCH (0 sats)");
    }

    #[test]
    fn formats_kaspa_sompi_as_decimal_and_exact_sompi() {
        assert_eq!(
            format_coins(HashwickChain::Kaspa, 250_000_000),
            "2.5 KAS (250,000,000 sompi)"
        );
        assert_eq!(
            format_coins(HashwickChain::Kaspa, 1),
            "0.00000001 KAS (1 sompi)"
        );
    }

    #[test]
    fn honours_storefront_atomic_units_per_coin() {
        assert_eq!(
            format_coins_with(HashwickChain::Bch, 1_500, 1_000),
            "1.5 BCH (1,500 sats)"
        );
    }

    #[test]
    fn compact_price_omits_the_atomic_unit_suffix() {
        assert_eq!(
            format_coins_compact(HashwickChain::Bch, 123_456_789, 100_000_000),
            "1.23456789 BCH"
        );
        assert_eq!(
            format_coins_compact(HashwickChain::Kaspa, 2_500_000_000, 100_000_000),
            "25 KAS"
        );
        assert_eq!(
            format_coins_compact(HashwickChain::Bch, 1_500, 1_000),
            "1.5 BCH"
        );
    }

    #[test]
    fn groups_thousands_and_trims_trailing_zeroes() {
        assert_eq!(group_thousands(0), "0");
        assert_eq!(group_thousands(999), "999");
        assert_eq!(group_thousands(1_000), "1,000");
        assert_eq!(group_thousands(12_345_678), "12,345,678");
        assert_eq!(atomic_to_decimal(2_500_000_000, 100_000_000), "25");
        assert_eq!(atomic_to_decimal(123, 0), "123");
    }

    #[test]
    fn labels_match_chain_names() {
        assert_eq!(
            chain_network_label(Some(HashwickChain::Bch), HashwickNetwork::Chipnet),
            "BCH chipnet"
        );
        assert_eq!(
            chain_network_label(Some(HashwickChain::Kaspa), HashwickNetwork::Testnet10),
            "KAS testnet-10"
        );
        assert_eq!(chain_label(None), "Unknown chain");
        assert_eq!(
            timeout_unit_label(HashwickChain::Bch),
            "blocks"
        );
        assert_eq!(
            timeout_unit_label(HashwickChain::Kaspa),
            "DAA scores"
        );
    }

    #[test]
    fn brand_palette_matches_web_index_css() {
        assert_eq!(ACCENT, "#6A35FF");
        assert_eq!(ACCENT_HOVER, "#5724E6");
        assert_eq!(ACCENT_SOFT, "#EDE6FF");
        assert_eq!(VERIFIED, "#0FB57F");
        assert_eq!(VERIFIED_SOFT, "#DFF8EF");
        assert_eq!(WARNING, "#A16207");
        assert_eq!(WARNING_SOFT, "#FEF3C7");
    }
}
