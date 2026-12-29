import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getBlocksAndMempool } = vi.hoisted(() => ({
  getBlocksAndMempool: vi.fn(),
}));

vi.mock('../../../../src/services/bitcoin/mempool', () => ({
  getBlocksAndMempool,
}));

vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  getCachedMempoolStatus,
  resetMempoolStatusCacheForTests,
} from '../../../../src/services/bitcoin/mempoolStatusCache';

describe('P3-6 consolidated mempool status cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMempoolStatusCacheForTests();
  });

  it('coalesces concurrent cold fetches for the same network into a single upstream call', async () => {
    let resolveFetch!: (value: unknown) => void;
    getBlocksAndMempool.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );

    const first = getCachedMempoolStatus('mainnet');
    const second = getCachedMempoolStatus('mainnet');

    expect(getBlocksAndMempool).toHaveBeenCalledTimes(1);
    const payload = { mempoolInfo: { count: 42 }, blocks: [] };
    resolveFetch(payload);

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.data).toEqual(payload);
    expect(r2.data).toEqual(payload);
    expect(r1.stale).toBe(false);
    expect(r2.stale).toBe(false);
  });

  it('rejects immediately on an already-aborted signal without calling upstream', async () => {
    const signal = AbortSignal.abort(new Error('already aborted'));

    await expect(getCachedMempoolStatus('mainnet', { signal })).rejects.toBe(signal.reason);
    expect(getBlocksAndMempool).not.toHaveBeenCalled();
  });

  it('isolates first caller abort so concurrent callers still receive fresh data', async () => {
    let resolveFetch!: (value: unknown) => void;
    getBlocksAndMempool.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );

    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = getCachedMempoolStatus('mainnet', { signal: firstController.signal });
    const second = getCachedMempoolStatus('mainnet', { signal: secondController.signal });

    expect(getBlocksAndMempool).toHaveBeenCalledTimes(1);
    expect(getBlocksAndMempool).toHaveBeenCalledWith(
      'mainnet',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const sharedSignal = getBlocksAndMempool.mock.calls[0]?.[1]?.signal as AbortSignal;
    expect(sharedSignal.aborted).toBe(false);

    const abortReason = new Error('first caller timed out');
    firstController.abort(abortReason);
    await expect(first).rejects.toBe(abortReason);
    expect(sharedSignal.aborted).toBe(false);

    const payload = { mempoolInfo: { count: 99 }, blocks: [] };
    resolveFetch(payload);
    const secondResult = await second;
    expect(secondResult.data).toEqual(payload);
    expect(secondResult.stale).toBe(false);
    expect(secondResult.fromCache).toBe(false);
  });

  it('aborts the shared upstream fetch only when all waiters abort and lets new callers start fresh', async () => {
    let rejectFirstFetch!: (err: unknown) => void;
    getBlocksAndMempool
      .mockImplementationOnce(
        (_network: string, opts?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            rejectFirstFetch = reject;
            opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true });
          }),
      )
      .mockResolvedValueOnce({ mempoolInfo: { count: 55 }, blocks: [] });

    const firstController = new AbortController();
    const first = getCachedMempoolStatus('mainnet', { signal: firstController.signal });
    const sharedSignal = getBlocksAndMempool.mock.calls[0]?.[1]?.signal as AbortSignal;
    expect(sharedSignal.aborted).toBe(false);

    const abortReason = new Error('sole caller aborted');
    firstController.abort(abortReason);
    await expect(first).rejects.toBe(abortReason);
    expect(sharedSignal.aborted).toBe(true);
    expect(rejectFirstFetch).toBeTypeOf('function');

    const fresh = await getCachedMempoolStatus('mainnet');
    expect(getBlocksAndMempool).toHaveBeenCalledTimes(2);
    expect(fresh.data).toEqual({ mempoolInfo: { count: 55 }, blocks: [] });
  });

  it('allows a second concurrent caller to abort independently while the first succeeds', async () => {
    let resolveFetch!: (value: unknown) => void;
    getBlocksAndMempool.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );

    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = getCachedMempoolStatus('mainnet', { signal: firstController.signal });
    const second = getCachedMempoolStatus('mainnet', { signal: secondController.signal });

    const abortReason = new Error('second caller cancelled');
    secondController.abort(abortReason);
    await expect(second).rejects.toBe(abortReason);

    const payload = { mempoolInfo: { count: 12 }, blocks: [] };
    resolveFetch(payload);
    const firstResult = await first;
    expect(firstResult.data).toEqual(payload);
  });

  it('propagates upstream errors to callers with an active signal when no cached status exists', async () => {
    const controller = new AbortController();
    const upstreamError = new Error('mempool unavailable');
    getBlocksAndMempool.mockRejectedValueOnce(upstreamError);

    await expect(
      getCachedMempoolStatus('mainnet', { signal: controller.signal }),
    ).rejects.toBe(upstreamError);
  });

  it('returns cached data within fresh TTL and falls back to stale within stale TTL', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-25T00:00:00.000Z'));
      const payload = { mempoolInfo: { count: 7 }, blocks: [] };
      getBlocksAndMempool
        .mockResolvedValueOnce(payload)
        .mockRejectedValueOnce(new Error('mempool down'));

      const fresh = await getCachedMempoolStatus('mainnet');
      expect(fresh.fromCache).toBe(false);
      expect(fresh.stale).toBe(false);

      // Still within 15s fresh TTL
      vi.setSystemTime(new Date('2026-11-25T00:00:05.000Z'));
      const cached = await getCachedMempoolStatus('mainnet');
      expect(cached.fromCache).toBe(true);
      expect(cached.stale).toBe(false);
      expect(getBlocksAndMempool).toHaveBeenCalledTimes(1);

      // Past 15s fresh TTL, within 5m stale TTL
      vi.setSystemTime(new Date('2026-11-25T00:00:20.000Z'));
      const stale = await getCachedMempoolStatus('mainnet');
      expect(stale.fromCache).toBe(true);
      expect(stale.stale).toBe(true);
      expect(stale.data).toEqual({ ...payload, stale: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
