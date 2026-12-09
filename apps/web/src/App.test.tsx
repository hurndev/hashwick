import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { bchWalletConnector } from './lib/walletConnector';
import { kaspaWalletConnector } from './lib/kaspaWalletConnector';

const { fetchLiveListingsMock } = vi.hoisted(() => ({
  fetchLiveListingsMock: vi.fn(),
}));

vi.mock('./lib/liveApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/liveApi')>();
  return {
    ...actual,
    fetchLiveWalletStatus: vi.fn(async () => null),
    fetchChainStatus: vi.fn(async () => null),
    fetchIndexerInfoLive: vi.fn(async () => null),
    fetchLiveListings: fetchLiveListingsMock,
    fetchLiveRequests: vi.fn(async () => ({ ok: true, requests: [] })),
    fetchFiatRatesLive: vi.fn(async () => ({
      bchPerCurrency: { USD: 0, EUR: 0, GBP: 0 },
      updatedAt: new Date(0).toISOString(),
      source: 'test',
    })),
    fetchListingByIdLive: vi.fn(async () => null),
    getCachedUsdPerCoin: vi.fn(() => undefined),
  };
});

describe('App listing deep links', () => {
  beforeEach(() => {
    fetchLiveListingsMock.mockReset();
    window.history.replaceState(null, '', '#/listing/unknown-listing');
    vi.spyOn(bchWalletConnector, 'getState').mockReturnValue(null);
    vi.spyOn(bchWalletConnector, 'subscribe').mockReturnValue(() => undefined);
    vi.spyOn(bchWalletConnector, 'tryRestoreSession').mockResolvedValue(null);
    vi.spyOn(kaspaWalletConnector, 'getState').mockReturnValue(null);
    vi.spyOn(kaspaWalletConnector, 'subscribe').mockReturnValue(() => undefined);
    vi.spyOn(kaspaWalletConnector, 'tryRestoreSession').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '#/');
  });

  it('shows the storefront-unreachable state, not "Listing not found", when listings never loaded', async () => {
    fetchLiveListingsMock.mockResolvedValue({ ok: false, error: 'Listing fetch timed out' });

    render(<App />);

    expect(await screen.findByText('Storefront unreachable')).toBeInTheDocument();
    expect(screen.getByText(/Listing fetch timed out/)).toBeInTheDocument();
    expect(screen.queryByText('Listing not found')).not.toBeInTheDocument();
  });

  it('keeps the existing "Listing not found" state when listings loaded but the id is absent', async () => {
    fetchLiveListingsMock.mockResolvedValue({ ok: true, listings: [] });

    render(<App />);

    expect(await screen.findByText('Listing not found')).toBeInTheDocument();
    expect(screen.queryByText('Storefront unreachable')).not.toBeInTheDocument();
  });
});
