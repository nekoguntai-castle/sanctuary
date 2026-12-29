import { act,fireEvent,render,screen,waitFor } from '@testing-library/react';
import { beforeEach,describe,expect,it,vi } from 'vitest';
import { WebSocketStatsCard } from '../../../src/components/SystemSettings/WebSocketStatsCard';
import * as adminApi from '../../../src/api/admin';

vi.mock('../../../src/api/admin', () => ({
  getWebSocketStats: vi.fn(),
}));

function createStats(overrides: Record<string, unknown> = {}) {
  return {
    connections: {
      current: 10,
      max: 100,
      maxPerUser: 5,
      uniqueUsers: 4,
    },
    subscriptions: {
      total: 12,
      channels: 3,
      channelList: ['wallet:w1:txs', 'blocks'],
    },
    rateLimits: {
      maxMessagesPerSecond: 50,
      gracePeriodMs: 10000,
      gracePeriodMessageLimit: 100,
      maxSubscriptionsPerConnection: 25,
    },
    recentRateLimitEvents: [],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('WebSocketStatsCard branch coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders null after loading when API returns no stats object', async () => {
    vi.mocked(adminApi.getWebSocketStats).mockResolvedValue(null as never);
    const { container } = render(<WebSocketStatsCard />);

    await waitFor(() => {
      expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('WebSocket Status')).not.toBeInTheDocument();
      expect(container.firstChild).toBeNull();
    });
  });

  it('covers auto-refresh interval callback path', async () => {
    const intervalCallbacks: Array<() => void> = [];
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((cb: TimerHandler) => {
        if (typeof cb === 'function') {
          intervalCallbacks.push(cb as () => void);
        }
        return 0 as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval);

    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);

    vi.mocked(adminApi.getWebSocketStats).mockResolvedValue(createStats() as never);

    const view = render(<WebSocketStatsCard />);

    await waitFor(() => {
      expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(1);
    });

    expect(intervalCallbacks.length).toBeGreaterThan(0);
    await act(async () => {
      intervalCallbacks[0]();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(2);
    });

    view.unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();

    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it('enters and exits refreshing state when manual refresh is clicked', async () => {
    const next = deferred<any>();
    vi.mocked(adminApi.getWebSocketStats)
      .mockResolvedValueOnce(createStats() as never)
      .mockImplementationOnce(() => next.promise);

    render(<WebSocketStatsCard />);

    await waitFor(() => expect(screen.getByText('WebSocket Status')).toBeInTheDocument());

    const refreshButton = screen.getByRole('button');
    fireEvent.click(refreshButton);

    expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(refreshButton.querySelector('.animate-spin')).not.toBeNull();
    });

    next.resolve(createStats());
    await waitFor(() => expect(screen.getByText('WebSocket Status')).toBeInTheDocument());
  });

  it('covers empty channels branch and all rate-limit reason style branches', async () => {
    vi.mocked(adminApi.getWebSocketStats).mockResolvedValue(
      createStats({
        subscriptions: {
          total: 2,
          channels: 1,
          channelList: [],
        },
        recentRateLimitEvents: [
          {
            timestamp: new Date().toISOString(),
            reason: 'grace_period_exceeded',
            userId: 'user-11111111',
            details: 'Grace limit hit',
          },
          {
            timestamp: new Date().toISOString(),
            reason: 'per_second_exceeded',
            userId: 'user-22222222',
            details: 'Rate per second hit',
          },
          {
            timestamp: new Date().toISOString(),
            reason: 'custom_reason',
            details: 'Custom limiter trigger',
          },
        ],
      }) as never
    );

    render(<WebSocketStatsCard />);

    await waitFor(() => expect(screen.getByText('Rate Limit Events')).toBeInTheDocument());

    expect(screen.queryByText(/Active Channels \(/)).not.toBeInTheDocument();
    expect(screen.getByText('grace period exceeded')).toBeInTheDocument();
    expect(screen.getByText('per second exceeded')).toBeInTheDocument();
    expect(screen.getByText('custom reason')).toBeInTheDocument();
    expect(screen.getByText('user-111...')).toBeInTheDocument();
    expect(screen.getByText('user-222...')).toBeInTheDocument();
    expect(screen.getByText('Custom limiter trigger')).toBeInTheDocument();
  });

  it('falls back wallet channel type label to "base" when channel suffix is missing', async () => {
    vi.mocked(adminApi.getWebSocketStats).mockResolvedValue(
      createStats({
        subscriptions: {
          total: 2,
          channels: 2,
          channelList: ['wallet:wallet12345678', 'wallet:wallet12345678:txs'],
        },
      }) as never
    );

    render(<WebSocketStatsCard />);

    await waitFor(() => expect(screen.getByText(/Wallets \(1\)/)).toBeInTheDocument());
    expect(screen.getByText('base, txs')).toBeInTheDocument();
  });

  it('handles global-only channels and zero max connections', async () => {
    vi.mocked(adminApi.getWebSocketStats).mockResolvedValue(
      createStats({
        connections: {
          current: 0,
          max: 0,
          maxPerUser: 5,
          uniqueUsers: 4,
        },
        subscriptions: {
          total: 1,
          channels: 1,
          channelList: ['blocks'],
        },
      }) as never
    );

    const { container } = render(<WebSocketStatsCard />);

    await waitFor(() => expect(screen.getByText(/Active Channels \(1\)/)).toBeInTheDocument());
    expect(screen.getByText('blocks')).toBeInTheDocument();
    expect(screen.queryByText(/Wallets \(/)).not.toBeInTheDocument();
    expect(container.querySelector('[style="width: 0%;"]')).toBeInTheDocument();
  });

  it('skips polling while document is hidden and refreshes when tab becomes visible', async () => {
    let hidden = true;
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const intervalCallbacks: Array<() => void> = [];
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((cb: TimerHandler) => {
        if (typeof cb === 'function') intervalCallbacks.push(cb as () => void);
        return 0 as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);

    vi.mocked(adminApi.getWebSocketStats).mockResolvedValue(createStats() as never);

    const view = render(<WebSocketStatsCard />);
    expect(adminApi.getWebSocketStats).not.toHaveBeenCalled();

    // Interval tick while hidden is skipped
    await act(async () => {
      intervalCallbacks[0]();
      await Promise.resolve();
    });
    expect(adminApi.getWebSocketStats).not.toHaveBeenCalled();

    // visibilitychange while still hidden does not fetch
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(adminApi.getWebSocketStats).not.toHaveBeenCalled();

    // Becoming visible triggers fetch
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => {
      expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(1);
      expect(screen.getByText('WebSocket Status')).toBeInTheDocument();
    });

    view.unmount();
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    hiddenSpy.mockRestore();
  });

  it('ignores late responses that resolve after unmount', async () => {
    const pending = deferred<any>();
    vi.mocked(adminApi.getWebSocketStats).mockImplementationOnce(() => pending.promise);

    const view = render(<WebSocketStatsCard />);
    expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(1);

    view.unmount();

    await act(async () => {
      pending.resolve(createStats());
      await Promise.resolve();
    });
  });

  it('renders error card when loading stats fails and ignores superseded requests', async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    vi.mocked(adminApi.getWebSocketStats)
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    render(<WebSocketStatsCard />);
    expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(1);

    // Trigger a newer visibility refresh while first request is still pending
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(adminApi.getWebSocketStats).toHaveBeenCalledTimes(2);

    // Resolve the newer request first, then the stale request
    await act(async () => {
      second.resolve(createStats({ connections: { current: 42, max: 100, maxPerUser: 5, uniqueUsers: 4 } }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText('42')).toBeInTheDocument());

    await act(async () => {
      first.resolve(createStats({ connections: { current: 1, max: 100, maxPerUser: 5, uniqueUsers: 1 } }));
      await Promise.resolve();
    });
    expect(screen.getByText('42')).toBeInTheDocument();

    // Error state rendering
    vi.mocked(adminApi.getWebSocketStats).mockRejectedValueOnce(new Error('Stats unavailable'));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => {
      expect(screen.getByText('Stats unavailable')).toBeInTheDocument();
    });
  });
});
