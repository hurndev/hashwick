//! Local buyer vault: saved storefronts, TOFU creator pins, and resumable swap backups.
//!
//! The vault is written atomically and, on Unix, restricted to owner-only permissions (`0600`).
//! Set `HASHWICK_VAULT_PATH` to override the default location.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use hashwick_protocol::HashwickSwapBackup;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::ClientError;

/// Trust-on-first-use pinned creator identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedCreator {
    pub creator_id: String,
    pub creator_name: String,
    /// `SHA256(raw ML-DSA-65 public key bytes)`, lowercase hex.
    pub public_key_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_domain: Option<String>,
    pub pinned_at: String,
}

/// Result of comparing a creator's current public key with the local TOFU pin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PinCheckResult {
    /// No pin exists yet for this creator.
    NotPinned,
    /// The key matches the pinned fingerprint.
    Matches,
    /// The key changed since it was pinned; do not proceed without explicit user action.
    Mismatch {
        pinned_sha256: String,
        actual_sha256: String,
    },
}

/// Serialized vault document (`buyer-vault.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuyerVaultData {
    pub version: u32,
    #[serde(default)]
    pub saved_storefronts: Vec<String>,
    #[serde(default)]
    pub pinned_creators: BTreeMap<String, PinnedCreator>,
    #[serde(default)]
    pub swaps: Vec<HashwickSwapBackup>,
}

impl Default for BuyerVaultData {
    fn default() -> Self {
        Self {
            version: 1,
            saved_storefronts: vec![
                "https://hashwick.org".to_string(),
                "https://kas.hashwick.org".to_string(),
            ],
            pinned_creators: BTreeMap::new(),
            swaps: Vec::new(),
        }
    }
}

/// Buyer vault loaded from disk, with atomic persistence helpers.
#[derive(Debug, Clone)]
pub struct BuyerVault {
    path: PathBuf,
    data: BuyerVaultData,
}

impl BuyerVault {
    /// Default vault path: `$HASHWICK_VAULT_PATH`, else `<config>/hashwick/buyer-vault.json`.
    pub fn default_path() -> PathBuf {
        if let Some(path) = std::env::var_os("HASHWICK_VAULT_PATH") {
            if !path.is_empty() {
                return PathBuf::from(path);
            }
        }
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("hashwick")
            .join("buyer-vault.json")
    }

    /// Load an existing vault, or create and persist a fresh one at `path`.
    pub fn load_or_create(path: PathBuf) -> Result<Self, ClientError> {
        if path.exists() {
            let bytes = fs::read(&path)?;
            let data: BuyerVaultData = serde_json::from_slice(&bytes).map_err(|error| {
                ClientError::Vault(format!("failed to parse {}: {error}", path.display()))
            })?;
            Ok(Self {
                path,
                data: normalize_data(data),
            })
        } else {
            let vault = Self {
                path,
                data: BuyerVaultData::default(),
            };
            vault.save()?;
            Ok(vault)
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn data(&self) -> &BuyerVaultData {
        &self.data
    }

    pub fn data_mut(&mut self) -> &mut BuyerVaultData {
        &mut self.data
    }

    /// Persist atomically via `<path>.tmp` + rename. On Unix the final file is `0600`.
    pub fn save(&self) -> Result<(), ClientError> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let tmp_path = self.path.with_extension("json.tmp");
        let bytes = serde_json::to_vec_pretty(&self.data)?;
        fs::write(&tmp_path, bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
        }
        fs::rename(&tmp_path, &self.path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Re-assert in case a pre-existing destination kept its old mode across rename.
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    // -------------------------------------------------------------------------------------
    // Swap backups
    // -------------------------------------------------------------------------------------

    pub fn upsert_swap(&mut self, swap: HashwickSwapBackup) {
        if let Some(existing) = self
            .data
            .swaps
            .iter_mut()
            .find(|entry| entry.request_id == swap.request_id)
        {
            *existing = swap;
        } else {
            self.data.swaps.push(swap);
        }
    }

    pub fn get_swap(&self, request_id: &str) -> Option<&HashwickSwapBackup> {
        self.data
            .swaps
            .iter()
            .find(|swap| swap.request_id == request_id)
    }

    pub fn get_swap_mut(&mut self, request_id: &str) -> Option<&mut HashwickSwapBackup> {
        self.data
            .swaps
            .iter_mut()
            .find(|swap| swap.request_id == request_id)
    }

    pub fn list_swaps(&self) -> &[HashwickSwapBackup] {
        &self.data.swaps
    }

    /// Write one swap backup to a portable `hashwick.swap.v1` JSON file.
    pub fn export_swap_file(&self, request_id: &str, out_path: &Path) -> Result<(), ClientError> {
        let swap = self.get_swap(request_id).ok_or_else(|| {
            ClientError::Vault(format!("no swap backup found for request '{request_id}'"))
        })?;
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let bytes = serde_json::to_vec_pretty(swap)?;
        fs::write(out_path, bytes)?;
        Ok(())
    }

    /// Import a portable `hashwick.swap.v1` file and persist it in this vault.
    pub fn import_swap_file(&mut self, in_path: &Path) -> Result<HashwickSwapBackup, ClientError> {
        let bytes = fs::read(in_path).map_err(|error| {
            ClientError::Vault(format!("failed to read {}: {error}", in_path.display()))
        })?;
        let swap: HashwickSwapBackup = serde_json::from_slice(&bytes).map_err(|error| {
            ClientError::Vault(format!(
                "invalid swap backup {}: {error}",
                in_path.display()
            ))
        })?;
        if swap.schema != hashwick_protocol::SWAP_BACKUP_SCHEMA {
            return Err(ClientError::Vault(format!(
                "unsupported swap backup schema '{}' (expected '{}')",
                swap.schema,
                hashwick_protocol::SWAP_BACKUP_SCHEMA
            )));
        }
        if swap.request_id.trim().is_empty() {
            return Err(ClientError::Vault(
                "swap backup is missing requestId".to_string(),
            ));
        }
        self.upsert_swap(swap.clone());
        self.save()?;
        Ok(swap)
    }

    /// Export a portable `.hashwick-receipt` for one purchase, optionally passphrase-encrypted
    /// (PBKDF2-SHA256 + AES-256-GCM, byte-compatible with the web client).
    pub fn export_receipt_file(
        &self,
        request_id: &str,
        out_path: &Path,
        passphrase: Option<&str>,
    ) -> Result<(), ClientError> {
        let swap = self.get_swap(request_id).ok_or_else(|| {
            ClientError::Vault(format!("no swap backup found for request '{request_id}'"))
        })?;
        let receipt = crate::receipt::receipt_from_swap(swap);
        let plain = serde_json::to_string_pretty(&receipt)?;
        let payload = match passphrase.map(str::trim).filter(|p| !p.is_empty()) {
            Some(passphrase) => crate::receipt::encrypt_receipt_json(&plain, passphrase)?,
            None => plain,
        };
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        fs::write(out_path, payload)?;
        Ok(())
    }

    /// Import a portable `.hashwick-receipt` (plain or passphrase-encrypted) and persist its
    /// swap backup in this vault. Encrypted receipts without a passphrase fail with
    /// [`ClientError::PassphraseRequired`].
    pub fn import_receipt_file(
        &mut self,
        in_path: &Path,
        passphrase: Option<&str>,
    ) -> Result<HashwickSwapBackup, ClientError> {
        let raw = fs::read_to_string(in_path).map_err(|error| {
            ClientError::Vault(format!("failed to read {}: {error}", in_path.display()))
        })?;
        let receipt = crate::receipt::parse_receipt(&raw, passphrase)?;
        let swap = crate::receipt::swap_from_receipt(&receipt)?;
        if swap.request_id.trim().is_empty() {
            return Err(ClientError::Vault(
                "receipt is missing requestId".to_string(),
            ));
        }
        self.upsert_swap(swap.clone());
        self.save()?;
        Ok(swap)
    }

    // -------------------------------------------------------------------------------------
    // Creator pins (TOFU)
    // -------------------------------------------------------------------------------------

    /// Pin (or update) a creator identity. Callers should require explicit confirmation before
    /// replacing a mismatching existing pin.
    pub fn pin_creator(
        &mut self,
        creator_id: &str,
        creator_name: &str,
        creator_public_key_hex: &str,
        verified_domain: Option<&str>,
    ) -> Result<PinnedCreator, ClientError> {
        let pk_bytes = hex::decode(creator_public_key_hex.trim()).map_err(|error| {
            ClientError::InvalidInput(format!("invalid creator public key hex: {error}"))
        })?;
        if pk_bytes.is_empty() {
            return Err(ClientError::InvalidInput(
                "creator public key cannot be empty".to_string(),
            ));
        }
        let pinned = PinnedCreator {
            creator_id: creator_id.to_string(),
            creator_name: creator_name.to_string(),
            public_key_sha256: sha256_hex(&pk_bytes),
            verified_domain: verified_domain
                .map(|domain| domain.trim().to_ascii_lowercase())
                .filter(|domain| !domain.is_empty()),
            pinned_at: Utc::now().to_rfc3339(),
        };
        self.data
            .pinned_creators
            .insert(creator_id.to_string(), pinned.clone());
        Ok(pinned)
    }

    /// Compare a creator's current public key with the local TOFU pin.
    pub fn check_pinned_creator(
        &self,
        creator_id: &str,
        creator_public_key_hex: &str,
    ) -> PinCheckResult {
        let Some(pinned) = self.data.pinned_creators.get(creator_id) else {
            return PinCheckResult::NotPinned;
        };
        let actual = match hex::decode(creator_public_key_hex.trim()) {
            Ok(bytes) => sha256_hex(&bytes),
            Err(_) => "invalid-public-key-hex".to_string(),
        };
        if actual == pinned.public_key_sha256 {
            PinCheckResult::Matches
        } else {
            PinCheckResult::Mismatch {
                pinned_sha256: pinned.public_key_sha256.clone(),
                actual_sha256: actual,
            }
        }
    }

    pub fn pinned_creators(&self) -> &BTreeMap<String, PinnedCreator> {
        &self.data.pinned_creators
    }
}

fn normalize_data(mut data: BuyerVaultData) -> BuyerVaultData {
    if data.version == 0 {
        data.version = 1;
    }
    if data.saved_storefronts.is_empty() {
        data.saved_storefronts = BuyerVaultData::default().saved_storefronts;
    }
    data
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}
