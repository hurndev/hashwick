//! Reusable blocking buyer SDK for Hashwick: verified storefront client, local vault, and
//! trust-minimized swap/download/refund workflows.
//!
//! The crate uses `reqwest::blocking` with rustls so it has no OpenSSL system dependency and is
//! safe to drive from CLI processes or GUI background worker threads.

pub mod error;
pub mod reassemble;
pub mod receipt;
pub mod samples;
pub mod storefront;
pub mod vault;
pub mod workflow;

pub use error::ClientError;
pub use receipt::{
    encrypt_receipt_json, parse_receipt, receipt_from_swap, swap_from_receipt,
    swap_from_receipt_for_chain, validate_receipt_chain,
};
pub use hashwick_protocol::{
    FulfillmentMode, HashwickChain, HashwickNetwork, HashwickSwapBackup, IndexerInfo,
    PurchaseRequestRecord, PurchaseRequestStatus, SignedCreatorProfile, SWAP_BACKUP_SCHEMA,
};
pub use reassemble::{reassemble_random_sampling, ReassembledFile};
pub use samples::{
    verify_random_samples, RandomSamplesResponse, VerifiedRandomSample, VerifiedRandomSamples,
};
pub use storefront::{
    normalize_storefront_url, BroadcastPayload, ChainHelper, ChainStatusResponse, ChainUtxo,
    CreatePurchaseRequest, CreatePurchaseResponse, EscrowChainStatus, ListListingsQuery,
    ListingSort, StorefrontClient, SubmitFundingPayload, VerifiedListing, VerifiedListingsPage,
};
pub use vault::{BuyerVault, BuyerVaultData, PinCheckResult, PinnedCreator};
pub use workflow::{
    download_and_decrypt_listing, download_and_decrypt_listing_with_progress, execute_refund,
    start_purchase, sync_swap, DecryptedOutput, RefundExecutionResult, StartPurchaseOptions,
    SwapSyncUpdate,
};
