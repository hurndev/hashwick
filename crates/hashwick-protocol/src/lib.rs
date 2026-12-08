//! Pure-Rust Hashwick protocol crate: canonical signing payloads, ML-DSA-65 verified
//! storefront types, BCH HashLockEscrow helpers, and Kaspa HTLC helpers.
//!
//! No networking or filesystem I/O. Suitable for `wasm32` targets.

pub mod bch;
pub mod canonical;
pub mod error;
pub mod kaspa;
pub mod sampling;
pub mod types;

mod util;

pub use bch::{
    address_to_locking_bytecode, address_to_pkh_hex, build_hash_lock_escrow_redeem_script,
    build_signed_refund_tx, derive_compressed_pubkey, derive_hash_lock_escrow_address,
    encode_data_push, encode_script_int_push, extract_preimage_from_claim_tx,
    generate_bch_keypair, hash256, locking_bytecode_to_cashaddr, pkh_to_cashaddr,
    pubkey_to_cashaddr, pubkey_to_pkh, sha256, sign_bch_schnorr,
    sign_bch_schnorr_with_type, BchEscrowParams, BchKeypair,
    BchNetwork, BchRefundParams, BchUtxo, BuiltBchTx, DerivedBchEscrow, MAX_ESCROW_CLAIM_INPUTS,
};
pub use canonical::{
    canonical_creator_profile_bytes, canonical_direct_invoice_bytes, canonical_json,
    canonical_listing_bytes, canonical_offer_bytes, canonical_random_samples_bytes,
    CREATOR_PROFILE_SIGNING_DOMAIN, DIRECT_INVOICE_SIGNING_DOMAIN, LISTING_SIGNING_DOMAIN,
    OFFER_SIGNING_DOMAIN, RANDOM_SAMPLES_SIGNING_DOMAIN,
};
pub use error::ProtocolError;
pub use kaspa::{
    build_kaspa_hash_lock_redeem_script, build_kaspa_refund_tx, calc_kaspa_schnorr_sighash,
    compute_kaspa_txid, decode_kaspa_address, derive_kaspa_escrow_address,
    encode_kaspa_address, encode_kaspa_unsigned_le, extract_preimage_from_kaspa_signature_script,
    extract_preimage_from_kaspa_tx, generate_kaspa_keypair, kaspa_address_to_script_public_key,
    kaspa_blake2b256, kaspa_p2sh_script_public_key, kaspa_private_key_to_xonly_pubkey,
    parse_kaspa_hash_lock_redeem_script, push_script_data, BuildKaspaRefundParams,
    BuiltKaspaTx, DecodedKaspaAddress, DerivedKaspaEscrow, KaspaAddressVersion, KaspaEscrowParams,
    KaspaKeypair, KaspaNetwork, KaspaOutpoint, KaspaScriptPublicKey, KaspaTransaction,
    KaspaTransactionInput, KaspaTransactionOutput, KaspaTxScriptPublicKey, KaspaUtxo,
    KaspaUtxoEntry, ParsedKaspaHashLock, KASPA_DEFAULT_FEE_SOMPI, KASPA_DUST_THRESHOLD_SOMPI,
    SIG_HASH_ALL, SIG_HASH_ANYONECANPAY, SIG_HASH_NONE, SIG_HASH_SINGLE,
    SUBNETWORK_ID_NATIVE_HEX,
};
pub use sampling::*;
pub use types::*;
