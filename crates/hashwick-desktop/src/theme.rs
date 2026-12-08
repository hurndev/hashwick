//! Hashwick's desktop visual language: dark graphite panels, warm amber accents, emerald
//! verification marks, and crisp monospace rendering for hashes, addresses and txids.

use eframe::egui::{
    self, Color32, CornerRadius, FontFamily, FontId, Margin, Response, RichText, Stroke, Ui,
};
use hashwick_protocol::{HashwickChain, HashwickNetwork};

/// Deep graphite application background.
pub const BG: Color32 = Color32::from_rgb(0x0F, 0x11, 0x15);
/// Slightly lifted panel background used for the top bar and inspectors.
pub const PANEL: Color32 = Color32::from_rgb(0x16, 0x1A, 0x22);
/// Alternate row / inset surface.
pub const PANEL_ALT: Color32 = Color32::from_rgb(0x1B, 0x20, 0x2B);
/// Hairline borders between dense table cells and panels.
pub const BORDER: Color32 = Color32::from_rgb(0x2A, 0x31, 0x40);
/// Primary body text.
pub const TEXT: Color32 = Color32::from_rgb(0xE7, 0xEA, 0xF0);
/// Secondary / hint text.
pub const MUTED: Color32 = Color32::from_rgb(0x8B, 0x93, 0xA6);
/// Hashwick warm amber accent.
pub const AMBER: Color32 = Color32::from_rgb(0xE5, 0xA0, 0x32);
/// Verified / success emerald.
pub const EMERALD: Color32 = Color32::from_rgb(0x34, 0xD3, 0x99);
/// Signature failure / destructive red.
pub const RED: Color32 = Color32::from_rgb(0xF8, 0x71, 0x71);

/// Atomic units in one BCH (sats).
pub const SATS_PER_BCH: u64 = 100_000_000;
/// Atomic units in one KAS (sompi).
pub const SOMPI_PER_KAS: u64 = 100_000_000;

/// Install the Hashwick dark theme and dense spacing on a context.
pub fn apply(ctx: &egui::Context) {
    ctx.set_theme(egui::ThemePreference::Dark);
    let mut visuals = egui::Visuals::dark();
    visuals.panel_fill = BG;
    visuals.window_fill = PANEL;
    visuals.extreme_bg_color = Color32::from_rgb(0x0B, 0x0D, 0x11);
    visuals.faint_bg_color = PANEL_ALT;
    visuals.override_text_color = Some(TEXT);
    visuals.hyperlink_color = AMBER;
    visuals.warn_fg_color = AMBER;
    visuals.error_fg_color = RED;
    visuals.window_stroke = Stroke::new(1.0, BORDER);
    visuals.window_corner_radius = CornerRadius::same(8);
    visuals.menu_corner_radius = CornerRadius::same(8);
    visuals.selection.bg_fill = AMBER.gamma_multiply(0.28);
    visuals.selection.stroke = Stroke::new(1.0, AMBER);

    visuals.widgets.noninteractive.bg_fill = PANEL;
    visuals.widgets.noninteractive.weak_bg_fill = PANEL;
    visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0, BORDER);
    visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0, TEXT);

    visuals.widgets.inactive.bg_fill = PANEL_ALT;
    visuals.widgets.inactive.weak_bg_fill = PANEL_ALT;
    visuals.widgets.inactive.bg_stroke = Stroke::new(1.0, BORDER);
    visuals.widgets.inactive.fg_stroke = Stroke::new(1.0, TEXT);

    visuals.widgets.hovered.bg_fill = Color32::from_rgb(0x24, 0x2C, 0x3A);
    visuals.widgets.hovered.weak_bg_fill = Color32::from_rgb(0x24, 0x2C, 0x3A);
    visuals.widgets.hovered.bg_stroke = Stroke::new(1.0, AMBER);
    visuals.widgets.hovered.fg_stroke = Stroke::new(1.0, Color32::WHITE);

    visuals.widgets.active.bg_fill = AMBER;
    visuals.widgets.active.weak_bg_fill = AMBER;
    visuals.widgets.active.bg_stroke = Stroke::new(1.0, AMBER);
    visuals.widgets.active.fg_stroke = Stroke::new(1.0, Color32::from_rgb(0x14, 0x10, 0x08));

    visuals.widgets.open.bg_fill = PANEL_ALT;
    visuals.widgets.open.weak_bg_fill = PANEL_ALT;
    visuals.widgets.open.bg_stroke = Stroke::new(1.0, AMBER);
    visuals.widgets.open.fg_stroke = Stroke::new(1.0, TEXT);

    visuals.image_loading_spinners = false;
    ctx.set_visuals(visuals);

    let mut style = (*ctx.global_style()).clone();
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
    style.spacing.button_padding = egui::vec2(10.0, 4.0);
    style.spacing.interact_size.y = 24.0;
    style.text_styles.insert(
        egui::TextStyle::Body,
        FontId::new(13.5, FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Button,
        FontId::new(13.0, FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Small,
        FontId::new(11.5, FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Heading,
        FontId::new(19.0, FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Monospace,
        FontId::new(12.5, FontFamily::Monospace),
    );
    ctx.set_global_style(style);
}

fn pill(ui: &mut Ui, text: &str, fg: Color32, frame_color: Color32) -> Response {
    egui::Frame::NONE
        .fill(frame_color.gamma_multiply(0.16))
        .stroke(Stroke::new(1.0, frame_color.gamma_multiply(0.55)))
        .corner_radius(CornerRadius::same(10))
        .inner_margin(Margin::symmetric(8, 3))
        .show(ui, |ui| {
            ui.label(RichText::new(text).color(fg).size(11.5).strong())
        })
        .inner
}

/// Green check when the listing's ML-DSA-65 signature verifies, red cross otherwise.
pub fn verified_badge(ui: &mut Ui, verified: bool) -> Response {
    if verified {
        pill(ui, "✓ verified", EMERALD, EMERALD)
    } else {
        pill(ui, "✗ bad signature", RED, RED)
    }
}

/// One local verification checklist line: green tick when done, hollow circle while pending.
pub fn checklist_item(ui: &mut Ui, label: &str, done: bool) {
    ui.horizontal(|ui| {
        let (mark, color) = if done {
            ("✓", EMERALD)
        } else {
            ("○", MUTED)
        };
        ui.label(RichText::new(mark).color(color).strong().size(12.5));
        ui.label(
            RichText::new(label)
                .color(if done { TEXT } else { MUTED })
                .size(12.0),
        );
    });
}

/// Neutral pill with a colored status dot followed by `text`.
pub fn status_pill(ui: &mut Ui, text: &str, color: Color32) -> Response {
    egui::Frame::NONE
        .fill(PANEL_ALT)
        .stroke(Stroke::new(1.0, BORDER))
        .corner_radius(CornerRadius::same(10))
        .inner_margin(Margin::symmetric(8, 3))
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing.x = 5.0;
            ui.horizontal(|ui| {
                ui.label(RichText::new("●").color(color).size(9.0));
                ui.label(RichText::new(text).color(TEXT).size(11.5))
            })
            .inner
        })
        .inner
}

/// Render an atomic amount as a human decimal plus its exact atomic value.
pub fn format_coins(chain: HashwickChain, atomic: u64) -> String {
    format_coins_with(chain, atomic, atomic_units_per_coin(chain))
}

/// Like [`format_coins`] but with the storefront-advertised `atomic_units_per_coin`.
pub fn format_coins_with(chain: HashwickChain, atomic: u64, per_coin: u64) -> String {
    format!(
        "{} {} · {} {}",
        atomic_to_decimal(atomic, per_coin),
        coin_label(chain),
        group_thousands(atomic),
        minor_label(chain)
    )
}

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
        None => "Chain?",
    }
}

pub fn network_label(network: HashwickNetwork) -> &'static str {
    match network {
        HashwickNetwork::Chipnet => "chipnet",
        HashwickNetwork::Testnet10 => "testnet-10",
        HashwickNetwork::Mainnet => "mainnet",
    }
}

/// e.g. `BCH · chipnet`, `KAS · testnet-10`.
pub fn chain_network_label(chain: Option<HashwickChain>, network: HashwickNetwork) -> String {
    format!("{} · {}", chain_label(chain), network_label(network))
}

/// Timeout unit for refund timers: BCH blocks, Kaspa DAA scores.
pub fn timeout_unit_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "blocks",
        HashwickChain::Kaspa => "DAA",
    }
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
            "1.23456789 BCH · 123,456,789 sats"
        );
        assert_eq!(
            format_coins(HashwickChain::Bch, 100_000_000),
            "1 BCH · 100,000,000 sats"
        );
        assert_eq!(format_coins(HashwickChain::Bch, 0), "0 BCH · 0 sats");
    }

    #[test]
    fn formats_kaspa_sompi_as_decimal_and_exact_sompi() {
        assert_eq!(
            format_coins(HashwickChain::Kaspa, 250_000_000),
            "2.5 KAS · 250,000,000 sompi"
        );
        assert_eq!(
            format_coins(HashwickChain::Kaspa, 1),
            "0.00000001 KAS · 1 sompi"
        );
    }

    #[test]
    fn honours_storefront_atomic_units_per_coin() {
        assert_eq!(
            format_coins_with(HashwickChain::Bch, 1_500, 1_000),
            "1.5 BCH · 1,500 sats"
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
            "BCH · chipnet"
        );
        assert_eq!(
            chain_network_label(Some(HashwickChain::Kaspa), HashwickNetwork::Testnet10),
            "KAS · testnet-10"
        );
        assert_eq!(timeout_unit_label(HashwickChain::Bch), "blocks");
        assert_eq!(timeout_unit_label(HashwickChain::Kaspa), "DAA");
    }
}
