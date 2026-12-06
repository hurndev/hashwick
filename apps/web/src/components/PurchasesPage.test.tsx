import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PurchasesPage } from './PurchasesPage';

const mocks = vi.hoisted(() => ({
  vault: {
    version: 1,
    seedHex: 'a'.repeat(64),
    defaultRefundAddress: '',
    swaps: [],
    mnemonic: undefined as string | undefined,
  },
  generateBuyerRecoveryMnemonic: vi.fn(),
  pushEncryptedBuyerLibrary: vi.fn(),
  pullEncryptedBuyerLibrary: vi.fn(),
}));

vi.mock('../lib/buyerVault', () => ({
  loadBuyerVault: vi.fn(() => mocks.vault),
  generateBuyerRecoveryMnemonic: mocks.generateBuyerRecoveryMnemonic,
  pushEncryptedBuyerLibrary: mocks.pushEncryptedBuyerLibrary,
  pullEncryptedBuyerLibrary: mocks.pullEncryptedBuyerLibrary,
  restoreBuyerVaultFromMnemonic: vi.fn(),
  exportHashwickReceiptAsync: vi.fn(),
  importHashwickReceiptAsync: vi.fn(),
  removeBuyerSwap: vi.fn(),
  setDefaultRefundAddress: vi.fn(() => mocks.vault),
  upsertBuyerSwap: vi.fn(),
}));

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

describe('PurchasesPage backups', () => {
  beforeEach(() => {
    mocks.vault.mnemonic = undefined;
    mocks.vault.swaps = [];
    vi.clearAllMocks();
  });

  it('starts with one clear recovery action', async () => {
    mocks.generateBuyerRecoveryMnemonic.mockImplementation(async () => ({
      ...mocks.vault,
      mnemonic: 'one two three four five six seven eight nine ten eleven twelve',
    }));
    renderPurchases();

    expect(screen.getByRole('button', { name: 'Create recovery phrase' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back up purchases' })).toBeDisabled();
    expect(screen.queryByText('Push sync')).not.toBeInTheDocument();
    expect(screen.queryByText('Pull sync')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Create recovery phrase' }));
    expect(await screen.findByText('Recovery phrase created')).toBeInTheDocument();
  });

  it('reveals the phrase and keeps advanced restore options out of the way', () => {
    mocks.vault.mnemonic = 'one two three four five six seven eight nine ten eleven twelve';
    renderPurchases();

    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText(mocks.vault.mnemonic)).toBeVisible();

    expect(screen.queryByLabelText('Your 12-word recovery phrase')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore on this device' }));
    expect(screen.getByLabelText('Your 12-word recovery phrase')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Restore purchases' })).toBeEnabled();
  });

  it('backs up purchases with a plain-language confirmation', async () => {
    mocks.vault.mnemonic = 'one two three four five six seven eight nine ten eleven twelve';
    mocks.pushEncryptedBuyerLibrary.mockResolvedValue({ swapCount: 2, slotId: 'private-slot' });
    renderPurchases();

    fireEvent.click(screen.getByRole('button', { name: 'Back up purchases' }));

    await waitFor(() => expect(mocks.pushEncryptedBuyerLibrary).toHaveBeenCalledOnce());
    expect(await screen.findByText(/Backed up 2 purchases/)).toBeInTheDocument();
    expect(screen.queryByText(/private-slot/)).not.toBeInTheDocument();
  });
});
