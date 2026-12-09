//! Shared GTK widget helpers: group-box sections, dense key/value rows, status pills,
//! clipboard plumbing, brand logo loading, and QR textures.

use gtk4 as gtk;
use gtk4::gdk;
use gtk4::gio;
use gtk4::glib;
use gtk4::prelude::*;

use crate::model;
use crate::qr;

/// Embedded Hashwick mark (light variant) used for the toolbar icon and the About dialog.
const BRAND_MARK_SVG: &[u8] = include_bytes!("../../../../brand/hashwick-mark-light.svg");

/// Bundled Unbounded wordmark font (the website's brand typeface, SIL Open Font License).
const BRAND_FONT_TTF: &[u8] = include_bytes!("../../../../brand/fonts/Unbounded.ttf");

/// Stage the bundled wordmark font on disk and register it with the display's font map.
///
/// The website renders its wordmark in Unbounded; the desktop bundles the TTF so the same
/// font works on any machine without a system-wide font install. The font map is shared by
/// every widget on the display, so registering once at window realize is enough for
/// `font-family: 'Unbounded'` to resolve everywhere. Best effort: an unavailable cache dir
/// leaves the wordmark on the fallback font.
pub(crate) fn register_brand_font(widget: &impl IsA<gtk::Widget>) {
    let Some(path) = stage_brand_font() else {
        return;
    };
    let Some(map) = widget.pango_context().font_map() else {
        return;
    };
    if map.add_font_file(&path).is_ok() {
        map.changed();
    }
}

/// Write the embedded TTF once to the user's cache directory, refreshing when outdated.
fn stage_brand_font() -> Option<std::path::PathBuf> {
    let dir = dirs::cache_dir()?.join("hashwick");
    let path = dir.join("Unbounded.ttf");
    let up_to_date = std::fs::metadata(&path)
        .map(|meta| meta.len() as usize == BRAND_FONT_TTF.len())
        .unwrap_or(false);
    if !up_to_date {
        std::fs::create_dir_all(&dir).ok()?;
        std::fs::write(&path, BRAND_FONT_TTF).ok()?;
    }
    Some(path)
}

/// Remove every child of a plain `gtk::Box`.
pub(crate) fn clear_box(box_: &gtk::Box) {
    while let Some(child) = box_.first_child() {
        box_.remove(&child);
    }
}

/// Append a native group-box `gtk::Frame` with the given title and return its content box.
pub(crate) fn section(parent: &gtk::Box, title: &str) -> gtk::Box {
    let frame = gtk::Frame::new(Some(title));
    let content = gtk::Box::new(gtk::Orientation::Vertical, 6);
    content.set_margin_start(8);
    content.set_margin_end(8);
    content.set_margin_top(6);
    content.set_margin_bottom(6);
    frame.set_child(Some(&content));
    parent.append(&frame);
    content
}

/// A dense key/value row: muted key, selectable value (monospace when asked), optional Copy.
pub(crate) fn kv_row(parent: &gtk::Box, key: &str, value: &str, mono: bool, copyable: bool) {
    let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    let key_label = gtk::Label::new(Some(key));
    key_label.add_css_class("hw-kv-key");
    key_label.set_valign(gtk::Align::Center);
    row.append(&key_label);

    let value_label = gtk::Label::new(Some(value));
    value_label.set_selectable(true);
    value_label.set_hexpand(true);
    value_label.set_xalign(0.0);
    value_label.set_valign(gtk::Align::Center);
    value_label.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    value_label.set_tooltip_text(Some(value));
    if mono {
        value_label.add_css_class("monospace");
    }
    row.append(&value_label);

    if copyable {
        row.append(&copy_button(value.to_string()));
    }
    parent.append(&row);
}

/// Copy `value` to the system clipboard on click.
pub(crate) fn copy_button(value: String) -> gtk::Button {
    let button = gtk::Button::with_label("Copy");
    button.set_valign(gtk::Align::Center);
    let text = value.clone();
    button.connect_clicked(move |_| copy_text(&text));
    button
}

/// Copy text to the default display clipboard (best effort).
pub(crate) fn copy_text(text: &str) {
    if let Some(display) = gdk::Display::default() {
        display.clipboard().set_text(text);
    }
}

/// Stop the mouse wheel from changing a value widget (e.g. a spin button).
///
/// A capture-phase scroll controller consumes the event before the widget's own handler, so
/// hovering a quantity field and scrolling never silently changes the number.
pub(crate) fn ignore_scroll(widget: &impl IsA<gtk::Widget>) {
    let controller =
        gtk::EventControllerScroll::new(gtk::EventControllerScrollFlags::VERTICAL);
    controller.set_propagation_phase(gtk::PropagationPhase::Capture);
    controller.connect_scroll(|_, _, _| glib::Propagation::Stop);
    widget.add_controller(controller);
}

/// Small restrained status pill (soft background, colored text).
pub(crate) fn pill(text: &str, class: &str) -> gtk::Label {
    let label = gtk::Label::new(Some(text));
    label.add_css_class(class);
    label.set_valign(gtk::Align::Center);
    label
}

/// Larger bold section/inspector heading.
pub(crate) fn heading(text: &str) -> gtk::Label {
    let label = gtk::Label::new(Some(text));
    label.set_hexpand(true);
    label.set_xalign(0.0);
    label.set_selectable(true);
    label.set_ellipsize(gtk4::pango::EllipsizeMode::End);
    label.set_tooltip_text(Some(text));
    label.add_css_class("hw-heading");
    label.add_css_class("hw-strong");
    label
}

/// Muted, wrapped explanatory hint text.
pub(crate) fn hint(text: &str) -> gtk::Label {
    let label = gtk::Label::new(Some(text));
    label.set_hexpand(true);
    label.set_xalign(0.0);
    label.set_wrap(true);
    label.add_css_class("hw-hint");
    label
}

/// Colored status text (`hw-ok`, `hw-bad`, `hw-warn`).
pub(crate) fn status_text(text: &str, class: &str) -> gtk::Label {
    let label = gtk::Label::new(Some(text));
    label.set_hexpand(true);
    label.set_xalign(0.0);
    label.set_selectable(true);
    label.set_wrap(true);
    if !class.is_empty() {
        label.add_css_class(class);
    }
    label
}

/// One local verification checklist line: green tick when done, hollow circle while pending.
pub(crate) fn checklist_row(parent: &gtk::Box, label_text: &str, done: bool) {
    let row = gtk::Box::new(gtk::Orientation::Horizontal, 6);
    let mark = gtk::Label::new(Some(if done { "\u{2713}" } else { "\u{25CB}" }));
    mark.add_css_class(if done { "hw-ok" } else { "hw-hint" });
    row.append(&mark);
    let label = gtk::Label::new(Some(label_text));
    label.set_xalign(0.0);
    label.set_hexpand(true);
    if !done {
        label.add_css_class("hw-hint");
    }
    row.append(&label);
    parent.append(&row);
}

/// Load the embedded Hashwick mark via `gdk-pixbuf` from an in-memory stream.
pub(crate) fn brand_texture() -> Option<gdk::Texture> {
    Some(gdk::Texture::for_pixbuf(&brand_pixbuf_at(512)?))
}

/// Render the embedded mark at a square pixel size.
pub(crate) fn brand_pixbuf_at(size: i32) -> Option<gdk_pixbuf::Pixbuf> {
    let bytes = glib::Bytes::from_owned(BRAND_MARK_SVG.to_vec());
    let stream = gio::MemoryInputStream::from_bytes(&bytes);
    gdk_pixbuf::Pixbuf::from_stream_at_scale(&stream, size, size, true, None::<&gio::Cancellable>)
        .ok()
}

/// Icon name registered for the application window and desktop entry.
pub(crate) const APP_ICON_NAME: &str = "hashwick";

/// Install the brand mark and a matching desktop entry into the user's XDG data dirs.
///
/// Wayland compositors resolve a window's icon from its application ID rather than an
/// in-process icon, so a GTK client that is not packaged cannot show the real logo
/// otherwise. This is best effort: a read-only or unavailable data dir is ignored.
pub(crate) fn install_desktop_integration() {
    let Some(data_home) = dirs::data_dir() else {
        return;
    };

    let icons_root = data_home.join("icons");
    for size in [16, 24, 32, 48, 64, 128, 256, 512] {
        let dir = icons_root.join(format!("hicolor/{size}x{size}/apps"));
        let path = dir.join(format!("{APP_ICON_NAME}.png"));
        if path.exists() {
            continue;
        }
        let Some(pixbuf) = brand_pixbuf_at(size) else {
            continue;
        };
        if std::fs::create_dir_all(&dir).is_err() {
            continue;
        }
        let _ = pixbuf.savev(&path, "png", &[]);
    }

    let apps_dir = data_home.join("applications");
    let entry = apps_dir.join("org.hashwick.Desktop.desktop");
    let exec = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "hashwick-desktop".to_string());
    let contents = format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=Hashwick\n\
         Comment=Verified digital goods on Bitcoin Cash and Kaspa\n\
         Exec=\"{exec}\"\n\
         Icon={APP_ICON_NAME}\n\
         Terminal=false\n\
         Categories=Network;Finance;\n\
         StartupWMClass=org.hashwick.Desktop\n"
    );
    if std::fs::read_to_string(&entry)
        .map(|existing| existing != contents)
        .unwrap_or(true)
        && std::fs::create_dir_all(&apps_dir).is_ok()
    {
        let _ = std::fs::write(&entry, contents);
    }
}

/// Register the installed icon with GTK so the window (and dialogs) can look it up.
pub(crate) fn register_window_icon(display: &gdk::Display, window: &gtk::Window) {
    if let Some(data_home) = dirs::data_dir() {
        // Force a rescan so an icon written during this launch is visible immediately.
        gtk::IconTheme::for_display(display).add_search_path(data_home.join("icons"));
    }
    window.set_icon_name(Some(APP_ICON_NAME));
    gtk::Window::set_default_icon_name(APP_ICON_NAME);
}

/// Small crisp brand mark for the toolbar.
pub(crate) fn brand_image(pixel_size: i32) -> gtk::Image {
    let image = match brand_texture() {
        Some(texture) => gtk::Image::from_paintable(Some(&texture)),
        None => gtk::Image::new(),
    };
    image.set_pixel_size(pixel_size);
    image
}

/// Render `data` as a crisp black-on-white QR in a `gtk::Picture` (white quiet zone included).
pub(crate) fn qr_picture(data: &str, module_px: usize) -> gtk::Picture {
    match qr::render_qr_rgba(data, module_px) {
        Ok(image) => {
            let stride = image.width() * 4;
            let bytes = glib::Bytes::from_owned(image.pixels().to_vec());
            let texture = gdk::MemoryTexture::new(
                image.width() as i32,
                image.height() as i32,
                gdk::MemoryFormat::R8g8b8a8,
                &bytes,
                stride,
            );
            let picture = gtk::Picture::for_paintable(&texture);
            picture.set_size_request(184, 184);
            picture.set_halign(gtk::Align::Start);
            picture
        }
        Err(_) => gtk::Picture::new(),
    }
}

/// Chain-aware wallet payment URI rendered as text + QR payload.
pub(crate) fn payment_payload(
    chain: hashwick_client::HashwickChain,
    address: &str,
    atomic: u64,
    per_coin: u64,
) -> String {
    model::payment_uri(chain, address, atomic, per_coin)
}
