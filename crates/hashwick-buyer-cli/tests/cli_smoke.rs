//! CLI smoke tests for `hashwick-buyer`.

use std::path::PathBuf;
use std::process::Command;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_hashwick-buyer")
}

fn temp_dir(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "hashwick-cli-{label}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn swap_json() -> String {
    serde_json::json!({
        "schema": "hashwick.swap.v1",
        "storefrontUrl": "http://localhost:9999",
        "chain": "bch",
        "network": "chipnet",
        "requestId": "req-cli-1",
        "listingId": "listing-cli-1",
        "creatorId": "creator-cli-1",
        "listingTitle": "CLI Fixture",
        "masterKeyCommitment": "11".repeat(32),
        "buyerKemPubkeyHex": "22".repeat(32),
        "buyerKemSecretKeyHex": "33".repeat(32),
        "buyerEscrowPrivateKeyHex": "44".repeat(32),
        "buyerEscrowPubkeyHex": "55".repeat(33),
        "cancelTokenHex": "66".repeat(32),
        "amountSats": 12345,
        "refundTimeoutBlocks": 12,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z"
    })
    .to_string()
}

/// The same purchase wrapped as a `.hashwick-receipt` (the canonical cross-client format).
fn receipt_json() -> String {
    serde_json::json!({
        "schema": "hashwick.receipt.v1",
        "settlement": "escrow",
        "listingId": "listing-cli-1",
        "listingTitle": "CLI Fixture",
        "creatorId": "creator-cli-1",
        "quantity": 1,
        "unitPriceSats": 12345,
        "amountSats": 12345,
        "txid": "",
        "vout": 0,
        "chain": "bch",
        "network": "chipnet",
        "storefrontUrl": "http://localhost:9999",
        "hMasterHex": "11".repeat(32),
        "mirrors": [],
        "createdAt": "2026-01-01T00:00:00.000Z",
        "swapV1": serde_json::from_str::<serde_json::Value>(&swap_json()).unwrap(),
    })
    .to_string()
}

#[test]
fn help_and_empty_swaps_and_import_export() {
    let output = Command::new(bin())
        .arg("--help")
        .output()
        .expect("run hashwick-buyer --help");
    assert!(
        output.status.success(),
        "help failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("hashwick-buyer"));
    assert!(stdout.contains("buy"));
    assert!(stdout.contains("download-free"));

    let dir = temp_dir("smoke");
    let vault = dir.join("vault.json");

    let output = Command::new(bin())
        .args(["--vault", vault.to_str().unwrap(), "--json", "swaps"])
        .output()
        .expect("run swaps");
    assert!(
        output.status.success(),
        "swaps failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "[]");

    let import_file = dir.join("receipt.json");
    std::fs::write(&import_file, receipt_json()).unwrap();
    let output = Command::new(bin())
        .args([
            "--vault",
            vault.to_str().unwrap(),
            "import-receipt",
            import_file.to_str().unwrap(),
        ])
        .output()
        .expect("run import-receipt");
    assert!(
        output.status.success(),
        "import failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("req-cli-1"));

    let output = Command::new(bin())
        .args(["--vault", vault.to_str().unwrap(), "--json", "swaps"])
        .output()
        .expect("run swaps json");
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("req-cli-1"));
    assert!(stdout.contains("CLI Fixture"));

    let export_file = dir.join("exported.hashwick-receipt");
    let output = Command::new(bin())
        .args([
            "--vault",
            vault.to_str().unwrap(),
            "export-receipt",
            "req-cli-1",
            "--out",
            export_file.to_str().unwrap(),
        ])
        .output()
        .expect("run export-receipt");
    assert!(
        output.status.success(),
        "export failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let exported: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&export_file).unwrap()).unwrap();
    assert_eq!(exported["schema"], "hashwick.receipt.v1");
    assert_eq!(exported["swapV1"]["schema"], "hashwick.swap.v1");
    assert_eq!(exported["swapV1"]["requestId"], "req-cli-1");

    std::fs::remove_dir_all(dir).ok();
}
