//! Vault & Trust tab: Local Vault group box, Pinned Creators (TOFU) table, and Storefront &
//! Indexer Diagnostics.

use gtk4::prelude::*;

use crate::theme;
use crate::worker;

use super::common;
use super::{Connection, Shell};

impl Shell {
    pub(crate) fn vault_page(&self) -> gtk4::Widget {
        let page = gtk4::Box::new(gtk4::Orientation::Vertical, 10);
        page.set_margin_top(8);
        page.set_margin_start(8);
        page.set_margin_end(8);

        let scrolled = gtk4::ScrolledWindow::new();
        scrolled.set_policy(gtk4::PolicyType::Never, gtk4::PolicyType::Automatic);
        scrolled.set_vexpand(true);
        let container = &self.w.vault_container;
        container.set_vexpand(true);
        scrolled.set_child(Some(container));
        page.append(&scrolled);

        self.rebuild_vault();
        page.upcast::<gtk4::Widget>()
    }

    pub(crate) fn rebuild_vault(&self) {
        let container = &self.w.vault_container;
        common::clear_box(container);

        let snapshot = self.state.borrow().snapshot.clone();
        let connection = self.state.borrow().connection.clone();

        // Local Vault.
        let vault_section = common::section(container, "Local Vault");
        common::kv_row(
            &vault_section,
            "Vault file",
            &self.vault_path.to_string_lossy(),
            true,
            true,
        );
        let count_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        let count = gtk4::Label::new(Some(&format!(
            "{} swap backup(s) saved",
            snapshot.swaps.len()
        )));
        count.add_css_class("hw-strong");
        count_row.append(&count);
        vault_section.append(&count_row);
        vault_section.append(&common::hint(
            "Saved swaps, storefronts and creator pins live in this file. It is written \
             atomically and restricted to owner-only permissions (0600) on Unix.",
        ));
        let vault_buttons = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        let import = gtk4::Button::with_label("Import Swap JSON...");
        let import_shell = self.clone();
        import.connect_clicked(move |_| {
            import_shell.pick_and_import_swap();
        });
        vault_buttons.append(&import);
        let refresh = gtk4::Button::with_label("Refresh Vault");
        let refresh_shell = self.clone();
        refresh.connect_clicked(move |_| {
            refresh_shell.refresh_snapshot();
        });
        vault_buttons.append(&refresh);
        vault_section.append(&vault_buttons);

        // Pinned Creators (TOFU).
        let pins_section = common::section(container, "Pinned Creators (TOFU)");
        if snapshot.pinned.is_empty() {
            pins_section.append(&common::hint(
                "No pinned creators yet. Pin a seller key from a listing's Cryptographic \
                 Verification panel.",
            ));
        } else {
            for creator in snapshot.pinned.values() {
                let row = gtk4::Box::new(gtk4::Orientation::Horizontal, 10);
                let name = gtk4::Label::new(Some(&creator.creator_name));
                name.add_css_class("hw-strong");
                row.append(&name);
                let id = gtk4::Label::new(Some(&creator.creator_id));
                id.add_css_class("monospace");
                id.add_css_class("hw-hint");
                id.set_selectable(true);
                row.append(&id);
                let fingerprint = gtk4::Label::new(Some(&creator.public_key_sha256));
                fingerprint.add_css_class("monospace");
                fingerprint.set_hexpand(true);
                fingerprint.set_xalign(0.0);
                fingerprint.set_selectable(true);
                fingerprint.set_ellipsize(gtk4::pango::EllipsizeMode::End);
                row.append(&fingerprint);
                row.append(&common::copy_button(creator.public_key_sha256.clone()));
                if let Some(domain) = creator.verified_domain.as_deref() {
                    row.append(&common::pill(domain, "hw-pill-ok"));
                }
                let unpin = gtk4::Button::with_label("Unpin");
                let unpin_shell = self.clone();
                let unpin_creator = creator.creator_id.clone();
                unpin.connect_clicked(move |_| {
                    let creator_id = unpin_creator.clone();
                    unpin_shell
                        .dispatch(format!("Unpin {creator_id}"), move |job, vault| {
                            worker::unpin_creator(job, vault, &creator_id);
                        });
                });
                row.append(&unpin);
                pins_section.append(&row);
            }
        }

        // Storefront & Indexer Diagnostics.
        let diagnostics = common::section(container, "Storefront & Indexer Diagnostics");
        let Some(connection) = connection.as_ref() else {
            diagnostics.append(&common::hint(
                "Not connected. Use the Storefront menu or the toolbar to connect.",
            ));
            return;
        };
        render_diagnostics(&diagnostics, connection);
    }
}

fn render_diagnostics(parent: &gtk4::Box, connection: &Connection) {
    common::kv_row(parent, "Storefront URL", &connection.url, true, true);
    common::kv_row(parent, "API version", &connection.api_version_label(), false, false);
    common::kv_row(
        parent,
        "Chain",
        theme::chain_label(connection.info.chain),
        false,
        false,
    );
    common::kv_row(
        parent,
        "Network",
        theme::network_label(connection.info.network),
        false,
        false,
    );

    let helper_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
    let helper_label = gtk4::Label::new(Some("Chain helper"));
    helper_label.add_css_class("hw-kv-key");
    helper_row.append(&helper_label);
    let ready = connection.chain_helper_ready();
    let helper_pill = if ready {
        common::pill("Ready", "hw-pill-ok")
    } else {
        common::pill("Unavailable", "hw-pill-bad")
    };
    helper_row.append(&helper_pill);
    parent.append(&helper_row);

    let capabilities = match connection.info.capabilities.as_ref() {
        Some(capabilities) => {
            let mut parts: Vec<&str> = Vec::new();
            if capabilities.chain_helper {
                parts.push("chain helper");
            }
            if capabilities.sse {
                parts.push("live updates (SSE)");
            }
            if capabilities.random_sampling {
                parts.push("random sampling");
            }
            if capabilities.pagination {
                parts.push("pagination");
            }
            parts.push(&capabilities.swap_export_format);
            parts.join(", ")
        }
        None => "API v1 required: capabilities not advertised".to_string(),
    };
    common::kv_row(parent, "Capabilities", &capabilities, false, false);
    common::kv_row(
        parent,
        "Storefront name",
        &connection.info.name,
        false,
        false,
    );
}
