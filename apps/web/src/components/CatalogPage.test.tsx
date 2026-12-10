import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CatalogPage } from './CatalogPage';
import type { FulfillmentInfo, Listing } from '../data/catalog';

const instantFulfillment: FulfillmentInfo = {
  kind: 'instant',
  badgeLabel: 'Instant',
  headline: 'Automatic delivery',
  explanation: 'Instant delivery.',
  typicalWait: '~5 seconds',
  refundAfterLabel: '2 blocks (~20 min)',
  refundTimeoutBlocks: 2,
  usesServer: true,
};

const manualFulfillment: FulfillmentInfo = {
  kind: 'manual',
  badgeLabel: 'Manual',
  headline: 'Manual delivery',
  explanation: 'Manual delivery.',
  typicalWait: '~6 hours',
  refundAfterLabel: '48 hours',
  refundTimeoutBlocks: 288,
  usesServer: false,
};

function listing(overrides: Partial<Listing>): Listing {
  return {
    id: 'listing-1',
    title: 'First Listing',
    subtitle: 'A release',
    category: 'Music',
    creatorName: 'Creator',
    creatorId: 'hwk1creator',
    verifiedDomain: null,
    priceBch: 0.01,
    priceUsd: 4,
    fileSize: '1 MB',
    formatSummary: 'FLAC',
    fulfillment: instantFulfillment,
    publishedAt: '2026-01-01',
    description: 'Description',
    contents: ['file.flac'],
    protocol: {
      ciphertextHash: 'a'.repeat(64),
      masterKeyCommitment: 'b'.repeat(64),
      ipfsCid: 'https://example.test/archive',
      anchorTxId: 'c'.repeat(64),
      daemonEndpoint: null,
      pqSignatureAlg: 'ML-DSA-65',
      zkProofSystem: 'SHA256-STARK (FRI)',
      escrowScript: 'OP_SHA256 + CSV',
    },
    ...overrides,
  };
}

const noop = vi.fn();

type CatalogOverrides = {
  loading?: boolean;
  listingsLoaded?: boolean;
  listingsStale?: boolean;
  listingsError?: string | null;
  searchQuery?: string;
  onRetry?: () => void;
  onOpenSeller?: () => void;
};

function renderCatalog(catalog: Listing[], overrides: CatalogOverrides = {}) {
  return render(
    <CatalogPage
      catalog={catalog}
      loading={overrides.loading}
      listingsLoaded={overrides.listingsLoaded}
      listingsStale={overrides.listingsStale}
      listingsError={overrides.listingsError}
      onRetry={overrides.onRetry}
      searchQuery={overrides.searchQuery ?? ''}
      onSearchChange={noop}
      onOpenListing={noop}
      onOpenCreator={noop}
      onOpenHowItWorks={noop}
      onOpenAbout={noop}
      onOpenPublish={noop}
      onOpenSeller={overrides.onOpenSeller ?? noop}
    />,
  );
}

describe('CatalogPage', () => {
  it('shows every category without horizontal scrolling', () => {
    renderCatalog([listing({ title: 'First Listing', featured: true })]);
    for (const category of [
      'All',
      'Music',
      'Books & Zines',
      'Software',
      'Datasets',
      'Audio & Samples',
      'Video',
      'Other',
    ]) {
      expect(screen.getByRole('button', { name: category })).toBeVisible();
    }
  });

  it('filters the catalog from the category buttons', () => {
    renderCatalog([
      listing({ id: 'music', title: 'Music Release', category: 'Music', featured: true }),
      listing({
        id: 'software',
        title: 'Software Release',
        category: 'Software',
        fulfillment: manualFulfillment,
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Software' }));

    expect(screen.getByText('Software Release')).toBeInTheDocument();
    expect(screen.queryByText('Music Release')).not.toBeInTheDocument();
  });

  it('opens the filter menu and applies the instant filter', () => {
    renderCatalog([
      listing({ id: 'instant', title: 'Instant Release', featured: true }),
      listing({
        id: 'manual',
        title: 'Manual Release',
        category: 'Software',
        fulfillment: manualFulfillment,
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: /Filter/ }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Instant delivery/ }));

    expect(screen.getByText('Instant Release')).toBeInTheDocument();
    expect(screen.queryByText('Manual Release')).not.toBeInTheDocument();
  });

  it('features the latest instant listing, falling back to the latest overall', () => {
    const { container } = renderCatalog([
      listing({
        id: 'manual-newest',
        title: 'Manual Newest',
        fulfillment: manualFulfillment,
      }),
      listing({ id: 'instant-older', title: 'Instant Older' }),
    ]);

    const spotlight = container.querySelector('article[aria-label^="View "]');
    expect(spotlight?.getAttribute('aria-label')).toBe('View Instant Older');
  });

  it('falls back to the latest listing when none are instant', () => {
    const { container } = renderCatalog([
      listing({
        id: 'manual-1',
        title: 'Manual First',
        fulfillment: manualFulfillment,
      }),
      listing({
        id: 'manual-2',
        title: 'Manual Second',
        fulfillment: manualFulfillment,
      }),
    ]);

    const spotlight = container.querySelector('article[aria-label^="View "]');
    expect(spotlight?.getAttribute('aria-label')).toBe('View Manual First');
  });

  it('keeps the featured listing when delivery speeds change after load', () => {
    const manualNewest = listing({
      id: 'manual-newest',
      title: 'Manual Newest',
      fulfillment: manualFulfillment,
    });
    const instantOlder = listing({ id: 'instant-older', title: 'Instant Older' });
    const { container, rerender } = renderCatalog([manualNewest, instantOlder]);

    expect(
      container.querySelector('article[aria-label^="View "]')?.getAttribute('aria-label'),
    ).toBe('View Instant Older');

    rerender(
      <CatalogPage
        catalog={[
          listing({ id: 'manual-newest', title: 'Manual Newest' }),
          listing({
            id: 'instant-older',
            title: 'Instant Older',
            fulfillment: manualFulfillment,
          }),
        ]}
        searchQuery=""
        onSearchChange={noop}
        onOpenListing={noop}
        onOpenCreator={noop}
        onOpenHowItWorks={noop}
        onOpenAbout={noop}
        onOpenPublish={noop}
        onOpenSeller={noop}
      />,
    );

    expect(
      container.querySelector('article[aria-label^="View "]')?.getAttribute('aria-label'),
    ).toBe('View Instant Older');
  });

  it('renders an honest empty storefront instead of demo listings', () => {
    renderCatalog([]);
    expect(screen.getByText('No listings yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add listing/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /List your own/ })).not.toBeInTheDocument();
  });

  it('adds a List your own card that opens the seller page', () => {
    const onOpenSeller = vi.fn();
    renderCatalog([listing({ title: 'First Listing', featured: true })], { onOpenSeller });

    const card = screen.getByRole('button', { name: /List your own/ });
    expect(card).toBeVisible();

    fireEvent.click(card);
    expect(onOpenSeller).toHaveBeenCalledTimes(1);
  });

  it('keeps showing loading until the first successful catalog fetch', () => {
    renderCatalog([], { loading: true, listingsLoaded: false });

    expect(screen.getByText('Loading listings…')).toBeInTheDocument();
    expect(screen.queryByText('No listings yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Storefront unreachable')).not.toBeInTheDocument();
  });

  it('renders an unreachable storefront with retry when the first fetch failed', () => {
    const onRetry = vi.fn();
    renderCatalog([], {
      loading: false,
      listingsLoaded: false,
      listingsStale: true,
      listingsError: 'Listing fetch timed out',
      onRetry,
    });

    expect(screen.getByText('Storefront unreachable')).toBeInTheDocument();
    expect(screen.getByText(/Listing fetch timed out/)).toBeInTheDocument();
    expect(screen.queryByText('No listings yet')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows a stale banner when a refresh fails after a successful load', () => {
    renderCatalog([listing({ title: 'First Listing', featured: true })], {
      listingsLoaded: true,
      listingsStale: true,
    });

    expect(screen.getByRole('status')).toHaveTextContent(/showing the last known catalog/i);
    expect(screen.getByText('First Listing')).toBeInTheDocument();
  });

  it('leaves the filtered-empty state unchanged', () => {
    renderCatalog([listing({ title: 'First Listing', featured: true })], {
      listingsLoaded: true,
      searchQuery: 'nothing matches this',
    });

    expect(screen.getByText('No listings match those filters.')).toBeInTheDocument();
    expect(screen.queryByText('No listings yet')).not.toBeInTheDocument();
  });
});
