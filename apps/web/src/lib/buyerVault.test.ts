import { describe, expect, it, beforeEach } from 'vitest';
import {
  deriveBuyerLibrarySyncCredentials,
  exportBuyerVaultBackupAsync,
  exportHashwickReceiptAsync,
  generateBuyerRecoveryMnemonic,
  importBuyerVaultBackupAsync,
  importHashwickReceiptAsync,
  loadBuyerVault,
  upsertBuyerSwap,
  restoreBuyerVaultFromMnemonic,
  type StoredBuyerSwap,
} from './buyerVault';

const SAMPLE_SWAP: StoredBuyerSwap = {
  id: 'swap-001',
  listingId: 'ambient-tape-01',
  listingTitle: 'Ambient Tape 01',
  creatorId: 'hwk1testcreator',
  creatorName: 'Tape Artist',
  category: 'Music',
  quantity: 2,
  settlement: 'escrow',
  priceSats: 20_000,
  priceBch: 0.0002,
  fulfillmentKind: 'instant',
  offerId: 'offer-001',
  kMasterHex: 'aa'.repeat(32),
  daemonEndpoint: null,
  escrowAddress: 'bchtest:p00000000000000000000000000000000000000000',
  buyerPrivKeyHex: '11'.repeat(32),
  buyerPubKeyHex: '02' + '22'.repeat(32),
  sellerPubKeyHex: '03' + '33'.repeat(32),
  hashLockHex: '44'.repeat(32),
  wrappedKeyHex: '55'.repeat(32),
  hMasterHex: '66'.repeat(32),
  refundTimeoutBlocks: 2,
  ciphertextUrl: 'https://example.com/blobs/abc',
  ciphertextSha256: '77'.repeat(32),
  fileSize: '12 MB',
  formatSummary: 'FLAC',
  fundTxId: '88'.repeat(32),
  fundVout: 0,
  status: 'unlocked',
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

describe('buyerVault Phase 1.5 backups & 12-word recovery', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => store.set(key, val),
        removeItem: (key: string) => store.delete(key),
        clear: () => store.clear(),
      },
    });
  });

  it('round-trips plain and passphrase-encrypted .hashwick-receipt files', async () => {
    const plain = await exportHashwickReceiptAsync(SAMPLE_SWAP);
    const plainObj = JSON.parse(plain);
    expect(plainObj.schema).toBe('hashwick.receipt.v1');
    // Cross-client header + canonical payload: every receipt is self-describing and the
    // desktop/CLI clients can restore from it.
    expect(plainObj.chain).toBe('bch');
    expect(plainObj.network).toBe('chipnet');
    expect(plainObj.storefrontUrl).toBe('http://127.0.0.1:4787');
    expect(plainObj.swapV1.schema).toBe('hashwick.swap.v1');
    expect(plainObj.swapV1.buyerKemSecretKeyHex).toBe('');
    expect(plainObj.swapV1.masterKeyCommitment).toBe(SAMPLE_SWAP.hMasterHex);
    expect(plainObj.swapV1.escrowTxId).toBe(SAMPLE_SWAP.fundTxId);
    const importedPlain = await importHashwickReceiptAsync(plain);
    expect(importedPlain.listingId).toBe(SAMPLE_SWAP.listingId);
    expect(importedPlain.kMasterHex).toBe(SAMPLE_SWAP.kMasterHex);
    expect(importedPlain.quantity).toBe(2);

    const encrypted = await exportHashwickReceiptAsync(SAMPLE_SWAP, 'correct horse battery');
    const encObj = JSON.parse(encrypted);
    expect(encObj.schema).toBe('hashwick.receipt.encrypted.v1');
    expect(encrypted).not.toContain(SAMPLE_SWAP.kMasterHex!);

    await expect(importHashwickReceiptAsync(encrypted)).rejects.toThrow('PASSPHRASE_REQUIRED');
    await expect(importHashwickReceiptAsync(encrypted, 'wrong pass')).rejects.toThrow(
      /Incorrect passphrase/,
    );
    const importedEnc = await importHashwickReceiptAsync(encrypted, 'correct horse battery');
    expect(importedEnc.kMasterHex).toBe(SAMPLE_SWAP.kMasterHex);
  });

  it('rejects receipts from a different blockchain or network', async () => {
    const plain = await exportHashwickReceiptAsync(SAMPLE_SWAP);
    const before = loadBuyerVault().swaps.length;

    // Kaspa receipt (header + embedded swap both retargeted) into the BCH vault.
    const kaspa = JSON.parse(plain);
    kaspa.chain = 'kaspa';
    kaspa.network = 'testnet-10';
    kaspa.swapV1.chain = 'kaspa';
    kaspa.swapV1.network = 'testnet-10';
    await expect(importHashwickReceiptAsync(JSON.stringify(kaspa))).rejects.toThrow(
      /matching storefront/,
    );

    // Header-only mismatch (no embedded swap to agree with) is also rejected.
    const headerOnly = JSON.parse(plain);
    headerOnly.chain = 'kaspa';
    headerOnly.network = 'testnet-10';
    delete headerOnly.swapV1;
    delete headerOnly.swap;
    await expect(importHashwickReceiptAsync(JSON.stringify(headerOnly))).rejects.toThrow(
      /matching storefront/,
    );

    // Header disagreeing with the embedded swap is invalid outright.
    const disagreeing = JSON.parse(plain);
    disagreeing.chain = 'kaspa';
    disagreeing.network = 'testnet-10';
    await expect(importHashwickReceiptAsync(JSON.stringify(disagreeing))).rejects.toThrow(
      /disagree on chain/,
    );

    // Same chain, wrong network (BCH mainnet receipt on chipnet) is rejected.
    const mainnet = JSON.parse(plain);
    mainnet.network = 'mainnet';
    mainnet.swapV1.network = 'mainnet';
    await expect(importHashwickReceiptAsync(JSON.stringify(mainnet))).rejects.toThrow(
      /matching storefront/,
    );

    // Nothing was imported by any of the rejected attempts.
    expect(loadBuyerVault().swaps.length).toBe(before);
  });

  it('restores desktop receipts carrying only the canonical swapV1 payload', async () => {
    // What the desktop client writes: receipt header + swapV1, no web-shaped `swap` record.
    const desktopReceipt = JSON.stringify({
      schema: 'hashwick.receipt.v1',
      settlement: 'escrow',
      listingId: 'desktop-listing',
      listingTitle: 'Desktop Album',
      creatorId: 'hwk1desk',
      quantity: 1,
      unitPriceSats: 25_000,
      amountSats: 25_000,
      txid: 'ff'.repeat(32),
      vout: 0,
      chain: 'bch',
      network: 'chipnet',
      storefrontUrl: 'http://127.0.0.1:4787',
      kMasterHex: 'ab'.repeat(32),
      hMasterHex: 'cd'.repeat(32),
      mirrors: [],
      createdAt: '2026-12-09T00:00:00.000Z',
      swapV1: {
        schema: 'hashwick.swap.v1',
        storefrontUrl: 'http://127.0.0.1:4787',
        chain: 'bch',
        network: 'chipnet',
        requestId: 'desk-req-001',
        listingId: 'desktop-listing',
        creatorId: 'hwk1desk',
        listingTitle: 'Desktop Album',
        masterKeyCommitment: 'cd'.repeat(32),
        buyerKemPubkeyHex: '01'.repeat(32),
        buyerKemSecretKeyHex: '02'.repeat(32),
        buyerEscrowPrivateKeyHex: '03'.repeat(32),
        buyerEscrowPubkeyHex: '04'.repeat(32),
        cancelTokenHex: '05'.repeat(32),
        signedOffer: null,
        escrowAddress: 'bchtest:p000000000000000000000000000000000',
        escrowTxId: 'ff'.repeat(32),
        escrowVout: 0,
        amountSats: 25_000,
        refundTimeoutBlocks: 48,
        claimTxId: null,
        preimageTHex: null,
        kMasterHex: 'ab'.repeat(32),
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
    });
    const imported = await importHashwickReceiptAsync(desktopReceipt);
    expect(imported.listingId).toBe('desktop-listing');
    expect(imported.status).toBe('unlocked');
    expect(imported.requestId).toBe('desk-req-001');
    expect(imported.buyerPrivKeyHex).toBe('03'.repeat(32));
    expect(imported.buyerKemDecapsKeyHex).toBe('02'.repeat(32));
    expect(imported.kMasterHex).toBe('ab'.repeat(32));
    expect(imported.escrowAddress).toBe('bchtest:p000000000000000000000000000000000');
  });

  it('round-trips a password-encrypted whole-vault backup and merges without data loss', async () => {
    upsertBuyerSwap(SAMPLE_SWAP);
    const exported = await exportBuyerVaultBackupAsync('correct horse battery');
    expect(exported.swapCount).toBe(1);
    expect(JSON.parse(exported.payload).schema).toBe('hashwick.buyer-backup.encrypted.v1');
    expect(exported.payload).not.toContain(SAMPLE_SWAP.kMasterHex!);
    await expect(importBuyerVaultBackupAsync(exported.payload, 'wrong pass')).rejects.toThrow(
      /Incorrect password/,
    );

    window.localStorage.clear();
    const restored = await importBuyerVaultBackupAsync(exported.payload, 'correct horse battery');
    expect(restored.importedCount).toBe(1);
    expect(restored.vault.swaps[0].kMasterHex).toBe(SAMPLE_SWAP.kMasterHex);

    upsertBuyerSwap({ ...SAMPLE_SWAP, id: 'local-only-purchase', listingId: 'local-only' });
    const merged = await importBuyerVaultBackupAsync(exported.payload, 'correct horse battery');
    expect(merged.importedCount).toBe(0);
    expect(merged.vault.swaps.map((swap) => swap.id)).toContain('local-only-purchase');
    expect(merged.vault.swaps).toHaveLength(2);
  });

  it('generates and deterministically restores a 12-word BIP39 seed and sync slot', async () => {
    const generated = await generateBuyerRecoveryMnemonic();
    expect(generated.mnemonic?.split(' ').length).toBe(12);
    const creds1 = await deriveBuyerLibrarySyncCredentials(generated.seedHex);

    window.localStorage.clear();
    const restored = await restoreBuyerVaultFromMnemonic(generated.mnemonic!);
    expect(restored.seedHex).toBe(generated.seedHex);
    expect(loadBuyerVault().seedHex).toBe(generated.seedHex);

    const creds2 = await deriveBuyerLibrarySyncCredentials(restored.seedHex);
    expect(creds2.slotId).toBe(creds1.slotId);
    expect(creds2.authToken).toBe(creds1.authToken);

    await expect(restoreBuyerVaultFromMnemonic('not a valid twelve word mnemonic')).rejects.toThrow(
      /Invalid 12-word/,
    );
  });
});
