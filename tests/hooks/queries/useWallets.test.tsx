import { QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { act,renderHook,waitFor } from '@testing-library/react';
import { ReactNode } from 'react';
import { beforeEach,describe,expect,it,vi } from 'vitest';
import {
useBalanceHistory,
useCreateWallet,
useActivitySummary,
useImportWallet,
useInvalidateAllWallets,
usePendingTransactions,
useRecentTransactions,
useWalletSparklines,
type WalletSparklineResult,
useWallets,
walletActivityKeys,
walletKeys,
} from '../../../src/hooks/queries/useWallets';
import { deviceKeys } from '../../../src/hooks/queries/deviceKeys';

vi.mock('../../../src/api/wallets', () => ({
  getWallets: vi.fn(),
  createWallet: vi.fn(),
  importWallet: vi.fn(),
}));

vi.mock('../../../src/api/transactions', () => ({
  getRecentTransactions: vi.fn(),
  getPendingTransactions: vi.fn(),
  getBalanceHistory: vi.fn(),
  getActivitySummary: vi.fn(),
}));

import * as transactionsApi from '../../../src/api/transactions';
import * as walletsApi from '../../../src/api/wallets';

const mockGetWallets = vi.mocked(walletsApi.getWallets);
const mockCreateWallet = vi.mocked(walletsApi.createWallet);
const mockImportWallet = vi.mocked(walletsApi.importWallet);
const mockGetRecentTransactions = vi.mocked(transactionsApi.getRecentTransactions);
const mockGetPendingTransactions = vi.mocked(transactionsApi.getPendingTransactions);
const mockGetBalanceHistory = vi.mocked(transactionsApi.getBalanceHistory);
const mockGetActivitySummary = vi.mocked(transactionsApi.getActivitySummary);

const createTestQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });

const createWrapper = (queryClient: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('walletKeys', () => {
  it('builds stable query keys', () => {
    expect(walletKeys.all).toEqual(['wallets']);
    expect(walletKeys.lists()).toEqual(['wallets', 'list']);
    expect(walletKeys.detail('w1')).toEqual(['wallets', 'detail', 'w1']);
    expect(walletKeys.utxos('w1')).toEqual(['wallets', 'utxos', 'w1']);
    expect(walletKeys.addresses('w1')).toEqual(['wallets', 'addresses', 'w1']);
    expect(walletKeys.balance('w1')).toEqual(['wallets', 'balance', 'w1']);
    expect(walletKeys.transactions('w1', { page: 1, limit: 10, offset: 0 })).toEqual([
      'wallets',
      'transactions',
      'w1',
      1,
      10,
      0,
    ]);
  });
});

describe('walletActivityKeys', () => {
  it('preserves every existing activity query prefix and tuple', () => {
    const sparklineInputs = [['w1', 1000]] as const;

    expect(walletActivityKeys.recentTransactions.all).toEqual(['recentTransactions']);
    expect(walletActivityKeys.recentTransactions.page('w1,w2', 5, 2)).toEqual([
      'recentTransactions', 'w1,w2', 5, 2,
    ]);
    expect(walletActivityKeys.pendingTransactions.all).toEqual(['pendingTransactions']);
    expect(walletActivityKeys.pendingTransactions.list('w1,w2')).toEqual([
      'pendingTransactions', 'w1,w2',
    ]);
    expect(walletActivityKeys.balanceHistory.all).toEqual(['balanceHistory']);
    expect(walletActivityKeys.balanceHistory.detail('w1,w2', '1W', 1000)).toEqual([
      'balanceHistory', 'w1,w2', '1W', 1000,
    ]);
    expect(walletActivityKeys.activitySummary.all).toEqual(['activitySummary']);
    expect(walletActivityKeys.activitySummary.detail('w1,w2', '1M')).toEqual([
      'activitySummary', 'w1,w2', '1M',
    ]);
    expect(walletActivityKeys.walletSparklines.all).toEqual(['walletSparklines']);
    expect(walletActivityKeys.walletSparklines.list(sparklineInputs, '1M')).toEqual([
      'walletSparklines', '1M', sparklineInputs,
    ]);
  });
});

describe('wallet query and mutation hooks', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    vi.clearAllMocks();
  });

  it('fetches wallets', async () => {
    mockGetWallets.mockResolvedValue([{ id: 'w1', name: 'Wallet 1', balance: 0 } as any]);

    const { result } = renderHook(() => useWallets(), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.[0]?.id).toBe('w1');
  });

  it('does not let an older HTTP list overwrite a newer WebSocket snapshot', async () => {
    const request = createDeferred<Awaited<ReturnType<typeof walletsApi.getWallets>>>();
    mockGetWallets.mockReturnValueOnce(request.promise);

    const { result } = renderHook(() => useWallets(), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(mockGetWallets).toHaveBeenCalledOnce());
    act(() => {
      queryClient.setQueryData(walletKeys.lists(), [{
        id: 'w1',
        name: 'WebSocket cache',
        syncStateVersion: 7,
        lastSyncStatus: 'failed',
        lastSyncError: 'newer failure',
      }]);
      request.resolve([{
      id: 'w1',
      name: 'Fresh name',
      syncStateVersion: 6,
      lastSyncStatus: 'success',
      lastSyncError: null,
      } as any]);
    });
    await waitFor(() => expect(result.current.isFetching).toBe(false));

    expect(result.current.data?.[0]).toMatchObject({
      name: 'Fresh name',
      syncStateVersion: 7,
      lastSyncStatus: 'failed',
      lastSyncError: 'newer failure',
    });
  });

  it('creates wallet and invalidates wallet list query', async () => {
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    mockCreateWallet.mockResolvedValue({ id: 'w2' } as any);

    const { result } = renderHook(() => useCreateWallet(), { wrapper: createWrapper(queryClient) });
    await result.current.mutateAsync({ name: 'Wallet 2' } as any);

    expect(mockCreateWallet).toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: walletKeys.lists() });
    // A created wallet attaches to devices, so the device list must refresh too.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: deviceKeys.lists() });
  });

  it('imports wallet and invalidates wallet list query', async () => {
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    mockImportWallet.mockResolvedValue({ wallet: { id: 'w3' } } as any);

    const { result } = renderHook(() => useImportWallet(), { wrapper: createWrapper(queryClient) });
    await result.current.mutateAsync({ descriptor: 'wpkh(...)' } as any);

    expect(mockImportWallet).toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: walletKeys.lists() });
    // An import can create devices, so the sidebar device list must refresh too.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: deviceKeys.lists() });
  });
});

describe('aggregated transaction hooks', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    vi.clearAllMocks();
  });

  it('returns empty recent transactions when walletIds are empty', () => {
    const { result } = renderHook(() => useRecentTransactions([], 5), { wrapper: createWrapper(queryClient) });

    expect(result.current.data).toEqual([]);
    expect(mockGetRecentTransactions).not.toHaveBeenCalled();
  });

  it('manual refetch on recent transactions with empty walletIds returns empty without API calls', async () => {
    const { result } = renderHook(() => useRecentTransactions([], 5), { wrapper: createWrapper(queryClient) });

    await act(async () => {
      const refetchResult = await result.current.refetch();
      expect(refetchResult.data).toEqual([]);
    });

    expect(mockGetRecentTransactions).not.toHaveBeenCalled();
  });

  it('fetches recent transactions when walletIds exist', async () => {
    mockGetRecentTransactions.mockResolvedValue([{ txid: 'tx1', amount: 123 } as any]);

    const { result } = renderHook(() => useRecentTransactions(['w1', 'w2'], 5), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.data).toHaveLength(1));

    // pageSize + 1: the extra row is how hasNextPage is derived without a
    // second COUNT query over every wallet.
    expect(mockGetRecentTransactions).toHaveBeenCalledWith(6, ['w1', 'w2'], 0);
    expect(result.current.data[0].txid).toBe('tx1');
    expect(result.current.hasNextPage).toBe(false);
    expect(result.current.hasPreviousPage).toBe(false);
  });

  it('derives paging state and hides the sentinel row', async () => {
    // Six rows back for a page size of five: the sixth exists only to prove a
    // next page, and must not be displayed.
    mockGetRecentTransactions.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({ txid: `tx${i}`, amount: 1 })) as any
    );

    const { result } = renderHook(() => useRecentTransactions(['w1'], 5, 2), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.data).toHaveLength(5));

    expect(mockGetRecentTransactions).toHaveBeenCalledWith(6, ['w1'], 10);
    expect(result.current.hasNextPage).toBe(true);
    expect(result.current.hasPreviousPage).toBe(true);
    expect(result.current.data.map(t => t.txid)).not.toContain('tx5');
  });

  it('keeps rows while paging but never across a wallet-set change', async () => {
    mockGetRecentTransactions.mockResolvedValue([{ txid: 'mainnet-tx', amount: 1 } as any]);

    const { result, rerender } = renderHook(
      ({ ids, page }: { ids: string[]; page: number }) => useRecentTransactions(ids, 5, page),
      { wrapper: createWrapper(queryClient), initialProps: { ids: ['w1'], page: 0 } }
    );
    await waitFor(() => expect(result.current.data).toHaveLength(1));

    // Same wallets, next page: the previous rows stay on screen so the table
    // does not collapse mid-click.
    mockGetRecentTransactions.mockImplementation(() => new Promise(() => {}));
    rerender({ ids: ['w1'], page: 1 });
    expect(result.current.data).toHaveLength(1);

    // Different wallet set: showing the previous network's activity would be a
    // straightforward lie, so it must fall back to empty.
    rerender({ ids: ['w2'], page: 0 });
    expect(result.current.data).toHaveLength(0);
  });

  it('reports no next page on a short final page', async () => {
    mockGetRecentTransactions.mockResolvedValue(
      Array.from({ length: 2 }, (_, i) => ({ txid: `tx${i}`, amount: 1 })) as any
    );

    const { result } = renderHook(() => useRecentTransactions(['w1'], 5, 1), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.data).toHaveLength(2));

    expect(result.current.hasNextPage).toBe(false);
    expect(result.current.hasPreviousPage).toBe(true);
  });

  it('returns empty pending transactions when walletIds are empty', () => {
    const { result } = renderHook(() => usePendingTransactions([]), { wrapper: createWrapper(queryClient) });

    expect(result.current.data).toEqual([]);
    expect(mockGetPendingTransactions).not.toHaveBeenCalled();
  });

  it('manual refetch on pending transactions with empty walletIds returns empty without API calls', async () => {
    const { result } = renderHook(() => usePendingTransactions([]), { wrapper: createWrapper(queryClient) });

    await act(async () => {
      const refetchResult = await result.current.refetch();
      expect(refetchResult.data).toEqual([]);
    });

    expect(mockGetPendingTransactions).not.toHaveBeenCalled();
  });

  it('aggregates and sorts pending transactions by feeRate', async () => {
    mockGetPendingTransactions
      .mockResolvedValueOnce([
        { txid: 'tx-low', feeRate: 2 } as any,
        { txid: 'tx-high', feeRate: 10 } as any,
      ])
      .mockResolvedValueOnce([{ txid: 'tx-mid', feeRate: 5 } as any]);

    const { result } = renderHook(() => usePendingTransactions(['w1', 'w2']), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.data).toHaveLength(3));

    expect(mockGetPendingTransactions).toHaveBeenNthCalledWith(1, 'w1');
    expect(mockGetPendingTransactions).toHaveBeenNthCalledWith(2, 'w2');
    expect(result.current.data.map((tx: any) => tx.txid)).toEqual(['tx-high', 'tx-mid', 'tx-low']);
  });
});

describe('wallet cache helper hooks', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    vi.clearAllMocks();
  });

  it('invalidates all wallet queries', () => {
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useInvalidateAllWallets(), { wrapper: createWrapper(queryClient) });

    act(() => result.current());
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: walletKeys.all });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: walletActivityKeys.recentTransactions.all,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: walletActivityKeys.pendingTransactions.all,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: walletActivityKeys.balanceHistory.all,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: walletActivityKeys.activitySummary.all,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: walletActivityKeys.walletSparklines.all,
    });
  });

});

describe('useBalanceHistory', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    vi.clearAllMocks();
  });

  it('returns default balance points when walletIds are empty', () => {
    const { result } = renderHook(() => useBalanceHistory([], 1000, '1W'), { wrapper: createWrapper(queryClient) });

    expect(result.current.data).toEqual([
      { name: 'Start', value: 1000 },
      { name: 'Now', value: 1000 },
    ]);
    expect(mockGetBalanceHistory).not.toHaveBeenCalled();
  });

  it('keeps empty-wallet balance history query fetch guarded from API calls', async () => {
    renderHook(() => useBalanceHistory([], 1000, '1W'), { wrapper: createWrapper(queryClient) });

    const query = queryClient.getQueryCache().find({
      queryKey: walletActivityKeys.balanceHistory.detail('', '1W', 1000),
    });
    expect(query).not.toBeUndefined();
    expect(query?.queryKey).toEqual(walletActivityKeys.balanceHistory.detail('', '1W', 1000));

    await act(async () => {
      await (query as any).fetch();
    });

    expect(queryClient.getQueryData(
      walletActivityKeys.balanceHistory.detail('', '1W', 1000),
    )).toEqual([]);
    expect(mockGetBalanceHistory).not.toHaveBeenCalled();
  });

  it('makes no request when the enabled argument is false', () => {
    renderHook(() => useBalanceHistory(['w1'], 1200, 'ALL', false), { wrapper: createWrapper(queryClient) });

    expect(mockGetBalanceHistory).not.toHaveBeenCalled();
  });

  it('fetches balance history when walletIds exist', async () => {
    mockGetBalanceHistory.mockResolvedValue([
      { name: 'Start', value: 900 },
      { name: 'Now', value: 1200 },
    ] as any);

    const { result } = renderHook(() => useBalanceHistory(['w1'], 1200, '1M'), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.data).toHaveLength(2));

    expect(mockGetBalanceHistory).toHaveBeenCalledWith('1M', 1200, ['w1']);
    expect(result.current.data[1].value).toBe(1200);
  });
});

describe('useActivitySummary', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    vi.clearAllMocks();
  });

  it('stays undefined and makes no call when there are no wallets', () => {
    const { result } = renderHook(() => useActivitySummary([], '1W'), {
      wrapper: createWrapper(queryClient),
    });

    // Undefined rather than a zeroed placeholder: the collapsed bar renders
    // nothing until it knows, instead of claiming "0 confirmed".
    expect(result.current.data).toBeUndefined();
    expect(mockGetActivitySummary).not.toHaveBeenCalled();
  });

  it('fetches the summary for the selected period and wallets', async () => {
    mockGetActivitySummary.mockResolvedValue({
      count: 14,
      receivedSats: 1_200_000,
      sentSats: 770_000,
      latestAt: '2026-08-01T00:00:00.000Z',
    } as any);

    const { result } = renderHook(() => useActivitySummary(['w1', 'w2'], '1M'), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.data).toBeDefined());

    expect(mockGetActivitySummary).toHaveBeenCalledWith('1M', ['w1', 'w2']);
    expect(result.current.data?.count).toBe(14);
  });

  it('refetches when the period changes', async () => {
    mockGetActivitySummary.mockResolvedValue({
      count: 1,
      receivedSats: 0,
      sentSats: 0,
      latestAt: null,
    } as any);

    const { rerender, result } = renderHook(
      ({ timeframe }: { timeframe: '1W' | '1Y' }) => useActivitySummary(['w1'], timeframe),
      {
        wrapper: createWrapper(queryClient),
        initialProps: { timeframe: '1W' as '1W' | '1Y' },
      }
    );
    await waitFor(() => expect(result.current.data).toBeDefined());

    rerender({ timeframe: '1Y' });
    await waitFor(() => expect(mockGetActivitySummary).toHaveBeenCalledWith('1Y', ['w1']));
  });

  it('reports a failed aggregate rather than hiding it', async () => {
    mockGetActivitySummary.mockRejectedValue(new Error('aggregate failed'));

    const { result } = renderHook(() => useActivitySummary(['w1'], '1W'), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });
});

describe('useWalletSparklines', () => {
  // Points spread evenly across the past week, as the endpoint reports them.
  const week = (values: number[]) => {
    const now = Date.now();
    const step = (7 * 86_400_000) / (values.length - 1);
    return values.map((value, index) => ({
      name: `p${index}`,
      value,
      timestamp: new Date(now - 7 * 86_400_000 + index * step).toISOString(),
    }));
  };

  // The sparkline is sampled on an hourly grid, so assert its shape: it opens
  // and closes on the reported balances and passes through only those values.
  const expectSparkline = (result: WalletSparklineResult | undefined, values: number[]) => {
    expect(result?.status).toBe('ready');
    const drawn = result?.status === 'ready' ? result.values : [];
    expect(drawn.length).toBeGreaterThan(100);
    expect(drawn[0]).toBe(values[0]);
    expect(drawn[drawn.length - 1]).toBe(values[values.length - 1]);
    expect(new Set(drawn)).toEqual(new Set(values));
  };
  let queryClient: QueryClient;
  beforeEach(() => {
    queryClient = createTestQueryClient();
    vi.clearAllMocks();
  });

  it('returns sparkline data per wallet', async () => {
    mockGetBalanceHistory
      .mockResolvedValueOnce(week([100, 200, 150]) as any)
      .mockResolvedValueOnce(week([500, 600]) as any);

    const wallets = [
      { id: 'w1', balance: 150 },
      { id: 'w2', balance: 600 },
    ];
    const { result } = renderHook(() => useWalletSparklines(wallets, '1W'), { wrapper: createWrapper(queryClient) });

    await waitFor(() => {
      expect(result.current['w1']?.status).toBe('ready');
      expect(result.current['w2']?.status).toBe('ready');
    });

    expectSparkline(result.current['w1'], [100, 200, 150]);
    expectSparkline(result.current['w2'], [500, 600]);
  });

  it('follows the selected period, keyed separately per period', async () => {
    const monthAgo = Date.now() - 30 * 86_400_000;
    mockGetBalanceHistory.mockResolvedValue([
      { name: 'Start', value: 100, timestamp: new Date(monthAgo).toISOString() },
      { name: 'Now', value: 300, timestamp: new Date().toISOString() },
    ] as any);
    const wallets = [{ id: 'w1', balance: 300 }];

    const { result, rerender } = renderHook(
      ({ timeframe }) => useWalletSparklines(wallets, timeframe),
      { initialProps: { timeframe: '1W' as const } as { timeframe: '1W' | '1M' }, wrapper: createWrapper(queryClient) }
    );
    await waitFor(() => expect(result.current['w1']?.status).toBe('ready'));
    // Hourly across a week.
    const week = result.current['w1'].status === 'ready' ? result.current['w1'].values : [];
    expect(week.length).toBeGreaterThan(100);

    rerender({ timeframe: '1M' });
    await waitFor(() => expect(mockGetBalanceHistory).toHaveBeenCalledWith('1M', 300, ['w1']));
    await waitFor(() => {
      const month = result.current['w1'];
      // Daily across a month: the card draws the same period as the chart above it.
      expect(month.status === 'ready' && month.values.length).toBeGreaterThanOrEqual(31);
      expect(month.status === 'ready' && month.values.length).toBeLessThan(40);
    });
  });

  it('returns empty object for empty wallets', () => {
    const { result, rerender } = renderHook(
      ({ wallets }) => useWalletSparklines(wallets, '1W'),
      { initialProps: { wallets: [] as Array<{ id: string; balance: number }> }, wrapper: createWrapper(queryClient) },
    );
    const firstFallback = result.current;
    expect(firstFallback).toEqual({});
    rerender({ wallets: firstFallback ? [] : [] });
    // When wallets reference is unchanged, fallback map is memoized
    const stableWallets = [{ id: 'w-pending', balance: 100 }];
    mockGetBalanceHistory.mockImplementation(() => new Promise(() => {}));
    const pendingView = renderHook(
      () => useWalletSparklines(stableWallets, '1W'),
      { wrapper: createWrapper(queryClient) },
    );
    const pendingFallback1 = pendingView.result.current;
    pendingView.rerender();
    expect(pendingView.result.current).toBe(pendingFallback1);
  });

  it('marks wallets with fewer than 2 real points unavailable', async () => {
    mockGetBalanceHistory
      .mockResolvedValueOnce([{ name: 'Now', value: 100 }] as any) // only 1 point
      .mockResolvedValueOnce(week([200, 300]) as any);

    const wallets = [
      { id: 'w1', balance: 100 },
      { id: 'w2', balance: 300 },
    ];
    const { result } = renderHook(() => useWalletSparklines(wallets, '1W'), { wrapper: createWrapper(queryClient) });

    await waitFor(() => {
      expect(result.current['w2']?.status).toBe('ready');
    });

    expect(result.current['w1']).toEqual({ status: 'unavailable' });
    expectSparkline(result.current['w2'], [200, 300]);
  });

  it('handles API errors gracefully', async () => {
    mockGetBalanceHistory
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(week([400, 500]) as any);

    const wallets = [
      { id: 'w-fail', balance: 0 },
      { id: 'w-ok', balance: 500 },
    ];
    const { result } = renderHook(() => useWalletSparklines(wallets, '1W'), { wrapper: createWrapper(queryClient) });

    await waitFor(() => {
      expect(result.current['w-ok']?.status).toBe('ready');
    });

    expect(result.current['w-fail']).toEqual({ status: 'error' });
    expectSparkline(result.current['w-ok'], [400, 500]);
  });

  it('keys requests by current balance and ignores an older in-flight result', async () => {
    const oldRequest = createDeferred<any[]>();
    const newRequest = createDeferred<any[]>();
    mockGetBalanceHistory
      .mockReturnValueOnce(oldRequest.promise)
      .mockReturnValueOnce(newRequest.promise);

    const { result, rerender } = renderHook(
      ({ balance }) => useWalletSparklines([{ id: 'w1', balance }], '1W'),
      { initialProps: { balance: 100 }, wrapper: createWrapper(queryClient) }
    );
    await waitFor(() => expect(mockGetBalanceHistory).toHaveBeenCalledWith('1W', 100, ['w1']));

    rerender({ balance: 200 });
    await waitFor(() => expect(mockGetBalanceHistory).toHaveBeenCalledWith('1W', 200, ['w1']));

    oldRequest.resolve(week([90, 100]));
    await act(async () => undefined);
    expect(result.current['w1']).toEqual({ status: 'unavailable' });

    newRequest.resolve(week([180, 200]));
    await waitFor(() => {
      expectSparkline(result.current['w1'], [180, 200]);
    });
  });

  it('uses deterministic query identity when wallets are reordered', async () => {
    mockGetBalanceHistory
      .mockResolvedValueOnce(week([10, 20]) as any)
      .mockResolvedValueOnce(week([30, 40]) as any);
    const walletA = { id: 'a', balance: 20 };
    const walletB = { id: 'b', balance: 40 };

    const { result, rerender } = renderHook(
      ({ wallets }) => useWalletSparklines(wallets, '1W'),
      {
        initialProps: { wallets: [walletB, walletA] },
        wrapper: createWrapper(queryClient),
      }
    );
    await waitFor(() => expect(result.current.a?.status).toBe('ready'));

    rerender({ wallets: [walletA, walletB] });
    await act(async () => undefined);

    expect(mockGetBalanceHistory).toHaveBeenCalledTimes(2);
    expect(mockGetBalanceHistory.mock.calls).toEqual([
      ['1W', 20, ['a']],
      ['1W', 40, ['b']],
    ]);
  });
});
