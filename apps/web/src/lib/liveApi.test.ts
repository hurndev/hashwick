import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adaptSummaryRow,
  claimFaucetLive,
  fetchChainStatus,
  fetchFaucetStatusLive,
  fetchListingByIdLive,
  fetchLiveListings,
  fetchLiveRequests,
  loadCatalogSnapshot,
  prefetchListingById,
  resetPolledFetchCacheForTests,
  saveCatalogSnapshot,
  uploadBlobWithRetry,
  type SummaryListingRow,
} from './liveApi';

function summaryRow(listingId: string): SummaryListingRow {
  return {
    listingId,
    creatorId: 'hwk1test',
    revision: 1,
    status: 'active',
    approvalStatus: 'approved',
    anchorTxId: 'aa'.repeat(32),
    feePaidSats: 2000,
    listingSha256: 'bb'.repeat(32),
    summaryOnly: true,
    fileSizeBytes: 1234,
    creatorProfile: null,
    signedListing: {
      body: {
        listingId,
        creatorId: 'hwk1test',
        creatorName: 'Test Creator',
        verifiedDomain: null,
        title: `Listing ${listingId}`,
        subtitle: 'sub',
        description: 'desc',
        category: 'Software',
        formatSummary: 'ZIP',
        contents: ['f.zip'],
        priceSats: 1000,
        fileSizeBytes: 1234,
        archive: { sha256: 'cc'.repeat(32), sizeBytes: 1300, mirrors: [] },
        masterKeyCommitment: 'dd'.repeat(32),
        cover: null,
        publishedAt: '2026-01-01T00:00:00.000Z',
      },
      creatorPublicKeyHex: '',
      signatureHex: '',
    },
  };
}

function mockResponse(status: number, body: unknown, retryAfter?: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter ?? null : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetPolledFetchCacheForTests();
});

describe('uploadBlobWithRetry', () => {
  it('waits on a 429 (honouring Retry-After) and then succeeds', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        mockResponse(429, { error: 'Blob upload rate limit exceeded; retry in a minute' }, '0'),
      )
      .mockResolvedValueOnce(
        mockResponse(201, { sha256: 'ab'.repeat(32), sizeBytes: 3 }),
      );
    const onRetry = vi.fn();

    const result = await uploadBlobWithRetry(new Blob([new Uint8Array([1, 2, 3])]), { onRetry });

    expect(result.sha256).toBe('ab'.repeat(32));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0][0].status).toBe(429);
  });

  it('does not retry non-retryable client errors', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(400, { error: 'Invalid blob' }));

    await expect(uploadBlobWithRetry(new Blob([]))).rejects.toThrow('Invalid blob');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries transient server errors and network failures', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(mockResponse(503, { error: 'unavailable' }))
      .mockResolvedValueOnce(mockResponse(201, { sha256: 'cd'.repeat(32), sizeBytes: 1 }));

    const result = await uploadBlobWithRetry(new Blob([new Uint8Array([7])]), {
      initialDelayMs: 1,
    });

    expect(result.sha256).toBe('cd'.repeat(32));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('fetchLiveRequests', () => {
  it('returns ok with the request list on success', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(200, { requests: [{ requestId: 'r1' }] }));

    const result = await fetchLiveRequests();

    expect(result).toEqual({ ok: true, requests: [{ requestId: 'r1' }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports failure instead of an empty list when the storefront is unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('timeout'));

    const result = await fetchLiveRequests();

    // A transient outage must never masquerade as "no requests" (e.g. zero sales).
    expect(result).toEqual({ ok: false });
  });

  it('reports failure on non-2xx responses', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(503, { error: 'unavailable' }))
      .mockResolvedValueOnce(mockResponse(429, { error: 'rate limited' }));

    expect(await fetchLiveRequests()).toEqual({ ok: false });
    expect(await fetchLiveRequests()).toEqual({ ok: false });
  });

  it('returns an empty ok list when the response has no requests field', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, {}));

    const result = await fetchLiveRequests();

    expect(result).toEqual({ ok: true, requests: [] });
  });
});

describe('fetchLiveListings', () => {
  it('returns ok with adapted summary rows on success', async () => {
    const listings = [summaryRow('l1'), summaryRow('l2')];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(200, { listings, hasMore: false }));

    const result = await fetchLiveListings();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings.map((r) => r.listingId)).toEqual(['l1', 'l2']);
    expect(result.listings.every((r) => r.summaryOnly === true)).toBe(true);
    expect(result.listings[0]!.signedListing.body.fileSizeBytes).toBe(1234);
    expect(result.listings[0]!.signedListing.body.previews).toEqual([]);
    expect(result.listings[0]!.signedListing.body.provableSamples).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('summary=true');
  });

  it('follows pagination until hasMore is false', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        mockResponse(200, { listings: [summaryRow('l1')], hasMore: true, total: 2 }),
      )
      .mockResolvedValueOnce(
        mockResponse(200, { listings: [summaryRow('l2')], hasMore: false, total: 2 }),
      );

    const result = await fetchLiveListings();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listings.map((r) => r.listingId)).toEqual(['l1', 'l2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toContain('offset=100');
  });

  it('adaptSummaryRow flags summaryOnly and preserves profile/file size', () => {
    const adapted = adaptSummaryRow(summaryRow('lx'));
    expect(adapted.summaryOnly).toBe(true);
    expect(adapted.signedListing.body.title).toBe('Listing lx');
    expect(adapted.signedListing.signatureHex).toBe('');
  });

  it('returns the same array reference when wire text is unchanged', async () => {
    const body = { listings: [summaryRow('l1')], hasMore: false };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(200, body));

    const first = await fetchLiveListings();
    const second = await fetchLiveListings();

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.listings).toBe(first.listings);
  });

  it('returns a fresh array when wire text changes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockResponse(200, { listings: [summaryRow('l1')], hasMore: false }),
    );
    const first = await fetchLiveListings();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockResponse(200, { listings: [summaryRow('l2')], hasMore: false }),
    );
    const second = await fetchLiveListings();

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.listings).not.toBe(first.listings);
    expect(second.listings.map((r) => r.listingId)).toEqual(['l2']);
  });

  it('returns an empty ok list when the response has no listings field', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, {}));

    expect(await fetchLiveListings()).toEqual({ ok: true, listings: [] });
  });

  it('reports failure with the status instead of an empty catalog on non-2xx responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(503, { error: 'down' }));

    expect(await fetchLiveListings()).toEqual({
      ok: false,
      error: 'Storefront returned 503',
    });
  });

  it('reports a network failure instead of an empty catalog when the storefront is unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('timeout'));

    // A transient outage must never masquerade as "no listings" (an empty storefront).
    expect(await fetchLiveListings()).toEqual({ ok: false, error: 'timeout' });
  });

  it('reports a JSON parse failure as a failed fetch', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '<html>not json</html>',
    } as unknown as Response);

    const result = await fetchLiveListings();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('Unexpected token');
  });

  it('fetchChainStatus returns the same reference for unchanged wire text', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockResponse(200, { chain: 'bch', network: 'chipnet', blockHeight: 123 }),
    );

    const first = await fetchChainStatus();
    const second = await fetchChainStatus();

    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });
});

describe('catalog snapshot', () => {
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

  it('round-trips adapted rows through localStorage', () => {
    const rows = [adaptSummaryRow(summaryRow('snap-1'))];
    saveCatalogSnapshot(rows);
    const loaded = loadCatalogSnapshot();
    expect(loaded).not.toBeNull();
    expect(loaded!.map((r) => r.listingId)).toEqual(['snap-1']);
    expect(loaded![0]!.summaryOnly).toBe(true);
  });

  it('returns null for missing or malformed snapshots', () => {
    expect(loadCatalogSnapshot()).toBeNull();
    saveCatalogSnapshot([adaptSummaryRow(summaryRow('seed'))]);
    const key = [...store.keys()].find((k) => k.startsWith('hashwick.catalogSnapshot'));
    expect(key).toBeTruthy();
    store.set(key!, JSON.stringify({ rows: [{ nope: true }] }));
    expect(loadCatalogSnapshot()).toBeNull();
  });
});

describe('listing detail prefetch cache', () => {
  it('prefetch warms the cache so the detail fetch needs no second request', async () => {
    const row = { listingId: 'detail-1', signedListing: { body: { listingId: 'detail-1' } } };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(mockResponse(200, { listing: row }));

    prefetchListingById('detail-1');
    const fetched = await fetchListingByIdLive('detail-1');

    expect(fetched).toEqual(row);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('faucet client', () => {
  it('parses faucet status and memoizes unchanged responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockResponse(200, {
        enabled: true,
        chain: 'bch',
        network: 'chipnet',
        address: 'bchtest:qpfaucet',
        dripSats: 500_000,
        balanceSats: 9_800_000,
        cooldownHours: 168,
      }),
    );
    const first = await fetchFaucetStatusLive();
    const second = await fetchFaucetStatusLive();
    expect(first?.enabled).toBe(true);
    expect(first?.dripSats).toBe(500_000);
    expect(second).toBe(first);
  });

  it('claims successfully and surfaces cooldown timing on errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockResponse(200, { txid: 'ab'.repeat(32), amountSats: 500_000 }),
    );
    await expect(claimFaucetLive('bchtest:qqaddress')).resolves.toEqual({
      txid: 'ab'.repeat(32),
      amountSats: 500_000,
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockResponse(429, {
        error: 'This address has already claimed from the faucet recently',
        code: 'COOLDOWN',
        retryAfterSec: 6 * 86_400 + 3 * 3_600 + 60,
      }),
    );
    await expect(claimFaucetLive('bchtest:qqaddress')).rejects.toThrow(
      /claim again in 6d 3h 1m/,
    );
  });
});
