//! GObject view-model rows backing the dense Catalog and Swaps tables.
//!
//! Each row precomputes its display strings once (chain-aware, from the live connection) so
//! the list factories stay tiny, and keeps the full domain object for selection handling.

use std::cell::RefCell;

use gtk4::glib;
use glib::subclass::types::ObjectSubclassIsExt;

use crate::model;
use crate::theme;
use hashwick_client::{HashwickChain, HashwickSwapBackup, VerifiedListing};

// ---------------------------------------------------------------------------------------------
// Catalog rows
// ---------------------------------------------------------------------------------------------

/// Precomputed display data for one catalog table row.
#[derive(Debug, Clone)]
pub struct CatalogRowData {
    pub listing: VerifiedListing,
    pub listing_id: String,
    pub title: String,
    pub price: String,
    pub creator: String,
    pub status: String,
    pub status_class: &'static str,
    pub mode: String,
    /// Full price with the exact atomic value — shown as the cell tooltip when the compact
    /// cell text does not fit.
    pub price_detail: String,
}

impl CatalogRowData {
    /// Build the display row, formatting the price in the storefront's own atomic units.
    pub fn new(listing: VerifiedListing, chain: HashwickChain, per_coin: u64) -> Self {
        let body = &listing.listing.signed_listing.body;
        let (price, price_detail) = if model::is_free_listing(&listing) {
            ("Free".to_string(), "Free release".to_string())
        } else {
            (
                theme::format_coins_compact(chain, body.price_sats, per_coin),
                theme::format_coins_with(chain, body.price_sats, per_coin),
            )
        };
        let (status, status_class) = if !listing.signature_verified {
            ("Bad signature".to_string(), "hw-bad")
        } else if listing.listing.auto_hidden {
            ("Paused".to_string(), "hw-warn")
        } else if listing.listing.status == hashwick_protocol::ListingStatus::Delisted {
            ("Delisted".to_string(), "hw-bad")
        } else {
            ("Verified".to_string(), "hw-ok")
        };
        CatalogRowData {
            listing_id: body.listing_id.clone(),
            title: body.title.clone(),
            price,
            creator: body.creator_name.clone(),
            status,
            status_class,
            mode: if listing.listing.auto_hidden {
                "Paused".to_string()
            } else {
                model::mode_label(listing.listing.live_fulfillment_mode).to_string()
            },
            price_detail,
            listing,
        }
    }
}

mod catalog_imp {
    use super::*;
    use super::{CatalogRowData, RefCell};
    use glib::subclass::object::ObjectImpl;
    use glib::subclass::types::ObjectSubclass;

    pub struct CatalogRow {
        pub data: RefCell<Option<CatalogRowData>>,
    }

    impl Default for CatalogRow {
        fn default() -> Self {
            Self {
                data: RefCell::new(None),
            }
        }
    }

    #[glib::object_subclass]
    impl ObjectSubclass for CatalogRow {
        const NAME: &'static str = "HashwickCatalogRow";
        type Type = super::CatalogRow;
        type ParentType = glib::Object;
    }

    impl ObjectImpl for CatalogRow {}
}

glib::wrapper! {
    pub struct CatalogRow(ObjectSubclass<catalog_imp::CatalogRow>);
}

impl CatalogRow {
    pub fn new(data: CatalogRowData) -> Self {
        let row: Self = glib::Object::new();
        let imp = row.imp();
        *imp.data.borrow_mut() = Some(data);
        row
    }

    pub fn data(&self) -> CatalogRowData {
        let imp = self.imp();
        imp.data
            .borrow()
            .clone()
            .expect("catalog row data is set at construction")
    }
}

// ---------------------------------------------------------------------------------------------
// Swap rows
// ---------------------------------------------------------------------------------------------

/// Precomputed display data for one saved-swap table row.
#[derive(Debug, Clone)]
pub struct SwapRowData {
    pub request_id: String,
    pub listing_title: String,
    pub chain: String,
    pub stage: String,
    pub stage_class: &'static str,
    pub amount: String,
    pub updated: String,
}

impl SwapRowData {
    pub fn new(swap: &HashwickSwapBackup) -> Self {
        let stage = model::swap_stage(swap);
        let amount = swap
            .signed_offer
            .as_ref()
            .map(|offer| offer.body.price_sats)
            .or(swap.amount_sats)
            .map(|atomic| theme::format_coins(swap.chain, atomic))
            .unwrap_or_else(|| "-".to_string());
        SwapRowData {
            request_id: swap.request_id.clone(),
            listing_title: swap.listing_title.clone(),
            chain: theme::chain_network_label(Some(swap.chain), swap.network),
            stage: stage.label().to_string(),
            stage_class: match stage {
                model::SwapStage::Unlocked => "hw-ok",
                model::SwapStage::Funded => "hw-warn",
                _ => "",
            },
            amount,
            updated: model::timestamp_short(&swap.updated_at),
        }
    }
}

mod swap_imp {
    use super::*;
    use super::{SwapRowData, RefCell};
    use glib::subclass::object::ObjectImpl;
    use glib::subclass::types::ObjectSubclass;

    pub struct SwapRow {
        pub data: RefCell<Option<SwapRowData>>,
    }

    impl Default for SwapRow {
        fn default() -> Self {
            Self {
                data: RefCell::new(None),
            }
        }
    }

    #[glib::object_subclass]
    impl ObjectSubclass for SwapRow {
        const NAME: &'static str = "HashwickSwapRow";
        type Type = super::SwapRow;
        type ParentType = glib::Object;
    }

    impl ObjectImpl for SwapRow {}
}

glib::wrapper! {
    pub struct SwapRow(ObjectSubclass<swap_imp::SwapRow>);
}

impl SwapRow {
    pub fn new(data: SwapRowData) -> Self {
        let row: Self = glib::Object::new();
        let imp = row.imp();
        *imp.data.borrow_mut() = Some(data);
        row
    }

    pub fn data(&self) -> SwapRowData {
        let imp = self.imp();
        imp.data
            .borrow()
            .clone()
            .expect("swap row data is set at construction")
    }
}
