import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  completed: vi.fn(),
  trackingSince: vi.fn(),
}));

vi.mock('../../../src/observability/metrics/subscriptionStatusMetrics', () => ({
  recordSubscriptionStatusRefreshPage: mocks.page,
  recordSubscriptionStatusRefreshCycleCompleted: mocks.completed,
  recordSubscriptionStatusRefreshTrackingSince: mocks.trackingSince,
}));

import { createSubscriptionStatusRefreshTracker } from '../../../src/worker/subscriptionStatusRefreshTracker';

describe('subscription status refresh tracker: tracking-since', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records when tracking began once per network', () => {
    const tracker = createSubscriptionStatusRefreshTracker(200, () => 5_000);

    tracker.trackSince('mainnet', 1_000);
    tracker.trackSince('mainnet', 2_000);
    tracker.trackSince('testnet4', 3_000);

    expect(mocks.trackingSince.mock.calls).toEqual([['mainnet', 1_000], ['testnet4', 3_000]]);
    expect(mocks.completed).not.toHaveBeenCalled();
  });

  it('starts tracking a network first seen by a refresh page or a failure', () => {
    // Non-regression: a network that only ever returns skipped_disconnected or
    // fails never stamps a completed pass, so it had no series to alert on.
    const tracker = createSubscriptionStatusRefreshTracker(200, () => 7_000);

    tracker.recordPage('signet', { scanned: 200, nextCursor: 'a', outcome: 'skipped_disconnected' });
    tracker.recordPage('signet', { scanned: 3, outcome: 'skipped_disconnected' });
    tracker.recordFailure('regtest');
    tracker.recordFailure('regtest');

    expect(mocks.trackingSince.mock.calls).toEqual([['signet', 7_000], ['regtest', 7_000]]);
    expect(mocks.completed).not.toHaveBeenCalled();
  });

  it('keeps the tracking-since time across a cursor reset', () => {
    const tracker = createSubscriptionStatusRefreshTracker(200, () => 9_000);

    tracker.trackSince('mainnet', 1_000);
    tracker.clear();
    tracker.recordPage('mainnet', { scanned: 0, outcome: 'refreshed' });

    expect(mocks.trackingSince).toHaveBeenCalledExactlyOnceWith('mainnet', 1_000);
    expect(mocks.completed).toHaveBeenCalledExactlyOnceWith('mainnet', 9_000);
  });
});
