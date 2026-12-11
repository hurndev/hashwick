//! Portable `.hashwick-receipt` files: the canonical buyer-side recovery format shared by
//! the desktop/CLI and web clients.
//!
//! A receipt wraps a human-readable purchase summary around the full recovery payload — the
//! canonical `hashwick.swap.v1` swap backup. Older web exports instead embed a legacy
//! `StoredBuyerSwap`-shaped record, which is mapped onto the swap backup on import.
//! Passphrase encryption uses PBKDF2-SHA256 (250k iterations) + AES-256-GCM, byte-compatible
//! with the web client's `hashwick.receipt.encrypted.v1`.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use serde_json::Value;

use hashwick_crypto::random_32;
use hashwick_protocol::{
    EncryptedReceipt, HashwickSwapBackup, PortableReceipt, SignedWrappedOffer,
    ENCRYPTED_RECEIPT_SCHEMA, RECEIPT_PBKDF2_ITERATIONS, RECEIPT_SCHEMA, SWAP_BACKUP_SCHEMA,
};

use crate::error::ClientError;

/// Wrap a swap backup in the portable receipt envelope with its human-readable summary.
pub fn receipt_from_swap(swap: &HashwickSwapBackup) -> PortableReceipt {
    let quantity = swap
        .signed_offer
        .as_ref()
        .and_then(|offer| offer.body.quantity)
        .unwrap_or(1)
        .max(1);
    let amount_sats = swap
        .amount_sats
        .or_else(|| swap.signed_offer.as_ref().map(|offer| offer.body.price_sats))
        .unwrap_or(0);
    PortableReceipt {
        schema: RECEIPT_SCHEMA.to_string(),
        settlement: "escrow".to_string(),
        listing_id: swap.listing_id.clone(),
        listing_title: swap.listing_title.clone(),
        creator_id: swap.creator_id.clone(),
        creator_name: None,
        quantity,
        unit_price_sats: amount_sats / u64::from(quantity),
        amount_sats,
        txid: swap
            .escrow_tx_id
            .clone()
            .or_else(|| swap.claim_tx_id.clone())
            .unwrap_or_default(),
        vout: swap.escrow_vout.unwrap_or(0),
        chain: Some(swap.chain),
        network: Some(swap.network),
        storefront_url: Some(swap.storefront_url.clone()),
        k_master_hex: swap.k_master_hex.clone(),
        h_master_hex: swap.master_key_commitment.clone(),
        mirrors: Vec::new(),
        signed_offer: swap.signed_offer.clone(),
        signed_invoice: None,
        swap_v1: Some(swap.clone()),
        swap: None,
        created_at: swap.created_at.clone(),
    }
}

/// Extract the swap backup from a receipt, preferring the canonical `swapV1` payload and
/// falling back to the legacy web `swap` record.
pub fn swap_from_receipt(receipt: &PortableReceipt) -> Result<HashwickSwapBackup, ClientError> {
    if receipt.settlement == "direct" {
        return Err(ClientError::InvalidInput(
            "this is a direct extra-copy receipt; those purchases are web-only and cannot be \
             restored in the desktop client"
                .to_string(),
        ));
    }
    if let Some(swap) = receipt.swap_v1.as_ref() {
        return Ok(swap.clone());
    }
    if let Some(legacy) = receipt.swap.as_ref() {
        return map_legacy_web_swap(receipt, legacy);
    }
    Err(ClientError::InvalidInput(
        "receipt carries no swap payload; re-export it from the client that created it"
            .to_string(),
    ))
}

/// Reject receipts minted for a different chain/network than the caller's.
/// Single-chain clients (e.g. the web storefronts, whose vaults are
/// chain-scoped) should import via [`swap_from_receipt_for_chain`]; the
/// multi-chain desktop/CLI vaults keep using [`swap_from_receipt`] directly,
/// since their swaps carry their own chain context. Receipts predating
/// chain context (no header fields and no `swapV1` payload) carry nothing
/// to check against and pass.
pub fn validate_receipt_chain(
    receipt: &PortableReceipt,
    expected_chain: hashwick_protocol::HashwickChain,
    expected_network: hashwick_protocol::HashwickNetwork,
) -> Result<(), ClientError> {
    use hashwick_protocol::{HashwickChain, HashwickNetwork};

    let header = receipt.chain.map(|chain| (chain, receipt.network));
    let embedded = receipt
        .swap_v1
        .as_ref()
        .map(|swap| (swap.chain, Some(swap.network)));
    if let (Some((header_chain, header_network)), Some((embedded_chain, embedded_network))) =
        (header, embedded)
    {
        if header_chain != embedded_chain || header_network != embedded_network {
            return Err(ClientError::InvalidInput(
                "receipt header and embedded swap disagree on chain/network".to_string(),
            ));
        }
    }
    let mismatch = |chain: HashwickChain, network: Option<HashwickNetwork>| {
        chain != expected_chain
            || network.map_or(false, |network| network != expected_network)
    };
    let describe = |chain: HashwickChain, network: Option<HashwickNetwork>| match network {
        Some(network) => format!("{chain:?}/{network:?}"),
        None => format!("{chain:?}"),
    };
    for (chain, network) in [embedded, header].into_iter().flatten() {
        if mismatch(chain, network) {
            return Err(ClientError::InvalidInput(format!(
                "receipt is for {} but this client is configured for {expected_chain:?}/{expected_network:?}; import it on the matching chain",
                describe(chain, network)
            )));
        }
    }
    Ok(())
}

/// [`swap_from_receipt`] plus chain/network enforcement for single-chain clients.
pub fn swap_from_receipt_for_chain(
    receipt: &PortableReceipt,
    expected_chain: hashwick_protocol::HashwickChain,
    expected_network: hashwick_protocol::HashwickNetwork,
) -> Result<HashwickSwapBackup, ClientError> {
    validate_receipt_chain(receipt, expected_chain, expected_network)?;
    swap_from_receipt(receipt)
}

/// Map the legacy web `StoredBuyerSwap` record onto the canonical swap backup. Chain,
/// network, and storefront are not part of the legacy record, so they must come from the
/// receipt header.
fn map_legacy_web_swap(
    receipt: &PortableReceipt,
    legacy: &Value,
) -> Result<HashwickSwapBackup, ClientError> {
    let field = |key: &str| {
        legacy
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let optional_field = |key: &str| {
        legacy
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string)
    };
    let missing_header = |what: &str| {
        ClientError::InvalidInput(format!(
            "this receipt predates cross-client support and is missing {what}; re-export it \
             from the web client"
        ))
    };

    let signed_offer = match receipt.signed_offer.as_ref() {
        Some(offer) => Some(offer.clone()),
        None => legacy
            .get("signedOffer")
            .filter(|value| !value.is_null())
            .cloned()
            .map(serde_json::from_value::<SignedWrappedOffer>)
            .transpose()
            .map_err(|error| {
                ClientError::InvalidInput(format!("receipt signedOffer is invalid: {error}"))
            })?,
    };

    Ok(HashwickSwapBackup {
        schema: SWAP_BACKUP_SCHEMA.to_string(),
        storefront_url: receipt
            .storefront_url
            .clone()
            .ok_or_else(|| missing_header("storefrontUrl"))?,
        chain: receipt.chain.ok_or_else(|| missing_header("chain"))?,
        network: receipt
            .network
            .ok_or_else(|| missing_header("network"))?,
        request_id: field("requestId"),
        listing_id: receipt.listing_id.clone(),
        creator_id: receipt.creator_id.clone(),
        listing_title: receipt.listing_title.clone(),
        master_key_commitment: receipt.h_master_hex.clone(),
        buyer_kem_pubkey_hex: field("buyerKemEncapsKeyHex"),
        buyer_kem_secret_key_hex: field("buyerKemDecapsKeyHex"),
        buyer_escrow_private_key_hex: field("buyerPrivKeyHex"),
        buyer_escrow_pubkey_hex: field("buyerPubKeyHex"),
        cancel_token_hex: optional_field("cancelTokenHex"),
        signed_offer,
        escrow_address: optional_field("escrowAddress"),
        escrow_tx_id: optional_field("fundTxId"),
        escrow_vout: legacy
            .get("fundVout")
            .and_then(Value::as_u64)
            .and_then(|vout| u32::try_from(vout).ok()),
        amount_sats: legacy
            .get("priceSats")
            .and_then(Value::as_u64)
            .or(Some(receipt.amount_sats)),
        refund_timeout_blocks: legacy
            .get("refundTimeoutBlocks")
            .and_then(Value::as_u64),
        buyer_change_pkh_hex: optional_field("buyerChangePkhHex"),
        claim_tx_id: optional_field("claimTxId"),
        preimage_t_hex: optional_field("preimageTHex"),
        k_master_hex: receipt
            .k_master_hex
            .clone()
            .or_else(|| optional_field("kMasterHex")),
        created_at: receipt.created_at.clone(),
        updated_at: {
            let updated = field("updatedAt");
            if updated.is_empty() {
                receipt.created_at.clone()
            } else {
                updated
            }
        },
    })
}

/// Serialize a receipt as a passphrase-encrypted `hashwick.receipt.encrypted.v1` document,
/// byte-compatible with the web client (PBKDF2-SHA256 250k + AES-256-GCM).
pub fn encrypt_receipt_json(plain: &str, passphrase: &str) -> Result<String, ClientError> {
    let salt = random_32();
    let iv = random_32();
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(
        passphrase.as_bytes(),
        &salt[..16],
        RECEIPT_PBKDF2_ITERATIONS,
        &mut key,
    );
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|_| ClientError::InvalidInput("failed to derive the receipt key".to_string()))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&iv[..12]), plain.as_bytes())
        .map_err(|_| ClientError::InvalidInput("failed to encrypt the receipt".to_string()))?;
    let envelope = EncryptedReceipt {
        schema: ENCRYPTED_RECEIPT_SCHEMA.to_string(),
        kdf: "PBKDF2-SHA256".to_string(),
        iterations: RECEIPT_PBKDF2_ITERATIONS,
        salt_hex: hex::encode(&salt[..16]),
        iv_hex: hex::encode(&iv[..12]),
        ciphertext_hex: hex::encode(ciphertext),
    };
    let json = serde_json::to_string_pretty(&envelope)?;
    Ok(json)
}

/// Parse a plain or passphrase-encrypted receipt document. Encrypted receipts without a
/// passphrase fail with [`ClientError::PassphraseRequired`].
pub fn parse_receipt(raw: &str, passphrase: Option<&str>) -> Result<PortableReceipt, ClientError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|error| ClientError::InvalidInput(format!("receipt is not valid JSON: {error}")))?;
    let schema = value.get("schema").and_then(Value::as_str).unwrap_or("");
    if schema == ENCRYPTED_RECEIPT_SCHEMA {
        let envelope: EncryptedReceipt = serde_json::from_value(value)
            .map_err(|error| ClientError::InvalidInput(format!("encrypted receipt is malformed: {error}")))?;
        let passphrase = passphrase
            .map(str::trim)
            .filter(|passphrase| !passphrase.is_empty())
            .ok_or(ClientError::PassphraseRequired)?;
        let salt = hex::decode(&envelope.salt_hex)
            .map_err(|_| ClientError::InvalidInput("encrypted receipt salt is invalid".to_string()))?;
        let iv = hex::decode(&envelope.iv_hex)
            .map_err(|_| ClientError::InvalidInput("encrypted receipt IV is invalid".to_string()))?;
        let ciphertext = hex::decode(&envelope.ciphertext_hex)
            .map_err(|_| ClientError::InvalidInput("encrypted receipt data is invalid".to_string()))?;
        let mut key = [0u8; 32];
        pbkdf2::pbkdf2_hmac::<sha2::Sha256>(
            passphrase.as_bytes(),
            &salt,
            envelope.iterations,
            &mut key,
        );
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| ClientError::InvalidInput("failed to derive the receipt key".to_string()))?;
        let plain = cipher
            .decrypt(Nonce::from_slice(&iv), ciphertext.as_slice())
            .map_err(|_| {
                ClientError::InvalidInput(
                    "incorrect passphrase or corrupted receipt".to_string(),
                )
            })?;
        return serde_json::from_slice(&plain).map_err(|error| {
            ClientError::InvalidInput(format!("receipt is not valid JSON: {error}"))
        });
    }
    serde_json::from_value(value)
        .map_err(|error| ClientError::InvalidInput(format!("not a valid receipt: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hashwick_protocol::{HashwickChain, HashwickNetwork};

    fn sample_swap() -> HashwickSwapBackup {
        HashwickSwapBackup {
            schema: SWAP_BACKUP_SCHEMA.to_string(),
            storefront_url: "http://127.0.0.1:4787".to_string(),
            chain: HashwickChain::Bch,
            network: HashwickNetwork::Chipnet,
            request_id: "req-1".to_string(),
            listing_id: "listing-1".to_string(),
            creator_id: "hwk1creator".to_string(),
            listing_title: "Test Album".to_string(),
            master_key_commitment: "aa".repeat(32),
            buyer_kem_pubkey_hex: "01".repeat(32),
            buyer_kem_secret_key_hex: "02".repeat(32),
            buyer_escrow_private_key_hex: "03".repeat(32),
            buyer_escrow_pubkey_hex: "04".repeat(32),
            cancel_token_hex: Some("05".repeat(32)),
            signed_offer: None,
            escrow_address: Some("bchtest:qaddress".to_string()),
            escrow_tx_id: Some("f".repeat(64)),
            escrow_vout: Some(1),
            amount_sats: Some(25_000),
            refund_timeout_blocks: Some(48),
            buyer_change_pkh_hex: None,
            claim_tx_id: None,
            preimage_t_hex: None,
            k_master_hex: Some("06".repeat(32)),
            created_at: "2026-12-09T00:00:00Z".to_string(),
            updated_at: "2026-12-09T00:01:00Z".to_string(),
        }
    }

    #[test]
    fn receipts_round_trip_through_swap_v1() {
        let swap = sample_swap();
        let receipt = receipt_from_swap(&swap);
        assert_eq!(receipt.schema, RECEIPT_SCHEMA);
        assert_eq!(receipt.settlement, "escrow");
        assert_eq!(receipt.quantity, 1);
        assert_eq!(receipt.unit_price_sats, 25_000);
        assert_eq!(receipt.txid, "f".repeat(64));
        let json = serde_json::to_string(&receipt).unwrap();
        let parsed: PortableReceipt = serde_json::from_str(&json).unwrap();
        assert_eq!(swap_from_receipt(&parsed).unwrap(), swap);
    }

    #[test]
    fn receipt_chain_validation_rejects_other_chains_and_networks() {
        let swap = sample_swap();
        let receipt = receipt_from_swap(&swap);

        // Matching chain+network passes and yields the swap.
        assert!(validate_receipt_chain(
            &receipt,
            HashwickChain::Bch,
            HashwickNetwork::Chipnet
        )
        .is_ok());
        assert_eq!(
            swap_from_receipt_for_chain(&receipt, HashwickChain::Bch, HashwickNetwork::Chipnet)
                .unwrap(),
            swap
        );

        // Different chain is rejected.
        assert!(validate_receipt_chain(
            &receipt,
            HashwickChain::Kaspa,
            HashwickNetwork::Testnet10
        )
        .is_err());
        // Same chain, different network is rejected.
        assert!(validate_receipt_chain(
            &receipt,
            HashwickChain::Bch,
            HashwickNetwork::Mainnet
        )
        .is_err());

        // Header disagreeing with the embedded swap is invalid outright.
        let mut tampered = receipt.clone();
        tampered.chain = Some(HashwickChain::Kaspa);
        tampered.network = Some(HashwickNetwork::Testnet10);
        assert!(validate_receipt_chain(&receipt, HashwickChain::Bch, HashwickNetwork::Chipnet)
            .is_ok());
        assert!(validate_receipt_chain(
            &tampered,
            HashwickChain::Kaspa,
            HashwickNetwork::Testnet10
        )
        .is_err());
    }

    #[test]
    fn maps_legacy_web_receipts() {
        // The shape the web exports today: receipt header + a legacy StoredBuyerSwap record.
        let legacy_swap = serde_json::json!({
            "requestId": "req-1",
            "buyerKemEncapsKeyHex": "01".repeat(32),
            "buyerKemDecapsKeyHex": "02".repeat(32),
            "buyerPrivKeyHex": "03".repeat(32),
            "buyerPubKeyHex": "04".repeat(32),
            "cancelTokenHex": "05".repeat(32),
            "escrowAddress": "bchtest:qaddress",
            "fundTxId": "f".repeat(64),
            "fundVout": 1,
            "priceSats": 25_000,
            "refundTimeoutBlocks": 48,
            "claimTxId": null,
            "preimageTHex": null,
            "kMasterHex": "06".repeat(32),
            "updatedAt": "2026-12-09T00:01:00Z",
        });
        let receipt_json = serde_json::json!({
            "schema": RECEIPT_SCHEMA,
            "settlement": "escrow",
            "listingId": "listing-1",
            "listingTitle": "Test Album",
            "creatorId": "hwk1creator",
            "quantity": 1,
            "unitPriceSats": 25_000,
            "amountSats": 25_000,
            "txid": "f".repeat(64),
            "vout": 1,
            "chain": "bch",
            "network": "chipnet",
            "storefrontUrl": "http://127.0.0.1:4787",
            "kMasterHex": "06".repeat(32),
            "hMasterHex": "aa".repeat(32),
            "mirrors": [],
            "createdAt": "2026-12-09T00:00:00Z",
            "swap": legacy_swap,
        });
        let receipt: PortableReceipt =
            serde_json::from_value(receipt_json).expect("web receipt parses");
        let mapped = swap_from_receipt(&receipt).expect("legacy mapping");
        assert_eq!(mapped, sample_swap());
    }

    #[test]
    fn rejects_direct_and_payload_less_receipts() {
        let mut receipt = receipt_from_swap(&sample_swap());
        receipt.settlement = "direct".to_string();
        assert!(swap_from_receipt(&receipt).is_err());

        let mut receipt = receipt_from_swap(&sample_swap());
        receipt.swap_v1 = None;
        receipt.swap = None;
        assert!(swap_from_receipt(&receipt).is_err());
    }

    #[test]
    fn encrypted_receipts_round_trip_and_require_passphrases() {
        let receipt = receipt_from_swap(&sample_swap());
        let plain = serde_json::to_string(&receipt).unwrap();
        let encrypted = encrypt_receipt_json(&plain, "correct horse").unwrap();

        let parsed = parse_receipt(&encrypted, Some("correct horse")).unwrap();
        assert_eq!(parsed, receipt);
        // Wrong passphrase fails; missing passphrase surfaces the dedicated error.
        assert!(parse_receipt(&encrypted, Some("wrong")).is_err());
        assert!(matches!(
            parse_receipt(&encrypted, None).unwrap_err(),
            ClientError::PassphraseRequired
        ));
        // Plain receipts parse without a passphrase.
        assert_eq!(parse_receipt(&plain, None).unwrap(), receipt);
    }

    /// Golden vector generated by the web client's exact WebCrypto path (PBKDF2-SHA256 250k +
    /// AES-256-GCM), proving web-encrypted receipts decrypt in Rust.
    #[test]
    fn decrypts_web_encrypted_receipts() {
        let envelope = serde_json::json!({
            "schema": ENCRYPTED_RECEIPT_SCHEMA,
            "kdf": "PBKDF2-SHA256",
            "iterations": 250_000,
            "saltHex": "01010101010101010101010101010101",
            "ivHex": "020202020202020202020202",
            "ciphertextHex": "8ffe661cfc2d7cf5db6e290f1d474e756f8a1589b2de304b25dd265fcf484ec597018077422877d757cc4c7781f7a4e54f1fe546daca9465663dbcc8357638de6b15867bf465d68a34feb4f370a72895b1b26900d2578a7cfe8af0278ebea32fdf10cf6bba64257f67a2687a42e1075143ee1761b3c0240d7dcbee95ca065df5692044f5aed1d6718ec5274e71105ff972fd7eec2e0ef72091cdc04863",
        });
        let raw = serde_json::to_string(&envelope).unwrap();
        let parsed = parse_receipt(&raw, Some("correct horse battery"))
            .expect("web-encrypted receipt decrypts");
        assert_eq!(parsed.listing_id, "golden");
        assert_eq!(parsed.listing_title, "Golden Vector");
        assert!(parse_receipt(&raw, Some("wrong")).is_err());
    }
}
