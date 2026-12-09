import {
  WalletType,
  type Transaction,
  type Wallet,
  type WalletNetwork,
  type WebSocketBalanceData,
  type WebSocketConfirmationData,
  type WebSocketTransactionData,
} from '../../../types';
import type { Notification } from '../../NotificationToast';
import type { TabNetwork } from '../../NetworkTabs';
import type {
  BitcoinDashboardNetwork,
  BitcoinStatus,
  BlockData,
  FeeEstimates,
  MempoolData,
  QueuedBlocksSummary,
} from '../../../api/bitcoin';
import type { RecentTransaction } from '../../../api/transactions/types';
import { toTabNetwork } from '../../../app/networks';
import { toClientFeeEstimate } from '../../../app/feeTiers';
import type { SoundEvent } from '../../../hooks/useNotificationSound';
import { getErrorMessage } from '@sanctuary/shared/utils/errors';
import { isTransactionConfirmed } from '@sanctuary/shared/constants/transactions';

export interface DashboardFeeEstimate {
  fast: number;
  medium: number;
  slow: number;
}

interface MempoolSnapshot {
  mempoolBlocks: BlockData[];
  queuedBlocksSummary: QueuedBlocksSummary | null;
  lastMempoolUpdate: Date | null;
}

interface DashboardNotificationResult {
  notification: Omit<Notification, 'id'>;
  sound?: SoundEvent;
}

type DashboardTransaction = Transaction & { confirmed: boolean };

function numericValue(value: string | number | undefined | null): number {
  if (typeof value === 'string') {
    return parseInt(value, 10);
  }

  return value ?? 0;
}

export function resolveInitialNetwork(networkFromUrl: string | null): TabNetwork {
  return toTabNetwork(networkFromUrl);
}

export function applyNetworkSearchParam(searchParams: URLSearchParams, network: TabNetwork) {
  if (network === 'mainnet') {
    searchParams.delete('network');
  } else {
    searchParams.set('network', network);
  }

  return searchParams;
}

export function mapApiWalletToDashboardWallet(wallet: Wallet): Wallet {
  return {
    id: wallet.id,
    name: wallet.name,
    type: wallet.type as WalletType,
    balance: wallet.balance,
    scriptType: wallet.scriptType,
    network: (wallet.network as WalletNetwork) || 'mainnet',
    derivationPath: wallet.descriptor || '',
    fingerprint: wallet.fingerprint || '',
    label: wallet.name,
    xpub: '',
    lastSyncedAt: wallet.lastSyncedAt,
    lastSyncStatus: wallet.lastSyncStatus,
    // The API has always sent this; the whitelist simply dropped it, which is
    // why a failing dashboard wallet could show no reason at all.
    lastSyncError: wallet.lastSyncError,
    lastSyncFailureClass: wallet.lastSyncFailureClass,
    syncInProgress: wallet.syncInProgress,
    syncExecutionOwner: wallet.syncExecutionOwner,
    syncRetryCount: wallet.syncRetryCount,
    syncNextRetryAt: wallet.syncNextRetryAt,
    syncStartedAt: wallet.syncStartedAt,
    syncStateVersion: wallet.syncStateVersion,
    requestedIncrementalSyncGeneration: wallet.requestedIncrementalSyncGeneration,
    claimedIncrementalSyncGeneration: wallet.claimedIncrementalSyncGeneration,
    processedIncrementalSyncGeneration: wallet.processedIncrementalSyncGeneration,
    incrementalSyncClaimedAt: wallet.incrementalSyncClaimedAt,
    incrementalSyncLeaseExpiresAt: wallet.incrementalSyncLeaseExpiresAt,
    syncActionRequiredAt: wallet.syncActionRequiredAt,
    requestedFullResyncGeneration: wallet.requestedFullResyncGeneration,
    preparedFullResyncGeneration: wallet.preparedFullResyncGeneration,
    processedFullResyncGeneration: wallet.processedFullResyncGeneration,
  };
}

export function getFilteredWallets(wallets: Wallet[], selectedNetwork: TabNetwork): Wallet[] {
  return wallets
    .filter((wallet) => toTabNetwork(wallet.network) === selectedNetwork)
    .sort((a, b) => b.balance - a.balance);
}

export function countWalletsByNetwork(wallets: Wallet[]): Record<TabNetwork, number> {
  return {
    mainnet: wallets.filter((wallet) => toTabNetwork(wallet.network) === 'mainnet').length,
    testnet3: wallets.filter((wallet) => toTabNetwork(wallet.network) === 'testnet3').length,
    testnet4: wallets.filter((wallet) => toTabNetwork(wallet.network) === 'testnet4').length,
    signet: wallets.filter((wallet) => toTabNetwork(wallet.network) === 'signet').length,
  };
}

export function mapRecentTransaction(transaction: RecentTransaction): DashboardTransaction {
  const rawAmount = numericValue(transaction.amount);
  const amount = transaction.type === 'sent' ? -Math.abs(rawAmount) : Math.abs(rawAmount);

  return {
    id: transaction.id,
    txid: transaction.txid,
    walletId: transaction.walletId,
    amount,
    fee: transaction.fee ? numericValue(transaction.fee) : undefined,
    confirmations: transaction.confirmations,
    confirmed: isTransactionConfirmed(transaction),
    blockHeight: transaction.blockHeight,
    timestamp: transaction.blockTime ? new Date(transaction.blockTime).getTime() : Date.now(),
    label: transaction.label || '',
    type: transaction.type,
    isFrozen: !!transaction.isFrozen,
    isLocked: !!transaction.isLocked,
    lockedByDraftLabel: transaction.lockedByDraftLabel || undefined,
  };
}

export function toDashboardFeeEstimate(feeEstimates: FeeEstimates | undefined): DashboardFeeEstimate | null {
  if (!feeEstimates) {
    return null;
  }

  const { fastestFee, halfHourFee, hourFee } = toClientFeeEstimate(feeEstimates);
  return { fast: fastestFee, medium: halfHourFee, slow: hourFee };
}

/**
 * The parameter type is a declaration, not a guarantee. `FeeEstimates` types
 * these fields as `number`, but the response is never validated at runtime —
 * `apiClient.get<FeeEstimates>` is an unchecked assertion — so a null from the
 * node reaches this function as readily as a number, and `null.toFixed(1)`
 * threw during render and took the dashboard down with it. NaN and Infinity
 * got through too, and printed themselves.
 *
 * Anything that is not a finite number is not a rate, and the card already has
 * a way to say so. Keep the guard even though the type says it cannot happen.
 */
/**
 * True when a query failed *and* never delivered anything.
 *
 * The distinction carries the dashboard's error states. React Query keeps the
 * last good `data` through a failed refetch, and these queries are invalidated
 * constantly — visibility change, socket reconnect, every balance event. So
 * `isError` alone would blank a card that is displaying perfectly good figures,
 * and would yank a genuinely new user out of the welcome state on the first
 * transient blip. Only the absence of any answer means we never got one.
 */
export function neverAnswered(isError: boolean | undefined, data: unknown): boolean {
  return Boolean(isError) && data === undefined;
}

export function formatFeeRate(rate: number | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '---';
  if (rate >= 10) return Math.round(rate).toString();
  if (Number.isInteger(rate)) return rate.toString();
  return rate.toFixed(1);
}

export function getNodeStatus(
  statusLoading: boolean,
  bitcoinStatus: BitcoinStatus | undefined
): 'unknown' | 'checking' | 'connected' | 'error' {
  if (statusLoading) return 'checking';
  if (bitcoinStatus === undefined) return 'unknown';
  return bitcoinStatus.connected ? 'connected' : 'error';
}

/**
 * Data → presenter boundary for the node status card (PR B interface
 * contract). `data`/`isPlaceholderData`/`isLoading`/`error`/`dataUpdatedAt`
 * describe the query as it relates to `network`; `isLastKnown` is the
 * freshness verdict layered on top by `useNodeStatusFreshness`.
 */
export interface NodeStatusQueryState {
  /** Requested dashboard network for this observation. */
  network: BitcoinDashboardNetwork;
  /** Response data, or undefined before first success/on network mismatch. */
  data: BitcoinStatus | undefined;
  /** True while React Query is serving placeholder (previous-network) data. */
  isPlaceholderData: boolean;
  /** True on the initial load (no data at all yet). */
  isLoading: boolean;
  /** Last refetch error, if the latest attempt failed while retained data exists. */
  error: Error | null;
  /** React Query dataUpdatedAt (ms epoch) for the retained data; 0 when none. */
  dataUpdatedAt: number;
  /** True when retained data is older than two polling windows (120s) or a refetch failed. */
  isLastKnown: boolean;
}

/** The subset of a React Query result this module needs; kept minimal for testability. */
export interface BitcoinStatusQueryLike {
  data: BitcoinStatus | undefined;
  isPlaceholderData: boolean;
  isLoading: boolean;
  error: unknown;
  dataUpdatedAt: number;
}

/**
 * Normalizes an arbitrary query error (React Query does not constrain its
 * `error` field's type) into `Error | null` for the presenter boundary.
 */
export function normalizeQueryError(error: unknown): Error | null {
  if (error == null) {
    return null;
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(getErrorMessage(error));
}

/**
 * Builds the query-derived half of `NodeStatusQueryState` (everything but
 * freshness verdict, which `useNodeStatusFreshness` computes separately since
 * it needs a scheduled re-evaluation React Query itself does not provide).
 *
 * Invariant 9: previous-network data must never appear under the newly
 * selected network badge. A response only counts as "current" when it both
 * carries the requested network (guaranteed non-legacy by `getStatus`'s
 * normalization) and is not React Query's `keepPreviousData` placeholder from
 * a still-in-flight switch. Anything else reports `data: undefined` and
 * `isPlaceholderData: true` so the presenter shows `Checking…` rather than
 * reusing stale topology.
 */
export function buildNodeStatusQueryData(
  selectedNetwork: BitcoinDashboardNetwork,
  query: BitcoinStatusQueryLike
): Omit<NodeStatusQueryState, 'isLastKnown'> {
  const isCurrentNetworkData = query.data !== undefined && query.data.network === selectedNetwork;
  const dataIsUsable = isCurrentNetworkData && !query.isPlaceholderData;

  return {
    network: selectedNetwork,
    data: dataIsUsable ? query.data : undefined,
    isPlaceholderData: !dataIsUsable,
    isLoading: query.isLoading,
    error: normalizeQueryError(query.error),
    dataUpdatedAt: dataIsUsable ? query.dataUpdatedAt : 0,
  };
}

export function buildMempoolSnapshot(mempoolData: MempoolData | undefined): MempoolSnapshot {
  if (!mempoolData) {
    return {
      mempoolBlocks: [],
      queuedBlocksSummary: null,
      lastMempoolUpdate: null,
    };
  }

  return {
    mempoolBlocks: [...mempoolData.mempool, ...mempoolData.blocks],
    queuedBlocksSummary: mempoolData.queuedBlocksSummary || null,
    lastMempoolUpdate: new Date(),
  };
}

/** The app's unit-aware amount formatter (`useCurrency().format`). */
type AmountFormatter = (sats: number) => string;

export function buildTransactionNotification(
  data: WebSocketTransactionData,
  format: AmountFormatter,
): DashboardNotificationResult {
  const title = data.type === 'received' ? 'Bitcoin Received'
    : data.type === 'consolidation' ? 'Consolidation'
    : 'Bitcoin Sent';
  const prefix = data.type === 'received' ? '+' : '-';
  const sound = data.type === 'received' ? 'receive'
    : data.type === 'sent' || data.type === 'consolidation' ? 'send'
    : undefined;

  return {
    notification: {
      type: 'transaction',
      title,
      message: `${prefix}${format(Math.abs(data.amount ?? 0))} • ${data.confirmations ?? 0} confirmations`,
      duration: 10000,
      data,
    },
    sound,
  };
}

export function buildBalanceNotification(
  data: WebSocketBalanceData,
  format: AmountFormatter,
): Omit<Notification, 'id'> | null {
  const change = data.change ?? 0;

  if (Math.abs(change) <= 10000) {
    return null;
  }

  return {
    type: 'balance',
    title: 'Balance Updated',
    message: `${change > 0 ? '+' : '-'}${format(Math.abs(change))}`,
    duration: 8000,
    data,
  };
}

export function buildBlockNotification(data: { height: number; transactionCount?: number }): Omit<Notification, 'id'> {
  return {
    type: 'block',
    title: 'New Block Mined',
    message: `Block #${data.height.toLocaleString()} • ${data.transactionCount || 0} transactions`,
    duration: 6000,
    data,
  };
}

export function buildConfirmationNotification(
  data: WebSocketConfirmationData & { previousConfirmations?: number }
): DashboardNotificationResult | null {
  const confirmations = data.confirmations ?? 0;
  const isFirstConfirmation = data.previousConfirmations === 0 && confirmations >= 1;

  if (![1, 3, 6].includes(confirmations) && !isFirstConfirmation) {
    return null;
  }

  return {
    notification: {
      type: 'confirmation',
      title: 'Transaction Confirmed',
      message: `${confirmations} confirmation${confirmations > 1 ? 's' : ''} reached`,
      duration: 5000,
      data,
    },
    sound: isFirstConfirmation ? 'confirmation' : undefined,
  };
}
