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
  exportBuyerVaultBackupAsync: vi.fn(),
  importBuyerVaultBackupAsync: vi.fn(),
}));

vi.mock('../lib/buyerVault', () => ({
  loadBuyerVault: vi.fn(() => mocks.vault),
  exportBuyerVaultBackupAsync: mocks.exportBuyerVaultBackupAsync,
  importBuyerVaultBackupAsync: mocks.importBuyerVaultBackupAsync,
  exportHashwickReceiptAsync: vi.fn(),
  importHashwickReceiptAsync: vi.fn(),
  removeBuyerSwap: vi.fn(),
  setDefaultRefundAddress: vi.fn(() => mocks.vault),
  upsertBuyerSwap: vi.fn(),
}));

vi.mock('../lib/download', () => ({
  downloadJsonFile: vi.fn(),
  downloadBlob: vi.fn(),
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

  it('starts with a single password and two backup actions', () => {
    renderPurchases();

    expect(screen.getByLabelText('Backup password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download backup' })).toBeDisabled();
    expect(screen.getByText('Restore backup')).toBeInTheDocument();
    expect(screen.queryByText(/recovery phrase/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/push|pull|sync slot/i)).not.toBeInTheDocument();
  });

  it('downloads a password-encrypted backup', async () => {
    mocks.exportBuyerVaultBackupAsync.mockResolvedValue({ payload: '{}', swapCount: 2 });
    renderPurchases();

    fireEvent.change(screen.getByLabelText('Backup password'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Download backup' }));

    await waitFor(() => expect(mocks.exportBuyerVaultBackupAsync).toHaveBeenCalledWith('correct horse battery'));
    expect(await screen.findByText(/Backup downloaded \(2 purchases\)/)).toBeInTheDocument();
  });

  it('restores purchases from a backup file without exposing merge details', async () => {
    mocks.importBuyerVaultBackupAsync.mockResolvedValue({ vault: mocks.vault, importedCount: 3 });
    renderPurchases();

    fireEvent.change(screen.getByLabelText('Backup password'), {
      target: { value: 'correct horse battery' },
    });
    const input = screen.getByLabelText(/Restore backup/i);
    expect(input).not.toBeNull();
    const file = new File(['{}'], 'hashwick-purchases.hashwick-backup');
    Object.defineProperty(file, 'text', { value: async () => '{}' });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() =>
      expect(mocks.importBuyerVaultBackupAsync).toHaveBeenCalledWith('{}', 'correct horse battery'),
    );
    expect(await screen.findByText(/Restored 3 purchases/)).toBeInTheDocument();
  });
});
