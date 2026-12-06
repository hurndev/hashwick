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
    expect(JSON.parse(plain).schema).toBe('hashwick.receipt.v1');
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
