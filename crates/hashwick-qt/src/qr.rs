//! QR image generation for locally derived escrow addresses and payment URIs.
//!
//! The output is raw RGBA8 pixel data so the GTK layer can wrap it in a `gdk::MemoryTexture`
//! without touching a display server, which keeps this module fully headless-testable.

use qrcode::{EcLevel, QrCode};

/// Number of light modules drawn around the symbol so phone wallets can lock onto it.
pub const QUIET_ZONE_MODULES: usize = 4;

/// A tightly packed RGBA8 (4 bytes per pixel) raster.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RgbaImage {
    width: usize,
    height: usize,
    pixels: Vec<u8>,
}

impl RgbaImage {
    pub fn width(&self) -> usize {
        self.width
    }

    pub fn height(&self) -> usize {
        self.height
    }

    pub fn pixels(&self) -> &[u8] {
        &self.pixels
    }

    /// Opaque white RGBA pixel.
    fn white() -> [u8; 4] {
        [0xFF, 0xFF, 0xFF, 0xFF]
    }

    /// Opaque black RGBA pixel.
    fn black() -> [u8; 4] {
        [0x00, 0x00, 0x00, 0xFF]
    }
}

/// Render `data` as a crisp black-on-white QR image.
///
/// Each QR module becomes a `module_px x module_px` square of solid pixels (no
/// anti-aliasing), which keeps the symbol sharp when scanned directly from the screen.
/// A four-module white quiet zone is included on every side. Empty input is rejected
/// instead of producing a blank image.
pub fn render_qr_rgba(data: &str, module_px: usize) -> Result<RgbaImage, String> {
    if data.trim().is_empty() {
        return Err("cannot render a QR code for empty data".to_string());
    }
    let module_px = module_px.max(1);
    let code = QrCode::with_error_correction_level(data.as_bytes(), EcLevel::M)
        .map_err(|error| format!("failed to encode QR data: {error}"))?;
    let modules = code.width();
    let colors = code.to_colors();

    let symbol_px = (modules + QUIET_ZONE_MODULES * 2) * module_px;
    let mut pixels = Vec::with_capacity(symbol_px * symbol_px * 4);
    for _ in 0..symbol_px * symbol_px {
        pixels.extend_from_slice(&RgbaImage::white());
    }

    let put_pixel = |pixels: &mut Vec<u8>, x: usize, y: usize, rgba: [u8; 4]| {
        let offset = (y * symbol_px + x) * 4;
        pixels[offset..offset + 4].copy_from_slice(&rgba);
    };

    for module_y in 0..modules {
        for module_x in 0..modules {
            if colors[module_y * modules + module_x] != qrcode::Color::Dark {
                continue;
            }
            let origin_x = (module_x + QUIET_ZONE_MODULES) * module_px;
            let origin_y = (module_y + QUIET_ZONE_MODULES) * module_px;
            for offset_y in 0..module_px {
                for offset_x in 0..module_px {
                    put_pixel(
                        &mut pixels,
                        origin_x + offset_x,
                        origin_y + offset_y,
                        RgbaImage::black(),
                    );
                }
            }
        }
    }

    Ok(RgbaImage {
        width: symbol_px,
        height: symbol_px,
        pixels,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAYLOAD: &str = "bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a?amount=0.001";

    fn pixel(image: &RgbaImage, x: usize, y: usize) -> [u8; 4] {
        let offset = (y * image.width + x) * 4;
        [
            image.pixels[offset],
            image.pixels[offset + 1],
            image.pixels[offset + 2],
            image.pixels[offset + 3],
        ]
    }

    #[test]
    fn renders_non_empty_square_texture_with_quiet_zone() {
        let image = render_qr_rgba(PAYLOAD, 4).expect("QR renders");

        assert!(image.width > 0 && image.height > 0);
        assert_eq!(image.width, image.height);
        assert_eq!(image.pixels.len(), image.width * image.height * 4);

        // Every pixel inside the four-module quiet zone must stay opaque white.
        let quiet_px = QUIET_ZONE_MODULES * 4;
        for y in 0..quiet_px {
            for x in 0..quiet_px {
                assert_eq!(
                    pixel(&image, x, y),
                    RgbaImage::white(),
                    "quiet zone at {x},{y}"
                );
            }
        }
        let size = image.width;
        for y in 0..quiet_px {
            assert_eq!(pixel(&image, size - 1, y), RgbaImage::white());
            assert_eq!(pixel(&image, 0, size - 1 - y), RgbaImage::white());
        }

        // Finder patterns must produce plenty of dark modules.
        let dark_count = image
            .pixels
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|chunk| **chunk == RgbaImage::black())
            .count();
        assert!(
            dark_count > 100,
            "expected visible dark modules, got {dark_count}"
        );

        // Alpha is fully opaque everywhere.
        assert!(image.pixels.as_chunks::<4>().0.iter().all(|chunk| chunk[3] == 0xFF));
    }

    #[test]
    fn module_scale_is_respected() {
        let small = render_qr_rgba(PAYLOAD, 1).expect("QR renders");
        let large = render_qr_rgba(PAYLOAD, 5).expect("QR renders");
        assert!(large.width > small.width);
        // Modules are rendered as solid blocks: scaling by five grows the symbol exactly 5x.
        assert_eq!(small.width * 5, large.width);
    }

    #[test]
    fn rejects_empty_payload() {
        assert!(render_qr_rgba("", 4).is_err());
        assert!(render_qr_rgba("   ", 4).is_err());
    }

    #[test]
    fn rejects_payload_that_cannot_fit_a_qr_symbol() {
        let oversized = "x".repeat(4_000);
        assert!(render_qr_rgba(&oversized, 2).is_err());
    }
}
