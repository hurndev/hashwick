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

function renderCatalog(catalog: Listing[], onOpenSeller = vi.fn()) {
  return render(
    <CatalogPage
      catalog={catalog}
      searchQuery=""
      onSearchChange={noop}
      onOpenListing={noop}
      onOpenCreator={noop}
      onOpenHowItWorks={noop}
      onOpenAbout={noop}
      onOpenPublish={noop}
      onOpenSeller={onOpenSeller}
    />,
  );
}

describe('CatalogPage', () => {
  it('shows every category without horizontal scrolling', () => {
    renderCatalog([listing({ title: 'First Listing', featured: true })]);
    for (const category of ['All', 'Music', 'Books & Zines', 'Software', 'Datasets', 'Audio & Samples']) {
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

  it('renders an honest empty storefront instead of demo listings', () => {
    renderCatalog([]);
    expect(screen.getByText('No listings yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add listing/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /List your own/ })).not.toBeInTheDocument();
  });

  it('adds a List your own card that opens the seller page', () => {
    const onOpenSeller = vi.fn();
    renderCatalog([listing({ title: 'First Listing', featured: true })], onOpenSeller);

    const card = screen.getByRole('button', { name: /List your own/ });
    expect(card).toBeVisible();

    fireEvent.click(card);
    expect(onOpenSeller).toHaveBeenCalledTimes(1);
  });
});
