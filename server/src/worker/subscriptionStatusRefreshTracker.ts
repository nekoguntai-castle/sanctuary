/**
 * Per-network bookkeeping for the periodic subscription status refresh: the
 * round-robin page cursor, page outcome metrics, and the completed-pass
 * timestamp. A pass only counts as complete when every page in it was actually
 * refreshed, so a pass that ran through a disconnected network or a lost
 * ownership does not make the backstop look healthy.
 *
 * The completed-pass timestamp therefore has no series until a clean pass
 * finishes. Each network also gets a tracking-since timestamp the first time
 * this process sees it, so an age alert has a series from boot.
 */

import {
  recordSubscriptionStatusRefreshCycleCompleted,
  recordSubscriptionStatusRefreshPage,
  recordSubscriptionStatusRefreshTrackingSince,
} from '../observability/metrics/subscriptionStatusMetrics';
import type {
  BitcoinNetwork,
  SubscriptionStatusRefreshPageOutcome,
} from './electrumManager/types';

export interface SubscriptionStatusRefreshPageResult {
  scanned: number;
  nextCursor?: string;
  outcome: SubscriptionStatusRefreshPageOutcome;
}

export function createSubscriptionStatusRefreshTracker(
  pageSize: number,
  now: () => number = Date.now,
) {
  const cursors = new Map<BitcoinNetwork, string>();
  const incompleteCycles = new Set<BitcoinNetwork>();
  // Process lifetime: not reset with the cursors, so losing and regaining
  // ownership does not move the start of the age an alert measures.
  const tracked = new Set<BitcoinNetwork>();

  function trackSince(network: BitcoinNetwork, sinceMs: number): void {
    if (tracked.has(network)) return;
    tracked.add(network);
    recordSubscriptionStatusRefreshTrackingSince(network, sinceMs);
  }

  return {
    /** Record once per network when this process began tracking it. */
    trackSince,

    cursorFor(network: BitcoinNetwork): string | undefined {
      return cursors.get(network);
    },

    recordPage(network: BitcoinNetwork, result: SubscriptionStatusRefreshPageResult): void {
      trackSince(network, now());
      recordSubscriptionStatusRefreshPage(network, result.outcome);
      if (result.outcome !== 'refreshed') incompleteCycles.add(network);
      if (result.scanned === pageSize && result.nextCursor) {
        cursors.set(network, result.nextCursor);
        return;
      }
      cursors.delete(network);
      // The cursor wrapped: this page was the last of the pass.
      if (!incompleteCycles.delete(network)) {
        recordSubscriptionStatusRefreshCycleCompleted(network, now());
      }
    },

    /** A failed page is retried from the same cursor and taints the current pass. */
    recordFailure(network: BitcoinNetwork): void {
      trackSince(network, now());
      recordSubscriptionStatusRefreshPage(network, 'failed');
      incompleteCycles.add(network);
    },

    clear(): void {
      cursors.clear();
      incompleteCycles.clear();
    },
  };
}
