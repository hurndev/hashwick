//! Background workers: every HTTP request, crypto operation and disk write runs on its own
//! `std::thread`, reporting typed [`WorkerEvent`]s back to the GTK main loop over an mpsc
//! channel.
//!
//! Workers only borrow the shared [`BuyerVault`] behind a mutex, and always release the lock
//! before emitting their result event so the UI thread never blocks drawing a frame.

use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, MutexGuard};

use hashwick_client::{
    download_and_decrypt_listing, execute_refund, start_purchase, sync_swap, verify_random_samples,
    BuyerVault, ClientError, DecryptedOutput, FulfillmentMode, HashwickSwapBackup, IndexerInfo,
    ListListingsQuery, PinnedCreator, PurchaseRequestRecord, RandomSamplesResponse,
    RefundExecutionResult, StartPurchaseOptions, StorefrontClient, SubmitFundingPayload,
    SwapSyncUpdate, VerifiedListing, VerifiedListingsPage, VerifiedRandomSamples,
};
use hashwick_protocol::HealthStatus;

/// Shared, thread-safe handle to the buyer vault.
pub type VaultHandle = Arc<Mutex<BuyerVault>>;

/// Typed messages sent from a background worker to the UI thread.
#[derive(Debug, Clone)]
pub enum WorkerEvent {
    /// Storefront discovery succeeded; `health` is `None` when `/api/health` is unavailable
    /// (pre-v1 storefronts do not expose it).
    Connected {
        url: String,
        info: IndexerInfo,
        api_version: Option<u32>,
        health: Option<HealthStatus>,
        chain_helper_ready: bool,
    },
    ListingsLoaded(VerifiedListingsPage),
    ListingInspected(VerifiedListing),
    PurchaseStarted(HashwickSwapBackup),
    SwapSynced {
        request_id: String,
        update: SwapSyncUpdate,
        updated_swap: HashwickSwapBackup,
    },
    SwapCancelled {
        request_id: String,
        record: PurchaseRequestRecord,
    },
    /// Manually submitted escrow funding (pre-v1 storefronts without the chain helper).
    ManualFundingSubmitted {
        request_id: String,
        record: PurchaseRequestRecord,
        updated_swap: HashwickSwapBackup,
    },
    FilesDecrypted {
        request_id: Option<String>,
        listing_id: String,
        outputs: Vec<DecryptedOutput>,
    },
    RefundCompleted {
        result: RefundExecutionResult,
        updated_swap: HashwickSwapBackup,
    },
    CreatorPinned(PinnedCreator),
    CreatorUnpinned(String),
    SwapImported(HashwickSwapBackup),
    SwapExported {
        request_id: String,
        path: PathBuf,
    },
    /// Random-samples sidecar fetched; `Err` carries a graceful unavailability note
    /// (HTTP 404 on older storefronts, transport errors, ...).
    RandomSamplesFetched {
        listing_id: String,
        result: Result<Box<RandomSamplesResponse>, String>,
    },
    /// Full local verification + decryption of the sample reveal sidecar.
    RandomSamplesVerified {
        listing_id: String,
        result: Result<Box<VerifiedRandomSamples>, String>,
    },
    Error {
        context: String,
        message: String,
    },
    /// Internal sentinel emitted exactly once per job, after every other event.
    Finished,
}

/// One `(job id, event)` pair queued for the UI.
#[derive(Debug, Clone)]
pub struct WorkerMessage {
    pub job_id: u64,
    pub event: WorkerEvent,
}

/// Handle passed to every worker closure for emitting events.
pub struct JobContext {
    job_id: u64,
    tx: Sender<WorkerMessage>,
}

impl JobContext {
    /// Queue one event for the UI main loop to drain.
    pub fn emit(&self, event: WorkerEvent) {
        let _ = self.tx.send(WorkerMessage {
            job_id: self.job_id,
            event,
        });
    }
}

struct FinishedGuard {
    job_id: u64,
    tx: Sender<WorkerMessage>,
}

impl Drop for FinishedGuard {
    fn drop(&mut self) {
        let _ = self.tx.send(WorkerMessage {
            job_id: self.job_id,
            event: WorkerEvent::Finished,
        });
    }
}

/// Spawn one detached worker thread. A `Finished` event is always emitted, even if the task
/// panics, so the UI's busy indicator can never get stuck.
pub fn launch<F>(job_id: u64, tx: Sender<WorkerMessage>, vault: VaultHandle, task: F)
where
    F: FnOnce(&JobContext, &VaultHandle) + Send + 'static,
{
    std::thread::spawn(move || {
        let job = JobContext {
            job_id,
            tx: tx.clone(),
        };
        let _guard = FinishedGuard {
            job_id,
            tx: tx.clone(),
        };
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            task(&job, &vault);
        }));
        if outcome.is_err() {
            job.emit(WorkerEvent::Error {
                context: "background task".to_string(),
                message: "worker panicked; the operation was aborted".to_string(),
            });
        }
    });
}

/// Lock the vault, recovering the guard if a previous worker panicked while holding it.
pub fn lock_vault(vault: &VaultHandle) -> MutexGuard<'_, BuyerVault> {
    vault
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn report(job: &JobContext, context: &str, error: impl std::fmt::Display) {
    job.emit(WorkerEvent::Error {
        context: context.to_string(),
        message: error.to_string(),
    });
}

fn vault_error(message: impl Into<String>) -> ClientError {
    ClientError::Vault(message.into())
}

// ---------------------------------------------------------------------------------------------
// Discovery + catalog
// ---------------------------------------------------------------------------------------------

/// Connect to a storefront: fetch discovery info, health, then the first catalog page.
///
/// Pre-v1 storefronts expose neither `/api/health` nor `capabilities`; chain-helper readiness
/// then falls back to probing `GET /api/chain/status` directly.
pub fn connect(job: &JobContext, raw_url: &str, query: ListListingsQuery) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Connect", error),
    };
    let (info, api_version) = match client.fetch_info() {
        Ok(value) => value,
        Err(error) => return report(job, "Connect", error),
    };
    let health = client.fetch_health().ok();
    let chain_helper_ready = info
        .capabilities
        .as_ref()
        .map(|capabilities| capabilities.chain_helper)
        .or_else(|| health.as_ref().map(|h| h.chain_provider_ready))
        .unwrap_or_else(|| client.chain_status().is_ok());
    job.emit(WorkerEvent::Connected {
        url: client.base_url().to_string(),
        info,
        api_version,
        health,
        chain_helper_ready,
    });

    match client.list_listings(&query) {
        Ok(page) => job.emit(WorkerEvent::ListingsLoaded(page)),
        Err(error) => report(job, "Catalog", error),
    }
}

pub fn load_listings(job: &JobContext, raw_url: &str, query: ListListingsQuery) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Catalog", error),
    };
    match client.list_listings(&query) {
        Ok(page) => job.emit(WorkerEvent::ListingsLoaded(page)),
        Err(error) => report(job, "Catalog", error),
    }
}

pub fn inspect_listing(job: &JobContext, raw_url: &str, listing_id: &str) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Inspect listing", error),
    };
    match client.get_listing(listing_id) {
        Ok(verified) => job.emit(WorkerEvent::ListingInspected(verified)),
        Err(error) => report(job, "Inspect listing", error),
    }
}

/// Fetch a creator profile and pin its ML-DSA-65 key (trust on first use / explicit override).
pub fn pin_creator(job: &JobContext, vault: &VaultHandle, raw_url: &str, creator_id: &str) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Pin creator", error),
    };
    let profile = match client.get_creator_profile(creator_id) {
        Ok(Some(profile)) => profile,
        Ok(None) => {
            return report(
                job,
                "Pin creator",
                ClientError::InvalidInput(format!(
                    "storefront has no creator profile for {creator_id}"
                )),
            )
        }
        Err(error) => return report(job, "Pin creator", error),
    };
    let pinned = {
        let mut guard = lock_vault(vault);
        let pinned = match guard.pin_creator(
            &profile.body.creator_id,
            &profile.body.creator_name,
            &profile.creator_public_key_hex,
            profile.body.verified_domain.as_deref(),
        ) {
            Ok(pinned) => pinned,
            Err(error) => return report(job, "Pin creator", error),
        };
        if let Err(error) = guard.save() {
            return report(job, "Pin creator", error);
        }
        pinned
    };
    job.emit(WorkerEvent::CreatorPinned(pinned));
}

pub fn unpin_creator(job: &JobContext, vault: &VaultHandle, creator_id: &str) {
    let mut guard = lock_vault(vault);
    guard.data_mut().pinned_creators.remove(creator_id);
    if let Err(error) = guard.save() {
        return report(job, "Unpin creator", error);
    }
    drop(guard);
    job.emit(WorkerEvent::CreatorUnpinned(creator_id.to_string()));
}

// ---------------------------------------------------------------------------------------------
// Verifiable random samples
// ---------------------------------------------------------------------------------------------

/// Fetch the random-samples sidecar without ever failing hard: pre-sampling storefronts
/// answer HTTP 404, which surfaces to the UI as a plain "unavailable" note.
pub fn fetch_random_samples_job(job: &JobContext, raw_url: &str, listing_id: &str) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => {
            job.emit(WorkerEvent::RandomSamplesFetched {
                listing_id: listing_id.to_string(),
                result: Err(error.to_string()),
            });
            return;
        }
    };
    let result = match client.fetch_random_samples(listing_id) {
        Ok(response) => Ok(Box::new(response)),
        Err(ClientError::Api { status: 404, .. }) => Err(format!(
            "this storefront does not serve random samples for {listing_id} (HTTP 404)"
        )),
        Err(error) => Err(error.to_string()),
    };
    job.emit(WorkerEvent::RandomSamplesFetched {
        listing_id: listing_id.to_string(),
        result,
    });
}

/// Run the full local verification pipeline: fetch the listing and the sidecar fresh, verify
/// the ML-DSA-65 signature, recompute the block-hash selection, check every KKW pi_sample
/// proof, and decrypt each sampled slice.
pub fn verify_random_samples_job(job: &JobContext, raw_url: &str, listing_id: &str) {
    let outcome = (|| {
        let client = StorefrontClient::new(raw_url)?;
        let listing = client.get_listing(listing_id)?;
        let response = client.fetch_random_samples(listing_id)?;
        let verified = verify_random_samples(&client, &listing, &response)?;
        Ok::<Box<VerifiedRandomSamples>, ClientError>(Box::new(verified))
    })();
    job.emit(WorkerEvent::RandomSamplesVerified {
        listing_id: listing_id.to_string(),
        result: outcome.map_err(|error| error.to_string()),
    });
}

// ---------------------------------------------------------------------------------------------
// Download / purchase / swap lifecycle
// ---------------------------------------------------------------------------------------------

pub fn download_free(job: &JobContext, raw_url: &str, listing_id: &str, out_dir: PathBuf) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Download", error),
    };
    let verified = match client.get_listing(listing_id) {
        Ok(verified) => verified,
        Err(error) => return report(job, "Download", error),
    };
    let body = &verified.listing.signed_listing.body;
    if body.is_free_release != Some(true) && body.price_sats != 0 {
        return report(
            job,
            "Download",
            ClientError::InvalidInput(format!(
                "listing {listing_id} is paid; use the escrow purchase flow instead"
            )),
        );
    }
    match download_and_decrypt_listing(&client, &verified, None, &out_dir) {
        Ok(outputs) => job.emit(WorkerEvent::FilesDecrypted {
            request_id: None,
            listing_id: listing_id.to_string(),
            outputs,
        }),
        Err(error) => report(job, "Download", error),
    }
}

pub fn start_purchase_job(
    job: &JobContext,
    vault: &VaultHandle,
    raw_url: &str,
    listing_id: &str,
    options: StartPurchaseOptions,
) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Purchase", error),
    };
    let (info, _) = match client.fetch_info() {
        Ok(value) => value,
        Err(error) => return report(job, "Purchase", error),
    };
    let verified = match client.get_listing(listing_id) {
        Ok(verified) => verified,
        Err(error) => return report(job, "Purchase", error),
    };
    let swap = {
        let mut guard = lock_vault(vault);
        match start_purchase(&client, &info, &mut guard, &verified, options) {
            Ok(swap) => swap,
            Err(error) => return report(job, "Purchase", error),
        }
    };
    job.emit(WorkerEvent::PurchaseStarted(swap));
}

pub fn sync_swap_job(job: &JobContext, vault: &VaultHandle, raw_url: &str, request_id: &str) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Sync swap", error),
    };
    let (info, _) = match client.fetch_info() {
        Ok(value) => value,
        Err(error) => return report(job, "Sync swap", error),
    };
    let (update, updated_swap) = {
        let mut guard = lock_vault(vault);
        let update = match sync_swap(&client, &info, &mut guard, request_id) {
            Ok(update) => update,
            Err(error) => return report(job, "Sync swap", error),
        };
        let swap = match guard.get_swap(request_id).cloned() {
            Some(swap) => swap,
            None => {
                return report(
                    job,
                    "Sync swap",
                    vault_error(format!("swap {request_id} disappeared from the vault")),
                )
            }
        };
        (update, swap)
    };
    job.emit(WorkerEvent::SwapSynced {
        request_id: request_id.to_string(),
        update,
        updated_swap,
    });
}

pub fn cancel_request_job(job: &JobContext, vault: &VaultHandle, raw_url: &str, request_id: &str) {
    let cancel_token = {
        let guard = lock_vault(vault);
        guard
            .get_swap(request_id)
            .and_then(|swap| swap.cancel_token_hex.clone())
    };
    let Some(cancel_token) = cancel_token else {
        return report(
            job,
            "Cancel request",
            vault_error(format!("swap {request_id} has no cancel token saved")),
        );
    };
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Cancel request", error),
    };
    match client.cancel_request(request_id, &cancel_token) {
        Ok(record) => job.emit(WorkerEvent::SwapCancelled {
            request_id: request_id.to_string(),
            record,
        }),
        Err(error) => report(job, "Cancel request", error),
    }
}

/// Submit escrow funding manually with a txid/vout the buyer observed in their wallet.
///
/// This exists for storefronts that do not advertise the chain helper capability (pre-v1
/// deployments), where `sync_swap` cannot auto-detect the escrow UTXO. The payload uses the
/// legacy plaintext escrow fields exactly like the SDK's own funding path.
pub fn manual_funding_job(
    job: &JobContext,
    vault: &VaultHandle,
    raw_url: &str,
    request_id: &str,
    txid: &str,
    vout: u32,
) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Submit funding", error),
    };
    let (record, updated_swap) = {
        let mut guard = lock_vault(vault);
        let swap = match guard.get_swap(request_id).cloned() {
            Some(swap) => swap,
            None => {
                return report(
                    job,
                    "Submit funding",
                    vault_error(format!("no swap backup found for request '{request_id}'")),
                )
            }
        };
        let offer = match swap.signed_offer.clone() {
            Some(offer) => offer,
            None => {
                return report(
                    job,
                    "Submit funding",
                    ClientError::InvalidInput(
                        "cannot submit funding before the seller offer is verified".to_string(),
                    ),
                )
            }
        };
        let escrow_address = match swap.escrow_address.clone() {
            Some(address) => address,
            None => {
                return report(
                    job,
                    "Submit funding",
                    ClientError::InvalidInput("swap has no escrow address".to_string()),
                )
            }
        };
        let payload = SubmitFundingPayload {
            escrow_address: Some(escrow_address),
            escrow_tx_id: Some(txid.to_string()),
            escrow_vout: Some(vout),
            buyer_pubkey_hex: Some(swap.buyer_escrow_pubkey_hex.clone()),
            hash_lock_hex: Some(offer.body.hash_lock_hex.clone()),
            amount_sats: swap.amount_sats.or(Some(offer.body.price_sats)),
            refund_timeout_blocks: swap
                .refund_timeout_blocks
                .unwrap_or(offer.body.refund_timeout_blocks),
            cancel_token: swap.cancel_token_hex.clone(),
            ..SubmitFundingPayload::default()
        };
        let record = match client.submit_funding(request_id, &payload) {
            Ok(record) => record,
            Err(error) => return report(job, "Submit funding", error),
        };
        if let Some(stored) = guard.get_swap_mut(request_id) {
            stored.escrow_tx_id = Some(txid.to_string());
            stored.escrow_vout = Some(vout);
            stored.updated_at = chrono::Utc::now().to_rfc3339();
        }
        if let Err(error) = guard.save() {
            return report(job, "Submit funding", error);
        }
        let updated_swap = match guard.get_swap(request_id).cloned() {
            Some(swap) => swap,
            None => {
                return report(
                    job,
                    "Submit funding",
                    vault_error(format!("swap {request_id} disappeared from the vault")),
                )
            }
        };
        (record, updated_swap)
    };
    job.emit(WorkerEvent::ManualFundingSubmitted {
        request_id: request_id.to_string(),
        record,
        updated_swap,
    });
}

pub fn decrypt_job(
    job: &JobContext,
    vault: &VaultHandle,
    raw_url: &str,
    request_id: &str,
    out_dir: PathBuf,
) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Decrypt", error),
    };
    let (info, _) = match client.fetch_info() {
        Ok(value) => value,
        Err(error) => return report(job, "Decrypt", error),
    };
    let (k_master, listing_id) = {
        let mut guard = lock_vault(vault);
        let update = match sync_swap(&client, &info, &mut guard, request_id) {
            Ok(update) => update,
            Err(error) => return report(job, "Decrypt", error),
        };
        let (k_master, listing_id) = match guard.get_swap(request_id) {
            Some(swap) => (swap.k_master_hex.clone(), swap.listing_id.clone()),
            None => {
                return report(
                    job,
                    "Decrypt",
                    vault_error(format!("swap {request_id} disappeared from the vault")),
                )
            }
        };
        (k_master.or(update.k_master_hex), listing_id)
    };
    let Some(k_master) = k_master else {
        return report(
            job,
            "Decrypt",
            ClientError::InvalidInput(
                "swap is not unlocked yet; wait for the seller claim to reveal the preimage"
                    .to_string(),
            ),
        );
    };
    let verified = match client.get_listing(&listing_id) {
        Ok(verified) => verified,
        Err(error) => return report(job, "Decrypt", error),
    };
    match download_and_decrypt_listing(&client, &verified, Some(&k_master), &out_dir) {
        Ok(outputs) => job.emit(WorkerEvent::FilesDecrypted {
            request_id: Some(request_id.to_string()),
            listing_id,
            outputs,
        }),
        Err(error) => report(job, "Decrypt", error),
    }
}

pub fn refund_job(
    job: &JobContext,
    vault: &VaultHandle,
    raw_url: &str,
    request_id: &str,
    refund_address: &str,
    dry_run: bool,
) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Refund", error),
    };
    let (info, _) = match client.fetch_info() {
        Ok(value) => value,
        Err(error) => return report(job, "Refund", error),
    };
    let result = {
        let mut guard = lock_vault(vault);
        match execute_refund(
            &client,
            &info,
            &mut guard,
            request_id,
            refund_address,
            dry_run,
        ) {
            Ok(result) => result,
            Err(error) => return report(job, "Refund", error),
        }
    };
    let updated_swap = {
        let guard = lock_vault(vault);
        match guard.get_swap(request_id).cloned() {
            Some(swap) => swap,
            None => {
                return report(
                    job,
                    "Refund",
                    vault_error(format!("swap {request_id} disappeared from the vault")),
                )
            }
        }
    };
    job.emit(WorkerEvent::RefundCompleted {
        result,
        updated_swap,
    });
}

// ---------------------------------------------------------------------------------------------
// Vault housekeeping
// ---------------------------------------------------------------------------------------------

pub fn export_swap_job(job: &JobContext, vault: &VaultHandle, request_id: &str, path: PathBuf) {
    {
        let guard = lock_vault(vault);
        if let Err(error) = guard.export_swap_file(request_id, &path) {
            return report(job, "Export swap", error);
        }
    }
    job.emit(WorkerEvent::SwapExported {
        request_id: request_id.to_string(),
        path,
    });
}

pub fn import_swap_job(job: &JobContext, vault: &VaultHandle, path: PathBuf) {
    let swap = {
        let mut guard = lock_vault(vault);
        match guard.import_swap_file(&path) {
            Ok(swap) => swap,
            Err(error) => return report(job, "Import swap", error),
        }
    };
    job.emit(WorkerEvent::SwapImported(swap));
}

/// Convenience helper so the UI can construct purchase options consistently.
pub fn purchase_options(
    mode: FulfillmentMode,
    quantity: u32,
    offer_sats: Option<u64>,
    buyer_change_address: Option<String>,
) -> StartPurchaseOptions {
    StartPurchaseOptions {
        purchase_mode: Some(mode),
        quantity: Some(quantity.max(1)),
        offer_sats,
        buyer_change_address: buyer_change_address
            .map(|address| address.trim().to_string())
            .filter(|address| !address.is_empty()),
        request_kind: None,
    }
}
