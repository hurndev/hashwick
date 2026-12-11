import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LivePurchaseRequest } from '../lib/liveApi';
import type { RemoteSignedListingRow } from '../lib/liveApi';
import { clearSellerFundingNoticeCache } from '../lib/sellerSales';
import { SellerDashboardPage } from './SellerDashboardPage';

vi.mock('../lib/useSellerPresence', () => ({
  useSellerPresence: () => ({
    advertising: false,
    online: false,
    listingsUpdated: 0,
    lastHeartbeatAt: null,
    error: null,
    restoredFromInactivity: null,
    dismissRestoredNotice: vi.fn(),
  }),
}));

vi.mock('../lib/useSellerRandomSampleReveals', () => ({
  useSellerRandomSampleReveals: () => ({}),
}));

vi.mock('../lib/useSellerAutoFulfilment', () => ({
  useSellerAutoFulfilment: () => ({
    entries: [],
    working: [],
    errors: [],
    blocked: [],
    done: [],
    retry: vi.fn(),
  }),
}));

vi.mock('./SellerVaultCard', () => ({
  SellerVaultCard: () => <div data-testid="seller-vault-card" />,
}));

vi.mock('../lib/walletConnector', () => ({
  bchWalletConnector: {
    getReceiveXpub: () => null,
    anchorListingWithConnectedWallet: vi.fn(),
    sendDirectPaymentWithConnectedWallet: vi.fn(),
  },
}));

vi.mock('../lib/liveApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/liveApi')>();
  return {
    ...actual,
    INDEXER_URL: 'http://127.0.0.1:4789',
    fetchCreatorProfileLive: vi.fn(async () => null),
    fetchCreatorDomainVerificationLive: vi.fn(async () => null),
    fetchFiatRatesLive: vi.fn(async () => ({
      bchPerCurrency: { USD: 600, EUR: 550, GBP: 480 },
      updatedAt: new Date().toISOString(),
      source: 'live',
    })),
    getCachedUsdPerCoin: vi.fn(() => undefined),
    publishCreatorProfileLive: vi.fn(),
    toggleOutboundDaemonLive: vi.fn(),
    fetchLiveListings: vi.fn(async () => ({ ok: true, listings: [] })),
    fetchKaspaFeeEstimateLive: vi.fn(async () => ({})),
    uploadBlobWithRetry: vi.fn(),
  };
});

vi.mock('../lib/wasmCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/wasmCrypto')>();
  return {
    ...actual,
    wasmCrypto: {
      ...actual.wasmCrypto,
      openEnvelope: vi.fn(
        async (_decapsKeyHex: string, envelope: { ciphertext_hex: string }) => {
          const hex = envelope.ciphertext_hex.match(/.{1,2}/g) ?? [];
          return new Uint8Array(hex.map((byte) => parseInt(byte, 16)));
        },
      ),
    },
  };
});

const VAULT_STORAGE_KEY = 'hashwick.seller.vault.v1';

function sealedNotice(payload: Record<string, unknown>) {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  const ciphertextHex = [...bytes]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return {
    kem_ciphertext_hex: 'aa'.repeat(16),
    nonce_hex: 'bb'.repeat(12),
    ciphertext_hex: ciphertextHex,
  };
}

function request(
  requestId: string,
  listingId: string,
  status: LivePurchaseRequest['status'],
  overrides: Partial<LivePurchaseRequest> = {},
): LivePurchaseRequest {
  return {
    requestId,
    listingId,
    creatorId: 'creator-1',
    buyerKemPubkeyHex: 'ab'.repeat(32),
    purchaseMode: 'instant',
    quantity: 1,
    offerSats: null,
    requestKind: 'escrow',
    offerDeadlineAt: null,
    status,
    offerId: null,
    sealedOfferEnvelope: null,
    sealedFundingEnvelope: null,
    sealedClaimEnvelope: null,
    escrowAddress: null,
    escrowTxId: null,
    escrowVout: null,
    buyerPubkeyHex: null,
    hashLockHex: null,
    amountSats: null,
    refundTimeoutBlocks: 2,
    claimTxId: null,
    claimTxHex: null,
    statusNote: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function listingRow(listingId: string, title: string, priceSats: number): RemoteSignedListingRow {
  return {
    listingId,
    creatorId: 'creator-1',
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: 'anchor-tx',
    feePaidSats: 0,
    listingSha256: 'sha',
    signedListing: {
      body: {
        listingId,
        creatorId: 'creator-1',
        creatorName: 'Seller',
        verifiedDomain: null,
        title,
        subtitle: '',
        description: '',
        category: 'Music',
        formatSummary: 'FLAC',
        contents: [],
        priceSats,
        fulfillment: {
          mode: 'instant',
          daemonEndpoint: null,
          typicalWaitLabel: '~5 seconds',
          refundTimeoutBlocks: 2,
        },
        masterKeyCommitment: 'ab'.repeat(32),
        archive: { sha256: 'cd'.repeat(32), sizeBytes: 1, mirrors: [] },
        cover: null,
        previews: [],
        publishedAt: '2026-01-01T00:00:00.000Z',
      },
      creatorPublicKeyHex: 'ef'.repeat(32),
      signatureHex: '12'.repeat(32),
    },
  } as unknown as RemoteSignedListingRow;
}

const listingRows: RemoteSignedListingRow[] = [
  listingRow('l1', 'Blind Album', 5000),
  listingRow('l2', 'Second Book', 2000),
];

const requests: LivePurchaseRequest[] = [
  request('r1', 'l1', 'claimed', {
    quantity: 2,
    sealedFundingEnvelope: sealedNotice({
      requestId: 'r1',
      amountSats: 15000,
      escrowTxId: 'escrow-blind-tx',
      escrowAddress: 'bchtest:qblind',
    }),
  }),
  request('r2', 'l2', 'claimed', {
    amountSats: 2000,
    escrowTxId: 'escrow-public-tx',
    claimTxId: 'claim-public-tx',
  }),
  request('r3', 'l1', 'funded', {
    sealedFundingEnvelope: sealedNotice({
      requestId: 'r3',
      amountSats: 5000,
      escrowTxId: 'escrow-funded-tx',
    }),
  }),
  request('r4', 'l1', 'requested'),
  request('r5', 'l1', 'cancelled'),
  request('r6', 'l2', 'requested', { requestKind: 'direct_invoice', quantity: 2 }),
];

function seedVault(chain: 'bch' | 'kaspa' = 'bch') {
  const network = chain === 'kaspa' ? 'testnet-10' : 'chipnet';
  window.localStorage.setItem(
    `${VAULT_STORAGE_KEY}:${chain}:${network}`,
    JSON.stringify({
      version: 1,
      creatorName: 'Seller',
      verifiedDomain: '',
      payoutAddress: chain === 'kaspa' ? 'kaspatest:qsellerpayout' : 'bchtest:qsellerpayout',
      identity: {
        creator_id: 'creator-1',
        creator_id_hash_hex: 'aa'.repeat(32),
        creator_id_prefix_hex: 'bb'.repeat(8),
        public_key_hex: 'cc'.repeat(32),
        secret_key_hex: 'dd'.repeat(32),
      },
      kemKey: {
        encapsKeyHex: 'ee'.repeat(32),
        decapsKeyHex: 'ff'.repeat(32),
      },
      escrowClaimKey: {
        privateKeyHex: '11'.repeat(32),
        publicKeyHex: '22'.repeat(32),
      },
      catalog: {
        l1: { listingId: 'l1', title: 'Blind Album', revision: 1, priceSats: 5000 },
      },
      sessions: {
        r1: {
          requestId: 'r1',
          offerId: 'offer-r1',
          listingId: 'l1',
          buyerKemPubkeyHex: 'ab'.repeat(32),
          preimageTHex: '33'.repeat(32),
          hashLockHex: '44'.repeat(32),
          wrappedKeyHex: '55'.repeat(32),
          priceSats: 10000,
          refundTimeoutBlocks: 2,
          claimTxId: 'claim-session-tx',
          payoutSats: 14900,
          claimedAt: '2026-01-02T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
}

function renderDashboard(chain: 'bch' | 'kaspa' = 'bch') {
  return render(
    <SellerDashboardPage
      walletStatus={null}
      chain={chain}
      network={chain === 'kaspa' ? 'testnet-10' : 'chipnet'}
      requests={requests}
      listingRows={listingRows}
      onOpenListing={vi.fn()}
      onEditListing={vi.fn()}
      onOpenPublish={vi.fn()}
      onRefresh={vi.fn(async () => undefined)}
      onBack={vi.fn()}
    />,
  );
}

class MockEventSource {
  addEventListener = vi.fn();
  close = vi.fn();
}

function installLocalStorage() {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

describe('SellerDashboardPage sales tracking', () => {
  beforeEach(() => {
    installLocalStorage();
    clearSellerFundingNoticeCache();
    vi.clearAllMocks();
    seedVault();
    (globalThis as unknown as { EventSource: typeof MockEventSource }).EventSource =
      MockEventSource;
  });

  it('shows seller totals, per-listing stats, decrypted blind orders, and PWYW badges', async () => {
    renderDashboard();

    const overview = screen.getByLabelText('Sales overview');
    expect(within(overview).getByText('Sales')).toBeInTheDocument();
    expect(within(overview).getAllByText('3')).toHaveLength(2);
    expect(await within(overview).findByText('0.000170 tBCH')).toBeInTheDocument();

    expect(
      await screen.findByText('2 copies · 0.000150 tBCH'),
    ).toBeInTheDocument();
    expect(screen.getByText('1 copy · 0.000020 tBCH')).toBeInTheDocument();
    expect(screen.getByText('2 pending')).toBeInTheDocument();
    expect(screen.getAllByText('Blind Album').length).toBeGreaterThan(0);
    expect(screen.getByText('Pay what you want')).toBeInTheDocument();
    expect(screen.getByText('Direct invoice · extra copies')).toBeInTheDocument();
    expect(screen.getAllByText('Claim tx:').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Escrow tx:').length).toBeGreaterThan(0);
  });

  it('filters fulfilled orders by listing', async () => {
    renderDashboard();

    await screen.findByText('2 copies · 0.000150 tBCH');
    const viewOrderButtons = screen.getAllByRole('button', { name: /View orders/i });
    fireEvent.click(viewOrderButtons[0]);

    const fulfilledSection = screen.getByText(/Fulfilled Orders/).closest('section');
    expect(fulfilledSection).not.toBeNull();
    await waitFor(() => {
      expect(within(fulfilledSection!).queryByText('+0.000020 tBCH')).not.toBeInTheDocument();
    });
    expect(within(fulfilledSection!).getByText('+0.000150 tBCH')).toBeInTheDocument();
    expect(within(fulfilledSection!).getByText(/of 2/)).toBeInTheDocument();
  });

  it('uses the Kaspa ticker throughout when the chain is Kaspa', async () => {
    seedVault('kaspa');
    renderDashboard('kaspa');

    const overview = screen.getByLabelText('Sales overview');
    await waitFor(() => {
      expect(within(overview).getByText('0.000170 tKAS')).toBeInTheDocument();
    });
    expect(
      await screen.findByText('2 copies · 0.000150 tKAS'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/0\.000170 tBCH/)).not.toBeInTheDocument();
  });

  it('shows placeholders instead of misleading zeros while the storefront list is loading', () => {
    render(
      <SellerDashboardPage
        walletStatus={null}
        chain="bch"
        network="chipnet"
        requests={[]}
        listingRows={listingRows}
        salesLoading
        onOpenListing={vi.fn()}
        onEditListing={vi.fn()}
        onOpenPublish={vi.fn()}
        onRefresh={vi.fn(async () => undefined)}
        onBack={vi.fn()}
      />,
    );

    const overview = screen.getByLabelText('Sales overview');
    expect(within(overview).getAllByText('—')).toHaveLength(3);
    expect(within(overview).queryByText('0')).not.toBeInTheDocument();
    expect(screen.getAllByText('Checking sales…').length).toBeGreaterThan(0);
    expect(screen.queryByText('No sales yet')).not.toBeInTheDocument();
  });
});
