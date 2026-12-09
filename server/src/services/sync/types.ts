/**
 * Sync Service Types
 *
 * Shared types for the sync service modules.
 */

export interface SyncResult {
  success: boolean;
  addresses: number;
  transactions: number;
  utxos: number;
  error?: string;
}

export type PollingMode = 'worker-delegated' | 'in-process';

export interface SyncHealthMetrics {
  isRunning: boolean;
  subscribedAddresses: number;
  subscriptionsEnabled: boolean;
  subscriptionOwnership: SubscriptionOwnership;
  pollingMode: PollingMode;
}

export type SubscriptionOwnership = 'self' | 'external' | 'unavailable' | 'disabled';

/** In-memory lifecycle and reporting state owned by the API-process SyncService. */
export interface SyncState {
  isRunning: boolean;
  subscriptionsEnabled: boolean;
  subscriptionOwnership: SubscriptionOwnership;
  pollingMode: PollingMode;
}
