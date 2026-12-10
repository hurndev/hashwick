import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PurchasesPage } from './PurchasesPage';
import type { StoredBuyerSwap } from '../lib/buyerVault';

const mocks = vi.hoisted(() => ({
  vault: {
    version: 1,
    seedHex: 'a'.repeat(64),
    defaultRefundAddress: '',
    swaps: [] as StoredBuyerSwap[],
    mnemonic: undefined as string | undefined,
  },
  hashLockHex: 'ff'.repeat(32),
  upsertBuyerSwap: vi.fn(),
  fetchEscrowStatusLive: vi.fn(),
  claimRefundLive: vi.fn(),
  extractPreimageLive: vi.fn(),
  fetchEscrowUtxosLive: vi.fn(async () => []),
  fetchPurchaseRequestLive: vi.fn(async () => null),
  cancelPurchaseRequestLive: vi.fn(),
  unwrapKey: vi.fn(async () => '44'.repeat(32)),
  sha256HexBrowser: vi.fn(async () => mocks.hashLockHex),
}));

vi.mock('../lib/buyerVault', () => ({
  loadBuyerVault: vi.fn(() => mocks.vault),
  upsertBuyerSwap: mocks.upsertBuyerSwap,
  removeBuyerSwap: vi.fn(),
  setDefaultRefundAddress: vi.fn(() => mocks.vault),
  exportBuyerVaultBackupAsync: vi.fn(),
  exportHashwickReceiptAsync: vi.fn(),
  importBuyerVaultBackupAsync: vi.fn(),
  importHashwickReceiptAsync: vi.fn(),
}));

vi.mock('../lib/liveApi', () => ({
  cancelPurchaseRequestLive: mocks.cancelPurchaseRequestLive,
  claimRefundLive: mocks.claimRefundLive,
  extractPreimageLive: mocks.extractPreimageLive,
  fetchEscrowStatusLive: mocks.fetchEscrowStatusLive,
  fetchEscrowUtxosLive: mocks.fetchEscrowUtxosLive,
  fetchPurchaseRequestLive: mocks.fetchPurchaseRequestLive,
}));

vi.mock('../lib/wasmCrypto', () => ({
  wasmCrypto: { unwrapKey: mocks.unwrapKey },
  hexToBytes: (hex: string) => new Uint8Array(Buffer.from(hex, 'hex')),
}));

vi.mock('../lib/sellerVaultStorage', () => ({
  sha256HexBrowser: mocks.sha256HexBrowser,
}));

vi.mock('../lib/download', () => ({
  downloadJsonFile: vi.fn(),
  downloadBlob: vi.fn(),
}));

function makeSwap(overrides: Partial<StoredBuyerSwap> = {}): StoredBuyerSwap {
  return {
    id: 'req-claim',
    listingId: 'listing-1',
    listingTitle: 'Claimable listing',
    creatorName: 'Creator',
    category: 'Software',
    priceSats: 10_000,
    priceBch: 0.0001,
    fulfillmentKind: 'manual',
    requestId: 'req-claim',
    offerId: 'offer-1',
    daemonEndpoint: null,
    escrowAddress: 'bchtest:qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
    buyerPrivKeyHex: '11'.repeat(32),
    buyerPubKeyHex: '22'.repeat(32),
    sellerPubKeyHex: '33'.repeat(32),
    hashLockHex: mocks.hashLockHex,
    wrappedKeyHex: 'aa'.repeat(32),
    hMasterHex: 'bb'.repeat(32),
    refundTimeoutBlocks: 10,
    ciphertextUrl: 'https://example.test/c',
    ciphertextSha256: 'cc'.repeat(32),
    fileSize: '1',
    formatSummary: 'ZIP',
    fundTxId: 'dd'.repeat(32),
    status: 'settling',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function renderPurchases() {
  return render(
    <PurchasesPage
      hasDevWallet={false}
      onResumeSwap={vi.fn()}
      onVaultChange={vi.fn()}
      onRefreshLive={vi.fn(async () => undefined)}
      onBack={vi.fn()}
    />,
  );
}

function nonClaimStatus(canRefund: boolean) {
  return {
    blockHeight: 100,
    confirmations: canRefund ? 10 : 2,
    blocksRemaining: canRefund ? 0 : 8,
    canRefund,
    spent: false,
    utxos: [{ txid: 'dd'.repeat(32), vout: 0, satoshis: 10_000 }],
  };
}

function claimStatus(overrides: Record<string, unknown> = {}) {
  return {
    blockHeight: 100,
    confirmations: 3,
    blocksRemaining: 7,
    canRefund: false,
    spent: true,
    claimPending: true,
    claimTxId: 'ab'.repeat(32),
    preimageHex: null,
    utxos: [],
    ...overrides,
  };
}

describe('PurchasesPage seller-claim guard', () => {
  beforeEach(() => {
    mocks.vault.swaps = [];
    mocks.hashLockHex = 'ff'.repeat(32);
    mocks.sha256HexBrowser.mockResolvedValue(mocks.hashLockHex);
    vi.clearAllMocks();
  });

  it('hides the refund action and recovers the key when the indexer reports a claim', async () => {
    mocks.vault.swaps = [makeSwap()];
    mocks.fetchEscrowStatusLive.mockResolvedValueOnce(
      claimStatus({ preimageHex: 'cd'.repeat(32) }),
    );

    renderPurchases();
    fireEvent.click(await screen.findByRole('button', { name: /Check On-Chain Status/i }));

    await waitFor(() =>
      expect(mocks.upsertBuyerSwap).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'unlocked', kMasterHex: '44'.repeat(32) }),
      ),
    );
    expect(await screen.findByText(/Seller claim detected \(pending\)/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Claim Unilateral Refund/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Recover Decryption Key/i })).toBeInTheDocument();
  });

  it('extracts the preimage when the indexer only reports the claim txid', async () => {
    mocks.vault.swaps = [makeSwap()];
    mocks.extractPreimageLive.mockResolvedValue('cd'.repeat(32));
    mocks.fetchEscrowStatusLive.mockResolvedValueOnce(claimStatus());

    renderPurchases();
    fireEvent.click(await screen.findByRole('button', { name: /Check On-Chain Status/i }));

    await waitFor(() =>
      expect(mocks.extractPreimageLive).toHaveBeenCalledWith({
        claimTxId: 'ab'.repeat(32),
        hashLockHex: mocks.hashLockHex,
      }),
    );
    await waitFor(() =>
      expect(mocks.upsertBuyerSwap).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'unlocked', preimageTHex: 'cd'.repeat(32) }),
      ),
    );
  });

  it('refuses to broadcast a refund when a fresh status check detects a claim', async () => {
    mocks.vault.swaps = [makeSwap()];
    mocks.fetchEscrowStatusLive
      .mockResolvedValueOnce(nonClaimStatus(true))
      .mockResolvedValueOnce(claimStatus({ preimageHex: 'cd'.repeat(32) }));

    renderPurchases();
    fireEvent.click(await screen.findByRole('button', { name: /Check On-Chain Status/i }));
    expect(await screen.findByText(/ready to refund/i)).toBeInTheDocument();
    const refundButton = screen.getByRole('button', { name: /Claim Unilateral Refund/i });

    fireEvent.click(refundButton);

    expect(await screen.findByText(/Seller claimed/i)).toBeInTheDocument();
    expect(mocks.claimRefundLive).not.toHaveBeenCalled();
  });

  it('keeps the refund flow unchanged against an old indexer without claim fields', async () => {
    mocks.vault.swaps = [makeSwap()];
    mocks.fetchEscrowStatusLive.mockResolvedValueOnce(nonClaimStatus(true));

    renderPurchases();
    fireEvent.click(await screen.findByRole('button', { name: /Check On-Chain Status/i }));

    expect(await screen.findByText(/ready to refund/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Claim Unilateral Refund/i })).not.toBeDisabled();
    expect(screen.queryByText(/Seller claim detected/i)).toBeNull();
  });
});
