//! Trust-minimized buyer workflows shared by the CLI and future GUI.
//!
//! All cryptographic verification, HTLC address derivation, funding-notice sealing, claim
//! preimage extraction, key unwrapping, and refund signing happen locally in these functions.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use chrono::Utc;
use hashwick_crypto::{
    decrypt_archive, derive_item_key, master_key_commitment, open_envelope, random_32,
    seal_envelope, sha256, unwrap_master_key,
};
use hashwick_protocol::{
    address_to_locking_bytecode, address_to_pkh_hex, build_kaspa_refund_tx, build_signed_refund_tx,
    decode_kaspa_address, derive_hash_lock_escrow_address, derive_kaspa_escrow_address,
    extract_preimage_from_claim_tx, extract_preimage_from_kaspa_signature_script,
    extract_preimage_from_kaspa_tx, generate_bch_keypair, generate_kaspa_keypair, pubkey_to_pkh,
    verify_signed_offer_value, BchEscrowParams, BchNetwork, BchRefundParams, BchUtxo,
    BuildKaspaRefundParams, FulfillmentMode, FundedEscrowNotice, HashwickChain, HashwickNetwork,
    HashwickSwapBackup, IndexerInfo, KaspaEscrowParams, KaspaNetwork, KaspaOutpoint,
    KaspaTransaction, KaspaTxScriptPublicKey, KaspaUtxo, KaspaUtxoEntry, ListingArtifact,
    ListingBody, ProtocolError, PurchaseRequestKind, PurchaseRequestStatus, RandomSamplingSpec,
    SignedWrappedOffer, SWAP_BACKUP_SCHEMA,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::ClientError;
use crate::storefront::{
    BroadcastPayload, CreatePurchaseRequest, EscrowChainStatus, StorefrontClient,
    SubmitFundingPayload, VerifiedListing,
};
use crate::vault::{BuyerVault, PinCheckResult};

/// Options for starting a new purchase request.
#[derive(Debug, Clone, Default)]
pub struct StartPurchaseOptions {
    /// Defaults to manual.
    pub purchase_mode: Option<FulfillmentMode>,
    pub quantity: Option<u32>,
    pub offer_sats: Option<u64>,
    /// Optional BCH CashAddr whose PKH receives v2 escrow surplus refunds. When omitted, the
    /// fresh ephemeral buyer escrow key's PKH is used.
    pub buyer_change_address: Option<String>,
    pub request_kind: Option<PurchaseRequestKind>,
}

/// Result of one `sync_swap` poll.
#[derive(Debug, Clone)]
pub struct SwapSyncUpdate {
    pub request: hashwick_protocol::PurchaseRequestRecord,
    pub offer_verified: bool,
    pub escrow_derived: bool,
    pub funding_submitted: bool,
    pub claim_processed: bool,
    pub preimage_t_hex: Option<String>,
    pub k_master_hex: Option<String>,
    pub escrow_status: Option<EscrowChainStatus>,
    pub notes: Vec<String>,
}

impl SwapSyncUpdate {
    pub fn unlocked(&self) -> bool {
        self.k_master_hex.is_some()
    }
}

/// One decrypted file written to disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecryptedOutput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub filename: String,
    pub path: PathBuf,
    pub sha256: String,
    pub size_bytes: u64,
}

/// Result of a local refund build/broadcast.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefundExecutionResult {
    pub request_id: String,
    pub chain: HashwickChain,
    pub escrow_address: String,
    pub refund_address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refund_tx_id: Option<String>,
    pub refund_tx_hex: String,
    /// sats for BCH, sompi for Kaspa.
    pub refund_amount: u64,
    pub dry_run: bool,
    pub broadcast: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_status: Option<EscrowChainStatus>,
    #[serde(default)]
    pub notes: Vec<String>,
}

/// Create a fresh purchase request, saving the buyer's swap backup immediately.
pub fn start_purchase(
    client: &StorefrontClient,
    info: &IndexerInfo,
    vault: &mut BuyerVault,
    verified_listing: &VerifiedListing,
    opts: StartPurchaseOptions,
) -> Result<HashwickSwapBackup, ClientError> {
    let listing = &verified_listing.listing;
    let body = &listing.signed_listing.body;

    if !verified_listing.signature_verified {
        return Err(ClientError::VerificationFailed(format!(
            "refusing to buy listing {}: ML-DSA-65 signature is not verified{}",
            listing.listing_id,
            verified_listing
                .verification_error
                .as_deref()
                .map(|error| format!(" ({error})"))
                .unwrap_or_default()
        )));
    }
    if listing.auto_hidden {
        return Err(ClientError::VerificationFailed(format!(
            "listing {} is temporarily paused while the seller is away",
            listing.listing_id
        )));
    }
    if body.is_free_release == Some(true) || body.price_sats == 0 {
        return Err(ClientError::InvalidInput(format!(
            "listing {} is a free release; use download-free instead of escrow checkout",
            listing.listing_id
        )));
    }
    if let PinCheckResult::Mismatch {
        pinned_sha256,
        actual_sha256,
    } = vault.check_pinned_creator(
        &body.creator_id,
        &listing.signed_listing.creator_public_key_hex,
    ) {
        return Err(ClientError::VerificationFailed(format!(
            "creator {} public key changed since you pinned it (pinned SHA-256 {pinned_sha256}, current {actual_sha256}); refusing to proceed",
            body.creator_id
        )));
    }

    let chain = info.chain.ok_or_else(|| {
        ClientError::InvalidInput("storefront did not advertise its chain".to_string())
    })?;
    require_chain_helper(info)?;
    let mode = opts.purchase_mode.unwrap_or(FulfillmentMode::Manual);

    let kem_keypair = hashwick_crypto::KemKeypair::generate()?;
    let buyer_kem_pubkey_hex = hex::encode(kem_keypair.encaps_key_bytes());
    let buyer_kem_secret_key_hex = hex::encode(kem_keypair.decaps_key_bytes());

    let (buyer_escrow_private_key_hex, buyer_escrow_pubkey_hex, buyer_change_pkh_hex) = match chain
    {
        HashwickChain::Bch => {
            let network = bch_network(info.network);
            let keypair = generate_bch_keypair(network)?;
            let pkh = match opts.buyer_change_address.as_deref() {
                Some(address) => {
                    let expected_prefix = match network {
                        BchNetwork::Mainnet => "bitcoincash:",
                        BchNetwork::Chipnet => "bchtest:",
                    };
                    if !address.to_ascii_lowercase().starts_with(expected_prefix) {
                        return Err(ClientError::InvalidInput(format!(
                            "buyer change address must use the '{expected_prefix}' prefix for this storefront's network"
                        )));
                    }
                    address_to_pkh_hex(address).ok_or_else(|| {
                        ClientError::InvalidInput(format!(
                            "buyer change address is not a valid BCH P2PKH CashAddr: {address}"
                        ))
                    })?
                }
                None => {
                    let bytes: [u8; 33] = hex::decode(&keypair.public_key_hex)
                        .map_err(|error| {
                            ClientError::InvalidInput(format!("invalid BCH pubkey: {error}"))
                        })?
                        .try_into()
                        .map_err(|_| {
                            ClientError::InvalidInput(
                                "BCH pubkey must be 33 compressed bytes".to_string(),
                            )
                        })?;
                    hex::encode(pubkey_to_pkh(&bytes))
                }
            };
            (keypair.private_key_hex, keypair.public_key_hex, Some(pkh))
        }
        HashwickChain::Kaspa => {
            let network = kaspa_network(info.network);
            let keypair = generate_kaspa_keypair(network)?;
            (keypair.private_key_hex, keypair.public_key_hex, None)
        }
    };

    let cancel_token_bytes = random_32();
    let cancel_token_hex = hex::encode(cancel_token_bytes);
    let cancel_token_hash = hex::encode(sha256(cancel_token_hex.as_bytes()));

    let request = CreatePurchaseRequest {
        listing_id: body.listing_id.clone(),
        buyer_kem_pubkey_hex: buyer_kem_pubkey_hex.clone(),
        cancel_token_hash: Some(cancel_token_hash),
        purchase_mode: Some(mode),
        quantity: opts.quantity.filter(|quantity| *quantity > 1),
        offer_sats: opts.offer_sats,
        request_kind: opts.request_kind.or(Some(PurchaseRequestKind::Escrow)),
    };
    let created = client.create_purchase_request(&request)?;

    let now = Utc::now().to_rfc3339();
    let backup = HashwickSwapBackup {
        schema: SWAP_BACKUP_SCHEMA.to_string(),
        storefront_url: client.base_url().to_string(),
        chain,
        network: info.network,
        request_id: created.request.request_id.clone(),
        listing_id: body.listing_id.clone(),
        creator_id: body.creator_id.clone(),
        listing_title: body.title.clone(),
        master_key_commitment: body.master_key_commitment.clone(),
        buyer_kem_pubkey_hex,
        buyer_kem_secret_key_hex,
        buyer_escrow_private_key_hex,
        buyer_escrow_pubkey_hex,
        cancel_token_hex: Some(cancel_token_hex),
        signed_offer: None,
        escrow_address: None,
        escrow_tx_id: None,
        escrow_vout: None,
        amount_sats: None,
        refund_timeout_blocks: None,
        buyer_change_pkh_hex,
        claim_tx_id: None,
        preimage_t_hex: None,
        k_master_hex: None,
        created_at: now.clone(),
        updated_at: now,
    };
    vault.upsert_swap(backup.clone());
    if !vault
        .data()
        .saved_storefronts
        .iter()
        .any(|url| url == client.base_url())
    {
        vault
            .data_mut()
            .saved_storefronts
            .push(client.base_url().to_string());
    }
    vault.save()?;
    Ok(backup)
}

/// Storefronts without a chain helper cannot detect escrow funding, so the desktop and SDK
/// refuse to start or advance a swap against them.
fn require_chain_helper(info: &IndexerInfo) -> Result<(), ClientError> {
    let ready = info
        .capabilities
        .as_ref()
        .map(|capabilities| capabilities.chain_helper)
        .unwrap_or(false);
    if ready {
        return Ok(());
    }
    Err(ClientError::InvalidInput(
        "storefront does not advertise the chain helper required to detect escrow funding"
            .to_string(),
    ))
}

/// Poll/advance one swap: unseal and verify offers, detect funding, extract claim preimages,
/// unwrap `K_master`, and query escrow maturity.
pub fn sync_swap(
    client: &StorefrontClient,
    info: &IndexerInfo,
    vault: &mut BuyerVault,
    request_id: &str,
) -> Result<SwapSyncUpdate, ClientError> {
    let mut swap = vault.get_swap(request_id).cloned().ok_or_else(|| {
        ClientError::Vault(format!("no swap backup found for request '{request_id}'"))
    })?;
    let mut request = client.get_request(request_id)?;
    let mut notes: Vec<String> = Vec::new();
    let mut offer_verified = swap.signed_offer.is_some();
    let mut funding_submitted = false;
    let mut claim_processed = false;
    require_chain_helper(info)?;

    // 1. Unseal + verify the seller's per-buyer offer (ML-DSA-65 + KKW pi_wrap).
    if swap.signed_offer.is_none() {
        if let Some(envelope) = request.sealed_offer_envelope.as_ref() {
            let decaps_key = hex::decode(&swap.buyer_kem_secret_key_hex).map_err(|error| {
                ClientError::Vault(format!("invalid buyer KEM secret key hex: {error}"))
            })?;
            let opened = open_envelope(&decaps_key, envelope).map_err(|error| {
                ClientError::VerificationFailed(format!(
                    "failed to open seller ML-KEM-768 offer envelope: {error}"
                ))
            })?;
            let value: Value = serde_json::from_slice(&opened).map_err(|error| {
                ClientError::VerificationFailed(format!(
                    "seller sealed offer is not valid JSON: {error}"
                ))
            })?;
            let offer: SignedWrappedOffer = verify_signed_offer_value(
                &value,
                &swap.creator_id,
                &swap.listing_id,
                &swap.master_key_commitment,
            )
            .map_err(|error| {
                ClientError::VerificationFailed(format!(
                    "seller offer ML-DSA-65/pi_wrap verification failed: {error}"
                ))
            })?;

            let derived = derive_offer_escrow(&swap, &offer)?;
            if let Some(existing) = swap.escrow_address.as_deref() {
                if existing != derived.0 {
                    return Err(ClientError::VerificationFailed(format!(
                        "offer-derived escrow address {derived_address} does not match the previously stored {existing}",
                        derived_address = derived.0
                    )));
                }
            }
            swap.escrow_address = Some(derived.0);
            swap.amount_sats = Some(offer.body.price_sats);
            swap.refund_timeout_blocks = Some(offer.body.refund_timeout_blocks);
            swap.signed_offer = Some(offer);
            swap.updated_at = Utc::now().to_rfc3339();
            offer_verified = true;
            notes.push("offer unsealed and verified locally (ML-DSA-65 + pi_wrap)".to_string());
        }
    }

    // 2. Detect on-chain funding and seal the funding notice to the seller.
    if swap.escrow_tx_id.is_none() && request.status == PurchaseRequestStatus::Offered {
        if let (Some(escrow_address), Some(offer)) =
            (swap.escrow_address.clone(), swap.signed_offer.clone())
        {
            let utxos = client.chain_utxos(&escrow_address)?;
            let total: u64 = utxos.iter().map(|utxo| utxo.satoshis).sum();
            if total < offer.body.price_sats {
                notes.push(format!(
                    "waiting for escrow funding: {total} sats/sompi available, {} required",
                    offer.body.price_sats
                ));
            } else {
                let selected = utxos
                    .iter()
                    .find(|utxo| utxo.satoshis >= offer.body.price_sats)
                    .or_else(|| utxos.first())
                    .ok_or_else(|| {
                        ClientError::InvalidInput("escrow UTXO list unexpectedly empty".to_string())
                    })?;
                let notice = FundedEscrowNotice {
                    version: 1,
                    request_id: request.request_id.clone(),
                    offer_id: offer.body.offer_id.clone(),
                    escrow_address: escrow_address.clone(),
                    escrow_tx_id: selected.txid.clone(),
                    escrow_vout: selected.vout,
                    buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
                    buyer_change_pkh_hex: swap.buyer_change_pkh_hex.clone(),
                    hash_lock_hex: offer.body.hash_lock_hex.clone(),
                    amount_sats: selected.satoshis,
                    refund_timeout_blocks: offer.body.refund_timeout_blocks,
                };

                let fallback_seller_kem = if offer
                    .body
                    .seller_kem_pubkey_hex
                    .as_deref()
                    .map(|key| key.trim().is_empty())
                    .unwrap_or(true)
                {
                    client
                        .get_listing(&swap.listing_id)
                        .ok()
                        .filter(|verified| verified.signature_verified)
                        .and_then(|verified| {
                            verified.listing.signed_listing.body.seller_kem_pubkey_hex
                        })
                } else {
                    None
                };
                let payload =
                    build_funding_payload(&swap, &offer, &notice, fallback_seller_kem.as_deref())?;
                request = client.submit_funding(request_id, &payload)?;
                swap.escrow_tx_id = Some(selected.txid.clone());
                swap.escrow_vout = Some(selected.vout);
                swap.amount_sats = Some(selected.satoshis);
                swap.updated_at = Utc::now().to_rfc3339();
                funding_submitted = true;
                notes.push(format!(
                    "funded escrow detected and notice submitted ({}/{} at {})",
                    selected.txid, selected.vout, escrow_address
                ));
            }
        }
    }

    // 3. Unseal claim notice, extract `t` locally, and unwrap `K_master`.
    if swap.k_master_hex.is_none()
        && (request.sealed_claim_envelope.is_some() || request.claim_tx_hex.is_some())
    {
        let offer = swap.signed_offer.clone().ok_or_else(|| {
            ClientError::VerificationFailed(
                "claim arrived before a verified offer was stored".to_string(),
            )
        })?;
        let (claim_tx_id, claim_tx_hex, noticed_preimage) = unwrap_claim_notice(&swap, &request)?;
        let hash_lock = offer.body.hash_lock_hex.trim().to_ascii_lowercase();

        let preimage = match noticed_preimage {
            Some(preimage) if hex::encode(sha256(&preimage)) == hash_lock => Some(preimage),
            _ => extract_preimage_local(
                &swap.chain,
                claim_tx_id.as_deref(),
                claim_tx_hex.as_deref(),
                &hash_lock,
            )?,
        };
        let preimage = match preimage {
            Some(preimage) => preimage,
            None => {
                let remote_hex = client.chain_extract_preimage(
                    claim_tx_id.as_deref(),
                    claim_tx_hex.as_deref(),
                    &hash_lock,
                )?;
                decode_32(&remote_hex, "preimageTHex")?
            }
        };
        let claim_tx_id = claim_tx_id.or_else(|| request.claim_tx_id.clone());
        apply_claim_preimage(&mut swap, &offer, &preimage, claim_tx_id)?;
        claim_processed = true;
        notes.push("claim preimage extracted locally and K_master unwrapped".to_string());
    }

    // 4. Optional maturity data for the refund timer.
    let wants_escrow_status = matches!(
        request.status,
        PurchaseRequestStatus::Funded | PurchaseRequestStatus::WaitingConfirm
    ) || (swap.k_master_hex.is_none()
        && request.status == PurchaseRequestStatus::Claimed);
    let escrow_status = if swap.escrow_tx_id.is_some() && wants_escrow_status {
        if let (Some(escrow_address), Some(timeout)) =
            (swap.escrow_address.as_deref(), swap.refund_timeout_blocks)
        {
            let hash_lock = swap
                .signed_offer
                .as_ref()
                .map(|offer| offer.body.hash_lock_hex.trim().to_ascii_lowercase());
            match client.chain_escrow_status(
                escrow_address,
                swap.escrow_tx_id.as_deref(),
                timeout,
                hash_lock.as_deref(),
            ) {
                Ok(status) => Some(status),
                Err(error) => {
                    notes.push(format!("escrow status unavailable: {error}"));
                    None
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    // 4b. Seller reported nothing, but the shared indexer detected the claim on-chain.
    // Recover `K_master` from the status preimage (or the claim tx) and never offer a refund.
    if swap.k_master_hex.is_none() {
        if let (Some(status), Some(offer)) = (escrow_status.as_ref(), swap.signed_offer.clone()) {
            if status.claim_pending || status.claim_tx_id.is_some() {
                match recover_claim_from_status(client, &mut swap, &offer, status) {
                    Ok(true) => {
                        notes.push(
                            "seller claim detected on-chain; K_master recovered from claim"
                                .to_string(),
                        );
                        claim_processed = true;
                    }
                    Ok(false) => {}
                    Err(error) => notes.push(format!("claim key recovery failed: {error}")),
                }
            }
        }
    }

    vault.upsert_swap(swap.clone());
    vault.save()?;

    Ok(SwapSyncUpdate {
        request,
        offer_verified,
        escrow_derived: swap.escrow_address.is_some(),
        funding_submitted,
        claim_processed,
        preimage_t_hex: swap.preimage_t_hex,
        k_master_hex: swap.k_master_hex,
        escrow_status,
        notes,
    })
}

/// Download and decrypt a verified listing's artifacts into `out_dir`.
///
/// Filenames are sanitized to their final component; absolute paths, `..`, empty names, and
/// path separators are rejected, preventing any path traversal.
///
/// Listings published with random sampling are reassembled back into the seller's original
/// file(s) from the container-shell manifest, instead of writing the raw slice artifacts.
pub fn download_and_decrypt_listing(
    client: &StorefrontClient,
    verified_listing: &VerifiedListing,
    k_master_hex: Option<&str>,
    out_dir: &Path,
) -> Result<Vec<DecryptedOutput>, ClientError> {
    download_and_decrypt_listing_with_progress(client, verified_listing, k_master_hex, out_dir, &|_| {})
}

/// Like [`download_and_decrypt_listing`], but reports overall progress (0.0–1.0 of
/// total ciphertext bytes across the archive/artifacts) as blobs stream in.
pub fn download_and_decrypt_listing_with_progress(
    client: &StorefrontClient,
    verified_listing: &VerifiedListing,
    k_master_hex: Option<&str>,
    out_dir: &Path,
    progress: &dyn Fn(f64),
) -> Result<Vec<DecryptedOutput>, ClientError> {
    let listing = &verified_listing.listing;
    let body = &listing.signed_listing.body;
    if !verified_listing.signature_verified {
        return Err(ClientError::VerificationFailed(format!(
            "refusing to download listing {}: ML-DSA-65 signature is not verified",
            listing.listing_id
        )));
    }
    fs::create_dir_all(out_dir)?;

    let is_free = body.is_free_release == Some(true) || body.price_sats == 0;
    let mut outputs = Vec::new();

    let k_master: Option<[u8; 32]> = if is_free {
        None
    } else {
        let k_master_hex = k_master_hex.ok_or_else(|| {
            ClientError::InvalidInput(format!(
                "listing {} is paid; supply the unwrapped K_master from a completed swap",
                listing.listing_id
            ))
        })?;
        let k_master = decode_32(k_master_hex, "k_master_hex")?;
        let committed = hex::encode(master_key_commitment(&k_master));
        if committed != body.master_key_commitment.to_ascii_lowercase() {
            return Err(ClientError::VerificationFailed(format!(
                "K_master does not match listing masterKeyCommitment (expected {}, got {committed})",
                body.master_key_commitment
            )));
        }
        Some(k_master)
    };

    let total_bytes: u64 = if body.artifacts.is_empty() {
        body.archive.size_bytes
    } else {
        body.artifacts.iter().map(|a| a.source.size_bytes).sum()
    };
    let report = |done: u64| {
        if total_bytes > 0 {
            progress((done as f64 / total_bytes as f64).min(1.0));
        }
    };

    if body.artifacts.is_empty() {
        // Single-archive listing (no slicing involved): one file in, one file out.
        let bytes = match k_master {
            None => {
                let bytes = client.download_verified_blob_with_progress(
                    &body.archive.sha256,
                    &body.archive.mirrors,
                    &|got, _| report(got),
                )?;
                let actual_sha = hex::encode(sha256(&bytes));
                if actual_sha != body.archive.sha256.to_ascii_lowercase() {
                    return Err(ClientError::VerificationFailed(format!(
                        "free archive SHA-256 mismatch: expected {}, got {actual_sha}",
                        body.archive.sha256
                    )));
                }
                bytes
            }
            Some(k_master) => {
                let ciphertext = client.download_verified_blob_with_progress(
                    &body.archive.sha256,
                    &body.archive.mirrors,
                    &|got, _| report(got),
                )?;
                decrypt_archive(&ciphertext, &k_master)?
            }
        };
        let fallback = format!("{}.bin", body.listing_id);
        let filename = sanitize_filename(
            body.contents
                .first()
                .map(String::as_str)
                .unwrap_or(&fallback),
        )?;
        let path = out_dir.join(&filename);
        fs::write(&path, &bytes)?;
        outputs.push(DecryptedOutput {
            artifact_id: None,
            label: None,
            filename,
            path,
            sha256: hex::encode(sha256(&bytes)),
            size_bytes: bytes.len() as u64,
        });
        progress(1.0);
        return Ok(outputs);
    }

    // Artifact listing: either plain slice files or a randomly sampled container. Sampled
    // listings keep every artifact in memory only until the original file(s) are rebuilt.
    let k_master_ref = k_master.as_ref();
    let sampled = body.random_sampling.is_some();
    let mut decrypted: HashMap<String, Vec<u8>> = HashMap::new();
    let mut completed_bytes: u64 = 0;
    for artifact in &body.artifacts {
        let plaintext = load_artifact_plaintext_with_progress(client, artifact, k_master_ref, &|got, _| {
            report(completed_bytes + got);
        })?;
        completed_bytes += artifact.source.size_bytes;
        report(completed_bytes);
        if sampled {
            decrypted.insert(artifact.id.clone(), plaintext);
        } else {
            outputs.push(write_decrypted_artifact(artifact, &plaintext, out_dir)?);
        }
    }
    if sampled {
        for file in reassemble_sampled_listing(body, &decrypted)? {
            let filename = sanitize_filename(&file.filename)?;
            let path = out_dir.join(&filename);
            fs::write(&path, &file.bytes)?;
            outputs.push(DecryptedOutput {
                artifact_id: None,
                label: None,
                filename,
                path,
                sha256: hex::encode(sha256(&file.bytes)),
                size_bytes: file.bytes.len() as u64,
            });
        }
    }
    progress(1.0);
    Ok(outputs)
}

/// Fetch one artifact blob and return its verified plaintext: free listings publish artifacts
/// as plaintext blobs, paid listings encrypt each slice under its own K_item.
fn load_artifact_plaintext_with_progress(
    client: &StorefrontClient,
    artifact: &ListingArtifact,
    k_master: Option<&[u8; 32]>,
    blob_progress: &dyn Fn(u64, u64),
) -> Result<Vec<u8>, ClientError> {
    let ciphertext = client.download_verified_blob_with_progress(
        &artifact.source.sha256,
        &artifact.source.mirrors,
        blob_progress,
    )?;
    let plaintext = match k_master {
        None => ciphertext,
        Some(k_master) => {
            let salt: [u8; 32] = decode_32(&artifact.key_salt_hex, "keySaltHex")?;
            let (_, item_key) = derive_item_key(k_master, &artifact.id, &salt);
            decrypt_archive(&ciphertext, &item_key)?
        }
    };
    let actual_sha = hex::encode(sha256(&plaintext));
    if actual_sha != artifact.plaintext_sha256.to_ascii_lowercase() {
        return Err(ClientError::VerificationFailed(format!(
            "artifact '{}' plaintext SHA-256 mismatch: expected {}, got {actual_sha}",
            artifact.id, artifact.plaintext_sha256
        )));
    }
    Ok(plaintext)
}

/// Write one decrypted artifact to `out_dir` (plain, non-sampled listings).
fn write_decrypted_artifact(
    artifact: &ListingArtifact,
    plaintext: &[u8],
    out_dir: &Path,
) -> Result<DecryptedOutput, ClientError> {
    let filename = sanitize_filename(&artifact.filename)?;
    let path = out_dir.join(&filename);
    fs::write(&path, plaintext)?;
    Ok(DecryptedOutput {
        artifact_id: Some(artifact.id.clone()),
        label: Some(artifact.label.clone()),
        filename,
        path,
        sha256: hex::encode(sha256(plaintext)),
        size_bytes: plaintext.len() as u64,
    })
}

/// Rebuild the seller's original file(s) from a randomly sampled listing's container shell.
fn reassemble_sampled_listing(
    body: &ListingBody,
    decrypted: &HashMap<String, Vec<u8>>,
) -> Result<Vec<crate::reassemble::ReassembledFile>, ClientError> {
    let Some(value) = body.random_sampling.as_ref() else {
        return Err(ClientError::InvalidInput(
            "listing has no random sampling commitment".to_string(),
        ));
    };
    let spec = RandomSamplingSpec::from_value(value).map_err(|error| {
        ClientError::VerificationFailed(format!(
            "listing random sampling commitment is invalid: {error}"
        ))
    })?;
    let shell_id = spec.container_shell_artifact_id.as_deref().ok_or_else(|| {
        ClientError::VerificationFailed(
            "random sampling commitment does not reference a container shell".to_string(),
        )
    })?;
    let shell = decrypted.get(shell_id).ok_or_else(|| {
        ClientError::VerificationFailed(format!(
            "container shell artifact '{shell_id}' is missing from the decrypted listing"
        ))
    })?;
    crate::reassemble::reassemble_random_sampling(shell, decrypted).map_err(|error| {
        ClientError::VerificationFailed(format!(
            "reassembling the original file(s) failed: {error}"
        ))
    })
}

/// Build and optionally broadcast the buyer's unilateral CSV timeout refund.
pub fn execute_refund(
    client: &StorefrontClient,
    info: &IndexerInfo,
    vault: &mut BuyerVault,
    request_id: &str,
    refund_address: &str,
    dry_run: bool,
) -> Result<RefundExecutionResult, ClientError> {
    let swap = vault.get_swap(request_id).cloned().ok_or_else(|| {
        ClientError::Vault(format!("no swap backup found for request '{request_id}'"))
    })?;
    if let Some(info_chain) = info.chain {
        if info_chain != swap.chain {
            return Err(ClientError::InvalidInput(format!(
                "storefront chain {info_chain:?} does not match swap chain {:?}",
                swap.chain
            )));
        }
    }
    let offer = swap.signed_offer.clone().ok_or_else(|| {
        ClientError::InvalidInput(
            "cannot refund before the seller offer and escrow address are known".to_string(),
        )
    })?;
    let escrow_address = swap
        .escrow_address
        .clone()
        .ok_or_else(|| ClientError::InvalidInput("swap has no escrow address".to_string()))?;
    let refund_timeout_blocks = swap
        .refund_timeout_blocks
        .unwrap_or(offer.body.refund_timeout_blocks);
    let clean_refund_address = refund_address.trim();
    if clean_refund_address.is_empty() {
        return Err(ClientError::InvalidInput(
            "refund address cannot be empty".to_string(),
        ));
    }

    // Validate refund address for the swap's chain before touching the chain.
    match swap.chain {
        HashwickChain::Bch => {
            address_to_locking_bytecode(clean_refund_address)?;
            let normalized = clean_refund_address.to_ascii_lowercase();
            let expected_prefix = match swap.network {
                HashwickNetwork::Mainnet => "bitcoincash:",
                HashwickNetwork::Chipnet | HashwickNetwork::Testnet10 => "bchtest:",
            };
            if !normalized.starts_with(expected_prefix) {
                return Err(ClientError::InvalidInput(format!(
                    "BCH refund address must use the '{expected_prefix}' prefix for {}",
                    match swap.network {
                        HashwickNetwork::Mainnet => "mainnet",
                        _ => "chipnet",
                    }
                )));
            }
        }
        HashwickChain::Kaspa => {
            let decoded = decode_kaspa_address(clean_refund_address)?;
            let expected = kaspa_network(swap.network);
            if decoded.network != expected {
                return Err(ClientError::InvalidInput(format!(
                    "refund address network {} does not match swap network {}",
                    decoded.network.prefix(),
                    expected.prefix()
                )));
            }
        }
    }

    let status = client.chain_escrow_status(
        &escrow_address,
        swap.escrow_tx_id.as_deref(),
        refund_timeout_blocks,
        Some(offer.body.hash_lock_hex.as_str()),
    )?;
    if status.claim_pending || status.claim_tx_id.is_some() {
        return Err(ClientError::InvalidInput(
            "escrow claim detected — the seller has claimed; recover the key instead of refunding"
                .to_string(),
        ));
    }
    if status.spent {
        return Err(ClientError::InvalidInput(
            "escrow is already spent (claimed or refunded)".to_string(),
        ));
    }
    if status.utxos.is_empty() {
        return Err(ClientError::InvalidInput(
            "no unspent UTXO found at escrow address (already claimed or refunded)".to_string(),
        ));
    }
    if !dry_run && !status.can_refund {
        return Err(ClientError::InvalidInput(format!(
            "refund timelock has not matured yet: {} blocks/DAA scores remaining",
            status.blocks_remaining
        )));
    }

    let mut utxos = status.utxos.clone();
    if let Some(fund_tx_id) = swap.escrow_tx_id.as_deref() {
        if let Some(matching) = utxos.iter().find(|utxo| utxo.txid == fund_tx_id) {
            utxos = vec![matching.clone()];
        }
    }
    utxos.retain(|utxo| utxo.satoshis > 0);
    if utxos.is_empty() {
        return Err(ClientError::InvalidInput(
            "escrow UTXO list is empty after filtering".to_string(),
        ));
    }

    let mut notes = Vec::new();
    let (raw_tx, txid, refund_amount, broadcast_payload) = match swap.chain {
        HashwickChain::Bch => {
            let network = bch_network(swap.network);
            let escrow_params = BchEscrowParams {
                buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
                seller_pubkey_hex: offer.body.seller_bch_pubkey_hex.clone(),
                hash_lock_hex: offer.body.hash_lock_hex.clone(),
                refund_timeout_blocks: u32::try_from(refund_timeout_blocks).map_err(|_| {
                    ClientError::InvalidInput("refund timeout exceeds BCH u32 range".to_string())
                })?,
                price_sats: Some(offer.body.price_sats),
                buyer_change_pkh_hex: swap.buyer_change_pkh_hex.clone(),
                network,
            };
            let built = build_signed_refund_tx(&BchRefundParams {
                escrow_params,
                utxos: utxos
                    .iter()
                    .map(|utxo| BchUtxo {
                        txid: utxo.txid.clone(),
                        vout: utxo.vout,
                        satoshis: utxo.satoshis,
                    })
                    .collect(),
                buyer_private_key_hex: swap.buyer_escrow_private_key_hex.clone(),
                refund_address: clean_refund_address.to_string(),
                fee_sats: None,
            })?;
            let payload = BroadcastPayload::bch(built.raw_tx_hex.clone());
            (built.raw_tx_hex, built.txid, built.refund_sats, payload)
        }
        HashwickChain::Kaspa => {
            let network = kaspa_network(swap.network);
            let derived = derive_kaspa_escrow_address(&KaspaEscrowParams {
                buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
                seller_pubkey_hex: offer.body.seller_bch_pubkey_hex.clone(),
                hash_lock_hex: offer.body.hash_lock_hex.clone(),
                refund_timeout_daa_scores: refund_timeout_blocks,
                network,
            })?;
            if derived.escrow_address != escrow_address {
                return Err(ClientError::VerificationFailed(format!(
                    "locally derived Kaspa escrow {} does not match stored {}",
                    derived.escrow_address, escrow_address
                )));
            }
            let kaspa_utxos: Vec<KaspaUtxo> = utxos
                .iter()
                .map(|utxo| KaspaUtxo {
                    outpoint: KaspaOutpoint {
                        transaction_id: utxo.txid.clone(),
                        index: utxo.vout,
                    },
                    utxo_entry: KaspaUtxoEntry {
                        amount: utxo.satoshis,
                        script_public_key: KaspaTxScriptPublicKey {
                            version: 0,
                            script_public_key: utxo
                                .script_public_key_hex
                                .clone()
                                .unwrap_or_else(|| derived.script_public_key_hex.clone()),
                        },
                        block_daa_score: utxo.block_daa_score,
                        is_coinbase: None,
                    },
                    address: Some(escrow_address.clone()),
                })
                .collect();

            let built = build_kaspa_refund_tx(&BuildKaspaRefundParams {
                utxos: kaspa_utxos,
                buyer_private_key_hex: swap.buyer_escrow_private_key_hex.clone(),
                redeem_script_hex: derived.redeem_script_hex,
                refund_address: clean_refund_address.to_string(),
                refund_timeout_daa_scores: refund_timeout_blocks,
                fee_sompi: Some(50_000),
                dust_threshold_sompi: Some(10_000),
                sig_op_count: None,
            })?;
            let transaction = serde_json::to_value(&built.transaction)?;
            let tx_hex = serde_json::to_string(&transaction)?;
            let payload = BroadcastPayload::kaspa(transaction);
            (tx_hex, built.txid, built.output_sompi, payload)
        }
    };

    let mut broadcast_tx_id = None;
    if !dry_run {
        let returned = client.chain_broadcast(&broadcast_payload)?;
        if let Err(error) = client.mark_refunded(request_id, None, swap.cancel_token_hex.as_deref())
        {
            notes.push(format!(
                "refund broadcast succeeded ({returned}) but storefront refund update failed: {error}"
            ));
        }
        broadcast_tx_id = Some(returned);
    } else {
        notes.push(format!(
            "dry run: transaction {txid} built and signed locally but not broadcast"
        ));
    }

    Ok(RefundExecutionResult {
        request_id: request_id.to_string(),
        chain: swap.chain,
        escrow_address,
        refund_address: clean_refund_address.to_string(),
        refund_tx_id: broadcast_tx_id,
        refund_tx_hex: raw_tx,
        refund_amount,
        dry_run,
        broadcast: !dry_run,
        escrow_status: Some(status),
        notes,
    })
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/// Verify an on-chain/claim preimage against the offer hash lock and unwrap/commit `K_master`.
/// Shared by the seller claim-notice path and on-chain claim detection.
fn apply_claim_preimage(
    swap: &mut HashwickSwapBackup,
    offer: &SignedWrappedOffer,
    preimage: &[u8; 32],
    claim_tx_id: Option<String>,
) -> Result<(), ClientError> {
    let hash_lock = offer.body.hash_lock_hex.trim().to_ascii_lowercase();
    if hex::encode(sha256(preimage)) != hash_lock {
        return Err(ClientError::VerificationFailed(format!(
            "claim preimage does not hash to the offer hash lock {hash_lock}"
        )));
    }
    let wrapped_key = decode_32(&offer.body.wrapped_key_hex, "wrappedKeyHex")?;
    let h_master = decode_32(&swap.master_key_commitment, "masterKeyCommitment")?;
    let k_master = unwrap_master_key(&wrapped_key, preimage, &h_master).map_err(|error| {
        ClientError::VerificationFailed(format!(
            "unwrapped K_master failed SHA-256 commitment check: {error}"
        ))
    })?;
    swap.claim_tx_id = claim_tx_id.or_else(|| swap.claim_tx_id.clone());
    swap.preimage_t_hex = Some(hex::encode(preimage));
    swap.k_master_hex = Some(hex::encode(k_master));
    swap.updated_at = Utc::now().to_rfc3339();
    Ok(())
}

/// Recover `K_master` from claim detection in `POST /api/chain/escrow-status`.
///
/// The indexer may see the seller's claim before (or instead of) a seller-reported claim notice.
/// Prefer the status preimage, then fall back to extracting it from the claim transaction. Returns
/// `Ok(false)` when no preimage is available yet (the caller retries on the next sync).
fn recover_claim_from_status(
    client: &StorefrontClient,
    swap: &mut HashwickSwapBackup,
    offer: &SignedWrappedOffer,
    status: &EscrowChainStatus,
) -> Result<bool, ClientError> {
    let hash_lock = offer.body.hash_lock_hex.trim().to_ascii_lowercase();
    let claim_tx_id = status
        .claim_tx_id
        .clone()
        .or_else(|| swap.claim_tx_id.clone());
    let mut preimage = status
        .preimage_hex
        .as_deref()
        .and_then(|value| decode_32(value, "preimageHex").ok())
        .filter(|candidate| hex::encode(sha256(candidate)) == hash_lock);
    if preimage.is_none() {
        if let Some(txid) = claim_tx_id.as_deref() {
            let remote_hex = client.chain_extract_preimage(Some(txid), None, &hash_lock)?;
            preimage = Some(decode_32(&remote_hex, "preimageTHex")?);
        }
    }
    let Some(preimage) = preimage else {
        return Ok(false);
    };
    apply_claim_preimage(swap, offer, &preimage, claim_tx_id)?;
    Ok(true)
}

fn derive_offer_escrow(
    swap: &HashwickSwapBackup,
    offer: &SignedWrappedOffer,
) -> Result<(String, Option<String>), ClientError> {
    match swap.chain {
        HashwickChain::Bch => {
            let derived = derive_hash_lock_escrow_address(&BchEscrowParams {
                buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
                seller_pubkey_hex: offer.body.seller_bch_pubkey_hex.clone(),
                hash_lock_hex: offer.body.hash_lock_hex.clone(),
                refund_timeout_blocks: u32::try_from(offer.body.refund_timeout_blocks).map_err(
                    |_| {
                        ClientError::InvalidInput(
                            "offer refund timeout exceeds BCH u32 range".to_string(),
                        )
                    },
                )?,
                price_sats: Some(offer.body.price_sats),
                buyer_change_pkh_hex: swap.buyer_change_pkh_hex.clone(),
                network: bch_network(swap.network),
            })?;
            Ok((derived.escrow_address, None))
        }
        HashwickChain::Kaspa => {
            let derived = derive_kaspa_escrow_address(&KaspaEscrowParams {
                buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
                seller_pubkey_hex: offer.body.seller_bch_pubkey_hex.clone(),
                hash_lock_hex: offer.body.hash_lock_hex.clone(),
                refund_timeout_daa_scores: offer.body.refund_timeout_blocks,
                network: kaspa_network(swap.network),
            })?;
            Ok((derived.escrow_address, Some(derived.redeem_script_hex)))
        }
    }
}

fn build_funding_payload(
    swap: &HashwickSwapBackup,
    offer: &SignedWrappedOffer,
    notice: &FundedEscrowNotice,
    fallback_seller_kem: Option<&str>,
) -> Result<SubmitFundingPayload, ClientError> {
    let seller_kem = offer
        .body
        .seller_kem_pubkey_hex
        .as_deref()
        .filter(|key| !key.trim().is_empty())
        .or_else(|| fallback_seller_kem.filter(|key| !key.trim().is_empty()));
    let mut payload = SubmitFundingPayload {
        refund_timeout_blocks: notice.refund_timeout_blocks,
        cancel_token: swap.cancel_token_hex.clone(),
        ..SubmitFundingPayload::default()
    };
    if let Some(seller_kem_hex) = seller_kem {
        let recipient = hex::decode(seller_kem_hex).map_err(|error| {
            ClientError::InvalidInput(format!("invalid seller KEM public key hex: {error}"))
        })?;
        let plaintext = serde_json::to_vec(notice)?;
        payload.sealed_funding_envelope = Some(seal_envelope(&recipient, &plaintext)?);
    } else {
        payload.escrow_address = Some(notice.escrow_address.clone());
        payload.escrow_tx_id = Some(notice.escrow_tx_id.clone());
        payload.escrow_vout = Some(notice.escrow_vout);
        payload.buyer_pubkey_hex = Some(notice.buyer_pubkey_hex.clone());
        payload.hash_lock_hex = Some(notice.hash_lock_hex.clone());
        payload.amount_sats = Some(notice.amount_sats);
    }
    Ok(payload)
}

type ClaimNoticeParts = (Option<String>, Option<String>, Option<[u8; 32]>);

fn unwrap_claim_notice(
    swap: &HashwickSwapBackup,
    request: &hashwick_protocol::PurchaseRequestRecord,
) -> Result<ClaimNoticeParts, ClientError> {
    let mut claim_tx_id = request.claim_tx_id.clone();
    let mut claim_tx_hex = request.claim_tx_hex.clone();
    let mut noticed_preimage = None;

    if let Some(envelope) = request.sealed_claim_envelope.as_ref() {
        let decaps_key = hex::decode(&swap.buyer_kem_secret_key_hex).map_err(|error| {
            ClientError::Vault(format!("invalid buyer KEM secret key hex: {error}"))
        })?;
        let opened = open_envelope(&decaps_key, envelope).map_err(|error| {
            ClientError::VerificationFailed(format!(
                "failed to open seller ML-KEM-768 claim envelope: {error}"
            ))
        })?;
        let value: Value = serde_json::from_slice(&opened).map_err(|error| {
            ClientError::VerificationFailed(format!(
                "seller sealed claim is not valid JSON: {error}"
            ))
        })?;
        if let Some(txid) = value.get("claimTxId").and_then(Value::as_str) {
            claim_tx_id = Some(txid.to_string());
        }
        if let Some(hex) = value.get("claimTxHex").and_then(Value::as_str) {
            claim_tx_hex = Some(hex.to_string());
        }
        if let Some(preimage_hex) = value.get("preimageTHex").and_then(Value::as_str) {
            match decode_32(preimage_hex, "preimageTHex") {
                Ok(preimage) => noticed_preimage = Some(preimage),
                Err(error) => {
                    return Err(ClientError::VerificationFailed(format!(
                        "sealed claim carried an invalid preimageTHex: {error}"
                    )));
                }
            }
        }
    }
    Ok((claim_tx_id, claim_tx_hex, noticed_preimage))
}

fn extract_preimage_local(
    chain: &HashwickChain,
    claim_tx_id: Option<&str>,
    claim_tx_hex: Option<&str>,
    hash_lock_hex: &str,
) -> Result<Option<[u8; 32]>, ClientError> {
    let _ = claim_tx_id;
    match chain {
        HashwickChain::Bch => match claim_tx_hex {
            Some(raw) => Ok(extract_preimage_from_claim_tx(raw, hash_lock_hex)?),
            None => Ok(None),
        },
        HashwickChain::Kaspa => {
            let Some(raw) = claim_tx_hex else {
                return Ok(None);
            };
            let trimmed = raw.trim();
            if trimmed.starts_with('{') {
                let transaction: KaspaTransaction = serde_json::from_str(trimmed)?;
                Ok(extract_preimage_from_kaspa_tx(&transaction, hash_lock_hex)?)
            } else if trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                Ok(extract_preimage_from_kaspa_signature_script(
                    trimmed,
                    hash_lock_hex,
                )?)
            } else {
                Err(ClientError::VerificationFailed(
                    "Kaspa claim payload is neither a transaction JSON object nor a signature-script hex string"
                        .to_string(),
                ))
            }
        }
    }
}

fn sanitize_filename(raw: &str) -> Result<String, ClientError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ClientError::VerificationFailed(
            "listing artifact filename is empty".to_string(),
        ));
    }
    if trimmed.contains('\0') || trimmed.contains('\\') {
        return Err(ClientError::VerificationFailed(format!(
            "unsafe artifact filename '{raw}'"
        )));
    }
    let path = Path::new(trimmed);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(ClientError::VerificationFailed(format!(
            "unsafe artifact filename '{raw}' (absolute paths and '..' are rejected)"
        )));
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            ClientError::VerificationFailed(format!("invalid artifact filename '{raw}'"))
        })?;
    if name.is_empty() || name == "." || name == ".." {
        return Err(ClientError::VerificationFailed(format!(
            "unsafe artifact filename '{raw}'"
        )));
    }
    Ok(name.to_string())
}

fn decode_32(value: &str, field: &str) -> Result<[u8; 32], ClientError> {
    let bytes = hex::decode(value.trim()).map_err(|error| ProtocolError::InvalidHex {
        field: field.to_string(),
        reason: error.to_string(),
    })?;
    bytes.try_into().map_err(|bytes: Vec<u8>| {
        ClientError::Protocol(ProtocolError::InvalidLength {
            field: field.to_string(),
            expected: 32,
            got: bytes.len(),
        })
    })
}

fn bch_network(network: HashwickNetwork) -> BchNetwork {
    match network {
        HashwickNetwork::Mainnet => BchNetwork::Mainnet,
        HashwickNetwork::Chipnet | HashwickNetwork::Testnet10 => BchNetwork::Chipnet,
    }
}

fn kaspa_network(network: HashwickNetwork) -> KaspaNetwork {
    match network {
        HashwickNetwork::Mainnet => KaspaNetwork::Mainnet,
        HashwickNetwork::Chipnet | HashwickNetwork::Testnet10 => KaspaNetwork::Testnet10,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hashwick_crypto::{master_key_commitment, wrap_master_key};

    #[test]
    fn claim_preimage_unwraps_and_commits_master_key() {
        let preimage = [0x42u8; 32];
        let k_master = [0x24u8; 32];
        let (hash_lock, wrapped_key) = wrap_master_key(&k_master, &preimage);
        let commitment = master_key_commitment(&k_master);

        let mut swap = HashwickSwapBackup {
            schema: "hashwick.swap.v1".to_string(),
            storefront_url: "http://127.0.0.1:1".to_string(),
            chain: HashwickChain::Bch,
            network: HashwickNetwork::Chipnet,
            request_id: "req".to_string(),
            listing_id: "listing".to_string(),
            creator_id: "creator".to_string(),
            listing_title: "Listing".to_string(),
            master_key_commitment: hex::encode(commitment),
            buyer_kem_pubkey_hex: String::new(),
            buyer_kem_secret_key_hex: String::new(),
            buyer_escrow_private_key_hex: String::new(),
            buyer_escrow_pubkey_hex: String::new(),
            cancel_token_hex: None,
            signed_offer: None,
            escrow_address: None,
            escrow_tx_id: None,
            escrow_vout: None,
            amount_sats: None,
            refund_timeout_blocks: Some(144),
            buyer_change_pkh_hex: None,
            claim_tx_id: None,
            preimage_t_hex: None,
            k_master_hex: None,
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            updated_at: "2026-01-01T00:00:00.000Z".to_string(),
        };
        let offer = SignedWrappedOffer {
            body: hashwick_protocol::WrappedOfferBody {
                version: 1,
                offer_id: "offer".to_string(),
                listing_id: "listing".to_string(),
                revision: 1,
                hash_lock_hex: hex::encode(hash_lock),
                wrapped_key_hex: hex::encode(wrapped_key),
                pi_wrap_hex: String::new(),
                seller_bch_pubkey_hex: String::new(),
                payout_address: None,
                seller_kem_pubkey_hex: None,
                quantity: Some(1),
                price_sats: 10_000,
                purchase_mode: Some(FulfillmentMode::Manual),
                refund_timeout_blocks: 144,
                expires_at: "2027-01-01T00:00:00.000Z".to_string(),
            },
            creator_public_key_hex: String::new(),
            signature_hex: String::new(),
        };

        apply_claim_preimage(&mut swap, &offer, &preimage, Some("ab".repeat(32))).unwrap();
        assert_eq!(
            swap.preimage_t_hex.as_deref(),
            Some(hex::encode(preimage).as_str())
        );
        assert_eq!(
            swap.k_master_hex.as_deref(),
            Some(hex::encode(k_master).as_str())
        );
        assert_eq!(swap.claim_tx_id.as_deref(), Some("ab".repeat(32).as_str()));
    }
}
