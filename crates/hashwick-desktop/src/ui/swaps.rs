//! Swaps tab: dense swap table (Listing, Chain, Status, Amount, Updated) on the left and the
//! full swap cockpit inspector on the right: Swap & Funding (QR, payment URI, manual funding),
//! Settlement & Decryption (local verification checklist, K_master reveal, download), Refund
//! and Backup sections.

use std::path::PathBuf;

use gtk4::gio;
use gtk4::glib;
use gtk4::prelude::*;

use hashwick_client::{EscrowChainStatus, HashwickChain, RefundExecutionResult};

use crate::model;
use crate::rows::{SwapRow, SwapRowData};
use crate::theme;
use crate::worker;

use super::common;
use super::{Shell, StatusKind};

impl Shell {
    pub(crate) fn swaps_page(&self) -> gtk4::Widget {
        let page = gtk4::Box::new(gtk4::Orientation::Vertical, 6);
        page.set_margin_top(4);

        let paned = gtk4::Paned::new(gtk4::Orientation::Horizontal);
        paned.set_vexpand(true);
        paned.set_position(540);
        // Never let either pane collapse (see the catalog tab for the rationale).
        paned.set_shrink_start_child(false);
        paned.set_shrink_end_child(false);

        let view = gtk4::ColumnView::new(Some(self.w.swaps_selection.clone()));
        view.set_hexpand(true);
        view.append_column(&self.swap_column(
            "Listing",
            None,
            true,
            0.0,
            false,
            |row, label| label.set_text(&row.listing_title),
        ));
        view.append_column(&self.swap_column(
            "Chain",
            Some(110),
            false,
            0.0,
            false,
            |row, label| label.set_text(&row.chain),
        ));
        view.append_column(&self.swap_column(
            "Status",
            Some(130),
            false,
            0.0,
            false,
            |row, label| {
                label.set_text(&row.stage);
                for stale in ["hw-ok", "hw-bad", "hw-warn"] {
                    label.remove_css_class(stale);
                }
                if !row.stage_class.is_empty() {
                    label.add_css_class(row.stage_class);
                }
            },
        ));
        view.append_column(&self.swap_column(
            "Amount",
            Some(150),
            false,
            1.0,
            true,
            |row, label| label.set_text(&row.amount),
        ));
        view.append_column(&self.swap_column(
            "Updated",
            Some(130),
            false,
            0.0,
            true,
            |row, label| label.set_text(&row.updated),
        ));
        paned.set_start_child(Some(&view));

        let scrolled = gtk4::ScrolledWindow::new();
        scrolled.set_policy(gtk4::PolicyType::Automatic, gtk4::PolicyType::Automatic);
        self.w.swap_inspector.set_margin_top(8);
        self.w.swap_inspector.set_margin_bottom(8);
        self.w.swap_inspector.set_margin_start(8);
        self.w.swap_inspector.set_margin_end(8);
        scrolled.set_child(Some(&self.w.swap_inspector));
        scrolled.set_size_request(470, -1);
        paned.set_end_child(Some(&scrolled));
        page.append(&paned);

        let select_shell = self.clone();
        let selection = self.w.swaps_selection.clone();
        selection.connect_selection_changed(move |selection, position, _| {
            if position == u32::MAX {
                return;
            }
            let Some(row) = selection
                .selected_item()
                .and_downcast_ref::<SwapRow>()
                .map(SwapRow::data)
            else {
                return;
            };
            select_shell.swap_row_selected(row.request_id);
        });

        self.rebuild_swaps_table();
        self.rebuild_swap_inspector();
        page.upcast::<gtk4::Widget>()
    }

    /// One native `ColumnViewColumn` with a signal factory bound to `SwapRowData`.
    fn swap_column(
        &self,
        title: &str,
        width: Option<i32>,
        expand: bool,
        xalign: f32,
        mono: bool,
        bind: impl Fn(&SwapRowData, &gtk4::Label) + 'static,
    ) -> gtk4::ColumnViewColumn {
        let factory = gtk4::SignalListItemFactory::new();
        factory.connect_setup(move |_, item| {
            let item = item.downcast_ref::<gtk4::ListItem>().expect("list item");
            let label = gtk4::Label::new(None);
            label.set_xalign(xalign);
            if mono {
                label.add_css_class("monospace");
            }
            item.set_child(Some(&label));
        });
        factory.connect_bind(move |_, item| {
            let item = item.downcast_ref::<gtk4::ListItem>().expect("list item");
            let row = item
                .item()
                .and_downcast_ref::<SwapRow>()
                .map(SwapRow::data)
                .expect("swap row");
            let label = item
                .child()
                .and_downcast::<gtk4::Label>()
                .expect("column label");
            bind(&row, &label);
        });
        let column = gtk4::ColumnViewColumn::new(Some(title), Some(factory));
        if let Some(width) = width {
            column.set_fixed_width(width);
        }
        column.set_expand(expand);
        column
    }

    fn swap_row_selected(&self, request_id: String) {
        let swap = {
            let state = self.state.borrow();
            state
                .snapshot
                .swaps
                .iter()
                .find(|swap| swap.request_id == request_id)
                .cloned()
        };
        match swap {
            Some(swap) => self.open_cockpit(swap),
            None => {
                self.set_status(
                    StatusKind::Bad,
                    format!("Swap {request_id} is not in the vault"),
                );
            }
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Table rendering
    // ---------------------------------------------------------------------------------------------

    pub(crate) fn rebuild_swaps_table(&self) {
        let (swaps, selected) = {
            let state = self.state.borrow();
            let mut swaps = state.snapshot.swaps.clone();
            swaps.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
            let selected = state
                .selected_swap
                .as_ref()
                .map(|cockpit| cockpit.swap.request_id.clone());
            (swaps, selected)
        };
        self.w.swaps_store.remove_all();
        for (index, swap) in swaps.iter().enumerate() {
            let row = SwapRow::new(SwapRowData::new(swap));
            self.w.swaps_store.append(&row);
            if let Some(selected) = selected.as_deref() {
                if selected == swap.request_id {
                    self.w.swaps_selection.set_selected(index as u32);
                }
            }
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Swap cockpit inspector
    // ---------------------------------------------------------------------------------------------

    pub(crate) fn rebuild_swap_inspector(&self) {
        let container = &self.w.swap_inspector;
        common::clear_box(container);

        let cockpit = self.state.borrow().selected_swap.clone();
        let Some(cockpit) = cockpit else {
            container.append(&common::hint(
                "No swap selected. Start an escrow purchase in the Catalog tab, or select a \
                 saved swap from the table above.",
            ));
            return;
        };
        let swap = cockpit.swap.clone();
        let update = cockpit.update.clone();
        let checklist = model::checklist_for(&swap, update.as_ref(), cockpit.listing_verified);

        // Header.
        let header = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        header.append(&common::heading(&swap.listing_title));
        header.append(&common::pill(
            &theme::chain_network_label(Some(swap.chain), swap.network),
            "hw-pill-info",
        ));
        let stage = if cockpit.cancelled {
            "Cancelled"
        } else {
            model::swap_stage(&swap).label()
        };
        header.append(&common::pill(stage, "hw-pill-ok"));
        if let Some(update) = update.as_ref() {
            header.append(&common::pill(
                &format!("{:?}", update.request.status),
                "hw-pill-warn",
            ));
        }
        container.append(&header);

        let identity = gtk4::Box::new(gtk4::Orientation::Vertical, 4);
        common::kv_row(&identity, "Storefront", &swap.storefront_url, true, false);
        common::kv_row(&identity, "Request ID", &swap.request_id, true, true);
        common::kv_row(&identity, "Listing ID", &swap.listing_id, true, true);
        container.append(&identity);

        // Controls: auto-poll and manual sync.
        let controls = gtk4::Box::new(gtk4::Orientation::Horizontal, 10);
        let auto_poll = gtk4::CheckButton::with_label("Auto-poll (5s)");
        auto_poll.set_active(cockpit.auto_poll);
        let poll_shell = self.clone();
        let poll_request = swap.request_id.clone();
        auto_poll.connect_toggled(move |check| {
            if let Some(cockpit) = poll_shell.state.borrow_mut().selected_swap.as_mut() {
                if cockpit.swap.request_id == poll_request {
                    cockpit.auto_poll = check.is_active();
                }
            }
        });
        controls.append(&auto_poll);

        let sync_button = gtk4::Button::with_label("Sync Status");
        let sync_shell = self.clone();
        let sync_request = swap.request_id.clone();
        sync_button.connect_clicked(move |_| {
            sync_shell.request_sync(&sync_request);
        });
        controls.append(&sync_button);
        if cockpit.syncing {
            let syncing = gtk4::Label::new(Some("syncing..."));
            syncing.add_css_class("hw-hint");
            controls.append(&syncing);
        }
        container.append(&controls);

        // Swap & Funding.
        let funding = common::section(container, "Swap & Funding");
        if let Some(offer) = swap.signed_offer.as_ref() {
            if swap.k_master_hex.is_none() && !cockpit.cancelled {
                let per_coin = self.per_coin_for_storefront(&swap.storefront_url, swap.chain);
                let amount = swap
                    .amount_sats
                    .unwrap_or(offer.body.price_sats);
                let escrow_address = swap.escrow_address.clone().unwrap_or_default();
                let payload = common::payment_payload(
                    swap.chain,
                    &escrow_address,
                    amount,
                    per_coin,
                );

                let qr_box = gtk4::Box::new(gtk4::Orientation::Horizontal, 12);
                qr_box.append(&common::qr_picture(&payload, 4));
                let qr_facts = gtk4::Box::new(gtk4::Orientation::Vertical, 4);
                qr_facts.set_hexpand(true);
                common::kv_row(&qr_facts, "Escrow address", &escrow_address, true, true);
                common::kv_row(
                    &qr_facts,
                    "Exact amount",
                    &theme::format_coins_with(swap.chain, amount, per_coin),
                    true,
                    false,
                );
                common::kv_row(&qr_facts, "Payment URI", &payload, true, true);
                if let Some(timeout) = swap
                    .refund_timeout_blocks
                    .or(Some(offer.body.refund_timeout_blocks))
                {
                    common::kv_row(
                        &qr_facts,
                        "Refund timeout",
                        &format!(
                            "{timeout} {}",
                            theme::timeout_unit_label(swap.chain)
                        ),
                        true,
                        false,
                    );
                }
                qr_box.append(&qr_facts);
                funding.append(&qr_box);
                funding.append(&common::hint(
                    "The address and amount are derived locally from the verified seller offer; \
                     the QR encodes the payment URI with the exact amount.",
                ));

                if let Some(txid) = swap.escrow_tx_id.as_deref() {
                    let funded = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
                    let outpoint =
                        gtk4::Label::new(Some(&format!("Funded outpoint {txid}:{}", swap.escrow_vout.unwrap_or(0))));
                    outpoint.add_css_class("monospace");
                    outpoint.add_css_class("hw-ok");
                    outpoint.set_selectable(true);
                    outpoint.set_xalign(0.0);
                    outpoint.set_hexpand(true);
                    funded.append(&outpoint);
                    funding.append(&funded);
                } else {
                    funding.append(&common::hint(
                        "Escrow not detected as funded yet. If the storefront is pre-v1 (no chain \
                         helper), submit the funding transaction manually below.",
                    ));
                    let manual = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
                    let txid_entry = gtk4::Entry::new();
                    txid_entry.set_hexpand(true);
                    txid_entry.add_css_class("monospace");
                    txid_entry.set_placeholder_text(Some("Funding txid"));
                    txid_entry.set_text(&cockpit.manual_txid);
                    let txid_shell = self.clone();
                    let txid_request = swap.request_id.clone();
                    txid_entry
                        .buffer()
                        .connect_text_notify(move |buffer| {
                            if let Some(cockpit) =
                                txid_shell.state.borrow_mut().selected_swap.as_mut()
                            {
                                if cockpit.swap.request_id == txid_request {
                                    cockpit.manual_txid = buffer.text().to_string();
                                }
                            }
                        });
                    manual.append(&txid_entry);
                    let vout_spin = gtk4::SpinButton::new(
                        Some(&gtk4::Adjustment::new(0.0, 0.0, 4_294_967_295.0, 1.0, 0.0, 0.0)),
                        1.0,
                        0,
                    );
                    vout_spin.set_value(f64::from(cockpit.manual_vout));
                    let vout_shell = self.clone();
                    let vout_request = swap.request_id.clone();
                    vout_spin.connect_value_changed(move |spin| {
                        if let Some(cockpit) =
                            vout_shell.state.borrow_mut().selected_swap.as_mut()
                        {
                            if cockpit.swap.request_id == vout_request {
                                cockpit.manual_vout = spin.value() as u32;
                            }
                        }
                    });
                    manual.append(&vout_spin);
                    let submit = gtk4::Button::with_label("Submit Funding");
                    let submit_shell = self.clone();
                    let submit_request = swap.request_id.clone();
                    let submit_storefront = swap.storefront_url.clone();
                    submit.connect_clicked(move |_| {
                        let manual = {
                            let state = submit_shell.state.borrow();
                            state
                                .selected_swap
                                .as_ref()
                                .map(|cockpit| {
                                    (
                                        cockpit.manual_txid.clone(),
                                        cockpit.manual_vout,
                                    )
                                })
                        };
                        let Some((txid, vout)) = manual else {
                            return;
                        };
                        match model::parse_funding_entry(&txid, &vout.to_string()) {
                            Ok((txid, vout)) => {
                                let storefront = submit_storefront.clone();
                                let request_id = submit_request.clone();
                                submit_shell.set_status(
                                    StatusKind::Normal,
                                    format!("Submitting funding notice for {request_id}..."),
                                );
                                submit_shell.dispatch(
                                    format!("Submit funding {request_id}"),
                                    move |job, vault| {
                                        worker::manual_funding_job(
                                            job,
                                            vault,
                                            &storefront,
                                            &request_id,
                                            &txid,
                                            vout,
                                        );
                                    },
                                );
                            }
                            Err(error) => {
                                submit_shell.set_status(StatusKind::Bad, error);
                            }
                        }
                    });
                    manual.append(&submit);
                    funding.append(&manual);

                    let cancel = gtk4::Button::with_label("Cancel Request");
                    let cancel_shell = self.clone();
                    let cancel_request = swap.request_id.clone();
                    let cancel_storefront = swap.storefront_url.clone();
                    cancel.connect_clicked(move |_| {
                        let request_id = cancel_request.clone();
                        let storefront = cancel_storefront.clone();
                        cancel_shell
                            .dispatch(format!("Cancel {request_id}"), move |job, vault| {
                                worker::cancel_request_job(job, vault, &storefront, &request_id);
                            });
                    });
                    funding.append(&cancel);
                }
            } else if cockpit.cancelled {
                funding.append(&common::hint("This request was cancelled."));
            }
        } else {
            funding.append(&common::hint(
                "Waiting for the seller's sealed offer (ML-KEM-768). Keep this swap open; it \
                 auto-polls every 5 seconds.",
            ));
        }

        // Settlement & Decryption (reveal / ZK verification status).
        let settlement = common::section(container, "Settlement & Decryption");
        common::checklist_row(
            &settlement,
            "Listing ML-DSA-65 signature verified",
            checklist.listing_sig,
        );
        common::checklist_row(
            &settlement,
            "Seller offer envelope opened (ML-KEM-768) and ML-DSA-65 verified",
            checklist.offer,
        );
        common::checklist_row(
            &settlement,
            "KKW pi_wrap zero-knowledge proof verified against h_master",
            checklist.zk_wrap,
        );
        common::checklist_row(&settlement, "HTLC escrow address derived locally", checklist.escrow);
        common::checklist_row(
            &settlement,
            "Escrow UTXO funded on-chain and funding notice sealed",
            checklist.funded,
        );
        common::checklist_row(
            &settlement,
            "Seller claim preimage t extracted locally and K_master unwrapped",
            checklist.claimed,
        );
        if let Some(note) = update.as_ref().and_then(|update| update.notes.last()) {
            settlement.append(&common::hint(note));
        }

        if let Some(k_master) = swap.k_master_hex.as_deref() {
            settlement.append(&common::status_text(
                "K_master unwrapped and verified against h_master.",
                "hw-ok",
            ));
            common::kv_row(&settlement, "K_master", k_master, true, true);
            if let Some(txid) = swap.claim_tx_id.as_deref() {
                common::kv_row(&settlement, "claimTxId", txid, true, true);
            }
            if let Some(preimage) = swap.preimage_t_hex.as_deref() {
                common::kv_row(&settlement, "preimage t", preimage, true, true);
            }
            let decrypt = gtk4::Button::with_label("Download & Decrypt...");
            let decrypt_shell = self.clone();
            let decrypt_request = swap.request_id.clone();
            let decrypt_storefront = swap.storefront_url.clone();
            let decrypt_listing = swap.listing_id.clone();
            decrypt.connect_clicked(move |_| {
                decrypt_shell.pick_decrypt_dir(
                    &decrypt_storefront,
                    &decrypt_request,
                    &decrypt_listing,
                );
            });
            settlement.append(&decrypt);
            for output in &cockpit.outputs {
                let line = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
                let name = gtk4::Label::new(Some(
                    &output
                        .label
                        .clone()
                        .unwrap_or_else(|| output.filename.clone()),
                ));
                name.add_css_class("hw-ok");
                name.set_xalign(0.0);
                name.set_hexpand(true);
                name.set_ellipsize(gtk4::pango::EllipsizeMode::End);
                line.append(&name);
                let path = gtk4::Label::new(Some(&output.path.to_string_lossy()));
                path.add_css_class("monospace");
                path.add_css_class("hw-hint");
                path.set_selectable(true);
                line.append(&path);
                let checksum = gtk4::Label::new(Some(&format!(
                    "SHA-256 {} ({})",
                    model::short_hex(&output.sha256, 10, 6),
                    model::format_bytes(output.size_bytes)
                )));
                checksum.add_css_class("monospace");
                checksum.add_css_class("hw-hint");
                line.append(&checksum);
                settlement.append(&line);
            }
        } else if !cockpit.cancelled {
            settlement.append(&common::hint(
                "Not unlocked yet. Wait for the seller claim; the preimage is extracted \
                 locally and K_master is unwrapped only after it hashes to the offer's \
                 hash lock.",
            ));
        }

        // Refund.
        if swap.escrow_tx_id.is_some() && swap.k_master_hex.is_none() && !cockpit.cancelled {
            let refund_section = common::section(container, "Refund");
            let escrow_status = update.as_ref().and_then(|update| update.escrow_status.clone());
            render_escrow_status(&refund_section, &swap.chain, escrow_status.as_ref());

            let address_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
            let address_label = gtk4::Label::new(Some("Refund address"));
            address_label.add_css_class("hw-kv-key");
            address_row.append(&address_label);
            let address_entry = gtk4::Entry::new();
            address_entry.set_hexpand(true);
            address_entry.add_css_class("monospace");
            address_entry.set_placeholder_text(Some(
                match swap.chain {
                    HashwickChain::Bch => "bitcoincash:... or bchtest:...",
                    HashwickChain::Kaspa => "kaspa:...",
                },
            ));
            address_entry.set_text(&cockpit.refund_address);
            let address_shell = self.clone();
            let address_request = swap.request_id.clone();
            address_entry
                .buffer()
                .connect_text_notify(move |buffer| {
                    if let Some(cockpit) =
                        address_shell.state.borrow_mut().selected_swap.as_mut()
                    {
                        if cockpit.swap.request_id == address_request {
                            cockpit.refund_address = buffer.text().to_string();
                        }
                    }
                });
            address_row.append(&address_entry);
            refund_section.append(&address_row);

            let matured = escrow_status
                .as_ref()
                .map(|status| status.can_refund && !status.spent)
                .unwrap_or(true);
            let buttons = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
            let dry_run = gtk4::Button::with_label("Dry-Run Refund (Sign Locally)");
            let broadcast = gtk4::Button::with_label("Sign & Broadcast Refund");
            broadcast.set_sensitive(matured);
            broadcast.set_tooltip_text(Some(if matured {
                "Broadcast the locally signed timeout refund"
            } else {
                "Wait for the CSV timelock to mature"
            }));
            for (button, dry) in [(&dry_run, true), (&broadcast, false)] {
                let shell = self.clone();
                let request_id = swap.request_id.clone();
                let storefront = swap.storefront_url.clone();
                button.connect_clicked(move |_| {
                    let address = {
                        let state = shell.state.borrow();
                        state
                            .selected_swap
                            .as_ref()
                            .map(|cockpit| cockpit.refund_address.trim().to_string())
                            .unwrap_or_default()
                    };
                    if address.is_empty() {
                        shell.set_status(
                            StatusKind::Bad,
                            "Enter a refund address before building the refund",
                        );
                        return;
                    }
                    shell.set_status(
                        StatusKind::Normal,
                        format!(
                            "{} refund for {request_id}...",
                            if dry { "Dry-run" } else { "Broadcasting" }
                        ),
                    );
                    let storefront = storefront.clone();
                    let request = request_id.clone();
                    shell.dispatch(format!("Refund {request_id}"), move |job, vault| {
                        worker::refund_job(job, vault, &storefront, &request, &address, dry);
                    });
                });
            }
            buttons.append(&dry_run);
            buttons.append(&broadcast);
            refund_section.append(&buttons);
            if !matured {
                refund_section.append(&common::hint(
                    "The refund timelock has not matured yet; the dry run still builds and \
                     signs the transaction locally without broadcasting.",
                ));
            }
            if let Some(result) = cockpit.refund.as_ref() {
                render_refund_result(&refund_section, result);
            }
        }

        // Backup.
        let backup = common::section(container, "Backup");
        let backup_buttons = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        let export = gtk4::Button::with_label("Export Swap JSON...");
        let export_shell = self.clone();
        export.connect_clicked(move |_| {
            export_shell.export_selected_swap();
        });
        backup_buttons.append(&export);
        let import = gtk4::Button::with_label("Import Swap JSON...");
        let import_shell = self.clone();
        import.connect_clicked(move |_| {
            import_shell.pick_and_import_swap();
        });
        backup_buttons.append(&import);
        backup.append(&backup_buttons);
        backup.append(&common::hint(
            "Portable hashwick.swap.v1 backups contain the buyer keys needed to sync, decrypt \
             and refund from any machine.",
        ));
    }

    /// Native folder picker for decryption output.
    pub(crate) fn pick_decrypt_dir(
        &self,
        storefront: &str,
        request_id: &str,
        listing_id: &str,
    ) {
        let dialog = gtk4::FileDialog::new();
        dialog.set_title("Download & Decrypt...");
        let shell = self.clone();
        if let Some(parent) = model::default_download_dir(listing_id)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
        {
            let folder = gio::File::for_path(parent);
            dialog.set_initial_folder(Some(&folder));
        }
        let storefront = storefront.to_string();
        let request_id = request_id.to_string();
        let listing_id = listing_id.to_string();
        glib::MainContext::default().spawn_local(async move {
            match dialog.select_folder_future(Some(&shell.w.window)).await {
                Ok(folder) => {
                    if let Some(path) = folder.path() {
                        shell.set_status(
                            StatusKind::Normal,
                            format!(
                                "Downloading and decrypting {listing_id} into {}...",
                                path.display()
                            ),
                        );
                        let out_dir: PathBuf = path;
                        shell.dispatch(
                            format!("Decrypt {request_id}"),
                            move |job, vault| {
                                worker::decrypt_job(
                                    job,
                                    vault,
                                    &storefront,
                                    &request_id,
                                    out_dir,
                                );
                            },
                        );
                    }
                }
                Err(_cancelled) => {}
            }
        });
    }

    /// Atomic units per coin as advertised by the swap's own storefront (or chain default).
    fn per_coin_for_storefront(&self, storefront_url: &str, chain: HashwickChain) -> u64 {
        let state = self.state.borrow();
        match state.connection.as_ref() {
            Some(connection) if connection.url == storefront_url => connection.per_coin(),
            _ => theme::atomic_units_per_coin(chain),
        }
    }
}

fn render_escrow_status(
    parent: &gtk4::Box,
    chain: &HashwickChain,
    escrow_status: Option<&EscrowChainStatus>,
) {
    let Some(status) = escrow_status else {
        parent.append(&common::hint(
            "Maturity data unavailable. Press Sync Status with a chain helper enabled.",
        ));
        return;
    };
    let row = gtk4::Box::new(gtk4::Orientation::Horizontal, 10);
    let confirmations = gtk4::Label::new(Some(&format!(
        "confirmations: {}",
        status.confirmations
    )));
    confirmations.add_css_class("monospace");
    row.append(&confirmations);
    let remaining = gtk4::Label::new(Some(&format!(
        "remaining: {} {}",
        status.blocks_remaining,
        theme::timeout_unit_label(*chain)
    )));
    remaining.add_css_class("monospace");
    row.append(&remaining);
    if status.spent {
        row.append(&common::pill("escrow spent", "hw-pill-bad"));
    } else if status.can_refund {
        row.append(&common::pill("refund matured", "hw-pill-ok"));
    } else {
        row.append(&common::pill("timelock pending", "hw-pill-warn"));
    }
    parent.append(&row);
}

fn render_refund_result(parent: &gtk4::Box, result: &RefundExecutionResult) {
    let title = common::status_text(
        if result.dry_run {
            "Dry-run result (signed locally, not broadcast)"
        } else {
            "Broadcast result"
        },
        if result.dry_run { "hw-warn" } else { "hw-ok" },
    );
    parent.append(&title);
    if let Some(txid) = result.refund_tx_id.as_deref() {
        common::kv_row(parent, "refundTxId", txid, true, true);
    }
    common::kv_row(
        parent,
        "refund amount",
        &theme::format_coins(result.chain, result.refund_amount),
        true,
        false,
    );
    common::kv_row(parent, "refund address", &result.refund_address, true, true);

    let tx = gtk4::Expander::new(Some("Signed refund transaction"));
    let scroll = gtk4::ScrolledWindow::new();
    scroll.set_size_request(-1, 140);
    let view = gtk4::TextView::new();
    view.set_editable(false);
    view.set_monospace(true);
    view.set_wrap_mode(gtk4::WrapMode::WordChar);
    view.buffer().set_text(&model::pretty_signed_transaction(&result.refund_tx_hex));
    scroll.set_child(Some(&view));
    tx.set_child(Some(&scroll));
    parent.append(&tx);

    for note in &result.notes {
        parent.append(&common::hint(note));
    }
}
