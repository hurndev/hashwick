import { beforeEach, describe, expect, it } from 'vitest';
import { setActiveChain } from './chainConfig';
import { buyerVaultStorageKey, loadBuyerVault, saveBuyerVault } from './buyerVault';
import {
  loadSellerVault,
  saveSellerVault,
  sellerVaultStorageKey,
  type SellerVault,
} from './sellerVault';

function makeLocalStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeSellerVault(creatorId: string, payoutAddress: string): SellerVault {
  return {
    version: 1,
    creatorName: creatorId,
    verifiedDomain: '',
    payoutAddress,
    identity: {
      creator_id: creatorId,
      creator_id_hash_hex: 'cc'.repeat(32),
      creator_id_prefix_hex: 'dd'.repeat(4),
      public_key_hex: 'aa'.repeat(32),
      secret_key_hex: 'bb'.repeat(32),
    },
    escrowClaimKey: {
      privateKeyHex: '11'.repeat(32),
      publicKeyHex: '02' + '22'.repeat(32),
    },
    catalog: {},
    sessions: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('cross-chain localStorage vault isolation', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'localStorage', {
      value: makeLocalStorageMock(),
      configurable: true,
    });
    setActiveChain('bch', 'chipnet');
  });

  it('isolates BCH and Kaspa seller vaults under distinct scoped keys', () => {
    const bchVault = makeSellerVault('bch-creator', 'bchtest:qqexamplebchaddress');
    const kasVault = makeSellerVault('kas-creator', 'kaspatest:qqexamplekaspaaddress');

    setActiveChain('bch', 'chipnet');
    saveSellerVault(bchVault);

    setActiveChain('kaspa', 'testnet-10');
    expect(loadSellerVault()).toBeNull();
    saveSellerVault(kasVault);

    setActiveChain('bch', 'chipnet');
    expect(loadSellerVault()?.identity.creator_id).toBe('bch-creator');
    expect(loadSellerVault()?.payoutAddress).toBe('bchtest:qqexamplebchaddress');

    setActiveChain('kaspa', 'testnet-10');
    expect(loadSellerVault()?.identity.creator_id).toBe('kas-creator');
    expect(loadSellerVault()?.payoutAddress).toBe('kaspatest:qqexamplekaspaaddress');
  });

  it('refuses to migrate a legacy Kaspa seller vault into BCH (and vice versa)', () => {
    const legacyKasVault = makeSellerVault('kas-legacy', 'kaspa:qqlegacykaspaaddress');
    window.localStorage.setItem('hashwick.seller.vault.v1', JSON.stringify(legacyKasVault));

    setActiveChain('bch', 'chipnet');
    expect(loadSellerVault()).toBeNull();
    expect(window.localStorage.getItem(sellerVaultStorageKey('bch', 'chipnet'))).toBeNull();

    // Still migrates cleanly when opened on Kaspa
    setActiveChain('kaspa', 'testnet-10');
    expect(loadSellerVault()?.identity.creator_id).toBe('kas-legacy');
    expect(window.localStorage.getItem(sellerVaultStorageKey('kaspa', 'testnet-10'))).not.toBeNull();
  });

  it('isolates BCH and Kaspa buyer vaults and blocks cross-chain legacy migration', () => {
    window.localStorage.setItem(
      'hashwick.buyer.vault.v1',
      JSON.stringify({
        version: 1,
        seedHex: 'ab'.repeat(32),
        defaultRefundAddress: 'kaspatest:qqrefundaddress',
        swaps: [],
      }),
    );

    setActiveChain('bch', 'chipnet');
    const bchBuyer = loadBuyerVault();
    expect(bchBuyer.seedHex).not.toBe('ab'.repeat(32));
    expect(bchBuyer.defaultRefundAddress).toBe('');

    setActiveChain('kaspa', 'testnet-10');
    const kasBuyer = loadBuyerVault();
    expect(kasBuyer.seedHex).toBe('ab'.repeat(32));
    expect(kasBuyer.defaultRefundAddress).toBe('kaspatest:qqrefundaddress');

    // Saving on Kaspa never clobbers BCH buyer vault
    saveBuyerVault({ ...kasBuyer, defaultRefundAddress: 'kaspatest:qqnewaddress' });
    expect(window.localStorage.getItem(buyerVaultStorageKey('bch', 'chipnet'))).toContain(
      bchBuyer.seedHex,
    );
  });
});
