//! Catalog tab: compact filter/sort bar, dense `gtk::ColumnView` listing table with native
//! column headers, and a structured right-hand inspector (Listing Overview, Cryptographic
//! Verification, Random Samples, Start Purchase).

use gtk4::prelude::*;

use hashwick_client::{FulfillmentMode, HashwickChain};
use hashwick_protocol::ListingStatus;

use crate::model;
use crate::rows::{CatalogRow, CatalogRowData};
use crate::worker;

use super::common;
use super::{PinUiState, Shell, StatusKind, VerifiedListingSlot};

/// Smallest width the inspector pane is squeezed to before the table pane gives up
/// horizontal space instead. At the window's 960px minimum size the inspector gets
/// 960 − 785 (table) − separator ≈ 169px, inside this bound.
const INSPECTOR_MIN_WIDTH: i32 = 140;

/// Keep the catalog table's total width constant while dragging a column divider.
///
/// GtkColumnView's header drag only sets the dragged column's fixed width, which grows
/// or shrinks the whole table. Here the neighbouring column absorbs the opposite delta
/// (the previous column, when the last column itself is dragged), so only the dragged
/// divider moves. Widths are clamped to per-column minimums; at a minimum the excess
/// simply comes out of the total's slack.
fn install_resize_compensation(
    columns: &[gtk4::ColumnViewColumn],
    min_widths: &[i32],
) -> std::rc::Rc<std::cell::RefCell<Vec<i32>>> {
    let widths = std::rc::Rc::new(std::cell::RefCell::new(
        columns.iter().map(|c| c.fixed_width()).collect::<Vec<_>>(),
    ));
    let applying = std::rc::Rc::new(std::cell::Cell::new(false));
    for (index, column) in columns.iter().enumerate() {
        let widths = widths.clone();
        let applying = applying.clone();
        let columns = columns.to_vec();
        let min_widths = min_widths.to_vec();
        column.connect_fixed_width_notify(move |column| {
            if applying.get() {
                return;
            }
            let raw = column.fixed_width();
            let new = raw.clamp(min_widths[index], 2400);
            let mut widths = widths.borrow_mut();
            let delta = new - widths[index];
            widths[index] = new;
            if new != raw {
                applying.set(true);
                column.set_fixed_width(new);
                applying.set(false);
            }
            if delta == 0 || columns.len() < 2 {
                return;
            }
            let neighbor = if index + 1 < columns.len() {
                index + 1
            } else {
                index - 1
            };
            let neighbor_new = (widths[neighbor] - delta).clamp(min_widths[neighbor], 2400);
            if neighbor_new == widths[neighbor] {
                return;
            }
            widths[neighbor] = neighbor_new;
            applying.set(true);
            columns[neighbor].set_fixed_width(neighbor_new);
            applying.set(false);
        });
    }
    widths
}

// ---------------------------------------------------------------------------------------------
// Tab construction
// ---------------------------------------------------------------------------------------------

impl Shell {
    pub(crate) fn catalog_page(&self) -> gtk4::Widget {
        let page = gtk4::Box::new(gtk4::Orientation::Vertical, 6);

        // Filter / sort bar.
        let bar = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        bar.set_margin_top(4);
        bar.set_margin_start(8);
        bar.set_margin_end(8);

        let search_label = gtk4::Label::new(Some("Search"));
        search_label.add_css_class("hw-kv-key");
        bar.append(&search_label);

        let search = &self.w.catalog_search;
        search.set_size_request(200, -1);
        search.set_placeholder_text(Some("title, creator, format..."));
        let search_shell = self.clone();
        search.connect_activate(move |_| {
            search_shell.load_catalog(true);
        });
        bar.append(search);

        let sort_label = gtk4::Label::new(Some("Sort"));
        sort_label.add_css_class("hw-kv-key");
        bar.append(&sort_label);
        let sort = &self.w.catalog_sort;
        let sort_shell = self.clone();
        sort.connect_selected_notify(move |_| {
            sort_shell.load_catalog(true);
        });
        bar.append(sort);

        let category_label = gtk4::Label::new(Some("Category"));
        category_label.add_css_class("hw-kv-key");
        bar.append(&category_label);
        let category = &self.w.catalog_category;
        let category_shell = self.clone();
        category.connect_selected_notify(move |_| {
            category_shell.load_catalog(true);
        });
        bar.append(category);

        let refresh = gtk4::Button::with_label("Refresh");
        let refresh_shell = self.clone();
        refresh.connect_clicked(move |_| {
            refresh_shell.load_catalog(false);
        });
        bar.append(&refresh);
        page.append(&bar);

        // Edge-to-edge split: dense table left, structured inspector right.
        let paned = gtk4::Paned::new(gtk4::Orientation::Horizontal);
        paned.set_vexpand(true);
        // Start with the table pane exactly as wide as the columns (their fixed widths
        // sum to 785px) so there is no empty strip beside Mode; the inspector gets the
        // rest of the window. Measuring the start child is unreliable here: a scrolled
        // ColumnView reports its content minimum (tiny, ellipsized labels) instead of
        // the sum of the fixed column widths.
        paned.set_position(785);
        // The table pane keeps the table's full width (it horizontal-scrolls only if the
        // window cannot fit both panes at their minimums); the inspector pane takes every
        // extra pixel beyond that and gives space back first when the window narrows,
        // down to its own minimum width, instead of the table being squeezed.
        paned.set_shrink_start_child(false);
        paned.set_shrink_end_child(true);

        let view = gtk4::ColumnView::new(Some(self.w.catalog_selection.clone()));
        let columns = [
            self.catalog_column("Title", 355, 0.0, false, |row, label| {
                label.set_text(&row.title);
                label.set_tooltip_text(Some(&row.title));
            }),
            self.catalog_column("Price", 100, 0.0, true, |row, label| {
                label.set_text(&row.price);
                // The full decimal + exact atomic breakdown stays available on hover.
                label.set_tooltip_text(Some(&row.price_detail));
            }),
            self.catalog_column("Creator", 170, 0.0, false, |row, label| {
                label.set_text(&row.creator);
                label.set_tooltip_text(Some(&row.creator));
            }),
            self.catalog_column("Status", 75, 0.0, false, |row, label| {
                label.set_text(&row.status);
                set_status_class(label, row.status_class);
                label.set_tooltip_text(Some(&row.status));
            }),
            self.catalog_column("Mode", 85, 0.0, false, |row, label| {
                label.set_text(&row.mode);
                label.set_tooltip_text(Some(&row.mode));
            }),
        ];
        for column in &columns {
            view.append_column(column);
        }
        let column_widths = install_resize_compensation(&columns, &[80, 52, 56, 60, 48]);
        // Live pane sizing: whenever the window is resized, keep the table pane at least
        // as wide as the columns actually are, so the inspector pane only ever takes
        // space beyond the table (shrinking itself, with scrolling, when the window is
        // narrow). The allocation-width guard stops the handler re-firing on its own
        // position change when GtkPaned clamps the requested position anyway.
        let last_paned_width = std::rc::Rc::new(std::cell::Cell::new(-1));
        let paned_widths = column_widths.clone();
        let paned_for_poll = paned.clone();
        gtk4::glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
            let alloc_width = paned_for_poll.allocated_width();
            if alloc_width == last_paned_width.get() {
                return gtk4::glib::ControlFlow::Continue;
            }
            last_paned_width.set(alloc_width);
            let total: i32 = paned_widths.borrow().iter().sum();
            // Only enforce when the window can fit the table plus the inspector's
            // minimum; below that, forcing the position would fight the window
            // manager (GTK expands the window back to satisfy child minimums), so
            // let the table scroll horizontally until the window grows again.
            if alloc_width >= total + INSPECTOR_MIN_WIDTH
                && paned_for_poll.position() < total
            {
                paned_for_poll.set_position(total);
            }
            gtk4::glib::ControlFlow::Continue
        });
        // Every column has a fixed width and none expands, so the table's total width
        // never changes on its own. (GtkColumnView would otherwise take a drag's width
        // difference from an expanding column and make unrelated barriers jump; the
        // compensation above instead transfers width between neighbouring columns, and
        // the scrolled window absorbs overflow horizontally instead of squeezing.)
        let table_scroll = gtk4::ScrolledWindow::new();
        table_scroll.set_policy(
            gtk4::PolicyType::Automatic,
            gtk4::PolicyType::Automatic,
        );
        // No expansion: extra width belongs to the inspector pane, not to empty space
        // beside the table. The minimum width request makes GtkPaned treat the full
        // column total as the table pane's floor (its content minimum is far smaller).
        table_scroll.set_hexpand(false);
        table_scroll.set_size_request(column_widths.borrow().iter().sum(), -1);
        table_scroll.set_child(Some(&view));
        paned.set_start_child(Some(&table_scroll));

        let scrolled = &self.w.catalog_scroll;
        scrolled.set_policy(
            gtk4::PolicyType::Automatic,
            gtk4::PolicyType::Automatic,
        );
        self.w.catalog_inspector.add_css_class("hw-inspector");
        self.w.catalog_inspector.set_margin_top(8);
        self.w.catalog_inspector.set_margin_bottom(8);
        self.w.catalog_inspector.set_margin_start(8);
        self.w.catalog_inspector.set_margin_end(8);
        scrolled.set_child(Some(&self.w.catalog_inspector));
        // Minimum before the table pane has to give up width; expands to fill whatever
        // the window offers beyond the table. Kept small so the window can still shrink
        // to its 960px minimum with the inspector squeezed (and scrolling internally)
        // instead of the window manager snapping it back open.
        scrolled.set_size_request(INSPECTOR_MIN_WIDTH, -1);
        scrolled.set_hexpand(true);
        paned.set_end_child(Some(scrolled));
        page.append(&paned);

        // Pagination bar.
        let pager = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        pager.set_margin_start(8);
        pager.set_margin_end(8);
        pager.set_margin_bottom(4);
        let prev = gtk4::Button::with_label("Prev");
        let prev_shell = self.clone();
        prev.connect_clicked(move |_| prev_shell.catalog_prev_page());
        pager.append(&prev);
        let info = &self.w.catalog_page_info;
        info.add_css_class("hw-hint");
        pager.append(info);
        let next = gtk4::Button::with_label("Next");
        let next_shell = self.clone();
        next.connect_clicked(move |_| next_shell.catalog_next_page());
        pager.append(&next);
        page.append(&pager);

        // Selection opens the inspector.
        let select_shell = self.clone();
        let selection = self.w.catalog_selection.clone();
        selection.connect_selection_changed(move |selection, position, _| {
            if position == u32::MAX {
                return;
            }
            let Some(row) = selection
                .selected_item()
                .and_downcast_ref::<CatalogRow>()
                .map(CatalogRow::data)
            else {
                return;
            };
            select_shell.catalog_row_selected(row.listing_id);
        });

        self.rebuild_catalog_table();
        self.rebuild_catalog_inspector();
        page.upcast::<gtk4::Widget>()
    }

    /// One native `ColumnViewColumn` with a signal factory bound to `CatalogRowData`.
    fn catalog_column(
        &self,
        title: &str,
        width: i32,
        xalign: f32,
        mono: bool,
        bind: impl Fn(&CatalogRowData, &gtk4::Label) + 'static,
    ) -> gtk4::ColumnViewColumn {
        let factory = gtk4::SignalListItemFactory::new();
        factory.connect_setup(move |_, item| {
            let item = item.downcast_ref::<gtk4::ListItem>().expect("list item");
            let label = gtk4::Label::new(None);
            label.set_xalign(xalign);
            // Columns are user-resizable: text that no longer fits ends in an ellipsis, with the
            // full value available as a hover tooltip set by the bind closure.
            label.set_ellipsize(gtk4::pango::EllipsizeMode::End);
            if mono {
                label.add_css_class("monospace");
            }
            item.set_child(Some(&label));
        });
        factory.connect_bind(move |_, item| {
            let item = item.downcast_ref::<gtk4::ListItem>().expect("list item");
            let row = item
                .item()
                .and_downcast_ref::<CatalogRow>()
                .map(CatalogRow::data)
                .expect("catalog row");
            let label = item
                .child()
                .and_downcast::<gtk4::Label>()
                .expect("column label");
            bind(&row, &label);
        });
        let column = gtk4::ColumnViewColumn::new(Some(title), Some(factory));
        column.set_fixed_width(width);
        column.set_resizable(true);
        column
    }

    fn catalog_prev_page(&self) {
        let page = self.state.borrow().catalog.page.clone();
        let Some(page) = page else { return };
        let new_offset = page.offset.saturating_sub(page.limit.max(1));
        {
            let mut state = self.state.borrow_mut();
            state.catalog.offset = new_offset;
        }
        self.load_catalog(false);
    }

    fn catalog_next_page(&self) {
        let page = self.state.borrow().catalog.page.clone();
        let Some(page) = page else { return };
        if !page.has_more {
            return;
        }
        {
            let mut state = self.state.borrow_mut();
            state.catalog.offset = page.offset + page.limit.max(1);
        }
        self.load_catalog(false);
    }

    fn catalog_row_selected(&self, listing_id: String) {
        {
            let state = self.state.borrow();
            if state.catalog.selected_listing.as_deref() == Some(listing_id.as_str()) {
                return;
            }
        }
        {
            let mut state = self.state.borrow_mut();
            state.catalog.selected_listing = Some(listing_id.clone());
            state.catalog.inspected = VerifiedListingSlot::default();
        }
        self.rebuild_catalog_inspector();
        self.w.catalog_scroll.vadjustment().set_value(0.0);
        self.inspect_listing(&listing_id);
    }

    // ---------------------------------------------------------------------------------------------
    // Table + inspector rendering
    // ---------------------------------------------------------------------------------------------

    pub(crate) fn rebuild_catalog_table(&self) {
        let (page, chain, per_coin) = {
            let state = self.state.borrow();
            let connection = state.connection.as_ref();
            let chain = connection
                .map(|c| c.chain())
                .unwrap_or(HashwickChain::Bch);
            let per_coin = connection
                .map(|c| c.per_coin())
                .unwrap_or_else(|| crate::theme::atomic_units_per_coin(chain));
            (state.catalog.page.clone(), chain, per_coin)
        };
        self.w.catalog_store.remove_all();
        let Some(page) = page else {
            self.w.catalog_page_info
                .set_text("Connect to a storefront to browse listings.");
            return;
        };
        for listing in &page.listings {
            let row = CatalogRow::new(CatalogRowData::new(listing.clone(), chain, per_coin));
            self.w.catalog_store.append(&row);
        }
        let start = if page.listings.is_empty() {
            0
        } else {
            page.offset + 1
        };
        let end = page.offset + page.listings.len() as u64;
        let shown = if page.total == 0 {
            "No listings match the current filters.".to_string()
        } else {
            format!("Showing {start} to {end} of {}", page.total)
        };
        self.w.catalog_page_info.set_text(&shown);
    }

    pub(crate) fn rebuild_catalog_inspector(&self) {
        let container = &self.w.catalog_inspector;
        // Re-measure after CSS font changes; otherwise GTK can keep the first, too-short
        // label height and clip the top of the heading until the window is resized.
        self.w.catalog_scroll.queue_resize();
        self.w.catalog_inspector.queue_resize();
        common::clear_box(container);

        let slot = {
            let state = self.state.borrow();
            state.catalog.inspected.clone_value()
        };
        let Some(verified) = slot else {
            let loading = common::hint(
                if self.state.borrow().connection.is_some() {
                    "Select a listing."
                } else {
                    "Connect to a storefront to browse listings."
                },
            );
            container.append(&loading);
            return;
        };
        let listing = &verified.listing;
        let body = &listing.signed_listing.body;
        let free = model::is_free_listing(&verified);
        let (chain, per_coin) = self.chain_context();
        let pins = self.state.borrow().snapshot.pinned.clone();

        // Header.
        let header = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        header.append(&common::heading(&body.title));
        let signature_badge = if verified.signature_verified {
            common::pill("ML-DSA-65 verified", "hw-pill-ok")
        } else {
            common::pill("Bad signature", "hw-pill-bad")
        };
        header.append(&signature_badge);
        container.append(&header);
        if !body.subtitle.trim().is_empty() {
            container.append(&common::hint(&body.subtitle));
        }
        let byline = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        let author = gtk4::Label::new(Some(&format!("by {}", body.creator_name)));
        author.set_hexpand(true);
        author.set_xalign(0.0);
        author.set_selectable(true);
        author.set_ellipsize(gtk4::pango::EllipsizeMode::End);
        byline.append(&author);
        if let Some(domain) = body.verified_domain.as_deref() {
            byline.append(&common::pill(domain, "hw-pill-ok"));
        }
        container.append(&byline);
        if !body.description.trim().is_empty() {
            let description = gtk4::Label::new(Some(&body.description));
            description.set_wrap(true);
            description.set_xalign(0.0);
            description.set_selectable(true);
            container.append(&description);
        }

        // Listing Overview.
        let overview = common::section(container, "Overview");
        let price = if free {
            "Free".to_string()
        } else {
            crate::theme::format_coins_with(chain, body.price_sats, per_coin)
        };
        common::kv_row(&overview, "Price", &price, true, false);
        common::kv_row(&overview, "Creator", &body.creator_name, false, false);
        common::kv_row(
            &overview,
            "Creator ID",
            &body.creator_id,
            true,
            true,
        );
        common::kv_row(
            &overview,
            "Category",
            category_label(body.category),
            false,
            false,
        );
        common::kv_row(
            &overview,
            "Fulfillment",
            model::mode_label(listing.live_fulfillment_mode),
            false,
            false,
        );
        if !body.format_summary.trim().is_empty() {
            common::kv_row(&overview, "Format", &body.format_summary, false, false);
        }
        common::kv_row(
            &overview,
            "Archive",
            &format!(
                "{} {} (SHA-256 {})",
                crate::model::format_bytes(body.archive.size_bytes),
                body.archive.mime_type,
                crate::model::short_hex(&body.archive.sha256, 10, 6)
            ),
            true,
            true,
        );
        // Files: one compact row per source file, kept in its own section so the list reads
        // separately from the listing facts above. Sampling-enabled listings show per-file
        // part counts instead of every slice artifact.
        if let Some(spec_value) = body.random_sampling.as_ref() {
            match hashwick_protocol::RandomSamplingSpec::from_value(spec_value) {
                Ok(spec) => {
                    let artifacts: Vec<model::ArtifactLite> = body
                        .artifacts
                        .iter()
                        .map(|artifact| model::ArtifactLite {
                            id: artifact.id.clone(),
                            filename: artifact.filename.clone(),
                            label: artifact.label.clone(),
                            plaintext_size_bytes: artifact.plaintext_size_bytes,
                        })
                        .collect();
                    let rows = model::sampling_overview_rows(&spec, &artifacts);
                    if !rows.is_empty() {
                        let files = common::section(container, "Files");
                        for row in rows {
                            common::kv_row(&files, &row.name, &row.detail(), false, false);
                        }
                    }
                }
                Err(_) => {
                    let files = common::section(container, "Files");
                    files.append(&common::hint("Invalid sampling commitment."));
                }
            }
        } else if !body.artifacts.is_empty() {
            let files = common::section(container, "Files");
            for artifact in &body.artifacts {
                common::kv_row(
                    &files,
                    &format!("Artifact '{}'", artifact.label),
                    &format!(
                        "{} ({})",
                        artifact.filename,
                        model::format_bytes(artifact.plaintext_size_bytes)
                    ),
                    true,
                    false,
                );
            }
        }

        // Cryptographic Verification.
        let verification = common::section(container, "Verification");
        let signature_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        let signature_label = gtk4::Label::new(Some("ML-DSA-65 signature"));
        signature_label.add_css_class("hw-kv-key");
        signature_row.append(&signature_label);
        let signature_pill = if verified.signature_verified {
            common::pill("verified locally", "hw-pill-ok")
        } else {
            common::pill("Failed", "hw-pill-bad")
        };
        signature_row.append(&signature_pill);
        verification.append(&signature_row);

        let profile_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
        let profile_label = gtk4::Label::new(Some("Creator profile"));
        profile_label.add_css_class("hw-kv-key");
        profile_row.append(&profile_label);
        let profile_pill = match verified.profile_verified {
            Some(true) => common::pill("verified locally", "hw-pill-ok"),
            Some(false) => common::pill("Tampered", "hw-pill-bad"),
            None => {
                let none = gtk4::Label::new(Some("not provided"));
                none.add_css_class("hw-hint");
                none
            }
        };
        profile_row.append(&profile_pill);
        verification.append(&profile_row);

        let pin_state = self.render_pin_state(
            &verification,
            &pins,
            &body.creator_id,
            &listing.signed_listing.creator_public_key_hex,
        );
        if pin_state != PinUiState::Pinned {
            let (button_label, button_class) = if pin_state == PinUiState::Mismatch {
                ("Overwrite Pin", "hw-pill-warn")
            } else {
                ("Pin Creator Key", "hw-pill-info")
            };
            let pin_button = gtk4::Button::with_label(button_label);
            pin_button.add_css_class(button_class);
            let pin_shell = self.clone();
            let pin_storefront = self
                .state
                .borrow()
                .connection
                .as_ref()
                .map(|c| c.url.clone())
                .unwrap_or_default();
            let pin_creator = body.creator_id.clone();
            pin_button.connect_clicked(move |_| {
                if pin_storefront.is_empty() {
                    pin_shell.set_status(
                        StatusKind::Warn,
                        "Connect to the listing's storefront before pinning a creator",
                    );
                    return;
                }
                let storefront = pin_storefront.clone();
                let creator_id = pin_creator.clone();
                pin_shell
                    .dispatch(format!("Pin {creator_id}"), move |job, vault| {
                        worker::pin_creator(job, vault, &storefront, &creator_id);
                    });
            });
            verification.append(&pin_button);
        }
        if let Some(error) = verified.verification_error.as_deref() {
            verification.append(&common::status_text(error, "hw-bad"));
        }
        common::kv_row(&verification, "Listing ID", &body.listing_id, true, true);
        common::kv_row(
            &verification,
            "Ciphertext SHA-256",
            &body.archive.sha256,
            true,
            true,
        );
        common::kv_row(
            &verification,
            "h_master commitment",
            &body.master_key_commitment,
            true,
            true,
        );

        // Random Samples (only when the listing enables sampling).
        if body.random_sampling.is_some() {
            super::samples::random_samples_section(self, container, &verified);
        }

        // Start Purchase.
        let purchase = common::section(container, "Start Purchase");
        if let Some(guard) = self.listing_guard(&verified) {
            purchase.append(&common::status_text(
                &guard,
                if listing.status == ListingStatus::Delisted || !verified.signature_verified {
                    "hw-bad"
                } else {
                    "hw-warn"
                },
            ));
            return;
        }

        if free {
            purchase.append(&common::status_text(
                "Free release. SHA-256 is verified after download.",
                "hw-ok",
            ));
            let download_button =
                gtk4::Button::with_label("Download Free Release...");
            let download_shell = self.clone();
            let download_storefront = self
                .state
                .borrow()
                .connection
                .as_ref()
                .map(|c| c.url.clone())
                .unwrap_or_default();
            let download_id = body.listing_id.clone();
            download_button.connect_clicked(move |_| {
                let storefront = download_storefront.clone();
                let listing_id = download_id.clone();
                download_shell.set_status(
                    StatusKind::Normal,
                    format!("Downloading free release {listing_id}..."),
                );
                download_shell.dispatch(format!("Download {listing_id}"), move |job, _vault| {
                    worker::download_free(job, &storefront, &listing_id);
                });
            });
            purchase.append(&download_button);
            return;
        }

        // Mode / quantity / price line.
        let form = gtk4::Box::new(gtk4::Orientation::Horizontal, 10);
        let mode_label = gtk4::Label::new(Some("Mode"));
        mode_label.add_css_class("hw-kv-key");
        form.append(&mode_label);
        let modes: Vec<FulfillmentMode> = if listing.seller_online {
            vec![FulfillmentMode::Instant, FulfillmentMode::Manual]
        } else {
            vec![FulfillmentMode::Manual]
        };
        let mode_strings: Vec<String> =
            modes.iter().map(|mode| model::mode_label(*mode).to_string()).collect();
        let mode_drop = mode_dropdown(&mode_strings);
        // Instant is the default whenever the seller is online; manual stays available
        // as an explicit choice, and is the only mode when the seller is offline.
        let selected_mode = if listing.seller_online {
            0
        } else {
            let saved_mode = self.state.borrow().catalog.mode;
            modes
                .iter()
                .position(|mode| *mode == saved_mode)
                .unwrap_or(0)
        };
        {
            let mut state = self.state.borrow_mut();
            state.catalog.mode = modes
                .get(selected_mode)
                .copied()
                .unwrap_or(FulfillmentMode::Manual);
        }
        mode_drop.set_selected(selected_mode as u32);
        let mode_shell = self.clone();
        let mode_models = modes.clone();
        mode_drop.connect_selected_notify(move |drop| {
            let index = drop.selected() as usize;
            if let Some(mode) = mode_models.get(index) {
                mode_shell.state.borrow_mut().catalog.mode = *mode;
            }
        });
        form.append(&mode_drop);

        let quantity_label = gtk4::Label::new(Some("Quantity"));
        quantity_label.add_css_class("hw-kv-key");
        form.append(&quantity_label);
        let quantity = gtk4::SpinButton::new(
            Some(&gtk4::Adjustment::new(1.0, 1.0, 100.0, 1.0, 0.0, 0.0)),
            1.0,
            0,
        );
        let saved_quantity = self.state.borrow().catalog.quantity;
        quantity.set_value(f64::from(saved_quantity));
        common::ignore_scroll(&quantity);
        let quantity_shell = self.clone();
        quantity.connect_value_changed(move |spin| {
            quantity_shell.state.borrow_mut().catalog.quantity =
                spin.value().clamp(1.0, 100.0) as u32;
        });
        form.append(&quantity);

        let total = crate::theme::format_coins_with(
            chain,
            body.price_sats.saturating_mul(u64::from(saved_quantity)),
            per_coin,
        );
        let total_label = gtk4::Label::new(Some(&total));
        total_label.add_css_class("monospace");
        total_label.add_css_class("hw-strong");
        form.append(&total_label);
        purchase.append(&form);

        // Optional extra on top of the base price (pay-what-you-want listings only).
        if body.allow_pay_what_you_want == Some(true) {
            let minor = crate::theme::minor_label(chain);
            let base = crate::theme::format_coins_with(
                chain,
                body.price_sats.saturating_mul(u64::from(saved_quantity)),
                per_coin,
            );
            let pwyw_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
            let pwyw_label = gtk4::Label::new(Some(&format!(
                "Extra (optional, {minor}) on top of {base}"
            )));
            pwyw_label.add_css_class("hw-kv-key");
            pwyw_row.append(&pwyw_label);
            let pwyw_entry = gtk4::Entry::new();
            let saved_pwyw = self.state.borrow().catalog.pwyw.clone();
            pwyw_entry.set_text(&saved_pwyw);
            pwyw_entry.set_size_request(160, -1);
            pwyw_entry.set_placeholder_text(Some(&format!("optional extra in {minor}")));
            let pwyw_shell = self.clone();
            pwyw_entry.buffer().connect_text_notify(move |buffer| {
                pwyw_shell.state.borrow_mut().catalog.pwyw =
                    buffer.text().to_string();
            });
            pwyw_row.append(&pwyw_entry);
            purchase.append(&pwyw_row);
        }

        // BCH surplus change / refund address.
        if chain == HashwickChain::Bch {
            let change_row = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
            let change_label = gtk4::Label::new(Some("Refund address"));
            change_label.add_css_class("hw-kv-key");
            change_row.append(&change_label);
            let change_entry = gtk4::Entry::new();
            let saved_change = self.state.borrow().catalog.change_address.clone();
            change_entry.set_text(&saved_change);
            change_entry.set_hexpand(true);
            change_entry.add_css_class("monospace");
            change_entry.set_placeholder_text(Some("optional bitcoincash:... or bchtest:..."));
            let change_shell = self.clone();
            change_entry
                .buffer()
                .connect_text_notify(move |buffer| {
                    change_shell.state.borrow_mut().catalog.change_address =
                        buffer.text().to_string();
                });
            change_row.append(&change_entry);
            purchase.append(&change_row);
        }

        // Start Swap button.
        let start_shell = self.clone();
        let start_listing = body.listing_id.clone();
        let start_pwyw = body.allow_pay_what_you_want == Some(true);
        let start_chain = chain;
        let start_price = body.price_sats;
        let start_button = gtk4::Button::with_label("Start Swap");
        start_button.add_css_class("suggested-action");
        start_button.connect_clicked(move |_| {
            let (mode, quantity, pwyw, change, storefront) = {
                let state = start_shell.state.borrow();
                let storefront = state
                    .connection
                    .as_ref()
                    .map(|c| c.url.clone())
                    .unwrap_or_default();
                (
                    state.catalog.mode,
                    state.catalog.quantity,
                    state.catalog.pwyw.clone(),
                    state.catalog.change_address.clone(),
                    storefront,
                )
            };
            if storefront.is_empty() {
                start_shell.set_status(
                    StatusKind::Warn,
                    "Connect to the listing's storefront before starting a swap",
                );
                return;
            }
            let base = start_price.saturating_mul(u64::from(quantity));
            let offer_sats = if start_pwyw {
                let extra = pwyw.trim();
                if extra.is_empty() {
                    // No extra entered: plain base-price purchase.
                    None
                } else {
                    match extra.parse::<u64>() {
                        Ok(extra) => Some(base.saturating_add(extra)),
                        Err(_) => {
                            start_shell.set_status(
                                StatusKind::Bad,
                                format!(
                                    "Extra amount is not a valid {} number",
                                    crate::theme::minor_label(start_chain)
                                ),
                            );
                            return;
                        }
                    }
                }
            } else {
                None
            };
            let options = worker::purchase_options(mode, quantity, offer_sats, Some(change));
            let listing_id = start_listing.clone();
            start_shell.set_status(
                StatusKind::Normal,
                format!("Creating escrow purchase request for {listing_id}..."),
            );
            start_shell.dispatch(format!("Buy {listing_id}"), move |job, vault| {
                worker::start_purchase_job(job, vault, &storefront, &listing_id, options);
            });
        });
        purchase.append(&start_button);
    }

    /// Rebuild the inspector without losing the reader's scroll position.
    ///
    /// Background updates (sample fetch/verification, pin changes) must not yank the pane back
    /// to the top. Selecting a different listing still rebuilds with a fresh scroll position.
    pub(crate) fn rebuild_catalog_inspector_keep_scroll(&self) {
        let adjustment = self.w.catalog_scroll.vadjustment();
        let value = adjustment.value();
        // Snap tiny offsets to the top so the first line is never partially clipped.
        let restore = if value < 12.0 { 0.0 } else { value };
        self.rebuild_catalog_inspector();
        gtk4::glib::idle_add_local_once(move || {
            adjustment.set_value(restore);
        });
    }
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

impl VerifiedListingSlot {
    fn clone_value(&self) -> Option<hashwick_client::VerifiedListing> {
        self.value.clone()
    }
}

fn category_label(category: hashwick_protocol::ListingCategory) -> &'static str {
    use hashwick_protocol::ListingCategory as Category;
    match category {
        Category::Music => "Music",
        Category::BooksAndZines => "Books & Zines",
        Category::Software => "Software",
        Category::Datasets => "Datasets",
        Category::AudioAndSamples => "Audio & Samples",
        Category::Video => "Video",
        Category::Other => "Other",
    }
}

fn mode_dropdown(modes: &[String]) -> gtk4::DropDown {
    let items: Vec<&str> = modes.iter().map(String::as_str).collect();
    let strings = gtk4::StringList::new(&items);
    let expression = gtk4::PropertyExpression::new(
        gtk4::StringObject::static_type(),
        None::<&gtk4::Expression>,
        "string",
    );
    gtk4::DropDown::new(Some(strings), Some(expression))
}

/// Reset the status color classes on a bound table cell label.
fn set_status_class(label: &gtk4::Label, class: &str) {
    for stale in ["hw-ok", "hw-bad", "hw-warn"] {
        label.remove_css_class(stale);
    }
    if !class.is_empty() {
        label.add_css_class(class);
    }
}
