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
    RefundExecutionResult, StartPurchaseOptions, StorefrontClient, SwapSyncUpdate, VerifiedListing,
    VerifiedListingsPage, VerifiedRandomSamples,
};

/// Shared, thread-safe handle to the buyer vault.
pub type VaultHandle = Arc<Mutex<BuyerVault>>;

/// Typed messages sent from a background worker to the UI thread.
#[derive(Debug, Clone)]
pub enum WorkerEvent {
    /// Storefront discovery succeeded. Only Hashwick API v1 storefronts with a ready chain
    /// helper can connect, so `chain_helper_ready` is always true after a successful connect.
    Connected {
        url: String,
        info: IndexerInfo,
        api_version: Option<u32>,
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
    FilesDecrypted {
        request_id: Option<String>,
        listing_id: String,
        outputs: Vec<DecryptedOutput>,
        /// Temporary directory holding the freshly decrypted file(s) until the user picks a
        /// save destination; cleaned up after the move or when the save prompt is cancelled.
        staging_dir: PathBuf,
    },
    FilesSaved {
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
    /// A receipt import needs its passphrase; the UI prompts and retries with it.
    PassphraseRequired {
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
/// Only Hashwick API v1 storefronts with an advertised chain helper are accepted. The desktop
/// relies on the chain helper to auto-detect escrow funding, so legacy (pre-v1) storefronts are
/// rejected with an actionable message instead of falling back to manual entry.
pub fn connect(job: &JobContext, raw_url: &str, query: ListListingsQuery) {
    let client = match StorefrontClient::new(raw_url) {
        Ok(client) => client,
        Err(error) => return report(job, "Connect", error),
    };
    let (info, api_version) = match client.fetch_info() {
        Ok(value) => value,
        Err(error) => return report(job, "Connect", error),
    };
    if let Err(message) = crate::model::require_api_v1(&info, api_version) {
        return report(job, "Connect", ClientError::InvalidInput(message));
    }
    let health = client.fetch_health().ok();
    if let Some(health) = health.as_ref() {
        if !health.chain_provider_ready {
            return report(
                job,
                "Connect",
                ClientError::InvalidInput(
                    "The storefront's chain helper is not ready. Try again once its chain \
                     provider is connected."
                        .to_string(),
                ),
            );
        }
    }
    job.emit(WorkerEvent::Connected {
        url: client.base_url().to_string(),
        info,
        api_version,
        chain_helper_ready: true,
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

pub fn download_free(job: &JobContext, raw_url: &str, listing_id: &str) {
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
    let staging_dir = staging_dir_for(listing_id);
    match download_and_decrypt_listing(&client, &verified, None, &staging_dir) {
        Ok(outputs) => job.emit(WorkerEvent::FilesDecrypted {
            request_id: None,
            listing_id: listing_id.to_string(),
            outputs,
            staging_dir,
        }),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&staging_dir);
            report(job, "Download", error)
        }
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

pub fn decrypt_job(job: &JobContext, vault: &VaultHandle, raw_url: &str, request_id: &str) {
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
    let staging_dir = staging_dir_for(&listing_id);
    match download_and_decrypt_listing(&client, &verified, Some(&k_master), &staging_dir) {
        Ok(outputs) => job.emit(WorkerEvent::FilesDecrypted {
            request_id: Some(request_id.to_string()),
            listing_id,
            outputs,
            staging_dir,
        }),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&staging_dir);
            report(job, "Decrypt", error)
        }
    }
}

/// Where the user chose to put freshly decrypted files via the native save prompt.
pub enum SaveTarget {
    /// One file saved under this exact path (its name may have been edited in the dialog).
    SingleFile(PathBuf),
    /// Multiple files placed inside this directory under their original names.
    Directory(PathBuf),
}

/// Move staged download outputs to the destination chosen in the save prompt, then remove the
/// staging directory.
pub fn finalize_download_job(
    job: &JobContext,
    request_id: Option<String>,
    listing_id: String,
    mut outputs: Vec<DecryptedOutput>,
    target: SaveTarget,
    staging_dir: PathBuf,
) {
    for output in outputs.iter_mut() {
        let destination = match &target {
            SaveTarget::SingleFile(path) => path.clone(),
            SaveTarget::Directory(dir) => dir.join(&output.filename),
        };
        if let Err(error) = move_file(&output.path, &destination) {
            return report(
                job,
                "Save",
                ClientError::Io(std::io::Error::other(format!(
                    "failed to move '{}' to '{}': {error}",
                    output.path.display(),
                    destination.display()
                ))),
            );
        }
        output.path = destination;
    }
    let _ = std::fs::remove_dir_all(&staging_dir);
    job.emit(WorkerEvent::FilesSaved {
        request_id,
        listing_id,
        outputs,
    });
}

/// Discard a staged download when the save prompt is cancelled.
pub fn cleanup_staging_job(job: &JobContext, staging_dir: PathBuf) {
    if let Err(error) = std::fs::remove_dir_all(&staging_dir) {
        if !staging_dir.exists() {
            return;
        }
        report(
            job,
            "Cleanup",
            ClientError::Io(std::io::Error::other(format!(
                "failed to remove the temporary download directory: {error}"
            ))),
        );
    }
}

/// Fresh unique staging directory under the system temp dir.
fn staging_dir_for(listing_id: &str) -> PathBuf {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let safe = crate::model::sanitize_component(listing_id);
    std::env::temp_dir().join(format!("hashwick-stage-{safe}-{unique}"))
}

/// Move a file, falling back to copy+delete when staging and target live on different
/// filesystems. An existing destination is replaced: the save dialog already confirmed it.
fn move_file(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    let _ = std::fs::remove_file(to);
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(from, to)?;
            std::fs::remove_file(from)
        }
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

pub fn export_receipt_job(
    job: &JobContext,
    vault: &VaultHandle,
    request_id: &str,
    path: PathBuf,
    passphrase: Option<String>,
) {
    {
        let guard = lock_vault(vault);
        if let Err(error) = guard.export_receipt_file(request_id, &path, passphrase.as_deref()) {
            return report(job, "Save receipt", error);
        }
    }
    job.emit(WorkerEvent::SwapExported {
        request_id: request_id.to_string(),
        path,
    });
}

pub fn import_receipt_job(
    job: &JobContext,
    vault: &VaultHandle,
    path: PathBuf,
    passphrase: Option<String>,
) {
    let result = {
        let mut guard = lock_vault(vault);
        guard.import_receipt_file(&path, passphrase.as_deref())
    };
    match result {
        Ok(swap) => job.emit(WorkerEvent::SwapImported(swap)),
        Err(ClientError::PassphraseRequired) => {
            job.emit(WorkerEvent::PassphraseRequired { path });
        }
        Err(error) => report(job, "Import receipt", error),
    }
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
