//! `hashwick-buyer`: user-facing buyer CLI for verified Hashwick storefronts.

use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use clap::{Parser, Subcommand, ValueEnum};
use hashwick_client::{
    download_and_decrypt_listing, execute_refund, start_purchase, sync_swap, BuyerVault,
    FulfillmentMode, HashwickChain, HashwickNetwork, HashwickSwapBackup, IndexerInfo,
    ListListingsQuery, ListingSort, PurchaseRequestStatus, StartPurchaseOptions, StorefrontClient,
    SwapSyncUpdate, VerifiedListing,
};
use serde::Serialize;

#[derive(Debug, Parser)]
#[command(
    name = "hashwick-buyer",
    version,
    about = "Buy verified, post-quantum Hashwick digital goods with local key custody"
)]
struct Cli {
    /// Vault file path (defaults to $HASHWICK_VAULT_PATH or the OS config directory).
    #[arg(long, global = true, value_name = "PATH")]
    vault: Option<PathBuf>,

    /// Emit machine-readable JSON for read commands.
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Show storefront discovery information.
    Info {
        #[arg(long)]
        storefront: String,
    },
    /// Browse verified listings.
    Browse {
        #[arg(long)]
        storefront: String,
        #[arg(long)]
        query: Option<String>,
        #[arg(long)]
        category: Option<String>,
        #[arg(long, value_name = "CREATOR_ID")]
        creator: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        #[arg(long)]
        offset: Option<u32>,
        #[arg(long, value_enum)]
        sort: Option<SortArg>,
    },
    /// Inspect one listing and its local verification result.
    Inspect {
        #[arg(long)]
        storefront: String,
        listing_id: String,
    },
    /// Download a free release (SHA-256 verified).
    DownloadFree {
        #[arg(long)]
        storefront: String,
        listing_id: String,
        #[arg(long, value_name = "DIR")]
        out: PathBuf,
    },
    /// Start an escrow purchase; optionally wait for the seller's sealed offer.
    Buy {
        #[arg(long)]
        storefront: String,
        listing_id: String,
        #[arg(long, value_enum, default_value_t = ModeArg::Manual)]
        mode: ModeArg,
        #[arg(long, default_value_t = 1)]
        quantity: u32,
        #[arg(long)]
        offer_sats: Option<u64>,
        #[arg(long, value_name = "ADDR")]
        change_address: Option<String>,
        #[arg(long)]
        wait_offer: bool,
    },
    /// Show or wait on a purchase/swap.
    Status {
        request_id: String,
        #[arg(long)]
        wait: bool,
        #[arg(long, default_value_t = 3)]
        poll_secs: u64,
    },
    /// Decrypt and write all artifacts for a completed swap.
    Decrypt {
        request_id: String,
        #[arg(long, value_name = "DIR")]
        out: PathBuf,
    },
    /// Build a unilateral timeout refund, optionally broadcasting it.
    Refund {
        request_id: String,
        #[arg(long = "to", value_name = "ADDRESS")]
        to: String,
        #[arg(long)]
        dry_run: bool,
    },
    /// List saved swap backups.
    Swaps,
    /// Export a portable `.hashwick-receipt` (optionally passphrase-encrypted).
    ExportReceipt {
        request_id: String,
        #[arg(long, value_name = "FILE")]
        out: PathBuf,
        #[arg(long)]
        passphrase: Option<String>,
    },
    /// Import a portable `.hashwick-receipt` (plain or passphrase-encrypted).
    ImportReceipt {
        file: PathBuf,
        #[arg(long)]
        passphrase: Option<String>,
    },
    /// Pin a creator's ML-DSA-65 public key (trust-on-first-use).
    PinCreator {
        #[arg(long)]
        storefront: String,
        creator_id: String,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum ModeArg {
    Instant,
    #[value(name = "next-block")]
    NextBlock,
    Manual,
}

impl From<ModeArg> for FulfillmentMode {
    fn from(value: ModeArg) -> Self {
        match value {
            ModeArg::Instant => FulfillmentMode::Instant,
            ModeArg::NextBlock => FulfillmentMode::NextBlock,
            ModeArg::Manual => FulfillmentMode::Manual,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum SortArg {
    Newest,
    #[value(name = "price-asc")]
    PriceAsc,
    #[value(name = "price-desc")]
    PriceDesc,
}

impl From<SortArg> for ListingSort {
    fn from(value: SortArg) -> Self {
        match value {
            SortArg::Newest => ListingSort::Newest,
            SortArg::PriceAsc => ListingSort::PriceAsc,
            SortArg::PriceDesc => ListingSort::PriceDesc,
        }
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), hashwick_client::ClientError> {
    let cli = Cli::parse();
    let vault_path = cli.vault.clone().unwrap_or_else(BuyerVault::default_path);
    let mut vault = BuyerVault::load_or_create(vault_path)?;

    match cli.command {
        Command::Info { storefront } => cmd_info(&storefront, cli.json),
        Command::Browse {
            storefront,
            query,
            category,
            creator,
            limit,
            offset,
            sort,
        } => cmd_browse(
            &storefront,
            query,
            category,
            creator,
            limit,
            offset,
            sort,
            cli.json,
        ),
        Command::Inspect {
            storefront,
            listing_id,
        } => cmd_inspect(&storefront, &listing_id, cli.json),
        Command::DownloadFree {
            storefront,
            listing_id,
            out,
        } => cmd_download_free(&storefront, &listing_id, &out, cli.json),
        Command::Buy {
            storefront,
            listing_id,
            mode,
            quantity,
            offer_sats,
            change_address,
            wait_offer,
        } => cmd_buy(
            &storefront,
            &listing_id,
            mode.into(),
            quantity,
            offer_sats,
            change_address,
            wait_offer,
            &mut vault,
            cli.json,
        ),
        Command::Status {
            request_id,
            wait,
            poll_secs,
        } => cmd_status(&request_id, wait, poll_secs, &mut vault, cli.json),
        Command::Decrypt { request_id, out } => {
            cmd_decrypt(&request_id, &out, &mut vault, cli.json)
        }
        Command::Refund {
            request_id,
            to,
            dry_run,
        } => cmd_refund(&request_id, &to, dry_run, &mut vault, cli.json),
        Command::Swaps => cmd_swaps(&vault, cli.json),
        Command::ExportReceipt {
            request_id,
            out,
            passphrase,
        } => {
            vault.export_receipt_file(&request_id, &out, passphrase.as_deref())?;
            if cli.json {
                print_json(&serde_json::json!({
                    "exported": request_id,
                    "path": out,
                }));
            } else {
                println!("Saved receipt for {request_id} to {}", out.display());
            }
            Ok(())
        }
        Command::ImportReceipt { file, passphrase } => {
            let swap = match vault.import_receipt_file(&file, passphrase.as_deref()) {
                Ok(swap) => swap,
                Err(hashwick_client::ClientError::PassphraseRequired) => {
                    return Err(hashwick_client::ClientError::InvalidInput(format!(
                        "{} is passphrase-encrypted; pass the passphrase with --passphrase",
                        file.display()
                    )));
                }
                Err(error) => return Err(error),
            };
            if cli.json {
                print_json(&swap);
            } else {
                println!(
                    "Imported swap {} ({} · {})",
                    swap.request_id, swap.listing_title, swap.storefront_url
                );
            }
            Ok(())
        }
        Command::PinCreator {
            storefront,
            creator_id,
        } => cmd_pin_creator(&storefront, &creator_id, &mut vault, cli.json),
    }
}

fn cmd_info(storefront: &str, json: bool) -> Result<(), hashwick_client::ClientError> {
    let client = StorefrontClient::new(storefront)?;
    let (info, api_version) = client.fetch_info()?;
    let health = client.fetch_health().ok();
    if json {
        print_json(&serde_json::json!({
            "baseUrl": client.base_url(),
            "info": info,
            "apiVersionHeader": api_version,
            "health": health,
        }));
        return Ok(());
    }
    println!("Storefront: {}", client.base_url());
    println!("Name:       {}", info.name);
    println!("Chain:      {}", chain_label(info.chain));
    println!("Network:    {}", network_label(info.network));
    println!("Policy:     {:?}", info.policy);
    match api_version {
        Some(v) => println!("API:        v{v}"),
        None => println!("API:        legacy (pre-v1)"),
    }
    if let Some(defaults) = &info.chain_defaults {
        println!(
            "Unit:       {} ({}) · {} atomic/coin",
            token_label(info.chain),
            defaults.minor_unit_name_string(),
            defaults.atomic_units_per_coin
        );
        println!(
            "Refund:     {} {} instant, {}h manual",
            defaults.instant_refund_timeout_units,
            defaults.unit_label_string(),
            defaults.default_manual_refund_hours
        );
    }
    if let Some(caps) = &info.capabilities {
        println!(
            "Helpers:    chain={} sse={} pagination={} export={}",
            caps.chain_helper, caps.sse, caps.pagination, caps.swap_export_format
        );
    }
    if let Some(health) = health {
        println!(
            "Health:     ok={} providerReady={} uptime={}s",
            health.ok, health.chain_provider_ready, health.uptime_sec
        );
    }
    let minor_unit = match info.chain {
        Some(HashwickChain::Kaspa) => "sompi",
        _ => "sats",
    };
    println!(
        "Fee policy: min {} {} · {}% sales cut · approval={}",
        info.min_fee_sats, minor_unit, info.sales_cut_percent, info.approval_required
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn cmd_browse(
    storefront: &str,
    query: Option<String>,
    category: Option<String>,
    creator: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
    sort: Option<SortArg>,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let client = StorefrontClient::new(storefront)?;
    let page = client.list_listings(&ListListingsQuery {
        q: query,
        category,
        creator_id: creator,
        mode: None,
        include_auto_hidden: false,
        limit,
        offset,
        sort: sort.map(Into::into),
    })?;
    if json {
        print_json(&page);
        return Ok(());
    }
    let info = client.fetch_info().ok().map(|(i, _)| i);
    let verified_count = page
        .listings
        .iter()
        .filter(|v| v.signature_verified)
        .count();
    println!(
        "{} listing(s) ({} verified) of {} total from {}",
        page.listings.len(),
        verified_count,
        page.total,
        client.base_url()
    );
    for verified in &page.listings {
        print_listing_summary(verified, info.as_ref());
    }
    if page.has_more {
        println!(
            "\nMore results available: rerun with --offset {}",
            page.offset + page.listings.len() as u64
        );
    }
    Ok(())
}

fn cmd_inspect(
    storefront: &str,
    listing_id: &str,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let client = StorefrontClient::new(storefront)?;
    let verified = client.get_listing(listing_id)?;
    if json {
        print_json(&verified);
        return Ok(());
    }
    let info = client.fetch_info().ok().map(|(i, _)| i);
    print_listing_detail(&verified, info.as_ref());
    Ok(())
}

fn cmd_download_free(
    storefront: &str,
    listing_id: &str,
    out: &std::path::Path,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let client = StorefrontClient::new(storefront)?;
    let verified = client.get_listing(listing_id)?;
    let body = &verified.listing.signed_listing.body;
    if body.is_free_release != Some(true) && body.price_sats != 0 {
        return Err(hashwick_client::ClientError::InvalidInput(format!(
            "listing {listing_id} is paid; use `buy` and `decrypt` instead"
        )));
    }
    let outputs = download_and_decrypt_listing(&client, &verified, None, out)?;
    if json {
        print_json(&outputs);
        return Ok(());
    }
    println!(
        "Downloaded {} file(s) into {}",
        outputs.len(),
        out.display()
    );
    for output in outputs {
        println!(
            "  {} ({} bytes, SHA-256 {})",
            output.path.display(),
            output.size_bytes,
            output.sha256
        );
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn cmd_buy(
    storefront: &str,
    listing_id: &str,
    mode: FulfillmentMode,
    quantity: u32,
    offer_sats: Option<u64>,
    change_address: Option<String>,
    wait_offer: bool,
    vault: &mut BuyerVault,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let client = StorefrontClient::new(storefront)?;
    let (info, _) = client.fetch_info()?;
    let verified = client.get_listing(listing_id)?;
    let swap = start_purchase(
        &client,
        &info,
        vault,
        &verified,
        StartPurchaseOptions {
            purchase_mode: Some(mode),
            quantity: Some(quantity.max(1)),
            offer_sats,
            buyer_change_address: change_address,
            request_kind: None,
        },
    )?;

    if json && !wait_offer {
        print_json(&swap);
        return Ok(());
    }

    println!("Purchase request: {}", swap.request_id);
    println!(
        "Listing:          {} ({})",
        swap.listing_title, swap.listing_id
    );
    println!(
        "Signature:        ML-DSA-65 verified={} profile={}",
        verified.signature_verified,
        match verified.profile_verified {
            Some(true) => "verified",
            Some(false) => "TAMPERED",
            None => "not provided",
        }
    );
    if let Some(error) = &verified.verification_error {
        eprintln!("warning: {error}");
    }

    if !wait_offer {
        println!("\nWaiting for a seller offer? Run:");
        println!("  hashwick-buyer status {} --wait", swap.request_id);
        println!("or rerun with --wait-offer.");
        return Ok(());
    }

    println!("\nWaiting for the seller's ML-KEM-768 sealed offer…");
    let mut update: Option<SwapSyncUpdate> = None;
    for attempt in 0..40 {
        let synced = sync_swap(&client, &info, vault, &swap.request_id)?;
        let has_offer = vault
            .get_swap(&swap.request_id)
            .and_then(|saved| saved.signed_offer.as_ref())
            .is_some();
        update = Some(synced);
        if has_offer {
            break;
        }
        if attempt < 39 {
            thread::sleep(Duration::from_secs(3));
        }
    }
    let update = update.ok_or_else(|| {
        hashwick_client::ClientError::InvalidInput("offer wait loop produced no state".to_string())
    })?;
    let swap = vault
        .get_swap(&swap.request_id)
        .cloned()
        .ok_or_else(|| hashwick_client::ClientError::Vault("swap disappeared".to_string()))?;
    let Some(offer) = swap.signed_offer.as_ref() else {
        println!(
            "\nNo offer arrived yet. Request {} is still open.",
            swap.request_id
        );
        println!(
            "Resume with: hashwick-buyer status {} --wait",
            swap.request_id
        );
        return Ok(());
    };

    if json {
        print_json(&serde_json::json!({
            "swap": swap,
            "offerVerified": update.offer_verified,
            "escrowDerived": update.escrow_derived,
            "paymentUri": payment_uri(&info, &swap, offer.body.price_sats),
        }));
        return Ok(());
    }

    println!("\nSeller offer verified locally:");
    println!("  ML-DSA-65 signature: OK");
    println!("  KKW pi_wrap:         OK (SHA256(t)=h_t and SHA256(K_master)=h_master)");
    println!(
        "  Offer price:         {}",
        format_amount(swap.chain, offer.body.price_sats, &info)
    );
    println!(
        "  Refund timeout:      {} {}",
        offer.body.refund_timeout_blocks,
        unit_label(swap.chain)
    );
    let escrow = swap
        .escrow_address
        .as_deref()
        .ok_or_else(|| hashwick_client::ClientError::InvalidInput("missing escrow".to_string()))?;
    println!("  HTLC escrow address: {escrow}");
    let uri = payment_uri(&info, &swap, offer.body.price_sats);
    println!("\nPay exactly {:?}:", uri);
    println!();
    println!("{}", render_qr(&uri));
    println!(
        "\nAfter funding run: hashwick-buyer status {} --wait",
        swap.request_id
    );
    Ok(())
}

fn cmd_status(
    request_id: &str,
    wait: bool,
    poll_secs: u64,
    vault: &mut BuyerVault,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let swap = vault.get_swap(request_id).cloned().ok_or_else(|| {
        hashwick_client::ClientError::Vault(format!(
            "no swap backup found for request '{request_id}'"
        ))
    })?;
    let client = StorefrontClient::new(&swap.storefront_url)?;
    let (info, _) = client.fetch_info()?;

    let mut update = sync_swap(&client, &info, vault, request_id)?;
    if wait {
        loop {
            if update.unlocked()
                || update.request.status == PurchaseRequestStatus::Refunded
                || update.request.status == PurchaseRequestStatus::Cancelled
            {
                break;
            }
            thread::sleep(Duration::from_secs(poll_secs.max(1)));
            update = sync_swap(&client, &info, vault, request_id)?;
        }
    }
    let swap = vault
        .get_swap(request_id)
        .cloned()
        .ok_or_else(|| hashwick_client::ClientError::Vault("swap disappeared".to_string()))?;

    if json {
        print_json(&serde_json::json!({
            "swap": swap,
            "update": {
                "status": update.request.status,
                "offerVerified": update.offer_verified,
                "escrowDerived": update.escrow_derived,
                "fundingSubmitted": update.funding_submitted,
                "claimProcessed": update.claim_processed,
                "unlocked": update.unlocked(),
                "escrowStatus": update.escrow_status,
                "notes": update.notes,
            },
        }));
        return Ok(());
    }

    println!("Request:    {request_id}");
    println!("Listing:    {} ({})", swap.listing_title, swap.listing_id);
    println!("Status:     {:?}", update.request.status);
    println!(
        "Offer:      {}",
        if update.offer_verified {
            "verified (ML-DSA-65 + pi_wrap)"
        } else {
            "not received"
        }
    );
    if let Some(escrow) = swap.escrow_address.as_deref() {
        println!("Escrow:     {escrow}");
    }
    if let Some(amount) = swap.amount_sats {
        println!("Amount:     {}", format_amount(swap.chain, amount, &info));
    }
    if let Some(status) = &update.escrow_status {
        println!(
            "Chain:      confirmations={} remaining={} canRefund={} spent={}",
            status.confirmations, status.blocks_remaining, status.can_refund, status.spent
        );
    }
    if let Some(k_master) = update.k_master_hex.as_deref() {
        println!("Unlocked:   K_master = {k_master}");
        println!("Next:       hashwick-buyer decrypt {request_id} --out <dir>");
    } else if update.preimage_t_hex.is_some() {
        println!("Preimage:   extracted; key unwrap pending");
    }
    for note in &update.notes {
        println!("Note:       {note}");
    }
    Ok(())
}

fn cmd_decrypt(
    request_id: &str,
    out: &std::path::Path,
    vault: &mut BuyerVault,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let swap = vault.get_swap(request_id).cloned().ok_or_else(|| {
        hashwick_client::ClientError::Vault(format!(
            "no swap backup found for request '{request_id}'"
        ))
    })?;
    let client = StorefrontClient::new(&swap.storefront_url)?;
    let (info, _) = client.fetch_info()?;
    let update = sync_swap(&client, &info, vault, request_id)?;
    let k_master = vault
        .get_swap(request_id)
        .and_then(|saved| saved.k_master_hex.clone())
        .or(update.k_master_hex);
    let Some(k_master) = k_master else {
        return Err(hashwick_client::ClientError::InvalidInput(
            "swap is not unlocked yet; run `status --wait` until the seller claim reveals the preimage"
                .to_string(),
        ));
    };
    let verified = client.get_listing(&swap.listing_id)?;
    let outputs = download_and_decrypt_listing(&client, &verified, Some(&k_master), out)?;
    if json {
        print_json(&outputs);
        return Ok(());
    }
    println!("Decrypted {} file(s) into {}", outputs.len(), out.display());
    for output in outputs {
        println!(
            "  {} ({} bytes, SHA-256 {})",
            output.path.display(),
            output.size_bytes,
            output.sha256
        );
    }
    Ok(())
}

fn cmd_refund(
    request_id: &str,
    to: &str,
    dry_run: bool,
    vault: &mut BuyerVault,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let swap = vault.get_swap(request_id).cloned().ok_or_else(|| {
        hashwick_client::ClientError::Vault(format!(
            "no swap backup found for request '{request_id}'"
        ))
    })?;
    let client = StorefrontClient::new(&swap.storefront_url)?;
    let (info, _) = client.fetch_info()?;
    let result = execute_refund(&client, &info, vault, request_id, to, dry_run)?;
    if json {
        print_json(&result);
        return Ok(());
    }
    println!("Refund request: {}", result.request_id);
    println!("Escrow:         {}", result.escrow_address);
    println!("Refund address: {}", result.refund_address);
    println!(
        "Refund amount:  {}",
        format_amount(swap.chain, result.refund_amount, &info)
    );
    if let Some(txid) = &result.refund_tx_id {
        println!("Broadcast txid: {txid}");
    } else {
        println!(
            "Local txid:     {}",
            result.notes.first().cloned().unwrap_or_default()
        );
        println!("Dry run:        not broadcast");
    }
    for note in &result.notes {
        println!("Note:           {note}");
    }
    Ok(())
}

fn cmd_swaps(vault: &BuyerVault, json: bool) -> Result<(), hashwick_client::ClientError> {
    if json {
        print_json(&vault.list_swaps());
        return Ok(());
    }
    if vault.list_swaps().is_empty() {
        println!("No saved swaps in {}", vault.path().display());
        return Ok(());
    }
    println!(
        "{} saved swap(s) in {}",
        vault.list_swaps().len(),
        vault.path().display()
    );
    for swap in vault.list_swaps() {
        println!(
            "  {}  {:<24} {}  {}",
            swap.request_id,
            truncate(&swap.listing_title, 24),
            chain_label(Some(swap.chain)),
            if swap.k_master_hex.is_some() {
                "unlocked"
            } else if swap.escrow_tx_id.is_some() {
                "funded"
            } else if swap.signed_offer.is_some() {
                "offered"
            } else {
                "requested"
            }
        );
    }
    Ok(())
}

fn cmd_pin_creator(
    storefront: &str,
    creator_id: &str,
    vault: &mut BuyerVault,
    json: bool,
) -> Result<(), hashwick_client::ClientError> {
    let client = StorefrontClient::new(storefront)?;
    let profile = client.get_creator_profile(creator_id)?.ok_or_else(|| {
        hashwick_client::ClientError::InvalidInput(format!(
            "storefront has no creator profile for {creator_id}"
        ))
    })?;
    let pinned = vault.pin_creator(
        &profile.body.creator_id,
        &profile.body.creator_name,
        &profile.creator_public_key_hex,
        profile.body.verified_domain.as_deref(),
    )?;
    vault.save()?;
    if json {
        print_json(&pinned);
        return Ok(());
    }
    println!("Pinned creator {}", pinned.creator_id);
    println!("Name:       {}", pinned.creator_name);
    println!("Key SHA-256: {}", pinned.public_key_sha256);
    if let Some(domain) = &pinned.verified_domain {
        println!("Domain:     {domain}");
    }
    println!("Pinned at:  {}", pinned.pinned_at);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------------------------

fn print_json<T: Serialize>(value: &T) {
    match serde_json::to_string_pretty(value) {
        Ok(text) => println!("{text}"),
        Err(error) => eprintln!("failed to serialize JSON output: {error}"),
    }
}

fn print_listing_summary(verified: &VerifiedListing, info: Option<&IndexerInfo>) {
    let listing = &verified.listing;
    let body = &listing.signed_listing.body;
    let chain = info.and_then(|i| i.chain).unwrap_or(HashwickChain::Bch);
    let price = if body.is_free_release == Some(true) || body.price_sats == 0 {
        "free".to_string()
    } else if let Some(info) = info {
        format_amount(chain, body.price_sats, info)
    } else {
        format!("{} sats", body.price_sats)
    };
    let badge = if verified.signature_verified {
        "verified"
    } else {
        "TAMPERED"
    };
    println!(
        "\n{}  [{}]\n  {} · {} · {}\n  listing: {}\n  creator: {} ({})",
        body.title,
        badge,
        price,
        format!("{:?}", body.fulfillment.mode).to_lowercase(),
        body.category_string(),
        listing.listing_id,
        body.creator_name,
        body.creator_id
    );
    if let Some(error) = &verified.verification_error {
        println!("  warning: {error}");
    }
}

fn print_listing_detail(verified: &VerifiedListing, info: Option<&IndexerInfo>) {
    let listing = &verified.listing;
    let body = &listing.signed_listing.body;
    let chain = info.and_then(|i| i.chain).unwrap_or(HashwickChain::Bch);
    let timeout_unit = match chain {
        HashwickChain::Bch => "blocks",
        HashwickChain::Kaspa => "DAA",
    };
    let price_str = if let Some(info) = info {
        format_amount(chain, body.price_sats, info)
    } else {
        format!("{} sats", body.price_sats)
    };
    println!("Title:       {}", body.title);
    println!("Subtitle:    {}", body.subtitle);
    println!("Listing:     {}", listing.listing_id);
    println!("Creator:     {} ({})", body.creator_name, body.creator_id);
    println!("Category:    {}", body.category_string());
    println!(
        "Status:      {:?} / {:?}",
        listing.status, listing.approval_status
    );
    println!("Price:       {price_str}");
    println!(
        "Free:        {}",
        body.is_free_release == Some(true) || body.price_sats == 0
    );
    println!("Mode:        {:?}", listing.live_fulfillment_mode);
    println!(
        "Signature:   ML-DSA-65 {}",
        if verified.signature_verified {
            "VERIFIED"
        } else {
            "FAILED"
        }
    );
    println!(
        "Profile:     {}",
        match verified.profile_verified {
            Some(true) => "ML-DSA-65 VERIFIED",
            Some(false) => "TAMPERED",
            None => "not provided",
        }
    );
    println!("h_master:    {}", body.master_key_commitment);
    println!(
        "Archive:     {} ({} bytes)",
        body.archive.sha256, body.archive.size_bytes
    );
    if let Some(kem) = &body.seller_kem_pubkey_hex {
        println!("Seller KEM:  {kem}");
    }
    if let Some(bch) = &body.seller_bch_pubkey_hex {
        println!("Seller key:  {bch}");
    }
    println!(
        "Refund:      {} {} ({:?} default)",
        body.fulfillment.refund_timeout_blocks, timeout_unit, body.fulfillment.mode
    );
    if !body.artifacts.is_empty() {
        println!("Artifacts:   {}", body.artifacts.len());
        for artifact in &body.artifacts {
            println!(
                "  - {} {} · {} bytes · plaintext {}",
                artifact.id,
                artifact.filename,
                artifact.plaintext_size_bytes,
                artifact.plaintext_sha256
            );
        }
    }
    if let Some(error) = &verified.verification_error {
        println!("WARNING:     {error}");
    }
}

fn chain_label(chain: Option<HashwickChain>) -> &'static str {
    match chain {
        Some(HashwickChain::Bch) => "BCH",
        Some(HashwickChain::Kaspa) => "Kaspa",
        None => "unknown",
    }
}

fn token_label(chain: Option<HashwickChain>) -> &'static str {
    match chain {
        Some(HashwickChain::Bch) => "BCH",
        Some(HashwickChain::Kaspa) => "KAS",
        None => "coin",
    }
}

fn unit_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "blocks",
        HashwickChain::Kaspa => "DAA scores",
    }
}

fn network_label(network: HashwickNetwork) -> &'static str {
    match network {
        HashwickNetwork::Chipnet => "chipnet",
        HashwickNetwork::Testnet10 => "testnet-10",
        HashwickNetwork::Mainnet => "mainnet",
    }
}

fn format_amount(chain: HashwickChain, atomic: u64, info: &IndexerInfo) -> String {
    let per_coin = info
        .chain_defaults
        .as_ref()
        .map(|defaults| defaults.atomic_units_per_coin)
        .filter(|value| *value > 0)
        .unwrap_or(100_000_000);
    format!(
        "{} {} ({} {})",
        atomic_to_decimal(atomic, per_coin),
        coin_label(chain),
        atomic,
        minor_label(chain)
    )
}

fn coin_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "BCH",
        HashwickChain::Kaspa => "KAS",
    }
}

fn minor_label(chain: HashwickChain) -> &'static str {
    match chain {
        HashwickChain::Bch => "sats",
        HashwickChain::Kaspa => "sompi",
    }
}

fn payment_uri(info: &IndexerInfo, swap: &HashwickSwapBackup, amount_atomic: u64) -> String {
    let address = swap.escrow_address.clone().unwrap_or_default();
    let per_coin = info
        .chain_defaults
        .as_ref()
        .map(|defaults| defaults.atomic_units_per_coin)
        .filter(|value| *value > 0)
        .unwrap_or(100_000_000);
    let decimal = atomic_to_decimal(amount_atomic, per_coin);
    if address.is_empty() {
        return String::new();
    }
    format!("{address}?amount={decimal}")
}

fn atomic_to_decimal(atomic: u64, per_coin: u64) -> String {
    if per_coin == 0 {
        return atomic.to_string();
    }
    let whole = atomic / per_coin;
    let remainder = atomic % per_coin;
    if remainder == 0 {
        return whole.to_string();
    }
    let digits = per_coin.saturating_sub(1).to_string().len();
    let mut fraction = format!("{remainder:0width$}", width = digits);
    while fraction.ends_with('0') {
        fraction.pop();
    }
    format!("{whole}.{fraction}")
}

fn render_qr(text: &str) -> String {
    if text.is_empty() {
        return "(payment address unavailable)".to_string();
    }
    let Ok(code) = qrcode::QrCode::new(text.as_bytes()) else {
        return "(failed to render QR code)".to_string();
    };
    let width = code.width();
    let colors = code.to_colors();
    let quiet = 2usize;
    let total = width + quiet * 2;
    let mut out = String::with_capacity(total * total * 3);
    // Terminal characters are ~2x taller than wide, so render each module as a 2x1 block cell.
    for y in 0..total {
        for x in 0..total {
            let dark = if x >= quiet && y >= quiet && x < width + quiet && y < width + quiet {
                colors[(y - quiet) * width + (x - quiet)] == qrcode::Color::Dark
            } else {
                false
            };
            out.push_str(if dark { "██" } else { "  " });
        }
        out.push('\n');
    }
    out
}

fn truncate(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    let mut out: String = value.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

// Small convenience extension methods for protocol enums used only for display.
trait ChainDefaultsDisplay {
    fn minor_unit_name_string(&self) -> &'static str;
    fn unit_label_string(&self) -> &'static str;
}

impl ChainDefaultsDisplay for hashwick_protocol::IndexerChainDefaults {
    fn minor_unit_name_string(&self) -> &'static str {
        match self.minor_unit_name {
            hashwick_protocol::IndexerMinorUnitName::Satoshis => "satoshis",
            hashwick_protocol::IndexerMinorUnitName::Sompi => "sompi",
        }
    }

    fn unit_label_string(&self) -> &'static str {
        match self.unit_label {
            hashwick_protocol::IndexerUnitLabel::Blocks => "blocks",
            hashwick_protocol::IndexerUnitLabel::Daa => "DAA",
        }
    }
}

trait ListingBodyDisplay {
    fn category_string(&self) -> &'static str;
}

impl ListingBodyDisplay for hashwick_protocol::ListingBody {
    fn category_string(&self) -> &'static str {
        match self.category {
            hashwick_protocol::ListingCategory::Music => "Music",
            hashwick_protocol::ListingCategory::BooksAndZines => "Books & Zines",
            hashwick_protocol::ListingCategory::Software => "Software",
            hashwick_protocol::ListingCategory::Datasets => "Datasets",
            hashwick_protocol::ListingCategory::AudioAndSamples => "Audio & Samples",
            hashwick_protocol::ListingCategory::Video => "Video",
            hashwick_protocol::ListingCategory::Other => "Other",
        }
    }
}
