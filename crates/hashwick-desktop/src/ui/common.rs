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
    let bytes = glib::Bytes::from_owned(BRAND_MARK_SVG.to_vec());
    let stream = gio::MemoryInputStream::from_bytes(&bytes);
    let pixbuf = gdk_pixbuf::Pixbuf::from_stream(&stream, None::<&gio::Cancellable>).ok()?;
    Some(gdk::Texture::for_pixbuf(&pixbuf))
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
