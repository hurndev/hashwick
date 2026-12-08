//! Byte-for-byte golden-vector tests against `packages/contracts/test-vectors/hashwick-v1.json`,
//! plus an end-to-end ML-DSA-65 + KKW `pi_wrap` + AES-256-GCM roundtrip.

use hashwick_crypto::{
    decrypt_archive, encrypt_archive, master_key_commitment, random_32, unwrap_master_key,
    wrap_master_key, CreatorKeypair,
};
use hashwick_protocol::*;
use hashwick_zk::{prove_wrap, WrapStatement};
use serde_json::{json, Value};

const VECTORS_JSON: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/contracts/test-vectors/hashwick-v1.json"
));

fn vectors() -> Value {
    serde_json::from_str(VECTORS_JSON).expect("golden vectors parse")
}

fn s<'a>(value: &'a Value, key: &str) -> &'a str {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing string field '{key}'"))
}

fn u64v(value: &Value, key: &str) -> u64 {
    value
        .get(key)
        .and_then(Value::as_u64)
        .unwrap_or_else(|| panic!("missing u64 field '{key}'"))
}

fn hex32(hex_str: &str) -> [u8; 32] {
    hex::decode(hex_str)
        .expect("valid hex")
        .try_into()
        .expect("32 bytes")
}

#[test]
fn canonical_vectors_match_exactly() {
    let v = vectors();
    let canonical = &v["canonical"];

    let listing_body = &canonical["listingBody"];
    assert_eq!(
        canonical_json(listing_body),
        s(canonical, "listingCanonicalJson")
    );
    assert_eq!(
        hex::encode(canonical_listing_bytes(listing_body)),
        s(canonical, "listingSigningMessageHex")
    );

    let profile_body = &canonical["creatorProfileBody"];
    assert_eq!(
        canonical_json(profile_body),
        s(canonical, "creatorProfileCanonicalJson")
    );
    assert_eq!(
        hex::encode(canonical_creator_profile_bytes(profile_body)),
        s(canonical, "creatorProfileSigningMessageHex")
    );

    let offer_body = &canonical["wrappedOfferBody"];
    assert_eq!(
        canonical_json(offer_body),
        s(canonical, "wrappedOfferCanonicalJson")
    );
    assert_eq!(
        hex::encode(canonical_offer_bytes(offer_body)),
        s(canonical, "wrappedOfferSigningMessageHex")
    );

    let nested = &canonical["nestedSample"];
    assert_eq!(
        canonical_json(nested),
        s(canonical, "nestedSampleCanonicalJson")
    );
    assert_eq!(
        hex::encode(s(nested, "unicode").as_bytes()),
        s(canonical, "nestedSampleUtf8Hex")
    );
}

#[test]
fn bch_keys_and_addresses_match_exactly() {
    let v = vectors();
    let bch = &v["bch"];

    let buyer_priv = hex32(s(bch, "buyerPrivateKeyHex"));
    let seller_priv = hex32(s(bch, "sellerPrivateKeyHex"));
    let buyer_pub = derive_compressed_pubkey(&buyer_priv).expect("buyer pubkey");
    let seller_pub = derive_compressed_pubkey(&seller_priv).expect("seller pubkey");
    assert_eq!(hex::encode(buyer_pub), s(bch, "buyerPubkeyHex"));
    assert_eq!(hex::encode(seller_pub), s(bch, "sellerPubkeyHex"));

    assert_eq!(
        pubkey_to_cashaddr(&buyer_pub, BchNetwork::Chipnet).expect("chipnet addr"),
        s(bch, "refundAddressChipnet")
    );
    assert_eq!(
        pubkey_to_cashaddr(&buyer_pub, BchNetwork::Mainnet).expect("mainnet addr"),
        s(bch, "refundAddressMainnet")
    );
    assert_eq!(
        address_to_pkh_hex(s(bch, "refundAddressChipnet")).as_deref(),
        Some(s(bch, "buyerChangePkhHex"))
    );
    assert_eq!(
        pkh_to_cashaddr(s(bch, "buyerChangePkhHex"), BchNetwork::Chipnet).expect("pkh addr"),
        s(bch, "refundAddressChipnet")
    );
}

fn check_bch_escrow(v: &Value, key: &str, expected_network: BchNetwork) {
    let escrow = &v["bch"][key];
    let params: BchEscrowParams =
        serde_json::from_value(escrow["params"].clone()).expect("escrow params");
    assert_eq!(params.network, expected_network);

    let derived = derive_hash_lock_escrow_address(&params).expect("escrow address");
    assert_eq!(
        hex::encode(&derived.redeem_script),
        s(escrow, "redeemScriptHex")
    );
    assert_eq!(
        hex::encode(&derived.locking_bytecode),
        s(escrow, "lockingBytecodeHex")
    );
    assert_eq!(derived.escrow_address, s(escrow, "escrowAddress"));
}

#[test]
fn bch_escrow_vectors_match_exactly() {
    let v = vectors();
    check_bch_escrow(&v, "escrowV2Chipnet", BchNetwork::Chipnet);
    check_bch_escrow(&v, "escrowV2Mainnet", BchNetwork::Mainnet);
    check_bch_escrow(&v, "escrowLegacy4ArgChipnet", BchNetwork::Chipnet);
}

#[test]
fn bch_refund_tx_matches_exactly() {
    let v = vectors();
    let escrow_params: BchEscrowParams =
        serde_json::from_value(v["bch"]["escrowV2Chipnet"]["params"].clone()).expect("params");
    let refund = &v["bch"]["refundTxChipnet"];
    let utxo: BchUtxo = serde_json::from_value(refund["utxo"].clone()).expect("utxo");

    let params = BchRefundParams {
        escrow_params,
        utxos: vec![utxo],
        buyer_private_key_hex: s(&v["bch"], "buyerPrivateKeyHex").to_string(),
        refund_address: s(refund, "refundAddress").to_string(),
        fee_sats: Some(u64v(refund, "feeSats")),
    };
    let built = build_signed_refund_tx(&params).expect("refund tx");

    assert_eq!(built.raw_tx_hex, s(refund, "rawTxHex"));
    assert_eq!(built.txid, s(refund, "txid"));
    assert_eq!(built.refund_sats, u64v(refund, "outputSats"));
}

#[test]
fn bch_claim_preimage_is_extracted() {
    let v = vectors();
    let claim = &v["bch"]["claimPreimage"];
    let preimage = extract_preimage_from_claim_tx(
        s(claim, "claimTxHex"),
        s(claim, "hashLockHex"),
    )
    .expect("parse claim tx")
    .expect("matching preimage");
    assert_eq!(hex::encode(preimage), s(claim, "expectedPreimageHex"));
}

#[test]
fn kaspa_keys_and_addresses_match_exactly() {
    let v = vectors();
    let kaspa = &v["kaspa"];

    let buyer_priv = hex32(s(kaspa, "buyerPrivateKeyHex"));
    let seller_priv = hex32(s(kaspa, "sellerPrivateKeyHex"));
    let buyer_xonly = kaspa_private_key_to_xonly_pubkey(&buyer_priv).expect("buyer xonly");
    let seller_xonly = kaspa_private_key_to_xonly_pubkey(&seller_priv).expect("seller xonly");
    assert_eq!(hex::encode(buyer_xonly), s(kaspa, "buyerXOnlyPubkeyHex"));
    assert_eq!(hex::encode(seller_xonly), s(kaspa, "sellerXOnlyPubkeyHex"));

    let testnet_addr =
        encode_kaspa_address(KaspaNetwork::Testnet10, KaspaAddressVersion::PubKey, &buyer_xonly)
            .expect("testnet address");
    let mainnet_addr =
        encode_kaspa_address(KaspaNetwork::Mainnet, KaspaAddressVersion::PubKey, &buyer_xonly)
            .expect("mainnet address");
    assert_eq!(testnet_addr, s(kaspa, "refundAddressTestnet"));
    assert_eq!(mainnet_addr, s(kaspa, "refundAddressMainnet"));

    let script =
        kaspa_address_to_script_public_key(&testnet_addr).expect("script public key");
    assert_eq!(script.script_hex, format!("20{}{}", hex::encode(buyer_xonly), "ac"));
}

fn check_kaspa_escrow(v: &Value, key: &str, network: KaspaNetwork) {
    let kaspa = &v["kaspa"];
    let escrow = &kaspa[key];
    let params = KaspaEscrowParams {
        buyer_pubkey_hex: s(kaspa, "buyerXOnlyPubkeyHex").to_string(),
        seller_pubkey_hex: s(kaspa, "sellerXOnlyPubkeyHex").to_string(),
        hash_lock_hex: s(kaspa, "hashLockHex").to_string(),
        refund_timeout_daa_scores: u64v(kaspa, "refundTimeoutDaaScores"),
        network,
    };
    let derived = derive_kaspa_escrow_address(&params).expect("kaspa escrow");
    assert_eq!(derived.redeem_script_hex, s(escrow, "redeemScriptHex"));
    assert_eq!(derived.script_public_key_hex, s(escrow, "scriptPublicKeyHex"));
    assert_eq!(derived.escrow_address, s(escrow, "escrowAddress"));

    let redeem = hex::decode(s(escrow, "redeemScriptHex")).expect("hex");
    let parsed = parse_kaspa_hash_lock_redeem_script(&redeem).expect("canonical script");
    assert_eq!(parsed.buyer_pubkey_hex, s(kaspa, "buyerXOnlyPubkeyHex"));
    assert_eq!(parsed.seller_pubkey_hex, s(kaspa, "sellerXOnlyPubkeyHex"));
    assert_eq!(parsed.hash_lock_hex, s(kaspa, "hashLockHex"));
    assert_eq!(
        parsed.refund_timeout_daa_scores,
        u64v(kaspa, "refundTimeoutDaaScores")
    );
}

#[test]
fn kaspa_escrow_vectors_match_exactly() {
    let v = vectors();
    check_kaspa_escrow(&v, "escrowTestnet", KaspaNetwork::Testnet10);
    check_kaspa_escrow(&v, "escrowMainnet", KaspaNetwork::Mainnet);
}

#[test]
fn kaspa_refund_tx_matches_exactly() {
    let v = vectors();
    let kaspa = &v["kaspa"];
    let refund = &kaspa["refundTxTestnet"];
    let utxo: KaspaUtxo = serde_json::from_value(refund["utxo"].clone()).expect("utxo");

    let params = BuildKaspaRefundParams {
        utxos: vec![utxo.clone()],
        buyer_private_key_hex: s(kaspa, "buyerPrivateKeyHex").to_string(),
        redeem_script_hex: s(&kaspa["escrowTestnet"], "redeemScriptHex").to_string(),
        refund_address: s(refund, "refundAddress").to_string(),
        refund_timeout_daa_scores: u64v(kaspa, "refundTimeoutDaaScores"),
        fee_sompi: Some(u64v(refund, "feeSompi")),
        dust_threshold_sompi: None,
        sig_op_count: None,
    };
    let built = build_kaspa_refund_tx(&params).expect("kaspa refund");

    let sighash =
        calc_kaspa_schnorr_sighash(&built.transaction, &[utxo], 0, SIG_HASH_ALL)
            .expect("sighash");
    assert_eq!(hex::encode(sighash), s(refund, "expectedSighashHex"));
    assert_eq!(built.txid, s(refund, "expectedTxId"));
    assert_eq!(built.output_sompi, u64v(refund, "expectedOutputSompi"));
    assert_eq!(
        built.transaction.inputs[0].sequence,
        u64v(refund, "expectedSequence")
    );
    assert_eq!(
        built.transaction.inputs[0].signature_script,
        s(refund, "expectedSignatureScriptHex")
    );
}

#[test]
fn kaspa_claim_preimage_is_extracted() {
    let v = vectors();
    let claim = &v["kaspa"]["claimPreimage"];
    let preimage = extract_preimage_from_kaspa_signature_script(
        s(claim, "signatureScriptHex"),
        s(claim, "hashLockHex"),
    )
    .expect("parse signature script")
    .expect("matching preimage");
    assert_eq!(hex::encode(preimage), s(claim, "expectedPreimageHex"));
}

#[test]
fn end_to_end_signed_listing_offer_zk_and_archive() {
    let v = vectors();
    let creator = CreatorKeypair::from_seed([7u8; 32]);
    let creator_id = creator.creator_id().expect("creator id");
    let public_key_hex = hex::encode(creator.public_key_bytes());

    // --- Signed listing: sign the raw JSON body, including an unknown future field. ---
    let mut listing_body = v["canonical"]["listingBody"].clone();
    listing_body["creatorId"] = Value::String(creator_id.clone());
    listing_body["futureStorefrontField"] =
        json!({"addedBy": "newer-storefront", "values": [1, 2, 3]});

    let listing_signature = creator
        .sign(&canonical_listing_bytes(&listing_body))
        .expect("sign listing");
    let signed_listing_value = json!({
        "body": listing_body,
        "creatorPublicKeyHex": public_key_hex,
        "signatureHex": hex::encode(listing_signature),
    });

    let listing = verify_signed_listing_value(&signed_listing_value).expect("verify listing");
    assert_eq!(listing.body.creator_id, creator_id);
    assert_eq!(
        listing.body.listing_id,
        s(&v["canonical"]["listingBody"], "listingId")
    );

    // Unknown future fields must not break signature verification.
    let mut tampered_listing = signed_listing_value.clone();
    tampered_listing["body"]["title"] = json!("Tampered title");
    assert!(matches!(
        verify_signed_listing_value(&tampered_listing),
        Err(ProtocolError::SignatureVerificationFailed)
    ));

    // --- Signed creator profile over the same creator identity ---
    let mut profile_body = v["canonical"]["creatorProfileBody"].clone();
    profile_body["creatorId"] = Value::String(creator_id.clone());
    profile_body["futureProfileField"] = json!(true);
    let profile_signature = creator
        .sign(&canonical_creator_profile_bytes(&profile_body))
        .expect("sign profile");
    let signed_profile_value = json!({
        "body": profile_body,
        "creatorPublicKeyHex": public_key_hex,
        "signatureHex": hex::encode(profile_signature),
    });
    let profile =
        verify_signed_creator_profile_value(&signed_profile_value).expect("verify profile");
    assert_eq!(profile.body.creator_id, creator_id);

    let mut tampered_profile = signed_profile_value.clone();
    tampered_profile["body"]["revision"] = json!(999);
    assert!(matches!(
        verify_signed_creator_profile_value(&tampered_profile),
        Err(ProtocolError::SignatureVerificationFailed)
    ));

    // --- Real pi_wrap offer ---
    let k_master = random_32();
    let preimage_t = random_32();
    let h_master = master_key_commitment(&k_master);
    let (h_t, e) = wrap_master_key(&k_master, &preimage_t);
    let statement = WrapStatement { h_t, h_master, e };
    let proof = prove_wrap(&statement, &preimage_t).expect("prove pi_wrap");

    let listing_id = listing.body.listing_id.clone();
    let offer_body = json!({
        "version": 1,
        "offerId": "off_rust_e2e_000000000000000000000001",
        "listingId": listing_id,
        "revision": 1,
        "hashLockHex": hex::encode(h_t),
        "wrappedKeyHex": hex::encode(e),
        "piWrapHex": hex::encode(proof.to_bytes()),
        "sellerBchPubkeyHex": s(&v["bch"], "sellerPubkeyHex"),
        "payoutAddress": s(&v["bch"], "refundAddressChipnet"),
        "priceSats": 25000,
        "purchaseMode": "manual",
        "refundTimeoutBlocks": 144,
        "expiresAt": "2026-01-03T03:04:05.000Z",
    });
    let offer_signature = creator
        .sign(&canonical_offer_bytes(&offer_body))
        .expect("sign offer");
    let signed_offer_value = json!({
        "body": offer_body,
        "creatorPublicKeyHex": public_key_hex,
        "signatureHex": hex::encode(offer_signature),
    });
    let h_master_hex = hex::encode(h_master);

    let offer = verify_signed_offer_value(
        &signed_offer_value,
        &creator_id,
        &listing.body.listing_id,
        &h_master_hex,
    )
    .expect("verify offer with ML-DSA + pi_wrap");
    assert_eq!(offer.body.listing_id, listing.body.listing_id);
    assert_eq!(offer.body.hash_lock_hex, hex::encode(h_t));

    // Signature tampering is rejected.
    let mut tampered_offer = signed_offer_value.clone();
    tampered_offer["body"]["priceSats"] = json!(1);
    assert!(matches!(
        verify_signed_offer_value(
            &tampered_offer,
            &creator_id,
            &listing.body.listing_id,
            &h_master_hex
        ),
        Err(ProtocolError::SignatureVerificationFailed)
    ));

    // Wrong listing id is rejected.
    assert!(matches!(
        verify_signed_offer_value(
            &signed_offer_value,
            &creator_id,
            "lst_wrong",
            &h_master_hex
        ),
        Err(ProtocolError::ListingIdMismatch { .. })
    ));

    // A different h_master makes the ZK proof fail.
    assert!(matches!(
        verify_signed_offer_value(
            &signed_offer_value,
            &creator_id,
            &listing.body.listing_id,
            &hex::encode([0u8; 32])
        ),
        Err(ProtocolError::ZkProof(_))
    ));

    // --- Unwrap K_master and decrypt the AES-256-GCM archive ---
    let recovered = unwrap_master_key(&e, &preimage_t, &h_master).expect("unwrap K_master");
    assert_eq!(recovered, k_master);

    let plaintext = b"hashwick end-to-end archive payload".repeat(64);
    let ciphertext = encrypt_archive(&plaintext, &recovered, 1024).expect("encrypt archive");
    let decrypted = decrypt_archive(&ciphertext, &recovered).expect("decrypt archive");
    assert_eq!(decrypted, plaintext);
}
