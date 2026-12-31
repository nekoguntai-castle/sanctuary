/**
 * Electrum Manager Types
 *
 * Shared types, interfaces, and configuration constants for
 * the Electrum subscription manager modules.
 */

import { loadElectrumSubscriptionLockConfig } from '../../config/operationalEnv';
import type { ElectrumClient } from '../../services/bitcoin/electrum';
import type { SubscriptionStatusSource } from '../../observability/metrics/subscriptionStatusMetrics';
import type { NetworkType } from '@sanctuary/shared/constants/bitcoin';
import type {
  HeaderRangeFetcher,
  RawHeaderObservation,
} from '../../services/sync/networkHeaderReconciler';

export type BitcoinNetwork = NetworkType;
export type { SubscriptionStatusSource };

/** How one status-refresh page ended, as reported by the manager. */
export type SubscriptionStatusRefreshPageOutcome =
  | 'refreshed'
  | 'skipped_disconnected'
  | 'skipped_not_owner';

export interface AddressWalletInfo {
  walletId: string;
  network: BitcoinNetwork;
}

export function getAddressSubscriptionKey(
  network: BitcoinNetwork,
  address: string,
): string {
  return `${network}:${address}`;
}

export function getAddressFromSubscriptionKey(key: string): string {
  const separatorIndex = key.indexOf(':');
  return separatorIndex === -1 ? key : key.slice(separatorIndex + 1);
}

export interface ElectrumManagerCallbacks {
  /** One durable path for the startup tip and every later raw header. */
  onHeaderObservation: (
    network: BitcoinNetwork,
    observation: RawHeaderObservation,
    fetchHeaders: HeaderRangeFetcher,
  ) => Promise<unknown>;
  /** Called for an exact live Electrum scripthash status notification. */
  onAddressActivity: (
    network: BitcoinNetwork,
    scriptHash: string,
    status: string | null,
  ) => void;
  /** Called after a network connection is ready, before current addresses are reconciled. */
  onNetworkReady?: (network: BitcoinNetwork) => Promise<void>;
  /** Called when a network subscription client is torn down so retired fetchers are cleared. */
  onNetworkTeardown?: (network: BitcoinNetwork) => void;
  /**
   * Called with authoritative statuses returned while subscribing, reconnecting
   * or refreshing. `source` says which path observed them; live notifications
   * use `onAddressActivity` and are tagged by the worker.
   */
  onSubscriptionStatuses?: (
    network: BitcoinNetwork,
    statuses: Map<string, string | null>,
    source: SubscriptionStatusSource,
  ) => Promise<void>;
}

export interface NetworkState {
  network: BitcoinNetwork;
  client: ElectrumClient;
  connected: boolean;
  subscribedToHeaders: boolean;
  subscribedAddresses: Set<string>;
  lastBlockHeight: number;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectAttempts: number;
  /**
   * Reconnect bookkeeping for a network that has never connected. `client` is
   * then the process-shared request client, which this state does not own:
   * it must never be detached or closed through the state.
   */
  placeholder?: true;
}

// Configuration constants
export const RECONNECT_BASE_DELAY_MS = 5000; // 5 seconds
export const RECONNECT_MAX_DELAY_MS = 60000; // 1 minute
export const RECONNECT_MAX_ATTEMPTS = 10; // After this, log error but keep trying
export const HEALTH_CHECK_INTERVAL_MS = 30000; // 30 seconds
export const SUBSCRIPTION_BATCH_SIZE = 500; // Max addresses per batch subscription
export const ELECTRUM_SUBSCRIPTION_LOCK_KEY = 'electrum:subscriptions';

const electrumSubscriptionLockConfig = loadElectrumSubscriptionLockConfig();

export const ELECTRUM_SUBSCRIPTION_LOCK_TTL_MS = electrumSubscriptionLockConfig.ttlMs;
export const ELECTRUM_SUBSCRIPTION_LOCK_REFRESH_MS = electrumSubscriptionLockConfig.refreshMs;
export const ELECTRUM_SUBSCRIPTION_LOCK_RETRY_MS = electrumSubscriptionLockConfig.retryMs;
