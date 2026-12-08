//! QR texture rendering for locally derived escrow addresses and payment URIs.

use eframe::egui::{Color32, ColorImage};
use qrcode::{EcLevel, QrCode};

/// Number of light modules drawn around the symbol so phone wallets can lock onto it.
pub const QUIET_ZONE_MODULES: usize = 4;

/// Render `data` as a crisp black-on-white QR [`ColorImage`].
///
/// Each QR module becomes a `module_px × module_px` square of solid pixels (no anti-aliasing),
/// which keeps the texture sharp when scanned directly from the screen. A four-module quiet
/// zone is included on every side. Empty input is rejected instead of producing a blank image.
pub fn render_qr_color_image(data: &str, module_px: usize) -> Result<ColorImage, String> {
    if data.trim().is_empty() {
        return Err("cannot render a QR code for empty data".to_string());
    }
    let module_px = module_px.max(1);
    let code = QrCode::with_error_correction_level(data.as_bytes(), EcLevel::M)
        .map_err(|error| format!("failed to encode QR data: {error}"))?;
    let modules = code.width();
    let colors = code.to_colors();

    let symbol_px = (modules + QUIET_ZONE_MODULES * 2) * module_px;
    let dark = Color32::from_rgb(0x00, 0x00, 0x00);
    let light = Color32::WHITE;
    let mut pixels = vec![light; symbol_px * symbol_px];

    for module_y in 0..modules {
        for module_x in 0..modules {
            if colors[module_y * modules + module_x] != qrcode::Color::Dark {
                continue;
            }
            let origin_x = (module_x + QUIET_ZONE_MODULES) * module_px;
            let origin_y = (module_y + QUIET_ZONE_MODULES) * module_px;
            for offset_y in 0..module_px {
                let row = (origin_y + offset_y) * symbol_px;
                for offset_x in 0..module_px {
                    pixels[row + origin_x + offset_x] = dark;
                }
            }
        }
    }

    Ok(ColorImage::new([symbol_px, symbol_px], pixels))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAYLOAD: &str = "bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a?amount=0.001";

    fn pixel(image: &ColorImage, x: usize, y: usize) -> Color32 {
        image.pixels()[y * image.resolution()[0] + x]
    }

    #[test]
    fn renders_non_empty_square_texture_with_quiet_zone() {
        let image = render_qr_color_image(PAYLOAD, 4).expect("QR renders");

        assert!(image.resolution()[0] > 0 && image.resolution()[1] > 0);
        assert_eq!(image.resolution()[0], image.resolution()[1]);
        assert_eq!(
            image.pixels().len(),
            image.resolution()[0] * image.resolution()[1]
        );

        // Every pixel inside the four-module quiet zone must stay white.
        let quiet_px = QUIET_ZONE_MODULES * 4;
        for y in 0..quiet_px {
            for x in 0..quiet_px {
                assert_eq!(pixel(&image, x, y), Color32::WHITE, "quiet zone at {x},{y}");
            }
        }
        let size = image.resolution()[0];
        for y in 0..quiet_px {
            assert_eq!(pixel(&image, size - 1, y), Color32::WHITE);
            assert_eq!(pixel(&image, 0, size - 1 - y), Color32::WHITE);
        }

        // Finder patterns must produce plenty of dark modules.
        let dark_count = image
            .pixels()
            .iter()
            .filter(|color| **color == Color32::from_rgb(0x00, 0x00, 0x00))
            .count();
        assert!(
            dark_count > 100,
            "expected visible dark modules, got {dark_count}"
        );
    }

    #[test]
    fn module_scale_is_respected() {
        let small = render_qr_color_image(PAYLOAD, 1).expect("QR renders");
        let large = render_qr_color_image(PAYLOAD, 5).expect("QR renders");
        assert!(large.resolution()[0] > small.resolution()[0]);
        // Modules are rendered as solid blocks: scaling by five grows the symbol exactly 5x.
        assert_eq!(small.resolution()[0] * 5, large.resolution()[0]);
    }

    #[test]
    fn rejects_empty_payload() {
        assert!(render_qr_color_image("", 4).is_err());
        assert!(render_qr_color_image("   ", 4).is_err());
    }

    #[test]
    fn rejects_payload_that_cannot_fit_a_qr_symbol() {
        let oversized = "x".repeat(4_000);
        assert!(render_qr_color_image(&oversized, 2).is_err());
    }
}
