//! Buyer-relevant Kaspa primitives: CashAddr-style addresses, BIP-340 Schnorr keys,
//! HashLockEscrow P2SH redeem scripts, version-0 consensus sighashes/txids, and refund tx
//! building.
//!
//! This is a byte-for-byte port of `packages/contracts/src/kaspa.ts`. It performs no I/O and
//! works on `wasm32`.

use blake2::digest::consts::U32;
use blake2::digest::{KeyInit, Mac};
use blake2::{Blake2b, Blake2bMac};
use k256::schnorr::SigningKey;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::ProtocolError;
use crate::util::{decode_array, decode_hex, de_u64_any, de_opt_u64_any, encode_hex};

pub const SUBNETWORK_ID_NATIVE_HEX: &str =
    "0000000000000000000000000000000000000000";
pub const SIG_HASH_ALL: u8 = 0x01;
pub const SIG_HASH_NONE: u8 = 0x02;
pub const SIG_HASH_SINGLE: u8 = 0x04;
pub const SIG_HASH_ANYONECANPAY: u8 = 0x80;
pub const KASPA_DEFAULT_FEE_SOMPI: u64 = 5_000;
pub const KASPA_DUST_THRESHOLD_SOMPI: u64 = 100_000;

const KASPA_ADDRESS_CHARSET: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const KASPA_POLYMOD_GENERATORS: [u64; 5] = [
    0x98f2bc8e61,
    0x79b76d99e2,
    0xf33e5fb3c4,
    0xae2eabe2a8,
    0x1e4f43e470,
];

// ---------------------------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum KaspaNetwork {
    #[default]
    #[serde(rename = "testnet-10")]
    Testnet10,
    #[serde(rename = "mainnet")]
    Mainnet,
}

impl KaspaNetwork {
    pub fn prefix(self) -> &'static str {
        match self {
            KaspaNetwork::Testnet10 => "kaspatest",
            KaspaNetwork::Mainnet => "kaspa",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KaspaAddressVersion {
    PubKey = 0,
    PubKeyEcdsa = 1,
    ScriptHash = 8,
}

impl KaspaAddressVersion {
    fn payload_len(self) -> usize {
        match self {
            KaspaAddressVersion::PubKey => 32,
            KaspaAddressVersion::PubKeyEcdsa => 33,
            KaspaAddressVersion::ScriptHash => 32,
        }
    }
}

fn kaspa_polymod(values: impl IntoIterator<Item = u8>) -> u64 {
    let mut checksum: u64 = 1;
    for value in values {
        let top = checksum >> 35;
        checksum = ((checksum & 0x0007_ffff_ffff) << 5) ^ u64::from(value);
        for (i, generator) in KASPA_POLYMOD_GENERATORS.iter().enumerate() {
            if (top >> i) & 1 == 1 {
                checksum ^= generator;
            }
        }
    }
    checksum ^ 1
}

fn kaspa_prefix_words(prefix: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix.len() + 1);
    out.extend(prefix.bytes().map(|b| b & 0x1f));
    out.push(0);
    out
}

fn kaspa_convert_8_to_5(bytes: &[u8]) -> Vec<u8> {
    let mut words = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            words.push(((buffer >> bits) & 0x1f) as u8);
            buffer &= (1u32 << bits) - 1;
        }
    }
    if bits > 0 {
        words.push(((buffer << (5 - bits)) & 0x1f) as u8);
    }
    words
}

fn kaspa_convert_5_to_8(words: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(words.len() * 5 / 8);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for &word in words {
        buffer = (buffer << 5) | u32::from(word & 0x1f);
        bits += 5;
        while bits >= 8 {
            bits -= 8;
            bytes.push(((buffer >> bits) & 0xff) as u8);
            buffer &= (1u32 << bits) - 1;
        }
    }
    bytes
}

/// Encode a Kaspa address (`kaspa:...` / `kaspatest:...`) for a given payload version.
pub fn encode_kaspa_address(
    network: KaspaNetwork,
    version: KaspaAddressVersion,
    payload: &[u8],
) -> Result<String, ProtocolError> {
    let expected = version.payload_len();
    if payload.len() != expected {
        return Err(ProtocolError::invalid_length(
            "kaspa address payload",
            expected,
            payload.len(),
        ));
    }
    let prefix = network.prefix();
    let mut raw = Vec::with_capacity(1 + payload.len());
    raw.push(version as u8);
    raw.extend_from_slice(payload);
    let data_words = kaspa_convert_8_to_5(&raw);

    let mut checksum_input = kaspa_prefix_words(prefix);
    checksum_input.extend_from_slice(&data_words);
    checksum_input.extend_from_slice(&[0u8; 8]);
    let checksum = kaspa_polymod(checksum_input);

    let mut encoded = String::with_capacity(prefix.len() + 1 + data_words.len() + 8);
    encoded.push_str(prefix);
    encoded.push(':');
    for word in &data_words {
        encoded.push(KASPA_ADDRESS_CHARSET[usize::from(*word)] as char);
    }
    for i in 0..8 {
        let word = ((checksum >> (5 * (7 - i))) & 0x1f) as usize;
        encoded.push(KASPA_ADDRESS_CHARSET[word] as char);
    }
    Ok(encoded)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedKaspaAddress {
    pub network: KaspaNetwork,
    pub version: KaspaAddressVersion,
    pub payload: Vec<u8>,
}

/// Decode and fully validate a Kaspa address.
pub fn decode_kaspa_address(address: &str) -> Result<DecodedKaspaAddress, ProtocolError> {
    let trimmed = address.trim();
    let (prefix, body) = trimmed.split_once(':').ok_or_else(|| {
        ProtocolError::InvalidAddress("Kaspa address is missing its network prefix".to_string())
    })?;
    let network = match prefix {
        "kaspa" => KaspaNetwork::Mainnet,
        "kaspatest" => KaspaNetwork::Testnet10,
        other => {
            return Err(ProtocolError::InvalidAddress(format!(
                "invalid Kaspa address prefix '{other}'"
            )))
        }
    };
    if body.len() < 8 {
        return Err(ProtocolError::InvalidAddress(
            "Kaspa address is too short".to_string(),
        ));
    }
    let mut words = Vec::with_capacity(body.len());
    for ch in body.bytes() {
        let idx = KASPA_ADDRESS_CHARSET
            .iter()
            .position(|c| *c == ch)
            .ok_or_else(|| {
                ProtocolError::InvalidAddress(format!(
                    "invalid Kaspa address character '{}'",
                    char::from(ch)
                ))
            })?;
        words.push(idx as u8);
    }
    let data_len = words.len() - 8;
    let (data_words, checksum_words) = words.split_at(data_len);
    let mut checksum_input = kaspa_prefix_words(prefix);
    checksum_input.extend_from_slice(data_words);
    checksum_input.extend_from_slice(checksum_words);
    if kaspa_polymod(checksum_input) != 0 {
        return Err(ProtocolError::InvalidAddress(
            "invalid Kaspa address checksum".to_string(),
        ));
    }
    let decoded = kaspa_convert_5_to_8(data_words);
    if decoded.is_empty() {
        return Err(ProtocolError::InvalidAddress(
            "Kaspa address has no payload".to_string(),
        ));
    }
    let version = match decoded[0] {
        0 => KaspaAddressVersion::PubKey,
        1 => KaspaAddressVersion::PubKeyEcdsa,
        8 => KaspaAddressVersion::ScriptHash,
        other => {
            return Err(ProtocolError::InvalidAddress(format!(
                "invalid Kaspa address version {other}"
            )))
        }
    };
    let payload = &decoded[1..];
    if payload.len() != version.payload_len() {
        return Err(ProtocolError::InvalidAddress(format!(
            "Kaspa address version expects a {}-byte payload, got {}",
            version.payload_len(),
            payload.len()
        )));
    }
    Ok(DecodedKaspaAddress {
        network,
        version,
        payload: payload.to_vec(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KaspaScriptPublicKey {
    pub version: u16,
    pub script: Vec<u8>,
    pub script_hex: String,
}

/// Convert a Kaspa address into its script public key bytes (script version 0).
pub fn kaspa_address_to_script_public_key(
    addr: &str,
) -> Result<KaspaScriptPublicKey, ProtocolError> {
    let decoded = decode_kaspa_address(addr)?;
    let script = match decoded.version {
        KaspaAddressVersion::PubKey => {
            let mut s = Vec::with_capacity(34);
            s.push(0x20);
            s.extend_from_slice(&decoded.payload);
            s.push(0xac);
            s
        }
        KaspaAddressVersion::PubKeyEcdsa => {
            let mut s = Vec::with_capacity(35);
            s.push(0x21);
            s.extend_from_slice(&decoded.payload);
            s.push(0xab);
            s
        }
        KaspaAddressVersion::ScriptHash => {
            let mut s = Vec::with_capacity(35);
            s.extend_from_slice(&[0xaa, 0x20]);
            s.extend_from_slice(&decoded.payload);
            s.push(0x87);
            s
        }
    };
    Ok(KaspaScriptPublicKey {
        version: 0,
        script_hex: encode_hex(&script),
        script,
    })
}

/// Unkeyed BLAKE2b-256, used for Kaspa P2SH script hashes.
pub fn kaspa_blake2b256(data: &[u8]) -> [u8; 32] {
    let digest = Blake2b::<U32>::digest(data);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn blake2b_keyed(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <Blake2bMac<U32> as KeyInit>::new_from_slice(key)
        .expect("kaspa BLAKE2b key is valid");
    mac.update(data);
    let digest = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn transaction_signing_hash(data: &[u8]) -> [u8; 32] {
    blake2b_keyed(b"TransactionSigningHash", data)
}

fn transaction_id_hash(data: &[u8]) -> [u8; 32] {
    blake2b_keyed(b"TransactionID", data)
}

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

/// Derive the 32-byte x-only BIP-340 Schnorr public key from a 32-byte private key.
pub fn kaspa_private_key_to_xonly_pubkey(
    privkey: &[u8; 32],
) -> Result<[u8; 32], ProtocolError> {
    let signing_key = SigningKey::from_bytes(privkey)
        .map_err(|e| ProtocolError::Crypto(hashwick_crypto::CryptoError::InvalidKey(e.to_string())))?;
    let mut out = [0u8; 32];
    out.copy_from_slice(signing_key.verifying_key().to_bytes().as_slice());
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaKeypair {
    pub network: KaspaNetwork,
    pub private_key_hex: String,
    pub public_key_hex: String,
    pub address: String,
}

/// Generate a fresh random Kaspa P2PK (x-only BIP-340 Schnorr) keypair.
pub fn generate_kaspa_keypair(network: KaspaNetwork) -> Result<KaspaKeypair, ProtocolError> {
    loop {
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        let Ok(public_key) = kaspa_private_key_to_xonly_pubkey(&bytes) else {
            continue;
        };
        let address = encode_kaspa_address(network, KaspaAddressVersion::PubKey, &public_key)?;
        return Ok(KaspaKeypair {
            network,
            private_key_hex: encode_hex(&bytes),
            public_key_hex: encode_hex(&public_key),
            address,
        });
    }
}

// ---------------------------------------------------------------------------------------------
// HashLockEscrow P2SH
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaEscrowParams {
    /// 32-byte x-only BIP-340 Schnorr public key hex.
    pub buyer_pubkey_hex: String,
    /// 32-byte x-only BIP-340 Schnorr public key hex.
    pub seller_pubkey_hex: String,
    /// 32-byte SHA-256(preimage) hex.
    pub hash_lock_hex: String,
    /// Relative DAA-score sequence lock for the buyer refund branch.
    pub refund_timeout_daa_scores: u64,
    #[serde(default)]
    pub network: KaspaNetwork,
}

/// Minimal data-push encoding used by Kaspa script.
pub fn push_script_data(bytes: &[u8]) -> Result<Vec<u8>, ProtocolError> {
    let mut out = Vec::with_capacity(bytes.len() + 3);
    let len = bytes.len();
    if len == 0 {
        out.push(0x00);
    } else if len <= 75 {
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

/// Minimal unsigned little-endian integer encoding (at least one byte).
pub fn encode_kaspa_unsigned_le(value: u64) -> Result<Vec<u8>, ProtocolError> {
    if value == 0 {
        return Err(ProtocolError::InvalidScript(
            "expected a positive integer".to_string(),
        ));
    }
    let mut bytes = Vec::new();
    let mut remaining = value;
    while remaining > 0 {
        bytes.push((remaining & 0xff) as u8);
        remaining >>= 8;
    }
    Ok(bytes)
}

/// Build the canonical Kaspa HashLockEscrow P2SH redeem script.
pub fn build_kaspa_hash_lock_redeem_script(
    params: &KaspaEscrowParams,
) -> Result<Vec<u8>, ProtocolError> {
    let buyer = decode_hex("buyerPubkeyHex", &params.buyer_pubkey_hex)?;
    let seller = decode_hex("sellerPubkeyHex", &params.seller_pubkey_hex)?;
    let hash_lock = decode_hex("hashLockHex", &params.hash_lock_hex)?;
    if buyer.len() != 32 {
        return Err(ProtocolError::invalid_length(
            "buyerPubkeyHex",
            32,
            buyer.len(),
        ));
    }
    if seller.len() != 32 {
        return Err(ProtocolError::invalid_length(
            "sellerPubkeyHex",
            32,
            seller.len(),
        ));
    }
    if hash_lock.len() != 32 {
        return Err(ProtocolError::invalid_length(
            "hashLockHex",
            32,
            hash_lock.len(),
        ));
    }
    if params.refund_timeout_daa_scores < 1 || params.refund_timeout_daa_scores > 0xffff_ffff {
        return Err(ProtocolError::InvalidScript(
            "refundTimeoutDaaScores must be an integer between 1 and 2^32-1".to_string(),
        ));
    }

    let mut script = Vec::new();
    script.push(0x63); // OP_IF
    script.push(0x82); // OP_SIZE
    script.extend_from_slice(&[0x01, 0x20]); // push 32
    script.push(0x88); // OP_EQUALVERIFY
    script.push(0xa8); // OP_SHA256
    script.extend_from_slice(&push_script_data(&hash_lock)?);
    script.push(0x88); // OP_EQUALVERIFY
    script.extend_from_slice(&push_script_data(&seller)?);
    script.push(0xac); // OP_CHECKSIG
    script.push(0x67); // OP_ELSE
    script.extend_from_slice(&push_script_data(&encode_kaspa_unsigned_le(
        params.refund_timeout_daa_scores,
    )?)?);
    script.push(0xb1); // OP_CHECKSEQUENCEVERIFY
    script.extend_from_slice(&push_script_data(&buyer)?);
    script.push(0xac); // OP_CHECKSIG
    script.push(0x68); // OP_ENDIF
    Ok(script)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedKaspaHashLock {
    pub buyer_pubkey_hex: String,
    pub seller_pubkey_hex: String,
    pub hash_lock_hex: String,
    pub refund_timeout_daa_scores: u64,
}

fn read_script_push(script: &[u8], offset: usize) -> Option<(Vec<u8>, usize)> {
    let opcode = *script.get(offset)?;
    let mut cursor = offset + 1;
    let read_len = |cursor: &mut usize, len: usize| -> Option<Vec<u8>> {
        let data = script.get(*cursor..*cursor + len)?.to_vec();
        *cursor += len;
        Some(data)
    };
    match opcode {
        0x00 => Some((Vec::new(), cursor)),
        0x01..=0x4b => {
            let data = read_len(&mut cursor, usize::from(opcode))?;
            Some((data, cursor))
        }
        0x4c => {
            let len = usize::from(*script.get(cursor)?);
            cursor += 1;
            let data = read_len(&mut cursor, len)?;
            Some((data, cursor))
        }
        0x4d => {
            if cursor + 2 > script.len() {
                return None;
            }
            let len = usize::from(script[cursor]) | (usize::from(script[cursor + 1]) << 8);
            cursor += 2;
            let data = read_len(&mut cursor, len)?;
            Some((data, cursor))
        }
        0x4e => {
            if cursor + 4 > script.len() {
                return None;
            }
            let len = u32::from_le_bytes([
                script[cursor],
                script[cursor + 1],
                script[cursor + 2],
                script[cursor + 3],
            ]) as usize;
            cursor += 4;
            let data = read_len(&mut cursor, len)?;
            Some((data, cursor))
        }
        0x51..=0x60 => Some((vec![opcode - 0x50], cursor)),
        _ => None,
    }
}

fn expect_opcode(script: &[u8], offset: &mut usize, opcode: u8) -> bool {
    if script.get(*offset).copied() == Some(opcode) {
        *offset += 1;
        true
    } else {
        false
    }
}

/// Parse the canonical HashLockEscrow redeem script. Returns `None` when it does not match.
pub fn parse_kaspa_hash_lock_redeem_script(script: &[u8]) -> Option<ParsedKaspaHashLock> {
    let mut offset = 0usize;
    if !expect_opcode(script, &mut offset, 0x63) {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0x82) {
        return None;
    }
    let (size_push, next) = read_script_push(script, offset)?;
    offset = next;
    if size_push.len() != 1 || size_push[0] != 0x20 {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0x88) {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0xa8) {
        return None;
    }
    let (hash_lock, next) = read_script_push(script, offset)?;
    offset = next;
    if hash_lock.len() != 32 {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0x88) {
        return None;
    }
    let (seller, next) = read_script_push(script, offset)?;
    offset = next;
    if seller.len() != 32 {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0xac) {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0x67) {
        return None;
    }
    let (timeout_push, next) = read_script_push(script, offset)?;
    offset = next;
    if timeout_push.is_empty() || timeout_push.len() > 8 {
        return None;
    }
    let mut timeout: u64 = 0;
    for (i, byte) in timeout_push.iter().enumerate() {
        timeout |= u64::from(*byte) << (8 * i);
    }
    if !(1..=0xffff_ffff).contains(&timeout) {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0xb1) {
        return None;
    }
    let (buyer, next) = read_script_push(script, offset)?;
    offset = next;
    if buyer.len() != 32 {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0xac) {
        return None;
    }
    if !expect_opcode(script, &mut offset, 0x68) {
        return None;
    }
    if offset != script.len() {
        return None;
    }
    Some(ParsedKaspaHashLock {
        buyer_pubkey_hex: encode_hex(&buyer),
        seller_pubkey_hex: encode_hex(&seller),
        hash_lock_hex: encode_hex(&hash_lock),
        refund_timeout_daa_scores: timeout,
    })
}

/// `OP_BLAKE2B <32-byte hash> OP_EQUAL` script public key for a redeem script.
pub fn kaspa_p2sh_script_public_key(redeem_script: &[u8]) -> [u8; 35] {
    let mut script = [0u8; 35];
    script[0] = 0xaa;
    script[1] = 0x20;
    script[2..34].copy_from_slice(&kaspa_blake2b256(redeem_script));
    script[34] = 0x87;
    script
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedKaspaEscrow {
    pub escrow_address: String,
    pub redeem_script_hex: String,
    pub script_public_key_hex: String,
}

/// Derive the canonical P2SH HashLockEscrow address for a Kaspa HTLC.
pub fn derive_kaspa_escrow_address(
    params: &KaspaEscrowParams,
) -> Result<DerivedKaspaEscrow, ProtocolError> {
    let redeem_script = build_kaspa_hash_lock_redeem_script(params)?;
    let script_public_key = kaspa_p2sh_script_public_key(&redeem_script);
    let script_hash = &script_public_key[2..34];
    let escrow_address =
        encode_kaspa_address(params.network, KaspaAddressVersion::ScriptHash, script_hash)?;
    Ok(DerivedKaspaEscrow {
        escrow_address,
        redeem_script_hex: encode_hex(&redeem_script),
        script_public_key_hex: encode_hex(&script_public_key),
    })
}

// ---------------------------------------------------------------------------------------------
// Transaction model
// ---------------------------------------------------------------------------------------------

fn to_u8(value: u64) -> Result<u8, ProtocolError> {
    u8::try_from(value).map_err(|_| ProtocolError::InvalidScript(format!("u8 out of range: {value}")))
}

fn to_u16_le(value: u64) -> Result<[u8; 2], ProtocolError> {
    let n = u16::try_from(value)
        .map_err(|_| ProtocolError::InvalidScript(format!("u16 out of range: {value}")))?;
    Ok(n.to_le_bytes())
}

fn to_u32_le(value: u64) -> Result<[u8; 4], ProtocolError> {
    let n = u32::try_from(value)
        .map_err(|_| ProtocolError::InvalidScript(format!("u32 out of range: {value}")))?;
    Ok(n.to_le_bytes())
}

fn to_u64_le(value: u64) -> [u8; 8] {
    value.to_le_bytes()
}

fn write_var_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&to_u64_le(bytes.len() as u64));
    out.extend_from_slice(bytes);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaOutpoint {
    #[serde(alias = "transaction_id")]
    pub transaction_id: String,
    pub index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaTxScriptPublicKey {
    pub version: u16,
    #[serde(alias = "script_public_key")]
    pub script_public_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaTransactionInput {
    #[serde(alias = "previous_outpoint")]
    pub previous_outpoint: KaspaOutpoint,
    #[serde(default, alias = "signature_script")]
    pub signature_script: String,
    #[serde(deserialize_with = "de_u64_any")]
    pub sequence: u64,
    #[serde(default, alias = "sig_op_count")]
    pub sig_op_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaTransactionOutput {
    #[serde(deserialize_with = "de_u64_any")]
    pub amount: u64,
    #[serde(alias = "script_public_key")]
    pub script_public_key: KaspaTxScriptPublicKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaTransaction {
    pub version: u16,
    pub inputs: Vec<KaspaTransactionInput>,
    pub outputs: Vec<KaspaTransactionOutput>,
    #[serde(default, alias = "lock_time", deserialize_with = "de_u64_any")]
    pub lock_time: u64,
    #[serde(default, alias = "subnetwork_id")]
    pub subnetwork_id: Option<String>,
    #[serde(default, deserialize_with = "de_u64_any")]
    pub gas: u64,
    #[serde(default)]
    pub payload: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaUtxoEntry {
    #[serde(deserialize_with = "de_u64_any")]
    pub amount: u64,
    #[serde(
        alias = "script_public_key",
        deserialize_with = "de_utxo_script"
    )]
    pub script_public_key: KaspaTxScriptPublicKey,
    #[serde(
        default,
        alias = "block_daa_score",
        deserialize_with = "de_opt_u64_any"
    )]
    pub block_daa_score: Option<u64>,
    #[serde(default, alias = "is_coinbase")]
    pub is_coinbase: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaspaUtxo {
    pub outpoint: KaspaOutpoint,
    #[serde(alias = "utxo_entry")]
    pub utxo_entry: KaspaUtxoEntry,
    #[serde(default)]
    pub address: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum UtxoScriptInput {
    Hex(String),
    Object(KaspaTxScriptPublicKey),
}

fn de_utxo_script<'de, D>(deserializer: D) -> Result<KaspaTxScriptPublicKey, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize;
    Ok(match UtxoScriptInput::deserialize(deserializer)? {
        UtxoScriptInput::Hex(hex) => KaspaTxScriptPublicKey {
            version: 0,
            script_public_key: hex,
        },
        UtxoScriptInput::Object(object) => object,
    })
}

fn utxo_script_hex(utxo: &KaspaUtxo) -> &str {
    &utxo.utxo_entry.script_public_key.script_public_key
}

fn subnetwork_bytes(tx: &KaspaTransaction) -> Result<[u8; 20], ProtocolError> {
    let hex = tx
        .subnetwork_id
        .as_deref()
        .unwrap_or(SUBNETWORK_ID_NATIVE_HEX);
    decode_array::<20>("subnetworkId", hex)
}

fn payload_bytes(tx: &KaspaTransaction) -> Result<Vec<u8>, ProtocolError> {
    match tx.payload.as_deref() {
        Some(hex) if !hex.is_empty() => decode_hex("payload", hex),
        _ => Ok(Vec::new()),
    }
}

fn is_native_subnetwork(tx: &KaspaTransaction) -> Result<bool, ProtocolError> {
    Ok(subnetwork_bytes(tx)?.iter().all(|byte| *byte == 0))
}

fn serialize_output(output: &KaspaTransactionOutput) -> Result<Vec<u8>, ProtocolError> {
    let script = decode_hex(
        "output.scriptPublicKey",
        &output.script_public_key.script_public_key,
    )?;
    let mut bytes = Vec::with_capacity(10 + script.len());
    bytes.extend_from_slice(&to_u64_le(output.amount));
    bytes.extend_from_slice(&to_u16_le(u64::from(output.script_public_key.version))?);
    write_var_bytes(&mut bytes, &script);
    Ok(bytes)
}

/// Compute the Kaspa version-0 Schnorr signing hash for one input.
pub fn calc_kaspa_schnorr_sighash(
    tx: &KaspaTransaction,
    utxos: &[KaspaUtxo],
    input_index: usize,
    sig_hash_type: u8,
) -> Result<[u8; 32], ProtocolError> {
    if tx.version != 0 {
        return Err(ProtocolError::InvalidScript(format!(
            "only Kaspa transaction version 0 is supported, got {}",
            tx.version
        )));
    }
    if input_index >= tx.inputs.len() {
        return Err(ProtocolError::InvalidScript(format!(
            "invalid input index: {input_index}"
        )));
    }
    if utxos.len() != tx.inputs.len() {
        return Err(ProtocolError::InvalidScript(format!(
            "sighash requires one UTXO per input ({} inputs, {} UTXOs)",
            tx.inputs.len(),
            utxos.len()
        )));
    }

    let base_type = sig_hash_type & 0x07;
    let anyone_can_pay = (sig_hash_type & SIG_HASH_ANYONECANPAY) != 0;
    let zero_hash = [0u8; 32];

    let previous_outputs_hash = if anyone_can_pay {
        zero_hash
    } else {
        let mut bytes = Vec::with_capacity(tx.inputs.len() * 36);
        for input in &tx.inputs {
            bytes.extend_from_slice(&decode_array::<32>(
                "previousOutpoint.transactionId",
                &input.previous_outpoint.transaction_id,
            )?);
            bytes.extend_from_slice(&to_u32_le(u64::from(input.previous_outpoint.index))?);
        }
        transaction_signing_hash(&bytes)
    };

    let sequences_hash = if base_type == SIG_HASH_SINGLE
        || base_type == SIG_HASH_NONE
        || anyone_can_pay
    {
        zero_hash
    } else {
        let mut bytes = Vec::with_capacity(tx.inputs.len() * 8);
        for input in &tx.inputs {
            bytes.extend_from_slice(&to_u64_le(input.sequence));
        }
        transaction_signing_hash(&bytes)
    };

    let sig_op_counts_hash = if anyone_can_pay {
        zero_hash
    } else {
        let mut bytes = Vec::with_capacity(tx.inputs.len());
        for input in &tx.inputs {
            bytes.push(to_u8(u64::from(input.sig_op_count))?);
        }
        transaction_signing_hash(&bytes)
    };

    let outputs_hash = if base_type == SIG_HASH_NONE {
        zero_hash
    } else if base_type == SIG_HASH_SINGLE {
        match tx.outputs.get(input_index) {
            Some(output) => transaction_signing_hash(&serialize_output(output)?),
            None => zero_hash,
        }
    } else {
        let mut bytes = Vec::new();
        for output in &tx.outputs {
            bytes.extend_from_slice(&serialize_output(output)?);
        }
        transaction_signing_hash(&bytes)
    };

    let payload = payload_bytes(tx)?;
    let payload_hash = if is_native_subnetwork(tx)? && payload.is_empty() {
        zero_hash
    } else {
        let mut bytes = Vec::new();
        write_var_bytes(&mut bytes, &payload);
        transaction_signing_hash(&bytes)
    };

    let input = &tx.inputs[input_index];
    let utxo = &utxos[input_index];
    let utxo_script = decode_hex("utxo.scriptPublicKey", utxo_script_hex(utxo))?;

    let mut preimage = Vec::with_capacity(256 + utxo_script.len());
    preimage.extend_from_slice(&to_u16_le(u64::from(tx.version))?);
    preimage.extend_from_slice(&previous_outputs_hash);
    preimage.extend_from_slice(&sequences_hash);
    preimage.extend_from_slice(&sig_op_counts_hash);
    preimage.extend_from_slice(&decode_array::<32>(
        "previousOutpoint.transactionId",
        &input.previous_outpoint.transaction_id,
    )?);
    preimage.extend_from_slice(&to_u32_le(u64::from(input.previous_outpoint.index))?);
    preimage.extend_from_slice(&to_u16_le(u64::from(
        utxo.utxo_entry.script_public_key.version,
    ))?);
    write_var_bytes(&mut preimage, &utxo_script);
    preimage.extend_from_slice(&to_u64_le(utxo.utxo_entry.amount));
    preimage.extend_from_slice(&to_u64_le(input.sequence));
    preimage.push(to_u8(u64::from(input.sig_op_count))?);
    preimage.extend_from_slice(&outputs_hash);
    preimage.extend_from_slice(&to_u64_le(tx.lock_time));
    preimage.extend_from_slice(&subnetwork_bytes(tx)?);
    preimage.extend_from_slice(&to_u64_le(tx.gas));
    preimage.extend_from_slice(&payload_hash);
    preimage.push(sig_hash_type);
    Ok(transaction_signing_hash(&preimage))
}

/// Compute the Kaspa version-0 transaction id (`txid`) as a big-endian hex string.
pub fn compute_kaspa_txid(tx: &KaspaTransaction) -> Result<String, ProtocolError> {
    if tx.version != 0 {
        return Err(ProtocolError::InvalidScript(format!(
            "only Kaspa transaction version 0 is supported, got {}",
            tx.version
        )));
    }
    let payload = payload_bytes(tx)?;
    let mut preimage = Vec::new();
    preimage.extend_from_slice(&to_u16_le(u64::from(tx.version))?);
    preimage.extend_from_slice(&to_u64_le(tx.inputs.len() as u64));
    for input in &tx.inputs {
        preimage.extend_from_slice(&decode_array::<32>(
            "previousOutpoint.transactionId",
            &input.previous_outpoint.transaction_id,
        )?);
        preimage.extend_from_slice(&to_u32_le(u64::from(input.previous_outpoint.index))?);
        preimage.extend_from_slice(&to_u64_le(0)); // empty signature script
        preimage.extend_from_slice(&to_u64_le(input.sequence));
    }
    preimage.extend_from_slice(&to_u64_le(tx.outputs.len() as u64));
    for output in &tx.outputs {
        preimage.extend_from_slice(&to_u64_le(output.amount));
        preimage.extend_from_slice(&to_u16_le(u64::from(output.script_public_key.version))?);
        let script = decode_hex(
            "output.scriptPublicKey",
            &output.script_public_key.script_public_key,
        )?;
        write_var_bytes(&mut preimage, &script);
    }
    preimage.extend_from_slice(&to_u64_le(tx.lock_time));
    preimage.extend_from_slice(&subnetwork_bytes(tx)?);
    preimage.extend_from_slice(&to_u64_le(tx.gas));
    write_var_bytes(&mut preimage, &payload);
    Ok(encode_hex(&transaction_id_hash(&preimage)))
}

// ---------------------------------------------------------------------------------------------
// Transaction builders
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltKaspaTx {
    pub transaction: KaspaTransaction,
    pub txid: String,
    pub fee_sompi: u64,
    pub input_sompi: u64,
    pub output_sompi: u64,
    pub change_sompi: u64,
    #[serde(default)]
    pub change_output_index: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildKaspaRefundParams {
    pub utxos: Vec<KaspaUtxo>,
    pub buyer_private_key_hex: String,
    pub redeem_script_hex: String,
    pub refund_address: String,
    pub refund_timeout_daa_scores: u64,
    #[serde(default)]
    pub fee_sompi: Option<u64>,
    #[serde(default)]
    pub dust_threshold_sompi: Option<u64>,
    #[serde(default)]
    pub sig_op_count: Option<u32>,
}

fn output_from_address(
    address: &str,
    amount_sompi: u64,
) -> Result<KaspaTransactionOutput, ProtocolError> {
    let spk = kaspa_address_to_script_public_key(address)?;
    Ok(KaspaTransactionOutput {
        amount: amount_sompi,
        script_public_key: KaspaTxScriptPublicKey {
            version: spk.version,
            script_public_key: spk.script_hex,
        },
    })
}

fn sign_kaspa_schnorr(
    private_key: &[u8; 32],
    sighash: &[u8; 32],
    sig_hash_type: u8,
) -> Result<[u8; 65], ProtocolError> {
    let signing_key = SigningKey::from_bytes(private_key)
        .map_err(|e| ProtocolError::Crypto(hashwick_crypto::CryptoError::InvalidKey(e.to_string())))?;
    let signature = signing_key
        .sign_prehash_with_aux_rand(sighash, &[0u8; 32])
        .map_err(|e| ProtocolError::Crypto(hashwick_crypto::CryptoError::Sign(e.to_string())))?;
    let mut out = [0u8; 65];
    out[..64].copy_from_slice(&signature.to_bytes());
    out[64] = sig_hash_type;
    Ok(out)
}

/// Build and sign the buyer's unilateral relative-timeout Kaspa refund transaction.
pub fn build_kaspa_refund_tx(
    params: &BuildKaspaRefundParams,
) -> Result<BuiltKaspaTx, ProtocolError> {
    if params.utxos.is_empty() {
        return Err(ProtocolError::InvalidScript(
            "at least one escrow UTXO is required".to_string(),
        ));
    }
    let parsed = parse_kaspa_hash_lock_redeem_script(
        &decode_hex("redeemScriptHex", &params.redeem_script_hex)?,
    )
    .ok_or_else(|| {
        ProtocolError::InvalidScript(
            "redeemScriptHex is not a canonical HashLockEscrow script".to_string(),
        )
    })?;
    if parsed.refund_timeout_daa_scores != params.refund_timeout_daa_scores {
        return Err(ProtocolError::InvalidScript(
            "refundTimeoutDaaScores does not match the redeem script".to_string(),
        ));
    }

    let buyer_private = decode_array::<32>("buyerPrivateKeyHex", &params.buyer_private_key_hex)?;
    let buyer_pubkey_hex = encode_hex(&kaspa_private_key_to_xonly_pubkey(&buyer_private)?);
    if buyer_pubkey_hex != parsed.buyer_pubkey_hex {
        return Err(ProtocolError::InvalidScript(
            "buyerPrivateKeyHex does not match the redeem script buyer pubkey".to_string(),
        ));
    }

    let redeem_script = decode_hex("redeemScriptHex", &params.redeem_script_hex)?;
    let expected_p2sh = encode_hex(&kaspa_p2sh_script_public_key(&redeem_script));
    for utxo in &params.utxos {
        if utxo.utxo_entry.script_public_key.version != 0
            || utxo_script_hex(utxo).to_ascii_lowercase() != expected_p2sh
        {
            return Err(ProtocolError::InvalidScript(
                "every refund UTXO must pay the P2SH hash of redeemScriptHex".to_string(),
            ));
        }
    }

    let total_in: u64 = params.utxos.iter().map(|u| u.utxo_entry.amount).sum();
    let fee = params.fee_sompi.unwrap_or(KASPA_DEFAULT_FEE_SOMPI);
    let dust = params
        .dust_threshold_sompi
        .unwrap_or(KASPA_DUST_THRESHOLD_SOMPI);
    let payout = total_in.checked_sub(fee).ok_or_else(|| {
        ProtocolError::InsufficientFunds(format!(
            "escrow UTXOs ({total_in} sompi) cannot cover the {fee} sompi fee"
        ))
    })?;
    if payout < dust {
        return Err(ProtocolError::DustOutput(format!(
            "escrow UTXOs ({total_in} sompi) are too small to cover the {fee} sompi fee"
        )));
    }

    let outputs = vec![output_from_address(&params.refund_address, payout)?];
    let sig_op_count = params.sig_op_count.unwrap_or(1);
    let mut tx = KaspaTransaction {
        version: 0,
        inputs: params
            .utxos
            .iter()
            .map(|utxo| KaspaTransactionInput {
                previous_outpoint: utxo.outpoint.clone(),
                signature_script: String::new(),
                sequence: params.refund_timeout_daa_scores,
                sig_op_count,
            })
            .collect(),
        outputs,
        lock_time: 0,
        subnetwork_id: Some(SUBNETWORK_ID_NATIVE_HEX.to_string()),
        gas: 0,
        payload: Some(String::new()),
    };

    for index in 0..tx.inputs.len() {
        let sighash = calc_kaspa_schnorr_sighash(&tx, &params.utxos, index, SIG_HASH_ALL)?;
        let signature = sign_kaspa_schnorr(&buyer_private, &sighash, SIG_HASH_ALL)?;
        let mut script = push_script_data(&signature)?;
        script.push(0x00); // OP_0 -> refund branch
        script.extend_from_slice(&push_script_data(&redeem_script)?);
        tx.inputs[index].signature_script = encode_hex(&script);
    }

    let txid = compute_kaspa_txid(&tx)?;
    let output_sompi = tx.outputs.iter().map(|o| o.amount).sum();
    Ok(BuiltKaspaTx {
        transaction: tx,
        txid,
        fee_sompi: fee,
        input_sompi: total_in,
        output_sompi,
        change_sompi: 0,
        change_output_index: None,
    })
}

// ---------------------------------------------------------------------------------------------
// Preimage extraction
// ---------------------------------------------------------------------------------------------

/// Scan a Kaspa signature script for a 32-byte push whose SHA-256 equals `hash_lock_hex`.
pub fn extract_preimage_from_kaspa_signature_script(
    signature_script_hex: &str,
    hash_lock_hex: &str,
) -> Result<Option<[u8; 32]>, ProtocolError> {
    let target = hash_lock_hex.trim().to_ascii_lowercase();
    let target_bytes = decode_array::<32>("hashLockHex", &target)?;
    let Ok(script) = decode_hex("signatureScriptHex", signature_script_hex) else {
        return Ok(None);
    };
    let mut offset = 0usize;
    while offset < script.len() {
        let Some((push, next)) = read_script_push(&script, offset) else {
            return Ok(None);
        };
        offset = next;
        if push.len() == 32 {
            let mut digest = Sha256::new();
            digest.update(&push);
            let hash: [u8; 32] = digest.finalize().into();
            if hash == target_bytes {
                let mut out = [0u8; 32];
                out.copy_from_slice(&push);
                return Ok(Some(out));
            }
        }
    }
    Ok(None)
}

/// Scan every input of a Kaspa transaction for the revealed hash-lock preimage.
pub fn extract_preimage_from_kaspa_tx(
    tx: &KaspaTransaction,
    hash_lock_hex: &str,
) -> Result<Option<[u8; 32]>, ProtocolError> {
    for input in &tx.inputs {
        if input.signature_script.is_empty() {
            continue;
        }
        if let Some(preimage) =
            extract_preimage_from_kaspa_signature_script(&input.signature_script, hash_lock_hex)?
        {
            return Ok(Some(preimage));
        }
    }
    Ok(None)
}
