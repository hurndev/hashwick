import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchLiveRequests, uploadBlobWithRetry } from './liveApi';

function mockResponse(status: number, body: unknown, retryAfter?: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter ?? null : null),
    },
    json: async () => body,
  } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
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
