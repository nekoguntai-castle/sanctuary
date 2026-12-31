import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

vi.mock('axios');
const mockedAxios = vi.mocked(axios);

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const { mockCacheStore, mockDistributedBus } = vi.hoisted(() => ({
  mockCacheStore: new Map<string, { value: unknown; expiresAt: number }>(),
  mockDistributedBus: {
    emit: vi.fn(),
    onRemote: vi.fn(() => vi.fn()),
  },
}));

vi.mock('../../../src/services/cache', () => {
  const createMockCache = () => ({
    get: vi.fn(async <T>(key: string): Promise<T | null> => {
      const entry = mockCacheStore.get(`price:${key}`);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        mockCacheStore.delete(`price:${key}`);
        return null;
      }
      return entry.value as T;
    }),
    set: vi.fn(async <T>(key: string, value: T, ttlSeconds?: number): Promise<void> => {
      const ttl = ttlSeconds ?? 300;
      mockCacheStore.set(`price:${key}`, { value, expiresAt: Date.now() + ttl * 1000 });
    }),
    delete: vi.fn(async (key: string): Promise<boolean> => mockCacheStore.delete(`price:${key}`)),
    deletePattern: vi.fn(async (): Promise<number> => 0),
    has: vi.fn(async (key: string): Promise<boolean> => {
      const entry = mockCacheStore.get(`price:${key}`);
      return !!entry && Date.now() <= entry.expiresAt;
    }),
    clear: vi.fn(async (): Promise<void> => {
      for (const key of mockCacheStore.keys()) {
        if (key.startsWith('price:')) mockCacheStore.delete(key);
      }
    }),
    getStats: vi.fn(() => ({ hits: 0, misses: 0, sets: 0, deletes: 0, size: mockCacheStore.size })),
    namespace: vi.fn(),
  });
  return {
    priceCache: createMockCache(),
    CacheTTL: {
      balance: 30,
      blockHeight: 10,
      feeEstimates: 60,
      btcPrice: 60,
      userPreferences: 300,
      priceHistory: 3600,
      walletInfo: 3600,
    },
  };
});

vi.mock('../../../src/infrastructure', () => ({
  getDistributedEventBus: () => mockDistributedBus,
}));

vi.mock('../../../src/services/price/providerSettings', () => ({
  readPriceProviderConfig: vi.fn(async () => ({
    version: 1,
    enabled: ['mempool', 'coingecko', 'kraken', 'coinbase'],
    updatedAt: '2026-04-29T00:00:00.000Z',
    updatedBy: null,
  })),
  readPriceCacheDurationMs: vi.fn(async () => null),
}));

import { getPriceService } from '../../../src/services/price';
import { priceCache } from '../../../src/services/cache';
import { readPriceCacheDurationMs } from '../../../src/services/price/providerSettings';

describe('Price Service regressions', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockCacheStore.clear();
    await getPriceService().clearCache();
  });

  it('caches the aggregated median price when providers return different quotes', async () => {
    const priceService = getPriceService();
    mockedAxios.get.mockImplementation((url: string) => {
      if (url.includes('mempool.space')) {
        return Promise.resolve({ data: { USD: 50000 } });
      }
      if (url.includes('coingecko')) {
        return Promise.resolve({
          data: { bitcoin: { usd: 52000, usd_24h_change: 3.25 } },
        });
      }
      if (url.includes('kraken')) {
        return Promise.resolve({
          data: {
            error: [],
            result: { XXBTZUSD: { c: ['51000.00'] } },
          },
        });
      }
      if (url.includes('coinbase')) {
        return Promise.resolve({
          data: { data: { amount: '53000.00' } },
        });
      }
      return Promise.reject(new Error('Unknown URL'));
    });

    const live = await priceService.getPrice('USD', true);
    expect(live.price).toBe(51500);
    expect(live.change24h).toBe(3.25);

    const cached = await priceService.getPrice('USD', true);
    expect(cached.cached).toBe(true);
    expect(cached.price).toBe(51500);
    expect(cached.median).toBe(51500);
    expect(cached.change24h).toBe(3.25);
  });

  it('runs testAllProviders concurrently via Promise.all', async () => {
    const priceService = getPriceService();
    const active: string[] = [];
    let peakConcurrency = 0;
    const releases: Array<() => void> = [];

    const spy = vi.spyOn(priceService, 'testProvider').mockImplementation(
      async (providerName: string, currency = 'USD') => {
        active.push(providerName);
        peakConcurrency = Math.max(peakConcurrency, active.length);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active.splice(active.indexOf(providerName), 1);
        return {
          provider: providerName,
          enabled: true,
          ok: true,
          currency,
          latencyMs: 1,
          price: 50000,
        };
      },
    );

    try {
      const pending = priceService.testAllProviders('USD');
      for (let i = 0; i < 20 && releases.length < 5; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(peakConcurrency).toBeGreaterThan(1);
      expect(releases.length).toBe(5);
      for (const release of releases) release();

      const results = await pending;
      expect(results).toHaveLength(5);
      expect(spy).toHaveBeenCalledTimes(5);
    } finally {
      spy.mockRestore();
    }
  });

  it('resets cache duration back to default during reloadProviders when persisted setting is cleared', async () => {
    const priceService = getPriceService();
    mockedAxios.get.mockImplementation((url: string) => {
      if (url.includes('mempool.space')) {
        return Promise.resolve({ data: { USD: 50000 } });
      }
      return Promise.reject(new Error('unused'));
    });

    vi.mocked(readPriceCacheDurationMs).mockResolvedValueOnce(180_000);
    await priceService.reloadProviders();
    await priceService.getPrice('USD', false);
    expect(priceCache.set).toHaveBeenCalledWith(expect.any(String), expect.anything(), 180);

    vi.mocked(priceCache.set).mockClear();
    mockCacheStore.clear();

    vi.mocked(readPriceCacheDurationMs).mockResolvedValueOnce(null);
    await priceService.reloadProviders();
    await priceService.getPrice('USD', false);
    expect(priceCache.set).toHaveBeenCalledWith(expect.any(String), expect.anything(), 60);
  });
});
