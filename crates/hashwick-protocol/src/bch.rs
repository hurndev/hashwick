//! Buyer-relevant Bitcoin Cash primitives: CashAddr, P2SH32 HashLockEscrow scripts,
//! BIP-143 signing serialization, BCH 2019-05-15 Schnorr signatures, and refund tx building.
//!
//! This is a byte-for-byte port of `packages/contracts/src/browser.ts` where it applies to
//! buyers. It performs no I/O and works on `wasm32`.

use hmac::{Hmac, Mac};
use k256::elliptic_curve::ops::Reduce;
use k256::elliptic_curve::sec1::ToEncodedPoint;
use k256::{FieldBytes, FieldElement, ProjectivePoint, Scalar, SecretKey, U256};
use rand_core::{OsRng, RngCore};
use ripemd::Ripemd160;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::ProtocolError;
use crate::util::{decode_array, decode_hex, encode_hex};

// Compiled body of `HashLockEscrow.cash` (6 args: buyerPk, sellerPk, hashLock, refundTimeout,
// priceSats, buyerChangePkh), enforcing 1..4 UTXO top-ups + trustless buyer surplus refund.
const HASH_LOCK_ESCROW_BODY_HEX: &str = "5679009c63587a82012088a8537a88567a7badc0009c6300c7c37651a27854a19a6900c67852a26351c75379887651c69377687853a26352c75379887652c693776878549c6353c75379887653c6937768765679a26902260252799502fa00937857799476022202537993a063c452a2690376a91459797e0288ac7e51cd788800cc5979a16951cc707c94a26975686d6d75686d6d755167567a519d537ab275557a7cad6d6d5168";

// Legacy 4-arg escrow body without priceSats/buyerChangePkh.
const LEGACY_4ARG_ESCROW_BODY_HEX: &str =
    "5479009c63567a82012088a8537a88547a7bac77777767547a519d537ab275537a7cac777768";

/// Maximum escrow UTXOs combined in one v2 claim.
pub const MAX_ESCROW_CLAIM_INPUTS: usize = 4;

/// BCH network used for CashAddr encoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum BchNetwork {
    #[default]
    Chipnet,
    Mainnet,
}

impl BchNetwork {
    pub fn prefix(self) -> &'static str {
        match self {
            BchNetwork::Chipnet => "bchtest",
            BchNetwork::Mainnet => "bitcoincash",
        }
    }
}

const CASHADDR_CHARSET: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";

const CASHADDR_GENERATORS: [u64; 5] = [
    0x98f2bc8e61,
    0x79b76d99e2,
    0xf33e5fb3c4,
    0xae2eabe2a8,
    0x1e4f43e470,
];

const CASHADDR_SIZE_BITS: [usize; 8] = [160, 192, 224, 256, 320, 384, 448, 512];

fn cashaddr_polymod(values: impl IntoIterator<Item = u8>) -> u64 {
    let mut checksum: u64 = 1;
    for value in values {
        let top = checksum >> 35;
        checksum = ((checksum & 0x0007_ffff_ffff) << 5) ^ u64::from(value);
        for (i, generator) in CASHADDR_GENERATORS.iter().enumerate() {
            if (top >> i) & 1 == 1 {
                checksum ^= generator;
            }
        }
    }
    checksum ^ 1
}

fn prefix_to_five_bit(prefix: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix.len() + 1);
    out.extend(prefix.bytes().map(|b| b & 0x1f));
    out.push(0);
    out
}

fn convert_bits(data: &[u8], from: u32, to: u32, pad: bool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    let max_out = (1u32 << to) - 1;
    for &value in data {
        buffer = (buffer << from) | u32::from(value);
        bits += from;
        while bits >= to {
            bits -= to;
            out.push(((buffer >> bits) & max_out) as u8);
        }
        if bits > 0 {
            buffer &= (1u32 << bits) - 1;
        }
    }
    if pad && bits > 0 {
        out.push(((buffer << (to - bits)) & max_out) as u8);
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CashAddrType {
    P2pkh,
    P2sh,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedCashAddr {
    pub network: BchNetwork,
    pub address_type: CashAddrType,
    pub hash: Vec<u8>,
}

fn decode_cashaddr(address: &str) -> Result<DecodedCashAddr, ProtocolError> {
    let trimmed = address.trim();
    if trimmed.is_empty() {
        return Err(ProtocolError::InvalidAddress("empty address".to_string()));
    }
    let has_lower = trimmed.chars().any(|c| c.is_ascii_lowercase());
    let has_upper = trimmed.chars().any(|c| c.is_ascii_uppercase());
    if has_lower && has_upper {
        return Err(ProtocolError::InvalidAddress(
            "mixed-case CashAddr is not allowed".to_string(),
        ));
    }
    let normalized = trimmed.to_ascii_lowercase();
    let (prefix, body) = normalized.split_once(':').ok_or_else(|| {
        ProtocolError::InvalidAddress("CashAddr is missing its network prefix".to_string())
    })?;
    let network = match prefix {
        "bitcoincash" => BchNetwork::Mainnet,
        "bchtest" => BchNetwork::Chipnet,
        other => {
            return Err(ProtocolError::InvalidAddress(format!(
                "unknown CashAddr prefix '{other}'"
            )))
        }
    };
    if body.len() < 8 {
        return Err(ProtocolError::InvalidAddress(
            "CashAddr payload is too short".to_string(),
        ));
    }
    let mut words = Vec::with_capacity(body.len());
    for ch in body.bytes() {
        let idx = CASHADDR_CHARSET
            .iter()
            .position(|c| *c == ch)
            .ok_or_else(|| {
                ProtocolError::InvalidAddress(format!(
                    "invalid CashAddr character '{}'",
                    char::from(ch)
                ))
            })?;
        words.push(idx as u8);
    }
    let data_len = words.len() - 8;
    let (data_words, checksum_words) = words.split_at(data_len);
    let mut checksum_input = prefix_to_five_bit(prefix);
    checksum_input.extend_from_slice(data_words);
    checksum_input.extend_from_slice(checksum_words);
    if cashaddr_polymod(checksum_input) != 0 {
        return Err(ProtocolError::InvalidAddress(
            "invalid CashAddr checksum".to_string(),
        ));
    }

    let decoded = convert_bits(data_words, 5, 8, false);
    if decoded.is_empty() {
        return Err(ProtocolError::InvalidAddress(
            "CashAddr has no payload".to_string(),
        ));
    }
    let version = decoded[0];
    let address_type = match version >> 3 {
        0 => CashAddrType::P2pkh,
        1 => CashAddrType::P2sh,
        other => {
            return Err(ProtocolError::InvalidAddress(format!(
                "unsupported CashAddr version type {other}"
            )))
        }
    };
    let size_index = usize::from(version & 0x07);
    let expected = CASHADDR_SIZE_BITS[size_index] / 8;
    let hash = &decoded[1..];
    if hash.len() != expected {
        return Err(ProtocolError::InvalidAddress(format!(
            "CashAddr version expects a {expected}-byte hash, got {}",
            hash.len()
        )));
    }
    Ok(DecodedCashAddr {
        network,
        address_type,
        hash: hash.to_vec(),
    })
}

fn encode_cashaddr(
    address_type: CashAddrType,
    hash: &[u8],
    network: BchNetwork,
) -> Result<String, ProtocolError> {
    let size_index = CASHADDR_SIZE_BITS
        .iter()
        .position(|bits| *bits / 8 == hash.len())
        .ok_or_else(|| {
            ProtocolError::InvalidLength {
                field: "cashaddr hash".to_string(),
                expected: 20,
                got: hash.len(),
            }
        })?;
    let type_bits: u8 = match address_type {
        CashAddrType::P2pkh => 0,
        CashAddrType::P2sh => 1,
    };
    let version = (type_bits << 3) | (size_index as u8);
    let mut payload = Vec::with_capacity(1 + hash.len());
    payload.push(version);
    payload.extend_from_slice(hash);
    let data_words = convert_bits(&payload, 8, 5, true);

    let prefix = network.prefix();
    let mut checksum_input = prefix_to_five_bit(prefix);
    checksum_input.extend_from_slice(&data_words);
    checksum_input.extend_from_slice(&[0u8; 8]);
    let checksum = cashaddr_polymod(checksum_input);
    let checksum_words: Vec<u8> = (0..8)
        .map(|i| ((checksum >> (5 * (7 - i))) & 0x1f) as u8)
        .collect();

    let mut encoded = String::with_capacity(prefix.len() + 1 + data_words.len() + 8);
    encoded.push_str(prefix);
    encoded.push(':');
    for word in data_words.iter().chain(checksum_words.iter()) {
        encoded.push(CASHADDR_CHARSET[usize::from(*word)] as char);
    }
    Ok(encoded)
}

/// Decode any BCH CashAddr (chipnet or mainnet) to its locking bytecode.
pub fn address_to_locking_bytecode(addr: &str) -> Result<Vec<u8>, ProtocolError> {
    let decoded = decode_cashaddr(addr)?;
    match (decoded.address_type, decoded.hash.len()) {
        (CashAddrType::P2pkh, 20) => {
            let mut script = Vec::with_capacity(25);
            script.extend_from_slice(&[0x76, 0xa9, 0x14]);
            script.extend_from_slice(&decoded.hash);
            script.extend_from_slice(&[0x88, 0xac]);
            Ok(script)
        }
        (CashAddrType::P2sh, 20) => {
            let mut script = Vec::with_capacity(23);
            script.extend_from_slice(&[0xa9, 0x14]);
            script.extend_from_slice(&decoded.hash);
            script.push(0x87);
            Ok(script)
        }
        (CashAddrType::P2sh, 32) => {
            let mut script = Vec::with_capacity(35);
            script.extend_from_slice(&[0xaa, 0x20]);
            script.extend_from_slice(&decoded.hash);
            script.push(0x87);
            Ok(script)
        }
        (kind, len) => Err(ProtocolError::InvalidAddress(format!(
            "unsupported CashAddr {} hash length {len}",
            match kind {
                CashAddrType::P2pkh => "P2PKH",
                CashAddrType::P2sh => "P2SH",
            }
        ))),
    }
}

/// Extract the 20-byte P2PKH hash160 from a P2PKH CashAddr, or `None` for other scripts.
pub fn address_to_pkh_hex(addr: &str) -> Option<String> {
    let decoded = decode_cashaddr(addr).ok()?;
    if decoded.address_type == CashAddrType::P2pkh && decoded.hash.len() == 20 {
        Some(encode_hex(&decoded.hash))
    } else {
        None
    }
}

/// Encode a 20-byte P2PKH hash160 as a CashAddr.
pub fn pkh_to_cashaddr(pkh_hex: &str, network: BchNetwork) -> Result<String, ProtocolError> {
    let hash = decode_hex("pkh", pkh_hex)?;
    if hash.len() != 20 {
        return Err(ProtocolError::invalid_length("pkh", 20, hash.len()));
    }
    encode_cashaddr(CashAddrType::P2pkh, &hash, network)
}

/// Encode a locking bytecode as a CashAddr.
pub fn locking_bytecode_to_cashaddr(
    script: &[u8],
    network: BchNetwork,
) -> Result<String, ProtocolError> {
    if script.len() == 25
        && script[0] == 0x76
        && script[1] == 0xa9
        && script[2] == 0x14
        && script[23] == 0x88
        && script[24] == 0xac
    {
        return encode_cashaddr(CashAddrType::P2pkh, &script[3..23], network);
    }
    if script.len() == 23 && script[0] == 0xa9 && script[1] == 0x14 && script[22] == 0x87 {
        return encode_cashaddr(CashAddrType::P2sh, &script[2..22], network);
    }
    if script.len() == 35 && script[0] == 0xaa && script[1] == 0x20 && script[34] == 0x87 {
        return encode_cashaddr(CashAddrType::P2sh, &script[2..34], network);
    }
    Err(ProtocolError::InvalidScript(
        "locking bytecode is not P2PKH, P2SH20, or P2SH32".to_string(),
    ))
}

// ---------------------------------------------------------------------------------------------
// Keys & hashes
// ---------------------------------------------------------------------------------------------

/// RIPEMD160(SHA256(pubkey)).
pub fn pubkey_to_pkh(pubkey: &[u8; 33]) -> [u8; 20] {
    let sha = Sha256::digest(pubkey);
    let ripe = Ripemd160::digest(sha);
    let mut out = [0u8; 20];
    out.copy_from_slice(&ripe);
    out
}

/// Derive a compressed 33-byte secp256k1 public key from a 32-byte private key.
pub fn derive_compressed_pubkey(privkey: &[u8; 32]) -> Result<[u8; 33], ProtocolError> {
    let secret = SecretKey::from_slice(privkey)
        .map_err(|e| ProtocolError::Crypto(hashwick_crypto::CryptoError::InvalidKey(e.to_string())))?;
    let encoded = secret.public_key().to_encoded_point(true);
    let bytes = encoded.as_bytes();
    let mut out = [0u8; 33];
    out.copy_from_slice(bytes);
    Ok(out)
}

/// Derive a P2PKH CashAddr from a 33-byte compressed secp256k1 public key.
pub fn pubkey_to_cashaddr(
    pubkey: &[u8; 33],
    network: BchNetwork,
) -> Result<String, ProtocolError> {
    let pkh = pubkey_to_pkh(pubkey);
    encode_cashaddr(CashAddrType::P2pkh, &pkh, network)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BchKeypair {
    pub network: BchNetwork,
    pub private_key_hex: String,
    pub public_key_hex: String,
    pub address: String,
}

/// Generate a fresh random BCH secp256k1 keypair and P2PKH address.
pub fn generate_bch_keypair(network: BchNetwork) -> Result<BchKeypair, ProtocolError> {
    loop {
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        let Ok(public_key) = derive_compressed_pubkey(&bytes) else {
            continue;
        };
        let address = pubkey_to_cashaddr(&public_key, network)?;
        return Ok(BchKeypair {
            network,
            private_key_hex: encode_hex(&bytes),
            public_key_hex: encode_hex(&public_key),
            address,
        });
    }
}

// ---------------------------------------------------------------------------------------------
// HashLockEscrow P2SH32
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BchEscrowParams {
    pub buyer_pubkey_hex: String,
    pub seller_pubkey_hex: String,
    pub hash_lock_hex: String,
    pub refund_timeout_blocks: u32,
    #[serde(default)]
    pub price_sats: Option<u64>,
    #[serde(default)]
    pub buyer_change_pkh_hex: Option<String>,
    #[serde(default)]
    pub network: BchNetwork,
}

impl BchEscrowParams {
    /// Mirrors `isV2EscrowParams`: both an integer positive `priceSats` and a 20-byte hex
    /// `buyerChangePkhHex` are present.
    pub fn is_v2(&self) -> bool {
        match (self.price_sats, self.buyer_change_pkh_hex.as_deref()) {
            (Some(price), Some(pkh)) => {
                price > 0
                    && pkh.len() == 40
                    && pkh.bytes().all(|b| b.is_ascii_hexdigit())
            }
            _ => false,
        }
    }
}

/// Encode a data push with minimal width (direct / PUSHDATA1 / PUSHDATA2).
pub fn encode_data_push(bytes: &[u8]) -> Result<Vec<u8>, ProtocolError> {
    let mut out = Vec::with_capacity(bytes.len() + 3);
    let len = bytes.len();
    if len <= 75 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x4c);
        out.push(len as u8);
    } else if len <= 0xffff {
        out.push(0x4d);
        out.push((len & 0xff) as u8);
        out.push(((len >> 8) & 0xff) as u8);
    } else {
        return Err(ProtocolError::InvalidScript(format!(
            "script push is too large: {len} bytes"
        )));
    }
    out.extend_from_slice(bytes);
    Ok(out)
}

/// Encode a non-negative integer as a minimal-width Bitcoin Script integer push.
pub fn encode_script_int_push(value: u64) -> Vec<u8> {
    if value == 0 {
        return vec![0x00];
    }
    if (1..=16).contains(&value) {
        return vec![0x50 + value as u8];
    }
    let mut bytes = Vec::new();
    let mut remaining = value;
    while remaining > 0 {
        bytes.push((remaining & 0xff) as u8);
        remaining >>= 8;
    }
    if bytes.last().is_some_and(|b| b & 0x80 != 0) {
        bytes.push(0x00);
    }
    let mut out = Vec::with_capacity(bytes.len() + 1);
    out.push(bytes.len() as u8);
    out.extend_from_slice(&bytes);
    out
}

/// Build the exact CashScript `HashLockEscrow` redeem-script bytes.
pub fn build_hash_lock_escrow_redeem_script(
    params: &BchEscrowParams,
) -> Result<Vec<u8>, ProtocolError> {
    let buyer_pk = decode_hex("buyerPubkeyHex", &params.buyer_pubkey_hex)?;
    let seller_pk = decode_hex("sellerPubkeyHex", &params.seller_pubkey_hex)?;
    let hash_lock = decode_hex("hashLockHex", &params.hash_lock_hex)?;
    if buyer_pk.len() != 33 {
        return Err(ProtocolError::invalid_length(
            "buyerPubkeyHex",
            33,
            buyer_pk.len(),
        ));
    }
    if seller_pk.len() != 33 {
        return Err(ProtocolError::invalid_length(
            "sellerPubkeyHex",
            33,
            seller_pk.len(),
        ));
    }
    if hash_lock.len() != 32 {
        return Err(ProtocolError::invalid_length(
            "hashLockHex",
            32,
            hash_lock.len(),
        ));
    }
    if params.refund_timeout_blocks < 1 {
        return Err(ProtocolError::InvalidScript(
            "refundTimeoutBlocks must be a positive integer".to_string(),
        ));
    }

    let body = if params.is_v2() {
        let pkh_hex = params.buyer_change_pkh_hex.as_deref().unwrap_or_default();
        let pkh = decode_hex("buyerChangePkhHex", pkh_hex)?;
        if pkh.len() != 20 {
            return Err(ProtocolError::invalid_length(
                "buyerChangePkhHex",
                20,
                pkh.len(),
            ));
        }
        let price = params.price_sats.unwrap_or(0);
        let mut out = Vec::new();
        out.extend_from_slice(&encode_data_push(&pkh)?);
        out.extend_from_slice(&encode_script_int_push(price));
        out.extend_from_slice(&encode_script_int_push(u64::from(params.refund_timeout_blocks)));
        out.extend_from_slice(&encode_data_push(&hash_lock)?);
        out.extend_from_slice(&encode_data_push(&seller_pk)?);
        out.extend_from_slice(&encode_data_push(&buyer_pk)?);
        out.extend_from_slice(&decode_hex("escrow body", HASH_LOCK_ESCROW_BODY_HEX)?);
        out
    } else {
        let mut out = Vec::new();
        out.extend_from_slice(&encode_script_int_push(u64::from(params.refund_timeout_blocks)));
        out.extend_from_slice(&encode_data_push(&hash_lock)?);
        out.extend_from_slice(&encode_data_push(&seller_pk)?);
        out.extend_from_slice(&encode_data_push(&buyer_pk)?);
        out.extend_from_slice(&decode_hex("escrow body", LEGACY_4ARG_ESCROW_BODY_HEX)?);
        out
    };
    Ok(body)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivedBchEscrow {
    pub escrow_address: String,
    pub locking_bytecode: Vec<u8>,
    pub redeem_script: Vec<u8>,
}

/// Derive the P2SH32 escrow locking bytecode and CashAddr.
pub fn derive_hash_lock_escrow_address(
    params: &BchEscrowParams,
) -> Result<DerivedBchEscrow, ProtocolError> {
    let redeem_script = build_hash_lock_escrow_redeem_script(params)?;
    let script_hash = hash256(&redeem_script);
    let mut locking_bytecode = Vec::with_capacity(35);
    locking_bytecode.extend_from_slice(&[0xaa, 0x20]);
    locking_bytecode.extend_from_slice(&script_hash);
    locking_bytecode.push(0x87);
    let escrow_address = encode_cashaddr(
        CashAddrType::P2sh,
        &script_hash,
        params.network,
    )?;
    Ok(DerivedBchEscrow {
        escrow_address,
        locking_bytecode,
        redeem_script,
    })
}

// ---------------------------------------------------------------------------------------------
// Transactions, BIP-143, and Schnorr
// ---------------------------------------------------------------------------------------------

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn hash256(data: &[u8]) -> [u8; 32] {
    sha256(&sha256(data))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BchUtxo {
    pub txid: String,
    pub vout: u32,
    pub satoshis: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BchRefundParams {
    pub escrow_params: BchEscrowParams,
    #[serde(default)]
    pub utxos: Vec<BchUtxo>,
    pub buyer_private_key_hex: String,
    pub refund_address: String,
    #[serde(default)]
    pub fee_sats: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltBchTx {
    pub raw_tx_hex: String,
    pub txid: String,
    pub refund_sats: u64,
}

#[derive(Debug, Clone)]
struct TxInput {
    txid_le: [u8; 32],
    vout: u32,
    script_sig: Vec<u8>,
    sequence: u32,
}

#[derive(Debug, Clone)]
struct TxOutput {
    value_sats: u64,
    locking_bytecode: Vec<u8>,
}

fn write_varint(out: &mut Vec<u8>, value: u64) {
    if value < 0xfd {
        out.push(value as u8);
    } else if value <= 0xffff {
        out.push(0xfd);
        out.extend_from_slice(&(value as u16).to_le_bytes());
    } else if value <= 0xffff_ffff {
        out.push(0xfe);
        out.extend_from_slice(&(value as u32).to_le_bytes());
    } else {
        out.push(0xff);
        out.extend_from_slice(&value.to_le_bytes());
    }
}

fn serialize_tx(version: u32, locktime: u32, inputs: &[TxInput], outputs: &[TxOutput]) -> Vec<u8> {
    let mut out = Vec::with_capacity(64 + inputs.len() * 160 + outputs.len() * 40);
    out.extend_from_slice(&version.to_le_bytes());
    write_varint(&mut out, inputs.len() as u64);
    for input in inputs {
        out.extend_from_slice(&input.txid_le);
        out.extend_from_slice(&input.vout.to_le_bytes());
        write_varint(&mut out, input.script_sig.len() as u64);
        out.extend_from_slice(&input.script_sig);
        out.extend_from_slice(&input.sequence.to_le_bytes());
    }
    write_varint(&mut out, outputs.len() as u64);
    for output in outputs {
        out.extend_from_slice(&output.value_sats.to_le_bytes());
        write_varint(&mut out, output.locking_bytecode.len() as u64);
        out.extend_from_slice(&output.locking_bytecode);
    }
    out.extend_from_slice(&locktime.to_le_bytes());
    out
}

fn write_var_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    write_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

/// BCH BIP-143 (SIGHASH_ALL | SIGHASH_FORKID, optionally SIGHASH_UTXOS) signing hash for one
/// P2SH input.
fn bip143_sighash(
    inputs: &[TxInput],
    outputs: &[TxOutput],
    source_outputs: &[TxOutput],
    input_index: usize,
    script_code: &[u8],
    amount_sats: u64,
    hash_type: u32,
) -> [u8; 32] {
    let mut prevouts = Vec::with_capacity(inputs.len() * 36);
    let mut sequences = Vec::with_capacity(inputs.len() * 4);
    for input in inputs {
        prevouts.extend_from_slice(&input.txid_le);
        prevouts.extend_from_slice(&input.vout.to_le_bytes());
        sequences.extend_from_slice(&input.sequence.to_le_bytes());
    }
    let hash_prevouts = hash256(&prevouts);

    // BCH 2023 SIGHASH_UTXOS (0x20) commits to every source output.
    let hash_utxos = if hash_type & 0x20 != 0 {
        let mut bytes = Vec::with_capacity(source_outputs.len() * 40);
        for output in source_outputs {
            bytes.extend_from_slice(&output.value_sats.to_le_bytes());
            write_var_bytes(&mut bytes, &output.locking_bytecode);
        }
        Some(hash256(&bytes))
    } else {
        None
    };

    let hash_sequence = hash256(&sequences);

    let mut outputs_bytes = Vec::with_capacity(outputs.len() * 40);
    for output in outputs {
        outputs_bytes.extend_from_slice(&output.value_sats.to_le_bytes());
        write_var_bytes(&mut outputs_bytes, &output.locking_bytecode);
    }
    let hash_outputs = hash256(&outputs_bytes);

    let input = &inputs[input_index];
    let mut preimage = Vec::with_capacity(188 + script_code.len());
    preimage.extend_from_slice(&2u32.to_le_bytes());
    preimage.extend_from_slice(&hash_prevouts);
    if let Some(hash_utxos) = hash_utxos {
        preimage.extend_from_slice(&hash_utxos);
    }
    preimage.extend_from_slice(&hash_sequence);
    preimage.extend_from_slice(&input.txid_le);
    preimage.extend_from_slice(&input.vout.to_le_bytes());
    write_var_bytes(&mut preimage, script_code);
    preimage.extend_from_slice(&amount_sats.to_le_bytes());
    preimage.extend_from_slice(&input.sequence.to_le_bytes());
    preimage.extend_from_slice(&hash_outputs);
    preimage.extend_from_slice(&0u32.to_le_bytes());
    preimage.extend_from_slice(&hash_type.to_le_bytes());
    hash256(&preimage)
}

fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut mac =
        <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    for part in parts {
        mac.update(part);
    }
    mac.finalize().into_bytes().into()
}

/// RFC 6979 deterministic nonce generator seeded with `privkey || sighash || algo16`.
struct Rfc6979 {
    k: [u8; 32],
    v: [u8; 32],
}

impl Rfc6979 {
    fn new(keydata: &[u8]) -> Self {
        let mut k = [0u8; 32];
        let mut v = [0x01u8; 32];
        k = hmac_sha256(&k, &[&v, &[0x00], keydata]);
        v = hmac_sha256(&k, &[&v]);
        k = hmac_sha256(&k, &[&v, &[0x01], keydata]);
        v = hmac_sha256(&k, &[&v]);
        Self { k, v }
    }

    fn generate(&mut self) -> [u8; 32] {
        self.v = hmac_sha256(&self.k, &[&self.v]);
        self.v
    }

    fn retry(&mut self) {
        self.k = hmac_sha256(&self.k, &[&self.v, &[0x00]]);
        self.v = hmac_sha256(&self.k, &[&self.v]);
    }
}

fn scalar_from_be(bytes: &[u8; 32]) -> Scalar {
    let field_bytes = FieldBytes::from(*bytes);
    <Scalar as Reduce<U256>>::reduce_bytes(&field_bytes)
}

/// Sign a 32-byte hash with BCH 2019-05-15 Schnorr and append `SIGHASH_ALL | SIGHASH_FORKID`
/// (`0x41`).
pub fn sign_bch_schnorr(
    private_key: &[u8; 32],
    sighash: &[u8; 32],
) -> Result<[u8; 65], ProtocolError> {
    sign_bch_schnorr_with_type(private_key, sighash, 0x41)
}

/// Sign a 32-byte hash with BCH 2019-05-15 Schnorr and append an explicit sighash type byte.
pub fn sign_bch_schnorr_with_type(
    private_key: &[u8; 32],
    sighash: &[u8; 32],
    hash_type: u8,
) -> Result<[u8; 65], ProtocolError> {
    let secret = SecretKey::from_slice(private_key).map_err(|e| {
        ProtocolError::Crypto(hashwick_crypto::CryptoError::InvalidKey(e.to_string()))
    })?;
    let d: Scalar = *secret.to_nonzero_scalar();
    let public_compressed = secret.public_key().to_encoded_point(true);
    let public_bytes = public_compressed.as_bytes();

    // keydata = key32 || msg32 || "Schnorr+SHA256  " (16 bytes), matching libsecp256k1.
    let mut keydata = Vec::with_capacity(80);
    keydata.extend_from_slice(private_key);
    keydata.extend_from_slice(sighash);
    keydata.extend_from_slice(b"Schnorr+SHA256  ");
    let mut drbg = Rfc6979::new(&keydata);

    let mut attempts = 0;
    let (r_x, k) = loop {
        let candidate = drbg.generate();
        let scalar = scalar_from_be(&candidate);
        if bool::from(scalar.is_zero()) {
            drbg.retry();
            attempts += 1;
            if attempts > 128 {
                return Err(ProtocolError::Crypto(
                    hashwick_crypto::CryptoError::Sign("RFC6979 nonce failure".to_string()),
                ));
            }
            continue;
        }
        let point = ProjectivePoint::GENERATOR * scalar;
        let encoded = point.to_affine().to_encoded_point(false);
        let x = encoded
            .x()
            .ok_or_else(|| ProtocolError::InvalidScript("invalid R point".to_string()))?;
        let y = encoded
            .y()
            .ok_or_else(|| ProtocolError::InvalidScript("invalid R point".to_string()))?;
        let x_arr: [u8; 32] = x
            .as_slice()
            .try_into()
            .map_err(|_| ProtocolError::InvalidScript("invalid R.x length".to_string()))?;
        let y_fe = Option::<FieldElement>::from(FieldElement::from_bytes(y));
        let is_quadratic_residue = y_fe
            .map(|value| bool::from(value.sqrt().is_some()))
            .unwrap_or(false);
        break (x_arr, if is_quadratic_residue { scalar } else { -scalar });
    };

    let mut challenge_input = Vec::with_capacity(32 + 33 + 32);
    challenge_input.extend_from_slice(&r_x);
    challenge_input.extend_from_slice(public_bytes);
    challenge_input.extend_from_slice(sighash);
    let e = scalar_from_be(&sha256(&challenge_input));

    let s = k + e * d;
    let s_bytes = s.to_bytes();

    let mut signature = [0u8; 65];
    signature[..32].copy_from_slice(&r_x);
    signature[32..64].copy_from_slice(&s_bytes);
    signature[64] = hash_type;
    Ok(signature)
}

/// Build a signed `HashLockEscrow.refund(buyerSig)` transaction.
pub fn build_signed_refund_tx(
    params: &BchRefundParams,
) -> Result<BuiltBchTx, ProtocolError> {
    if params.utxos.is_empty() {
        return Err(ProtocolError::InvalidScript(
            "at least one escrow UTXO is required".to_string(),
        ));
    }

    let v2 = params.escrow_params.is_v2();
    let total_in: u64 = params.utxos.iter().map(|u| u.satoshis).sum();
    let fee_sats = params
        .fee_sats
        .unwrap_or_else(|| if v2 { 460 * params.utxos.len() as u64 + 120 } else { 450 * params.utxos.len() as u64 });
    let refund_sats = total_in.checked_sub(fee_sats).ok_or_else(|| {
        ProtocolError::InsufficientFunds(format!(
            "escrow UTXOs ({total_in} sats) cannot cover refund fee ({fee_sats} sats)"
        ))
    })?;
    if refund_sats < 546 {
        return Err(ProtocolError::DustOutput(format!(
            "refund output is {refund_sats} sats, below the 546 sat dust limit"
        )));
    }

    let derived = derive_hash_lock_escrow_address(&params.escrow_params)?;
    let refund_locking = address_to_locking_bytecode(&params.refund_address)?;
    let buyer_private = decode_array::<32>("buyerPrivateKeyHex", &params.buyer_private_key_hex)?;

    let mut inputs = Vec::with_capacity(params.utxos.len());
    for utxo in &params.utxos {
        let mut txid_le = decode_array::<32>("utxo.txid", &utxo.txid)?;
        txid_le.reverse();
        inputs.push(TxInput {
            txid_le,
            vout: utxo.vout,
            script_sig: Vec::new(),
            sequence: params.escrow_params.refund_timeout_blocks,
        });
    }
    let outputs = vec![TxOutput {
        value_sats: refund_sats,
        locking_bytecode: refund_locking,
    }];
    // CashScript signs P2SH contract inputs with SIGHASH_ALL | SIGHASH_FORKID | SIGHASH_UTXOS.
    const HASH_TYPE: u32 = 0x61;
    let source_outputs: Vec<TxOutput> = params
        .utxos
        .iter()
        .map(|utxo| TxOutput {
            value_sats: utxo.satoshis,
            locking_bytecode: derived.locking_bytecode.clone(),
        })
        .collect();

    for index in 0..inputs.len() {
        let sighash = bip143_sighash(
            &inputs,
            &outputs,
            &source_outputs,
            index,
            &derived.redeem_script,
            params.utxos[index].satoshis,
            HASH_TYPE,
        );
        let signature = sign_bch_schnorr_with_type(&buyer_private, &sighash, HASH_TYPE as u8)?;
        let mut script_sig = encode_data_push(&signature)?;
        script_sig.push(0x51); // OP_1 -> refund branch
        script_sig.extend_from_slice(&encode_data_push(&derived.redeem_script)?);
        inputs[index].script_sig = script_sig;
    }

    let raw = serialize_tx(2, 0, &inputs, &outputs);
    let mut txid_bytes = hash256(&raw);
    txid_bytes.reverse();
    Ok(BuiltBchTx {
        raw_tx_hex: encode_hex(&raw),
        txid: encode_hex(&txid_bytes),
        refund_sats,
    })
}

// ---------------------------------------------------------------------------------------------
// Raw tx parsing / preimage extraction
// ---------------------------------------------------------------------------------------------

fn read_varint(bytes: &[u8], pos: &mut usize) -> Result<u64, ProtocolError> {
    let first = *bytes
        .get(*pos)
        .ok_or_else(|| ProtocolError::InvalidScript("truncated transaction".to_string()))?;
    *pos += 1;
    let value = match first {
        0x00..=0xfc => u64::from(first),
        0xfd => {
            let slice = bytes
                .get(*pos..*pos + 2)
                .ok_or_else(|| ProtocolError::InvalidScript("truncated varint".to_string()))?;
            *pos += 2;
            u64::from(u16::from_le_bytes([slice[0], slice[1]]))
        }
        0xfe => {
            let slice = bytes
                .get(*pos..*pos + 4)
                .ok_or_else(|| ProtocolError::InvalidScript("truncated varint".to_string()))?;
            *pos += 4;
            u64::from(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
        }
        0xff => {
            let slice = bytes
                .get(*pos..*pos + 8)
                .ok_or_else(|| ProtocolError::InvalidScript("truncated varint".to_string()))?;
            *pos += 8;
            u64::from_le_bytes(slice.try_into().expect("8-byte slice"))
        }
    };
    Ok(value)
}

fn extract_script_pushes(script: &[u8]) -> Vec<&[u8]> {
    let mut pushes = Vec::new();
    let mut i = 0usize;
    while i < script.len() {
        let op = script[i];
        i += 1;
        if (1..=0x4b).contains(&op) {
            let len = usize::from(op);
            if i + len > script.len() {
                break;
            }
            pushes.push(&script[i..i + len]);
            i += len;
        } else if op == 0x4c {
            let Some(&len) = script.get(i) else { break };
            i += 1;
            let len = usize::from(len);
            if i + len > script.len() {
                break;
            }
            pushes.push(&script[i..i + len]);
            i += len;
        } else if op == 0x4d {
            if i + 2 > script.len() {
                break;
            }
            let len = usize::from(script[i]) | (usize::from(script[i + 1]) << 8);
            i += 2;
            if i + len > script.len() {
                break;
            }
            pushes.push(&script[i..i + len]);
            i += len;
        } else if op == 0x4e {
            if i + 4 > script.len() {
                break;
            }
            let len = u32::from_le_bytes([script[i], script[i + 1], script[i + 2], script[i + 3]])
                as usize;
            i += 4;
            if i + len > script.len() {
                break;
            }
            pushes.push(&script[i..i + len]);
            i += len;
        }
    }
    pushes
}

fn parse_bch_tx_scripts(raw: &[u8]) -> Result<Vec<&[u8]>, ProtocolError> {
    let mut pos = 0usize;
    if raw.len() < 4 {
        return Err(ProtocolError::InvalidScript(
            "raw transaction is too short".to_string(),
        ));
    }
    pos += 4; // version
    let input_count = read_varint(raw, &mut pos)?;
    let mut scripts = Vec::with_capacity(input_count as usize);
    for _ in 0..input_count {
        if pos + 36 > raw.len() {
            return Err(ProtocolError::InvalidScript(
                "truncated transaction input".to_string(),
            ));
        }
        pos += 36; // outpoint
        let script_len = read_varint(raw, &mut pos)? as usize;
        let script = raw
            .get(pos..pos + script_len)
            .ok_or_else(|| ProtocolError::InvalidScript("truncated scriptSig".to_string()))?;
        scripts.push(script);
        pos += script_len;
        if pos + 4 > raw.len() {
            return Err(ProtocolError::InvalidScript(
                "truncated input sequence".to_string(),
            ));
        }
        pos += 4;
    }
    Ok(scripts)
}

/// Scan a raw BCH claim transaction for a 32-byte scriptSig push whose SHA-256 equals
/// `expected_hash_lock_hex`. Returns `None` when no input reveals a matching preimage.
pub fn extract_preimage_from_claim_tx(
    raw_tx_hex: &str,
    expected_hash_lock_hex: &str,
) -> Result<Option<[u8; 32]>, ProtocolError> {
    let target = expected_hash_lock_hex.trim().to_ascii_lowercase();
    let target_bytes = decode_array::<32>("expectedHashLockHex", &target)?;
    let raw = decode_hex("rawTxHex", raw_tx_hex.trim())?;
    let scripts = parse_bch_tx_scripts(&raw)?;
    for script in scripts {
        for push in extract_script_pushes(script) {
            if push.len() == 32 && sha256(push) == target_bytes {
                let mut out = [0u8; 32];
                out.copy_from_slice(push);
                return Ok(Some(out));
            }
        }
    }
    Ok(None)
}
