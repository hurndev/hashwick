//! End-to-end storefront tests against a real embedded HTTP mock (no external services).

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use hashwick_client::{
    download_and_decrypt_listing, execute_refund, normalize_storefront_url, start_purchase,
    sync_swap, BuyerVault, HashwickSwapBackup, ListListingsQuery, StartPurchaseOptions,
    StorefrontClient,
};
use hashwick_crypto::{
    derive_item_key, encrypt_archive, master_key_commitment, seal_envelope, sha256,
    wrap_master_key, CreatorKeypair, KemKeypair,
};
use hashwick_protocol::{
    canonical_creator_profile_bytes, canonical_listing_bytes, canonical_offer_bytes,
    derive_hash_lock_escrow_address, derive_kaspa_escrow_address, encode_data_push,
    generate_bch_keypair, generate_kaspa_keypair, verify_signed_offer_value, BchEscrowParams,
    BchNetwork, ContentSource, CreatorProfileBody, CreatorProfileLink, FulfillmentMode,
    FulfillmentSpec, HashwickChain, HashwickNetwork, IndexerCapabilities, IndexerChainDefaults,
    IndexerInfo, IndexerMinorUnitName, IndexerPolicy, IndexerTicker, IndexerUnitLabel,
    KaspaEscrowParams, KaspaNetwork, KaspaOutpoint, KaspaTransaction, KaspaTransactionInput,
    ListingArtifact, ListingBody, ListingCategory, ListingStatus, PurchaseRequestStatus,
    SignedCreatorProfile, SignedListing, SignedWrappedOffer, WrappedOfferBody, SWAP_BACKUP_SCHEMA,
};
use hashwick_zk::{prove_wrap, WrapStatement};
use serde_json::{json, Value};

// ---------------------------------------------------------------------------------------------
// Embedded HTTP mock storefront
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct MockState {
    info: Value,
    health: Value,
    listing_rows: Vec<Value>,
    requests: BTreeMap<String, Value>,
    profiles: BTreeMap<String, Value>,
    blobs: BTreeMap<String, Vec<u8>>,
    utxos: Vec<Value>,
    escrow_status: Value,
    chain_status: Value,
    broadcasts: Vec<Value>,
    refund_marks: Vec<String>,
    fund_calls: Vec<Value>,
    next_request: u64,
}

struct MockServer {
    base_url: String,
    state: Arc<Mutex<MockState>>,
}

impl MockServer {
    fn start(info: Value) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock storefront");
        let addr = listener.local_addr().expect("mock addr");
        let state = Arc::new(Mutex::new(MockState {
            info,
            health: json!({
                "ok": true, "chain": "bch", "network": "chipnet", "apiVersion": 1,
                "chainProviderReady": true, "uptimeSec": 1
            }),
            escrow_status: json!({
                "blockHeight": 100, "confirmations": 1, "blocksRemaining": 11,
                "canRefund": false, "spent": false, "utxos": []
            }),
            chain_status: json!({ "chain": "bch", "network": "chipnet", "blockHeight": 100 }),
            ..MockState::default()
        }));
        let server_state = Arc::clone(&state);
        thread::spawn(move || accept_loop(listener, server_state));
        Self {
            base_url: format!("http://{addr}"),
            state,
        }
    }

    fn add_listing(&self, row: Value) {
        let mut state = self.state.lock().unwrap();
        state.listing_rows.push(row);
    }

    fn add_profile(&self, creator_id: &str, profile: Value) {
        self.state
            .lock()
            .unwrap()
            .profiles
            .insert(creator_id.to_string(), profile);
    }

    fn add_blobs(&self, blobs: Vec<(String, Vec<u8>)>) {
        let mut state = self.state.lock().unwrap();
        for (sha, bytes) in blobs {
            state.blobs.insert(sha, bytes);
        }
    }

    fn set_utxos(&self, utxos: Vec<Value>, escrow_status: Value) {
        let mut state = self.state.lock().unwrap();
        state.utxos = utxos;
        state.escrow_status = escrow_status;
    }

    fn set_chain(&self, chain: &str, network: &str) {
        let mut state = self.state.lock().unwrap();
        state.health["chain"] = json!(chain);
        state.health["network"] = json!(network);
        if chain == "kaspa" {
            state.chain_status = json!({
                "chain": "kaspa", "network": network, "blockHeight": 1000,
                "virtualDaaScore": 1000
            });
        } else {
            state.chain_status = json!({ "chain": "bch", "network": network, "blockHeight": 100 });
        }
    }

    fn request(&self, request_id: &str) -> Value {
        self.state
            .lock()
            .unwrap()
            .requests
            .get(request_id)
            .cloned()
            .expect("request exists")
    }

    fn update_request(&self, request_id: &str, update: impl FnOnce(&mut Value)) {
        let mut state = self.state.lock().unwrap();
        let request = state.requests.get_mut(request_id).expect("request exists");
        update(request);
    }

    fn refund_marks(&self) -> Vec<String> {
        self.state.lock().unwrap().refund_marks.clone()
    }

    fn broadcasts(&self) -> Vec<Value> {
        self.state.lock().unwrap().broadcasts.clone()
    }

    fn fund_calls(&self) -> Vec<Value> {
        self.state.lock().unwrap().fund_calls.clone()
    }
}

fn accept_loop(listener: TcpListener, state: Arc<Mutex<MockState>>) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { break };
        let state = Arc::clone(&state);
        thread::spawn(move || {
            let _ = handle_connection(stream, state);
        });
    }
}

fn handle_connection(mut stream: TcpStream, state: Arc<Mutex<MockState>>) -> std::io::Result<()> {
    stream.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    let header_end = loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(());
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_subslice(&buffer, b"\r\n\r\n") {
            break pos + 4;
        }
        if buffer.len() > 32 * 1024 * 1024 {
            return Ok(());
        }
    };
    let header_text = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or("GET").to_string();
    let target = request_parts.next().unwrap_or("/").to_string();
    let path = target.split('?').next().unwrap_or(&target).to_string();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    while buffer.len() < header_end + content_length {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..n]);
        if buffer.len() > 64 * 1024 * 1024 {
            return Ok(());
        }
    }
    let body = buffer
        .get(header_end..header_end + content_length)
        .unwrap_or_default()
        .to_vec();

    let response = route(&method, &path, &target, &body, &state);
    write_response(&mut stream, response)
}

struct MockResponse {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
}

impl MockResponse {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            content_type: "application/json",
            body: serde_json::to_vec(&value).unwrap_or_default(),
        }
    }

    fn bytes(bytes: Vec<u8>) -> Self {
        Self {
            status: 200,
            content_type: "application/octet-stream",
            body: bytes,
        }
    }

    fn not_found() -> Self {
        Self::json(404, json!({"error": "not found", "code": "NOT_FOUND"}))
    }
}

fn route(
    method: &str,
    path: &str,
    target: &str,
    body: &[u8],
    state: &Arc<Mutex<MockState>>,
) -> MockResponse {
    let mut guard = state.lock().unwrap();
    match (method, path) {
        ("GET", "/api/indexer-info") => MockResponse::json(200, guard.info.clone()),
        ("GET", "/api/health") => MockResponse::json(200, guard.health.clone()),
        ("GET", "/api/listings") => {
            let listings = guard.listing_rows.clone();
            let total = listings.len();
            MockResponse::json(
                200,
                json!({
                    "listings": listings, "total": total, "limit": total,
                    "offset": 0, "hasMore": false
                }),
            )
        }
        ("GET", "/api/chain/status") => MockResponse::json(200, guard.chain_status.clone()),
        ("GET", "/api/chain/utxos") => {
            MockResponse::json(200, json!({ "utxos": guard.utxos.clone() }))
        }
        ("POST", "/api/chain/escrow-status") => {
            MockResponse::json(200, guard.escrow_status.clone())
        }
        ("POST", "/api/chain/extract-preimage") => {
            MockResponse::json(404, json!({"error": "No matching preimage found"}))
        }
        ("POST", "/api/chain/fee-estimate") => MockResponse::json(200, json!({"feerate": 1.0})),
        ("POST", "/api/chain/broadcast") => {
            let payload: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
            guard.broadcasts.push(payload);
            MockResponse::json(
                200,
                json!({ "txid": "b10adca57b10adca57b10adca57b10adca57b10adca57b10adca57b10adca57b10ad" }),
            )
        }
        ("POST", "/api/requests") => {
            let payload: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
            let listing_id = payload
                .get("listingId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let Some(row) = guard
                .listing_rows
                .iter()
                .find(|row| row.get("listingId").and_then(Value::as_str) == Some(&listing_id))
                .cloned()
            else {
                return MockResponse::json(404, json!({"error": "Listing not found"}));
            };
            guard.next_request += 1;
            let request_id = format!("req-{}", guard.next_request);
            let request = json!({
                "requestId": request_id,
                "listingId": listing_id,
                "creatorId": row.get("creatorId").cloned().unwrap_or(Value::Null),
                "buyerKemPubkeyHex": payload.get("buyerKemPubkeyHex").cloned().unwrap_or(Value::Null),
                "purchaseMode": payload.get("purchaseMode").cloned().unwrap_or(json!("manual")),
                "quantity": payload.get("quantity").cloned().unwrap_or(json!(1)),
                "offerSats": payload.get("offerSats").cloned().unwrap_or(Value::Null),
                "requestKind": "escrow",
                "status": "requested",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            });
            guard.requests.insert(request_id, request.clone());
            MockResponse::json(201, json!({ "request": request, "sellerOnline": true }))
        }
        _ => {
            if let Some(listing_id) = path.strip_prefix("/api/listings/") {
                if method == "GET" {
                    if let Some(row) = guard.listing_rows.iter().find(|row| {
                        row.get("listingId").and_then(Value::as_str) == Some(listing_id)
                    }) {
                        return MockResponse::json(200, json!({ "listing": row }));
                    }
                    return MockResponse::not_found();
                }
            }
            if let Some(creator_id) = path
                .strip_prefix("/api/creators/")
                .and_then(|rest| rest.strip_suffix("/profile"))
            {
                if method == "GET" {
                    let profile = guard
                        .profiles
                        .get(creator_id)
                        .cloned()
                        .unwrap_or(Value::Null);
                    return MockResponse::json(200, json!({ "profile": profile }));
                }
            }
            if let Some(sha) = path.strip_prefix("/blobs/") {
                if method == "GET" {
                    if let Some(bytes) = guard.blobs.get(sha) {
                        return MockResponse::bytes(bytes.clone());
                    }
                    return MockResponse::not_found();
                }
            }
            if let Some(rest) = path.strip_prefix("/api/requests/") {
                let mut parts = rest.split('/');
                let request_id = parts.next().unwrap_or_default().to_string();
                let action = parts.next();
                match (method, action) {
                    ("GET", None) => {
                        if let Some(request) = guard.requests.get(&request_id) {
                            return MockResponse::json(200, json!({ "request": request }));
                        }
                        return MockResponse::not_found();
                    }
                    ("POST", Some("fund")) => {
                        let payload: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
                        guard.fund_calls.push(payload.clone());
                        let Some(request) = guard.requests.get_mut(&request_id) else {
                            return MockResponse::not_found();
                        };
                        if let Some(envelope) = payload.get("sealedFundingEnvelope") {
                            request["sealedFundingEnvelope"] = envelope.clone();
                        } else {
                            for field in [
                                "escrowAddress",
                                "escrowTxId",
                                "escrowVout",
                                "buyerPubkeyHex",
                                "hashLockHex",
                                "amountSats",
                            ] {
                                if let Some(value) = payload.get(field) {
                                    request[field] = value.clone();
                                }
                            }
                        }
                        request["refundTimeoutBlocks"] = payload
                            .get("refundTimeoutBlocks")
                            .cloned()
                            .unwrap_or(json!(0));
                        request["status"] = json!("funded");
                        request["updatedAt"] = json!("2026-01-01T00:01:00.000Z");
                        return MockResponse::json(200, json!({ "request": request }));
                    }
                    ("POST", Some("cancel")) => {
                        let Some(request) = guard.requests.get_mut(&request_id) else {
                            return MockResponse::not_found();
                        };
                        request["status"] = json!("cancelled");
                        return MockResponse::json(200, json!({ "request": request }));
                    }
                    ("POST", Some("refund")) => {
                        let updated = {
                            let Some(request) = guard.requests.get_mut(&request_id) else {
                                return MockResponse::not_found();
                            };
                            request["status"] = json!("refunded");
                            request.clone()
                        };
                        guard.refund_marks.push(request_id.clone());
                        return MockResponse::json(200, json!({ "request": updated }));
                    }
                    _ => {}
                }
            }
            let _ = target;
            MockResponse::not_found()
        }
    }
}

fn write_response(stream: &mut TcpStream, response: MockResponse) -> std::io::Result<()> {
    let reason = match response.status {
        200 => "OK",
        201 => "Created",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "OK",
    };
    let head = format!(
        "HTTP/1.1 {} {}\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        response.status,
        reason,
        response.content_type,
        response.body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(&response.body)?;
    stream.flush()
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

struct ListingFixture {
    row: Value,
    body: ListingBody,
    blobs: Vec<(String, Vec<u8>)>,
    k_master: Option<[u8; 32]>,
}

fn test_creator(seed: u8) -> CreatorKeypair {
    CreatorKeypair::from_seed([seed; 32])
}

fn test_kem(seed: u8) -> KemKeypair {
    KemKeypair::from_seed([seed; 32], [seed.wrapping_add(1); 32])
}

fn test_info(chain: HashwickChain, network: HashwickNetwork) -> IndexerInfo {
    IndexerInfo {
        name: "Mock Storefront".to_string(),
        chain: Some(chain),
        network,
        policy: IndexerPolicy::Fee,
        fee_address: None,
        min_fee_sats: 1000,
        sales_cut_percent: 2,
        approval_required: false,
        non_refundable_if_moderated: false,
        max_upload_bytes: 10_000_000,
        moderator_kem_pubkey_hex: None,
        api_version: Some(1),
        protocol_version: Some("1.0.0".to_string()),
        capabilities: Some(IndexerCapabilities {
            chain_helper: true,
            sse: false,
            random_sampling: false,
            pagination: true,
            swap_export_format: SWAP_BACKUP_SCHEMA.to_string(),
        }),
        chain_defaults: Some(IndexerChainDefaults {
            instant_refund_timeout_units: 6,
            default_manual_refund_hours: 72,
            unit_label: match chain {
                HashwickChain::Bch => IndexerUnitLabel::Blocks,
                HashwickChain::Kaspa => IndexerUnitLabel::Daa,
            },
            ticker: match chain {
                HashwickChain::Bch => IndexerTicker::Bch,
                HashwickChain::Kaspa => IndexerTicker::Kas,
            },
            minor_unit_name: match chain {
                HashwickChain::Bch => IndexerMinorUnitName::Satoshis,
                HashwickChain::Kaspa => IndexerMinorUnitName::Sompi,
            },
            atomic_units_per_coin: 100_000_000,
        }),
    }
}

fn empty_source() -> ContentSource {
    ContentSource {
        sha256: "00".repeat(32),
        size_bytes: 0,
        mime_type: "application/octet-stream".to_string(),
        mirrors: Vec::new(),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_listing(
    chain: HashwickChain,
    _network: HashwickNetwork,
    creator: &CreatorKeypair,
    profile: Option<Value>,
    seller_kem: &KemKeypair,
    seller_chain_pubkey_hex: String,
    listing_id: &str,
    title: &str,
    price_sats: u64,
    free: bool,
    refund_timeout_blocks: u64,
) -> ListingFixture {
    let creator_id = creator.creator_id().unwrap();
    let k_master = if free { None } else { Some([0x42u8; 32]) };
    let h_master = k_master
        .as_ref()
        .map(|key| hex::encode(master_key_commitment(key)))
        .unwrap_or_else(|| hex::encode(sha256(b"free-release")));

    let mut artifacts = Vec::new();
    let mut blobs = Vec::new();
    for (index, (artifact_id, filename, plaintext)) in [
        (
            "alpha",
            "alpha.txt",
            b"Alpha artifact plaintext bytes.".to_vec(),
        ),
        (
            "beta",
            "beta.txt",
            b"Beta artifact plaintext bytes!!".to_vec(),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let salt = [index as u8 + 1; 32];
        let (stored_bytes, source_sha) = if free {
            let sha = hex::encode(sha256(&plaintext));
            (plaintext.clone(), sha)
        } else {
            let (_, item_key) = derive_item_key(k_master.as_ref().unwrap(), artifact_id, &salt);
            let ciphertext = encrypt_archive(&plaintext, &item_key, 1024).unwrap();
            let sha = hex::encode(sha256(&ciphertext));
            blobs.push((sha.clone(), ciphertext.clone()));
            (ciphertext, sha)
        };
        artifacts.push(ListingArtifact {
            id: artifact_id.to_string(),
            label: format!("{artifact_id} file"),
            filename: filename.to_string(),
            key_salt_hex: hex::encode(salt),
            plaintext_sha256: hex::encode(sha256(&plaintext)),
            plaintext_size_bytes: plaintext.len() as u64,
            source: ContentSource {
                sha256: source_sha,
                size_bytes: stored_bytes.len() as u64,
                mime_type: "text/plain".to_string(),
                mirrors: Vec::new(),
            },
        });
    }
    if free {
        for artifact in &artifacts {
            let filename = &artifact.filename;
            let plaintext = if filename == "alpha.txt" {
                b"Alpha artifact plaintext bytes.".to_vec()
            } else {
                b"Beta artifact plaintext bytes!!".to_vec()
            };
            blobs.push((artifact.source.sha256.clone(), plaintext));
        }
    }
    let archive = artifacts
        .first()
        .map(|artifact| artifact.source.clone())
        .unwrap_or_else(empty_source);

    let body = ListingBody {
        version: 1,
        listing_id: listing_id.to_string(),
        revision: 1,
        status: ListingStatus::Active,
        creator_id: creator_id.clone(),
        creator_name: "Test Creator".to_string(),
        verified_domain: Some("mock.example".to_string()),
        nostr_npub: None,
        nostr_attestation: None,
        creator_links: vec![CreatorProfileLink {
            label: "Website".to_string(),
            url: "https://mock.example".to_string(),
        }],
        seller_kem_pubkey_hex: Some(hex::encode(seller_kem.encaps_key_bytes())),
        tip_address: None,
        seller_bch_pubkey_hex: Some(seller_chain_pubkey_hex),
        payout_address: None,
        title: title.to_string(),
        subtitle: "Test fixture".to_string(),
        description: "End-to-end test listing".to_string(),
        category: ListingCategory::Other,
        format_summary: "2 text files".to_string(),
        contents: artifacts.iter().map(|a| a.filename.clone()).collect(),
        price_sats: if free { 0 } else { price_sats },
        allow_pay_what_you_want: Some(false),
        is_free_release: Some(free),
        pricing: None,
        fulfillment: FulfillmentSpec {
            mode: FulfillmentMode::Manual,
            daemon_endpoint: None,
            typical_wait_label: "a few minutes".to_string(),
            refund_timeout_blocks,
        },
        master_key_commitment: h_master,
        archive,
        artifacts,
        cover: None,
        previews: Vec::new(),
        provable_samples: Vec::new(),
        random_sampling: None,
        published_at: "2026-01-01T00:00:00.000Z".to_string(),
    };

    let body_value = serde_json::to_value(&body).unwrap();
    let canonical = canonical_listing_bytes(&body_value);
    let signature = creator.sign(&canonical).unwrap();
    let signed = SignedListing {
        body: body.clone(),
        creator_public_key_hex: hex::encode(creator.public_key_bytes()),
        signature_hex: hex::encode(signature),
    };
    let mut row = json!({
        "listingId": body.listing_id.clone(),
        "creatorId": body.creator_id.clone(),
        "revision": body.revision,
        "status": "active",
        "approvalStatus": "approved",
        "anchorTxId": "11".repeat(32),
        "feePaidSats": 1000,
        "listingSha256": hex::encode(sha256(&canonical)),
        "signedListing": serde_json::to_value(&signed).unwrap(),
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z",
        "liveFulfillmentMode": match chain {
            HashwickChain::Bch => "manual",
            HashwickChain::Kaspa => "manual",
        },
        "autoHidden": false,
        "sellerOnline": true
    });
    if let Some(profile) = profile {
        row["creatorProfile"] = profile;
    }
    ListingFixture {
        row,
        body,
        blobs,
        k_master,
    }
}

fn build_profile(creator: &CreatorKeypair) -> Value {
    let body = CreatorProfileBody {
        version: 1,
        creator_id: creator.creator_id().unwrap(),
        revision: 1,
        creator_name: "Test Creator".to_string(),
        verified_domain: Some("mock.example".to_string()),
        nostr_npub: None,
        nostr_attestation: None,
        creator_links: vec![CreatorProfileLink {
            label: "Website".to_string(),
            url: "https://mock.example".to_string(),
        }],
        tip_address: None,
        expected_reply_hours: Some(12),
        manual_refund_hours: Some(72),
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    };
    let value = serde_json::to_value(&body).unwrap();
    let signature = creator
        .sign(&canonical_creator_profile_bytes(&value))
        .unwrap();
    let signed = SignedCreatorProfile {
        body,
        creator_public_key_hex: hex::encode(creator.public_key_bytes()),
        signature_hex: hex::encode(signature),
    };
    serde_json::to_value(&signed).unwrap()
}

#[allow(clippy::too_many_arguments)]
fn sealed_offer(
    listing: &ListingBody,
    creator: &CreatorKeypair,
    k_master: &[u8; 32],
    preimage_t: &[u8; 32],
    seller_chain_pubkey_hex: &str,
    seller_kem: &KemKeypair,
    buyer_kem_pubkey_hex: &str,
    price_sats: u64,
) -> (Value, WrappedOfferBody) {
    let h_master = master_key_commitment(k_master);
    let (h_t, e) = wrap_master_key(k_master, preimage_t);
    let proof = prove_wrap(&WrapStatement { h_t, h_master, e }, preimage_t).unwrap();
    let offer_body = WrappedOfferBody {
        version: 1,
        offer_id: format!("offer-{}", listing.listing_id),
        listing_id: listing.listing_id.clone(),
        revision: listing.revision,
        hash_lock_hex: hex::encode(h_t),
        wrapped_key_hex: hex::encode(e),
        pi_wrap_hex: hex::encode(proof.to_bytes()),
        seller_bch_pubkey_hex: seller_chain_pubkey_hex.to_string(),
        payout_address: None,
        seller_kem_pubkey_hex: Some(hex::encode(seller_kem.encaps_key_bytes())),
        quantity: Some(1),
        price_sats,
        purchase_mode: Some(FulfillmentMode::Manual),
        refund_timeout_blocks: listing.fulfillment.refund_timeout_blocks,
        expires_at: "2027-01-01T00:00:00.000Z".to_string(),
    };
    let canonical = canonical_offer_bytes(&serde_json::to_value(&offer_body).unwrap());
    let signature = creator.sign(&canonical).unwrap();
    let signed = SignedWrappedOffer {
        body: offer_body.clone(),
        creator_public_key_hex: hex::encode(creator.public_key_bytes()),
        signature_hex: hex::encode(signature),
    };
    let value = serde_json::to_value(&signed).unwrap();
    // Self-check that the fixture is a valid ML-DSA + pi_wrap offer.
    verify_signed_offer_value(
        &value,
        &creator.creator_id().unwrap(),
        &listing.listing_id,
        &hex::encode(h_master),
    )
    .expect("fixture offer must verify");
    let buyer_kem_pubkey = hex::decode(buyer_kem_pubkey_hex).unwrap();
    let envelope = seal_envelope(&buyer_kem_pubkey, &serde_json::to_vec(&value).unwrap()).unwrap();
    (serde_json::to_value(envelope).unwrap(), offer_body)
}

fn fake_bch_claim_tx(preimage: &[u8; 32], fund_txid: &str) -> String {
    let mut tx = Vec::new();
    tx.extend_from_slice(&2u32.to_le_bytes());
    tx.push(1); // input count
    let mut txid = hex::decode(fund_txid).unwrap();
    txid.reverse();
    tx.extend_from_slice(&txid);
    tx.extend_from_slice(&0u32.to_le_bytes());
    let mut script = encode_data_push(preimage).unwrap();
    script.push(0x51); // claim branch
    let redeem = vec![0x51];
    script.extend_from_slice(&encode_data_push(&redeem).unwrap());
    tx.extend_from_slice(&(script.len() as u8).to_le_bytes());
    tx.extend_from_slice(&script);
    tx.extend_from_slice(&0xffff_fffeu32.to_le_bytes());
    tx.push(1); // output count
    tx.extend_from_slice(&1000u64.to_le_bytes());
    tx.push(25);
    tx.extend_from_slice(&[0x76, 0xa9, 0x14]);
    tx.extend_from_slice(&[0u8; 20]);
    tx.extend_from_slice(&[0x88, 0xac]);
    tx.extend_from_slice(&0u32.to_le_bytes());
    hex::encode(tx)
}

fn temp_dir(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "hashwick-{label}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn vault_for(dir: &Path) -> BuyerVault {
    BuyerVault::load_or_create(dir.join("buyer-vault.json")).unwrap()
}

fn info_value(info: &IndexerInfo) -> Value {
    serde_json::to_value(info).unwrap()
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

#[test]
fn url_normalization_and_discovery() {
    assert_eq!(
        normalize_storefront_url("hashwick.org").unwrap(),
        "https://hashwick.org"
    );
    assert_eq!(
        normalize_storefront_url("kas.hashwick.org/").unwrap(),
        "https://kas.hashwick.org"
    );
    assert_eq!(
        normalize_storefront_url("localhost:3000/").unwrap(),
        "http://localhost:3000"
    );
    assert_eq!(
        normalize_storefront_url("http://127.0.0.1:8080/").unwrap(),
        "http://127.0.0.1:8080"
    );
    assert!(normalize_storefront_url("ftp://example.com").is_err());
    assert!(normalize_storefront_url("   ").is_err());

    let info = test_info(HashwickChain::Bch, HashwickNetwork::Chipnet);
    let server = MockServer::start(info_value(&info));
    let client = StorefrontClient::new(&server.base_url).unwrap();
    let (fetched, api) = client.fetch_info().unwrap();
    assert_eq!(fetched.name, "Mock Storefront");
    assert_eq!(api, Some(1));
    let health = client.fetch_health().unwrap();
    assert!(health.ok);
    assert!(health.chain_provider_ready);
}

#[test]
fn catalog_verification_detects_tampering() {
    let creator = test_creator(7);
    let kem = test_kem(9);
    let seller = generate_bch_keypair(BchNetwork::Chipnet).unwrap();
    let profile = build_profile(&creator);
    let fixture = build_listing(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
        &creator,
        Some(profile.clone()),
        &kem,
        seller.public_key_hex.clone(),
        "listing-catalog",
        "Catalog Listing",
        75_000,
        false,
        12,
    );
    let mut tampered = fixture.row.clone();
    tampered["signedListing"]["body"]["title"] = json!("Tampered title");
    tampered["listingId"] = json!("listing-tampered");

    let server = MockServer::start(info_value(&test_info(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
    )));
    server.add_listing(fixture.row.clone());
    server.add_listing(tampered);
    server.add_profile(&fixture.body.creator_id, profile);

    let client = StorefrontClient::new(&server.base_url).unwrap();
    let page = client
        .list_listings(&ListListingsQuery {
            limit: Some(10),
            sort: Some(hashwick_client::ListingSort::Newest),
            ..ListListingsQuery::default()
        })
        .unwrap();
    assert_eq!(page.listings.len(), 2);
    assert_eq!(page.total, 2);

    let valid = page
        .listings
        .iter()
        .find(|entry| entry.listing.listing_id == "listing-catalog")
        .unwrap();
    assert!(valid.signature_verified);
    assert_eq!(valid.profile_verified, Some(true));
    assert!(valid.verification_error.is_none());

    let bad = page
        .listings
        .iter()
        .find(|entry| entry.listing.listing_id == "listing-tampered")
        .unwrap();
    assert!(!bad.signature_verified);
    assert!(bad
        .verification_error
        .as_deref()
        .unwrap_or("")
        .contains("verification"));

    let single = client.get_listing("listing-catalog").unwrap();
    assert!(single.signature_verified);
    let tampered_single = client.get_listing("listing-tampered").unwrap();
    assert!(!tampered_single.signature_verified);

    let fetched_profile = client
        .get_creator_profile(&fixture.body.creator_id)
        .unwrap()
        .unwrap();
    assert_eq!(fetched_profile.body.creator_name, "Test Creator");

    let only = client
        .list_listings(&ListListingsQuery {
            q: Some("catalog".to_string()),
            ..ListListingsQuery::default()
        })
        .unwrap();
    assert_eq!(only.listings.len(), 2);
}

#[test]
fn full_bch_blind_pq_purchase_and_decrypt() {
    let creator = test_creator(11);
    let seller_kem = test_kem(12);
    let seller_chain = generate_bch_keypair(BchNetwork::Chipnet).unwrap();
    let profile = build_profile(&creator);
    let fixture = build_listing(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
        &creator,
        Some(profile.clone()),
        &seller_kem,
        seller_chain.public_key_hex.clone(),
        "listing-bch",
        "BCH Blind Purchase",
        75_000,
        false,
        12,
    );
    let mut info = test_info(HashwickChain::Bch, HashwickNetwork::Chipnet);
    info.network = HashwickNetwork::Chipnet;
    let server = MockServer::start(info_value(&info));
    server.add_listing(fixture.row.clone());
    server.add_profile(&fixture.body.creator_id, profile);
    server.add_blobs(fixture.blobs.clone());
    let dir = temp_dir("bch");
    let mut vault = vault_for(&dir);
    let client = StorefrontClient::new(&server.base_url).unwrap();
    let listing = client.get_listing("listing-bch").unwrap();

    let swap = start_purchase(
        &client,
        &info,
        &mut vault,
        &listing,
        StartPurchaseOptions::default(),
    )
    .unwrap();
    assert_eq!(swap.request_id, "req-1");
    assert!(vault.get_swap("req-1").is_some());
    assert!(vault.get_swap("req-1").unwrap().signed_offer.is_none());
    let change_pkh = swap
        .buyer_change_pkh_hex
        .clone()
        .expect("BCH v2 change pkh");
    assert_eq!(change_pkh.len(), 40);

    // Seller sees the request and creates a real ML-KEM-sealed, ML-DSA/KKW-signed offer.
    let request = server.request("req-1");
    let buyer_kem = request["buyerKemPubkeyHex"].as_str().unwrap();
    let preimage_t = [0x24u8; 32];
    let (sealed, _offer_body) = sealed_offer(
        &fixture.body,
        &creator,
        fixture.k_master.as_ref().unwrap(),
        &preimage_t,
        &seller_chain.public_key_hex,
        &seller_kem,
        buyer_kem,
        75_000,
    );
    server.update_request("req-1", |request| {
        request["status"] = json!("offered");
        request["sealedOfferEnvelope"] = sealed;
        request["offerId"] = json!("offer-listing-bch");
    });

    // First sync unseals + verifies pi_wrap and independently derives the exact P2SH32 escrow.
    let update = sync_swap(&client, &info, &mut vault, "req-1").unwrap();
    assert!(update.offer_verified);
    assert!(update.escrow_derived);
    assert!(update.k_master_hex.is_none());
    let swap = vault.get_swap("req-1").unwrap().clone();
    let expected = derive_hash_lock_escrow_address(&BchEscrowParams {
        buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
        seller_pubkey_hex: seller_chain.public_key_hex.clone(),
        hash_lock_hex: swap
            .signed_offer
            .as_ref()
            .unwrap()
            .body
            .hash_lock_hex
            .clone(),
        refund_timeout_blocks: 12,
        price_sats: Some(75_000),
        buyer_change_pkh_hex: Some(change_pkh),
        network: BchNetwork::Chipnet,
    })
    .unwrap();
    assert_eq!(
        swap.escrow_address.as_deref(),
        Some(expected.escrow_address.as_str())
    );

    // A funding UTXO appears, buyer detects it and posts an ML-KEM-sealed funding notice.
    let fund_txid = "ab".repeat(32);
    server.set_utxos(
        vec![json!({
            "txid": fund_txid, "vout": 0, "satoshis": 75_000
        })],
        json!({
            "blockHeight": 100, "confirmations": 1, "blocksRemaining": 11,
            "canRefund": false, "spent": false,
            "utxos": [{ "txid": fund_txid, "vout": 0, "satoshis": 75_000 }]
        }),
    );
    let update = sync_swap(&client, &info, &mut vault, "req-1").unwrap();
    assert!(update.funding_submitted);
    assert_eq!(update.request.status, PurchaseRequestStatus::Funded);
    let record = server.request("req-1");
    assert!(record.get("sealedFundingEnvelope").is_some());
    assert!(
        record.get("escrowTxId").is_none(),
        "blind mode must not leak txid"
    );
    assert!(record.get("escrowAddress").is_none());
    let funding_call = server.fund_calls().pop().unwrap();
    assert!(funding_call.get("cancelToken").is_some());

    // Seller opens the funding envelope and learns the on-chain escrow outpoint.
    let opened = seller_kem
        .open(&serde_json::from_value(record["sealedFundingEnvelope"].clone()).unwrap())
        .unwrap();
    let notice: Value = serde_json::from_slice(&opened).unwrap();
    assert_eq!(notice["escrowTxId"], json!(fund_txid));
    assert_eq!(notice["amountSats"], json!(75_000));

    // Seller claims, sealing a real BCH tx that reveals t.
    let claim_tx_id = "cd".repeat(32);
    let claim_tx_hex = fake_bch_claim_tx(&preimage_t, &fund_txid);
    let claim_notice = json!({
        "version": 1, "requestId": "req-1", "offerId": "offer-listing-bch",
        "claimTxId": claim_tx_id, "claimTxHex": claim_tx_hex
    });
    let sealed_claim = seal_envelope(
        &hex::decode(buyer_kem).unwrap(),
        &serde_json::to_vec(&claim_notice).unwrap(),
    )
    .unwrap();
    server.update_request("req-1", |request| {
        request["status"] = json!("claimed");
        request["sealedClaimEnvelope"] = serde_json::to_value(sealed_claim).unwrap();
    });

    // Buyer extracts t locally, unwraps K_master, then downloads/decrypts both artifacts.
    let update = sync_swap(&client, &info, &mut vault, "req-1").unwrap();
    assert!(update.claim_processed);
    assert_eq!(
        update.preimage_t_hex.as_deref(),
        Some(hex::encode(preimage_t).as_str())
    );
    assert_eq!(
        update.k_master_hex.as_deref(),
        Some(hex::encode(fixture.k_master.unwrap()).as_str())
    );
    let out = dir.join("out");
    let outputs =
        download_and_decrypt_listing(&client, &listing, update.k_master_hex.as_deref(), &out)
            .unwrap();
    assert_eq!(outputs.len(), 2);
    assert_eq!(
        std::fs::read(out.join("alpha.txt")).unwrap(),
        b"Alpha artifact plaintext bytes."
    );
    assert_eq!(
        std::fs::read(out.join("beta.txt")).unwrap(),
        b"Beta artifact plaintext bytes!!"
    );
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn kaspa_offer_funding_claim_and_refund_broadcast() {
    // Part 1: complete offer + funding + claim for a Kaspa swap.
    let creator = test_creator(21);
    let seller_kem = test_kem(22);
    let seller_chain = generate_kaspa_keypair(KaspaNetwork::Testnet10).unwrap();
    let fixture = build_listing(
        HashwickChain::Kaspa,
        HashwickNetwork::Testnet10,
        &creator,
        None,
        &seller_kem,
        seller_chain.public_key_hex.clone(),
        "listing-kaspa",
        "Kaspa Blind Purchase",
        80_000_000,
        false,
        30,
    );
    let mut info = test_info(HashwickChain::Kaspa, HashwickNetwork::Testnet10);
    info.network = HashwickNetwork::Testnet10;
    let server = MockServer::start(info_value(&info));
    server.set_chain("kaspa", "testnet-10");
    server.add_listing(fixture.row.clone());
    server.add_blobs(fixture.blobs.clone());
    let dir = temp_dir("kaspa");
    let mut vault = vault_for(&dir);
    let client = StorefrontClient::new(&server.base_url).unwrap();
    let listing = client.get_listing("listing-kaspa").unwrap();
    start_purchase(
        &client,
        &info,
        &mut vault,
        &listing,
        StartPurchaseOptions::default(),
    )
    .unwrap();
    let request = server.request("req-1");
    let buyer_kem = request["buyerKemPubkeyHex"].as_str().unwrap();
    let preimage_t = [0x35u8; 32];
    let (sealed, offer_body) = sealed_offer(
        &fixture.body,
        &creator,
        fixture.k_master.as_ref().unwrap(),
        &preimage_t,
        &seller_chain.public_key_hex,
        &seller_kem,
        buyer_kem,
        80_000_000,
    );
    server.update_request("req-1", |request| {
        request["status"] = json!("offered");
        request["sealedOfferEnvelope"] = sealed;
        request["offerId"] = json!("offer-listing-kaspa");
    });
    let update = sync_swap(&client, &info, &mut vault, "req-1").unwrap();
    assert!(update.offer_verified);
    let swap = vault.get_swap("req-1").unwrap().clone();
    let derived = derive_kaspa_escrow_address(&KaspaEscrowParams {
        buyer_pubkey_hex: swap.buyer_escrow_pubkey_hex.clone(),
        seller_pubkey_hex: seller_chain.public_key_hex.clone(),
        hash_lock_hex: offer_body.hash_lock_hex.clone(),
        refund_timeout_daa_scores: 30,
        network: KaspaNetwork::Testnet10,
    })
    .unwrap();
    assert_eq!(
        swap.escrow_address.as_deref(),
        Some(derived.escrow_address.as_str())
    );

    let fund_txid = "ef".repeat(32);
    server.set_utxos(
        vec![json!({
            "txid": fund_txid, "vout": 0, "satoshis": 80_000_000,
            "blockDaaScore": 1000, "scriptPublicKeyHex": derived.script_public_key_hex
        })],
        json!({
            "blockHeight": 1000, "virtualDaaScore": 1030,
            "confirmations": 30, "blocksRemaining": 0, "canRefund": true,
            "spent": false,
            "utxos": [{
                "txid": fund_txid, "vout": 0, "satoshis": 80_000_000,
                "blockDaaScore": 1000, "scriptPublicKeyHex": derived.script_public_key_hex
            }]
        }),
    );
    let update = sync_swap(&client, &info, &mut vault, "req-1").unwrap();
    assert!(update.funding_submitted);
    let record = server.request("req-1");
    assert!(record.get("sealedFundingEnvelope").is_some());

    let claim_tx_id = "01".repeat(32);
    let mut signature_script = Vec::new();
    signature_script.extend_from_slice(&hashwick_protocol::push_script_data(&preimage_t).unwrap());
    signature_script.push(0x00);
    let claim_tx = KaspaTransaction {
        version: 0,
        inputs: vec![KaspaTransactionInput {
            previous_outpoint: KaspaOutpoint {
                transaction_id: fund_txid.clone(),
                index: 0,
            },
            signature_script: hex::encode(signature_script),
            sequence: 30,
            sig_op_count: 1,
        }],
        outputs: Vec::new(),
        lock_time: 0,
        subnetwork_id: Some(hashwick_protocol::SUBNETWORK_ID_NATIVE_HEX.to_string()),
        gas: 0,
        payload: Some(String::new()),
    };
    let claim_notice = json!({
        "version": 1, "requestId": "req-1", "offerId": "offer-listing-kaspa",
        "claimTxId": claim_tx_id, "claimTxHex": serde_json::to_string(&claim_tx).unwrap()
    });
    let sealed_claim = seal_envelope(
        &hex::decode(buyer_kem).unwrap(),
        &serde_json::to_vec(&claim_notice).unwrap(),
    )
    .unwrap();
    server.update_request("req-1", |request| {
        request["status"] = json!("claimed");
        request["sealedClaimEnvelope"] = serde_json::to_value(sealed_claim).unwrap();
    });
    let update = sync_swap(&client, &info, &mut vault, "req-1").unwrap();
    assert!(update.claim_processed);
    assert_eq!(
        update.k_master_hex.as_deref(),
        Some(hex::encode(fixture.k_master.unwrap()).as_str())
    );

    // Part 2: independent Kaspa refund dry-run + broadcast using the real local builder.
    let refund_buyer = generate_kaspa_keypair(KaspaNetwork::Testnet10).unwrap();
    let refund_seller = generate_kaspa_keypair(KaspaNetwork::Testnet10).unwrap();
    let refund_preimage = [0x77u8; 32];
    let refund_hash_lock = hex::encode(sha256(&refund_preimage));
    let refund_escrow = derive_kaspa_escrow_address(&KaspaEscrowParams {
        buyer_pubkey_hex: refund_buyer.public_key_hex.clone(),
        seller_pubkey_hex: refund_seller.public_key_hex.clone(),
        hash_lock_hex: refund_hash_lock.clone(),
        refund_timeout_daa_scores: 20,
        network: KaspaNetwork::Testnet10,
    })
    .unwrap();
    let refund_request_id = "req-refund";
    let refund_fund_txid = "77".repeat(32);
    let refund_swap = HashwickSwapBackup {
        schema: SWAP_BACKUP_SCHEMA.to_string(),
        storefront_url: server.base_url.clone(),
        chain: HashwickChain::Kaspa,
        network: HashwickNetwork::Testnet10,
        request_id: refund_request_id.to_string(),
        listing_id: "listing-refund".to_string(),
        creator_id: "creator-refund".to_string(),
        listing_title: "Refund Fixture".to_string(),
        master_key_commitment: hex::encode(sha256(b"refund")),
        buyer_kem_pubkey_hex: hex::encode(test_kem(3).encaps_key_bytes()),
        buyer_kem_secret_key_hex: hex::encode(test_kem(3).decaps_key_bytes()),
        buyer_escrow_private_key_hex: refund_buyer.private_key_hex.clone(),
        buyer_escrow_pubkey_hex: refund_buyer.public_key_hex.clone(),
        cancel_token_hex: Some("99".repeat(32)),
        signed_offer: Some(SignedWrappedOffer {
            body: WrappedOfferBody {
                version: 1,
                offer_id: "offer-refund".to_string(),
                listing_id: "listing-refund".to_string(),
                revision: 1,
                hash_lock_hex: refund_hash_lock,
                wrapped_key_hex: hex::encode([0u8; 32]),
                pi_wrap_hex: String::new(),
                seller_bch_pubkey_hex: refund_seller.public_key_hex.clone(),
                payout_address: None,
                seller_kem_pubkey_hex: None,
                quantity: Some(1),
                price_sats: 50_000_000,
                purchase_mode: Some(FulfillmentMode::Manual),
                refund_timeout_blocks: 20,
                expires_at: "2027-01-01T00:00:00.000Z".to_string(),
            },
            creator_public_key_hex: String::new(),
            signature_hex: String::new(),
        }),
        escrow_address: Some(refund_escrow.escrow_address.clone()),
        escrow_tx_id: Some(refund_fund_txid.clone()),
        escrow_vout: Some(0),
        amount_sats: Some(50_000_000),
        refund_timeout_blocks: Some(20),
        buyer_change_pkh_hex: None,
        claim_tx_id: None,
        preimage_t_hex: None,
        k_master_hex: None,
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    };
    vault.upsert_swap(refund_swap);
    server.state.lock().unwrap().requests.insert(
        refund_request_id.to_string(),
        json!({
            "requestId": refund_request_id,
            "listingId": "listing-refund",
            "creatorId": "creator-refund",
            "buyerKemPubkeyHex": "11".repeat(32),
            "status": "funded",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
    );
    server.set_utxos(
        vec![json!({
            "txid": refund_fund_txid, "vout": 0, "satoshis": 50_000_000,
            "blockDaaScore": 1000,
            "scriptPublicKeyHex": refund_escrow.script_public_key_hex
        })],
        json!({
            "blockHeight": 1100, "virtualDaaScore": 1100,
            "confirmations": 50, "blocksRemaining": 0, "canRefund": true,
            "spent": false,
            "utxos": [{
                "txid": refund_fund_txid, "vout": 0, "satoshis": 50_000_000,
                "blockDaaScore": 1000,
                "scriptPublicKeyHex": refund_escrow.script_public_key_hex
            }]
        }),
    );
    let dry = execute_refund(
        &client,
        &info,
        &mut vault,
        refund_request_id,
        &refund_buyer.address,
        true,
    )
    .unwrap();
    assert!(dry.dry_run);
    assert!(!dry.broadcast);
    assert!(dry.refund_tx_id.is_none());
    let parsed: Value = serde_json::from_str(&dry.refund_tx_hex).unwrap();
    assert_eq!(
        parsed["inputs"][0]["previousOutpoint"]["transactionId"],
        json!(refund_fund_txid)
    );
    assert!(dry.notes[0].contains("built and signed locally"));

    let broadcast = execute_refund(
        &client,
        &info,
        &mut vault,
        refund_request_id,
        &refund_buyer.address,
        false,
    )
    .unwrap();
    assert!(broadcast.broadcast);
    assert!(broadcast.refund_tx_id.is_some());
    assert!(!server.broadcasts().is_empty());
    assert_eq!(server.broadcasts()[0]["transaction"]["version"], json!(0));
    assert_eq!(server.refund_marks(), vec![refund_request_id.to_string()]);
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn free_release_download_and_sha256_tamper_rejection() {
    let creator = test_creator(31);
    let seller_kem = test_kem(32);
    let seller_chain = generate_bch_keypair(BchNetwork::Chipnet).unwrap();
    let fixture = build_listing(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
        &creator,
        None,
        &seller_kem,
        seller_chain.public_key_hex.clone(),
        "listing-free",
        "Free Release",
        0,
        true,
        6,
    );
    let server = MockServer::start(info_value(&test_info(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
    )));
    server.add_listing(fixture.row.clone());
    server.add_blobs(fixture.blobs.clone());
    let dir = temp_dir("free");
    let client = StorefrontClient::new(&server.base_url).unwrap();
    let listing = client.get_listing("listing-free").unwrap();
    let out = dir.join("out");
    let outputs = download_and_decrypt_listing(&client, &listing, None, &out).unwrap();
    assert_eq!(outputs.len(), 2);
    assert_eq!(
        std::fs::read(out.join("alpha.txt")).unwrap(),
        b"Alpha artifact plaintext bytes."
    );

    // Corrupt the stored blob but keep the same content address: client MUST reject.
    let alpha_source = &fixture.body.artifacts[0].source.sha256;
    server.add_blobs(vec![(alpha_source.clone(), b"evil tampered".to_vec())]);
    let err = download_and_decrypt_listing(&client, &listing, None, &out).unwrap_err();
    assert!(
        err.to_string().contains("SHA-256 mismatch"),
        "expected hash mismatch, got {err}"
    );
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn vault_persistence_swap_export_import_and_creator_pins() {
    let dir = temp_dir("vault");
    let path = dir.join("nested").join("buyer-vault.json");
    let mut vault = BuyerVault::load_or_create(path.clone()).unwrap();
    assert_eq!(
        vault.data().saved_storefronts,
        vec![
            "https://hashwick.org".to_string(),
            "https://kas.hashwick.org".to_string()
        ]
    );

    let dummy = HashwickSwapBackup {
        schema: SWAP_BACKUP_SCHEMA.to_string(),
        storefront_url: "http://localhost:9999".to_string(),
        chain: HashwickChain::Bch,
        network: HashwickNetwork::Chipnet,
        request_id: "req-persist".to_string(),
        listing_id: "listing-persist".to_string(),
        creator_id: "creator-persist".to_string(),
        listing_title: "Persisted".to_string(),
        master_key_commitment: hex::encode(sha256(b"master")),
        buyer_kem_pubkey_hex: "11".repeat(32),
        buyer_kem_secret_key_hex: "22".repeat(32),
        buyer_escrow_private_key_hex: "33".repeat(32),
        buyer_escrow_pubkey_hex: "44".repeat(33),
        cancel_token_hex: Some("55".repeat(32)),
        signed_offer: None,
        escrow_address: None,
        escrow_tx_id: None,
        escrow_vout: None,
        amount_sats: Some(1234),
        refund_timeout_blocks: Some(12),
        buyer_change_pkh_hex: None,
        claim_tx_id: None,
        preimage_t_hex: None,
        k_master_hex: None,
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    };
    vault.upsert_swap(dummy.clone());
    vault.save().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    let reloaded = BuyerVault::load_or_create(path.clone()).unwrap();
    assert_eq!(reloaded.get_swap("req-persist"), Some(&dummy));

    let export_path = dir.join("export").join("swap.json");
    reloaded
        .export_swap_file("req-persist", &export_path)
        .unwrap();
    assert!(export_path.exists());
    let mut other = BuyerVault::load_or_create(dir.join("other.json")).unwrap();
    let imported = other.import_swap_file(&export_path).unwrap();
    assert_eq!(imported.request_id, "req-persist");
    assert!(other.get_swap("req-persist").is_some());

    let creator = test_creator(41);
    let pk_hex = hex::encode(creator.public_key_bytes());
    assert_eq!(
        other.check_pinned_creator("creator-persist", &pk_hex),
        hashwick_client::PinCheckResult::NotPinned
    );
    let pinned = other
        .pin_creator(
            "creator-persist",
            "Persisted Creator",
            &pk_hex,
            Some("Mock.Example"),
        )
        .unwrap();
    assert_eq!(pinned.verified_domain.as_deref(), Some("mock.example"));
    assert_eq!(
        other.check_pinned_creator("creator-persist", &pk_hex),
        hashwick_client::PinCheckResult::Matches
    );
    let other_creator = test_creator(42);
    let mismatch = other.check_pinned_creator(
        "creator-persist",
        &hex::encode(other_creator.public_key_bytes()),
    );
    match mismatch {
        hashwick_client::PinCheckResult::Mismatch {
            pinned_sha256,
            actual_sha256,
        } => {
            assert_eq!(pinned_sha256, pinned.public_key_sha256);
            assert_ne!(actual_sha256, pinned_sha256);
        }
        other => panic!("expected mismatch, got {other:?}"),
    }
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn pinned_creator_mismatch_blocks_new_purchase() {
    let creator = test_creator(51);
    let attacker = test_creator(52);
    let seller_kem = test_kem(53);
    let seller = generate_bch_keypair(BchNetwork::Chipnet).unwrap();
    let fixture = build_listing(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
        &creator,
        None,
        &seller_kem,
        seller.public_key_hex.clone(),
        "listing-pin",
        "Pinned Creator Listing",
        50_000,
        false,
        12,
    );
    let info = test_info(HashwickChain::Bch, HashwickNetwork::Chipnet);
    let server = MockServer::start(info_value(&info));
    server.add_listing(fixture.row.clone());
    let dir = temp_dir("pin-block");
    let mut vault = vault_for(&dir);
    // Pin the creator ID to a different ML-DSA-65 key.
    vault
        .pin_creator(
            &fixture.body.creator_id,
            "Impostor",
            &hex::encode(attacker.public_key_bytes()),
            None,
        )
        .unwrap();
    let client = StorefrontClient::new(&server.base_url).unwrap();
    let listing = client.get_listing("listing-pin").unwrap();
    let err = start_purchase(
        &client,
        &info,
        &mut vault,
        &listing,
        StartPurchaseOptions::default(),
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .contains("public key changed since you pinned it"),
        "unexpected error: {err}"
    );
    assert!(vault.list_swaps().is_empty());
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn legacy_pre_v1_listings_response_without_pagination_metadata() {
    let creator = test_creator(61);
    let seller_kem = test_kem(62);
    let seller = generate_bch_keypair(BchNetwork::Chipnet).unwrap();
    let fixture = build_listing(
        HashwickChain::Bch,
        HashwickNetwork::Chipnet,
        &creator,
        None,
        &seller_kem,
        seller.public_key_hex.clone(),
        "listing-legacy",
        "Legacy Storefront Listing",
        25_000,
        false,
        12,
    );
    let body = serde_json::to_string(&json!({
        "listings": [fixture.row]
    }))
    .unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf);
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(resp.as_bytes()).unwrap();
    });

    let client = StorefrontClient::new(&format!("http://{addr}")).unwrap();
    let page = client.list_listings(&ListListingsQuery::default()).unwrap();
    handle.join().unwrap();

    assert_eq!(page.listings.len(), 1);
    assert_eq!(page.total, 1);
    assert_eq!(page.limit, 1);
    assert_eq!(page.offset, 0);
    assert!(!page.has_more);
    assert!(page.listings[0].signature_verified);
}
