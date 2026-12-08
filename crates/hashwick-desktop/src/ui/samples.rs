//! Random Samples inspector section: anchor status, the local verification pipeline trigger,
//! and clean rendering of verified samples (inline image/text previews, native save dialog,
//! and open-in-system-viewer support).

use gtk4::gdk;
use gtk4::gio;
use gtk4::glib;
use gtk4::prelude::*;

use hashwick_client::VerifiedListing;
use hashwick_protocol::RandomSamplingSpec;

use crate::model;

use super::common;
use super::{Shell, StatusKind};

/// Skip inline previews for samples larger than this; they stay savable/openable instead.
const INLINE_PREVIEW_MAX_BYTES: usize = 12 * 1024 * 1024;

/// Render the Random Samples group box for the inspected listing.
///
/// Callers only invoke this when `body.random_sampling` is present.
pub(crate) fn random_samples_section(
    shell: &Shell,
    container: &gtk4::Box,
    verified: &VerifiedListing,
) {
    let body = &verified.listing.signed_listing.body;
    let spec_value = body
        .random_sampling
        .as_ref()
        .expect("caller checks for random sampling");
    let section = common::section(container, "Random Samples");

    let Ok(spec) = RandomSamplingSpec::from_value(spec_value) else {
        section.append(&common::status_text(
            "This listing carries a random sampling commitment the client cannot parse; \
             buying still works, but samples cannot be verified.",
            "hw-warn",
        ));
        return;
    };

    let scope = if spec.container_format == "bundle" {
        "the compatible files".to_string()
    } else {
        spec.original_filename.clone()
    };
    common::kv_row(
        &section,
        "Samples",
        &format!("{} from {}", spec.sample_count, scope),
        false,
        false,
    );

    // Excluded files (never randomly sampled; delivered encrypted on purchase).
    if let Some(statuses) = spec.file_statuses.as_ref() {
        let excluded: Vec<&str> = statuses
            .iter()
            .filter(|status| !status.sampled && status.kind == "unsupported")
            .map(|status| status.filename.as_str())
            .collect();
        if !excluded.is_empty() {
            common::kv_row(&section, "Excluded", &excluded.join(", "), false, false);
        }
    }

    let panel = shell.state.borrow().catalog.samples.clone();

    // Verified samples render inline; nothing else in the panel matters then.
    if let Some(verified_samples) = panel.as_ref().and_then(|panel| panel.verified.clone()) {
        section.append(&common::status_text(
            "Signature, block-hash selection, ZK proofs, and plaintext hashes verified locally.",
            "hw-ok",
        ));
        common::kv_row(
            &section,
            "Anchor block",
            &format!(
                "{} ({})",
                verified_samples.anchor_block_height,
                model::short_hex(&verified_samples.anchor_block_hash, 10, 6)
            ),
            true,
            true,
        );
        for sample in &verified_samples.samples {
            render_sample_block(shell, &section, sample);
        }
        return;
    }

    if let Some(panel) = panel {
        if panel.verifying {
            section.append(&common::hint(
                "Verifying the creator signature, recomputing the block-hash selection, \
                 checking zero-knowledge proofs, and decrypting samples...",
            ));
            return;
        }
        if let Some(error) = panel.verify_error.as_deref() {
            section.append(&common::status_text(error, "hw-bad"));
        }
        if let Some(note) = panel.fetch_note.as_deref() {
            // Older storefronts (HTTP 404) and transient errors show as a plain note.
            section.append(&common::hint(note));
            return;
        }
        if let Some(anchor) = panel.anchor.as_ref() {
            if let (Some(hash), Some(height)) =
                (anchor.anchor_block_hash.as_deref(), anchor.anchor_block_height)
            {
                common::kv_row(
                    &section,
                    "Anchor block",
                    &format!("{height} ({})", model::short_hex(hash, 10, 6)),
                    true,
                    true,
                );
            }
            if !anchor.confirmed {
                section.append(&common::hint(
                    "Waiting for anchor confirmation. Samples are selected deterministically \
                     once the listing anchor confirms in a block.",
                ));
            } else if panel.sample_set_present {
                section.append(&common::status_text("Ready to verify.", "hw-ok"));
                let button =
                    gtk4::Button::with_label("Verify & Load Random Samples");
                button.add_css_class("suggested-action");
                let button_shell = shell.clone();
                let button_listing = body.listing_id.clone();
                button.connect_clicked(move |_| {
                    button_shell.verify_random_samples(&button_listing);
                });
                section.append(&button);
                section.append(&common::hint(
                    "Every check runs locally: the ML-DSA-65 sample-set signature, the \
                     deterministic block-hash slice selection, KKW pi_sample zero-knowledge \
                     proofs, and plaintext hashes.",
                ));
            } else {
                section.append(&common::hint(
                    "Block confirmed, waiting for seller proofs. The seller publishes the \
                     signed reveal sidecar after seeing the anchor confirmation.",
                ));
            }
            return;
        }
    }

    section.append(&common::hint("Fetching random sample status..."));
}

/// Render one fully verified sample with a type-appropriate preview and actions.
fn render_sample_block(shell: &Shell, parent: &gtk4::Box, sample: &hashwick_client::VerifiedRandomSample) {
    let block = gtk4::Box::new(gtk4::Orientation::Vertical, 6);

    let header = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
    let title = gtk4::Label::new(Some(&sample.title));
    title.add_css_class("hw-strong");
    title.set_hexpand(true);
    title.set_xalign(0.0);
    title.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    header.append(&title);
    block.append(&header);

    if let Some(source) = sample.source_filename.as_deref() {
        let from = gtk4::Label::new(Some(&format!("from {source}")));
        from.add_css_class("hw-hint");
        from.set_xalign(0.0);
        from.set_ellipsize(gtk4::pango::EllipsizeMode::End);
        block.append(&from);
    }

    let details = gtk4::Box::new(gtk4::Orientation::Horizontal, 12);
    let filename = gtk4::Label::new(Some(&sample.filename));
    filename.add_css_class("monospace");
    filename.set_hexpand(true);
    filename.set_xalign(0.0);
    filename.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    details.append(&filename);
    let size = gtk4::Label::new(Some(&format!(
        "{} {}",
        sample.mime_type,
        model::format_bytes(sample.plaintext.len() as u64)
    )));
    size.add_css_class("monospace");
    size.add_css_class("hw-hint");
    details.append(&size);
    block.append(&details);

    // Type-appropriate inline preview, derived from the signed artifact filename.
    if sample.plaintext.len() <= INLINE_PREVIEW_MAX_BYTES {
        let mime = sample.mime_type.as_str();
        if mime.starts_with("image/") {
            if let Some(picture) = image_preview(&sample.plaintext) {
                block.append(&picture);
            } else {
                block.append(&common::hint(
                    "Image preview decode failed; use Save Sample or Open Externally.",
                ));
            }
        } else if mime == "text/html" {
            let text = model::html_to_text(&String::from_utf8_lossy(&sample.plaintext));
            if text.is_empty() {
                block.append(&common::hint("This excerpt has no readable text."));
            } else {
                block.append(&text_preview(&text));
            }
        } else if mime == "text/plain" {
            block.append(&text_preview(&String::from_utf8_lossy(&sample.plaintext)));
        } else {
            block.append(&common::hint(&format!(
                "Type {}: use Save Sample or Open Externally to inspect it in your \
                 preferred viewer.",
                sample.mime_type
            )));
        }
    } else {
        block.append(&common::hint(
            "Large sample; use Save Sample or Open Externally to inspect it.",
        ));
    }

    // Actions: native save dialog and open-in-system-viewer.
    let actions = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
    let save_button = gtk4::Button::with_label("Save Sample...");
    let save_shell = shell.clone();
    let save_sample = sample.clone();
    save_button.connect_clicked(move |_| {
        save_sample_dialog(&save_shell, &save_sample);
    });
    actions.append(&save_button);

    let open_button = gtk4::Button::with_label("Open Externally");
    let open_shell = shell.clone();
    let open_sample = sample.clone();
    open_button.connect_clicked(move |_| {
        open_sample_externally(&open_shell, &open_sample);
    });
    actions.append(&open_button);
    block.append(&actions);

    let frame = gtk4::Frame::new(None);
    frame.set_child(Some(&block));
    parent.append(&frame);
}

/// Decode verified image bytes into a bounded, aspect-preserving `gtk4::Picture`.
fn image_preview(bytes: &[u8]) -> Option<gtk4::Picture> {
    let loader = gdk_pixbuf::PixbufLoader::new();
    loader.write(bytes).ok()?;
    let _ = loader.close();
    let pixbuf = loader.pixbuf()?;
    let texture = gdk::Texture::for_pixbuf(&pixbuf);
    let picture = gtk4::Picture::for_paintable(&texture);
    picture.set_content_fit(gtk4::ContentFit::Contain);
    picture.set_size_request(-1, 260);
    picture.set_halign(gtk4::Align::Start);
    Some(picture)
}

/// Read-only, selectable, wrapped text preview.
fn text_preview(text: &str) -> gtk4::ScrolledWindow {
    let scrolled = gtk4::ScrolledWindow::new();
    scrolled.set_policy(gtk4::PolicyType::Automatic, gtk4::PolicyType::Automatic);
    scrolled.set_size_request(-1, 150);
    let view = gtk4::TextView::new();
    view.set_editable(false);
    view.set_cursor_visible(false);
    view.set_wrap_mode(gtk4::WrapMode::WordChar);
    view.set_left_margin(6);
    view.set_right_margin(6);
    view.buffer().set_text(text);
    scrolled.set_child(Some(&view));
    scrolled
}

/// Native save dialog writing the verified plaintext to disk.
fn save_sample_dialog(shell: &Shell, sample: &hashwick_client::VerifiedRandomSample) {
    let dialog = gtk4::FileDialog::new();
    dialog.set_title("Save Sample...");
    dialog.set_initial_name(Some(&sample.filename));
    let shell = shell.clone();
    let sample = sample.clone();
    glib::MainContext::default().spawn_local(async move {
        match dialog.save_future(Some(&shell.w.window)).await {
            Ok(file) => {
                if let Some(path) = file.path() {
                    match std::fs::write(&path, &sample.plaintext) {
                        Ok(()) => shell.set_status(
                            StatusKind::Ok,
                            format!(
                                "Saved sample {} to {} (SHA-256 {})",
                                sample.title,
                                path.display(),
                                model::short_hex(&sample.plaintext_sha256, 10, 6)
                            ),
                        ),
                        Err(error) => shell.set_status(
                            StatusKind::Bad,
                            format!("failed to save sample: {error}"),
                        ),
                    }
                }
            }
            Err(_cancelled) => {}
        }
    });
}

/// Write the verified sample to a temp file and open it with the system viewer.
fn open_sample_externally(shell: &Shell, sample: &hashwick_client::VerifiedRandomSample) {
    let dir = std::env::temp_dir().join("hashwick-samples");
    let path = dir.join(model::sanitize_component(&format!(
        "{}-{}",
        sample.artifact_id, sample.filename
    )));
    if let Err(error) = std::fs::create_dir_all(&dir).and_then(|()| std::fs::write(&path, &sample.plaintext))
    {
        shell.set_status(
            StatusKind::Bad,
            format!("failed to stage sample for viewing: {error}"),
        );
        return;
    }
    let file = gio::File::for_path(&path);
    let launcher = gtk4::FileLauncher::new(Some(&file));
    let shell = shell.clone();
    let path_display = path.display().to_string();
    glib::MainContext::default().spawn_local(async move {
        match launcher.launch_future(Some(&shell.w.window)).await {
            Ok(()) => shell.set_status(
                StatusKind::Ok,
                format!("Opened sample externally from {path_display}"),
            ),
            Err(error) => shell.set_status(
                StatusKind::Bad,
                format!("failed to open sample externally: {error}"),
            ),
        }
    });
}
