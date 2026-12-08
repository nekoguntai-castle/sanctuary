import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pendingUnconfirmedLockCount: vi.fn(() => 0),
  getBreaker: vi.fn(),
  getTelegramTransportDiagnostics: vi.fn(),
}));

vi.mock('../../../src/infrastructure', () => ({
  pendingUnconfirmedLockCount: mocks.pendingUnconfirmedLockCount,
}));
vi.mock('../../../src/services/circuitBreaker', () => ({
  circuitBreakerRegistry: { get: mocks.getBreaker },
}));
vi.mock('../../../src/services/telegram/api', () => ({
  getTelegramTransportDiagnostics: mocks.getTelegramTransportDiagnostics,
}));

import {
  readSubscriptionFacts,
  readTelegramCircuit,
} from '../../../src/worker/diagnostics/processSources';

describe('worker process diagnostics sources', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pendingUnconfirmedLockCount.mockReturnValue(0);
  });

  it('reads the lock itself and the live subscriptions, not the tracked set', () => {
    mocks.pendingUnconfirmedLockCount.mockReturnValue(2);
    const facts = readSubscriptionFacts(
      { isSubscriptionOwner: () => true },
      { totalSubscribedAddresses: 40, liveSubscribedAddresses: 7 } as never,
    );
    expect(facts).toEqual({
      lockHeld: true,
      trackedAddresses: 40,
      subscribedAddresses: 7,
      pendingUnconfirmedLockReleases: 2,
    });
  });

  it('reports nothing held and nothing subscribed before the manager exists', () => {
    expect(readSubscriptionFacts(null, undefined)).toEqual({
      lockHeld: false,
      trackedAddresses: 0,
      subscribedAddresses: 0,
      pendingUnconfirmedLockReleases: 0,
    });
  });

  it('returns no Telegram circuit when this process registered none', () => {
    mocks.getBreaker.mockReturnValue(undefined);
    expect(readTelegramCircuit()).toBeUndefined();
    expect(mocks.getBreaker).toHaveBeenCalledWith('telegram');
    expect(mocks.getTelegramTransportDiagnostics).not.toHaveBeenCalled();
  });

  it('joins the Telegram breaker health with the transport timestamps', () => {
    mocks.getBreaker.mockReturnValue({
      getHealth: () => ({ state: 'open', failures: 3, totalRequests: 9 }),
    });
    mocks.getTelegramTransportDiagnostics.mockReturnValue({
      lastFailureAt: 1_000,
      lastSuccessAt: 500,
      lastFailureClass: 'timeout',
    });
    expect(readTelegramCircuit()).toEqual({
      state: 'open',
      failures: 3,
      totalRequests: 9,
      lastFailure: 1_000,
      lastSuccess: 500,
      lastFailureClass: 'timeout',
    });
  });
});
