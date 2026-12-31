/**
 * Sanctuary Background Worker
 *
 * Dedicated process for background operations that run independently
 * of the main API server. This worker handles:
 *
 * - Persistent Electrum subscriptions for real-time transaction detection
 * - Wallet synchronization job processing
 * - Notification delivery (Telegram, Push) with retries
 * - Transaction confirmation updates
 *
 * Features:
 * - Automatic Electrum reconnection with exponential backoff
 * - BullMQ job queue with distributed locking
 * - Health check endpoint for container orchestration
 * - Graceful shutdown handling
 */

// Load server/.env FIRST before any other module evaluates process.env
import './config/loadEnv';

// Initialize OpenTelemetry tracing FIRST
import { initializeOpenTelemetry, shutdownOpenTelemetry } from './utils/tracing/otel';
const otelPromise = initializeOpenTelemetry();

import os from 'node:os';
import { getConfig } from './config';
import { WALLET_SYNC_MUTATION_FENCE_FLOOR } from './constants/walletSyncActivation';
import { createLogger } from './utils/logger';
import { getErrorMessage } from './utils/errors';
import { registerFatalProcessHandlers } from './utils/fatalProcessHandlers';
import { exitNow } from './utils/processExit';
import { ensureWorkerEncryptionKey } from './worker/startupEncryptionKey';
import { verifyEncryptionKeyBinding } from './services/encryptionKeyBinding';
// Initialize Prometheus metrics collection for the worker process
import { metricsService } from './observability/metrics/registry';
import { updateJobQueueMetrics } from './observability/metrics/helpers';
import {
  recordSubscriptionStatusMismatch,
  type SubscriptionStatusSource,
} from './observability/metrics/subscriptionStatusMetrics';
import { createSubscriptionStatusRefreshTracker } from './worker/subscriptionStatusRefreshTracker';
import {
  connectWithRetry,
  disconnect,
  getLastDatabaseHealth,
  startDatabaseHealthCheck,
  stopDatabaseHealthCheck,
} from './models/prisma';
import {
  initializeDistributedLock,
  initializeRedis,
  isRedisConnected,
  shutdownDistributedLock,
  shutdownNotificationDispatcher,
  shutdownRedis,
} from './infrastructure';
import { WorkerJobQueue } from './worker/workerJobQueue';
import { ElectrumSubscriptionManager, type BitcoinNetwork } from './worker/electrumManager';
import { releaseSubscriptionBaseline } from './worker/electrumManager/subscriptionBaselines';
import { startHealthServer, type HealthServerHandle } from './worker/healthServer';
import { registerWorkerJobs } from './worker/jobs';
import { featureFlagService } from './services/featureFlagService';
import { circuitBreakerRegistry } from './services/circuitBreaker';
import { buildWorkerDiagnosticsSnapshot } from './worker/diagnostics/snapshot';
import { readSubscriptionFacts, readTelegramCircuit } from './worker/diagnostics/processSources';
import {
  RECURRING_SCHEDULE_RECONCILIATION_INTERVAL_MS,
  RecurringScheduleCoordinator,
  inspectRecurringScheduleHealth,
  type RecurringScheduleHealth,
} from './worker/recurringSchedules';
import {
  initializeNotificationTelemetry,
  getNotificationTelemetryLocalHealth,
  shutdownNotificationTelemetry,
} from './services/notifications/telemetry';
import { shutdownNotificationDeadLetterAggregateWriter } from './services/notifications/deadLetterAggregates';
import { WorkerHeartbeatWriter } from './services/workerHeartbeatRegistry';
import type {
  WorkerDiagnosticsRequest,
  WorkerDiagnosticsResponse,
  WalletSyncExecutionDiagnosticsVersion,
} from './internal/workerDiagnostics/protocol';
import { collectWalletSyncExecutionDiagnostics } from './worker/walletSyncExecutionRegistry';
import { startCaptureParticipant, stopCaptureParticipant } from './services/supportPackage/captureRuntime';
import { initializeRedisBridge, redisBridge, shutdownRedisBridge } from './websocket/redisBridge';
import { initializeCacheInvalidation, shutdownCacheInvalidation } from './services/cacheInvalidation';
import {
  createProductionWalletSyncRecoveryRuntime,
  type WalletSyncRecoveryRuntime,
} from './worker/walletSyncRecoveryRuntime';
import { resolvePersistedBitcoinNetwork } from './services/bitcoin/networks';
import { addressToScriptHash } from './services/bitcoin/electrum/methods';
import { shutdownElectrumPool } from './services/bitcoin/electrumPool';
import { closeWorkerSyncQueue } from './services/workerSyncQueue';
import { getPriceService } from './services/price';
import { getPushService } from './services/push/pushService';
import {
  createProductionSubscriptionCheckpointRuntime,
  type SubscriptionCheckpointRuntime,
} from './worker/subscriptionCheckpointRuntime';
import {
  createProductionNetworkHeaderReconciliationRuntime,
  type NetworkHeaderReconciliationRuntime,
} from './worker/networkHeaderReconciliationRuntime';
import { completeWalletSubscriptionEnrollment } from './worker/walletSubscriptionEnrollment';
import {
  drainSubscriptionStatusTails,
  runWorkerCleanup,
  startWorkerShutdownDeadline,
} from './worker/shutdownLifecycle';

const log = createLogger('WORKER');

// =============================================================================
// Global State
// =============================================================================

let jobQueue: WorkerJobQueue | null = null;
let electrumManager: ElectrumSubscriptionManager | null = null;
let healthServer: HealthServerHandle | null = null;
let reconciliationTimer: NodeJS.Timeout | null = null;
let reconciliationInFlight = false;
let reconciliationPromise: Promise<void> | null = null;
let scheduleReconciliationTimer: NodeJS.Timeout | null = null;
let periodicScheduleReconciliation: Promise<void> | null = null;
let metricsTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;
let shutdownExitCode: 0 | 1 = 0;
let recurringScheduleCoordinator: RecurringScheduleCoordinator | null = null;
let workerStartedAt = 0;
let diagnosticHeartbeat: WorkerHeartbeatWriter | null = null;
let walletSyncRecoveryRuntime: WalletSyncRecoveryRuntime | null = null;
let subscriptionCheckpointRuntime: SubscriptionCheckpointRuntime | null = null;
let subscriptionCheckpointTimer: NodeJS.Timeout | null = null;
let subscriptionStatusRefreshTimer: NodeJS.Timeout | null = null;
let subscriptionCheckpointInFlight = false;
let subscriptionStatusRefreshInFlight = false;
let subscriptionCheckpointPromise: Promise<void> | null = null;
let subscriptionStatusRefreshPromise: Promise<void> | null = null;
let networkHeaderReconciliationRuntime: NetworkHeaderReconciliationRuntime | null = null;
let networkHeaderReconciliationTimer: NodeJS.Timeout | null = null;
let subscriptionCheckpointNetworkIndex = 0;
let subscriptionStatusRefreshNetworkIndex = 0;
const subscriptionCheckpointCursors = new Map<BitcoinNetwork, string>();
const subscriptionStatusTails = new Map<string, Promise<void>>();
let subscriptionCheckpointMutationTail: Promise<void> = Promise.resolve();
let stopUiEventBridge: (() => Promise<void>) | null = null;

// Reconciliation interval - clean up stale subscriptions every 15 minutes
const RECONCILIATION_INTERVAL_MS = 15 * 60 * 1000;
const SUBSCRIPTION_CHECKPOINT_INTERVAL_MS = 1_000;
const SUBSCRIPTION_STATUS_REFRESH_INTERVAL_MS = 60_000;
const SUBSCRIPTION_CHECKPOINT_PAGE_SIZE = 200;
const subscriptionStatusRefreshTracker = createSubscriptionStatusRefreshTracker(
  SUBSCRIPTION_CHECKPOINT_PAGE_SIZE,
);
const NETWORK_HEADER_RECONCILIATION_INTERVAL_MS = 5_000;

/**
 * Start publishing this process's WebSocket events onto the Redis bridge.
 *
 * The worker serves no WebSocket clients, so every broadcast it makes - sync
 * status, wallet logs, transaction and balance updates - would otherwise be
 * dropped. Publishing onto the bridge hands them to the API process, which fans
 * them out to the browsers connected to it.
 *
 * Best-effort: losing the UI channel costs visibility, never the background
 * work itself, so it must never fail startup.
 */
async function startUiEventBridge(): Promise<void> {
  try {
    await initializeRedisBridge({ publishOnly: true });
    stopUiEventBridge = shutdownRedisBridge;
  } catch (error) {
    log.error('WebSocket bridge unavailable, worker events will not reach the UI', {
      error: getErrorMessage(error),
    });
  }
}

function getWorkerDiagnosticsSnapshot(
  workerConcurrency: number,
  walletSyncExecution?: WorkerDiagnosticsResponse['walletSyncExecution'],
  includeCircuitBreakers = false,
  includeSubscriptionFacts = false,
): WorkerDiagnosticsResponse {
  const electrumMetrics = electrumManager?.getHealthMetrics();
  return buildWorkerDiagnosticsSnapshot({
    workerStartedAt,
    concurrency: workerConcurrency,
    redisConnected: isRedisConnected(),
    databaseConnected: getLastDatabaseHealth() ?? undefined,
    notificationTelemetryWriter: getNotificationTelemetryLocalHealth(),
    walletSyncExecution,
    // This process's breakers: the API process cannot see them otherwise.
    circuitBreakers: includeCircuitBreakers ? circuitBreakerRegistry.getAllHealth() : undefined,
    subscriptionFacts: includeSubscriptionFacts
      ? readSubscriptionFacts(electrumManager, electrumMetrics)
      : undefined,
    notificationConsumerRunning:
      jobQueue?.isQueueWorkerRunning('notifications') ?? false,
    transactionHandlerRegistered:
      jobQueue?.hasRegisteredHandler('notifications', 'transaction-notify') ?? false,
    electrum: {
      managerRunning: electrumMetrics?.isRunning ?? false,
      connected: electrumManager?.isConnected() ?? false,
      // Shipped meanings, kept for strict consumers: the running flag and the
      // tracked set. The facts are in subscriptionFacts.
      subscriptionOwner: electrumMetrics?.isRunning ?? false,
      subscribedAddresses: electrumMetrics?.totalSubscribedAddresses ?? 0,
    },
    telegramCircuit: readTelegramCircuit(),
  });
}

async function getDirectWorkerDiagnosticsSnapshot(
  workerConcurrency: number,
  walletSyncExecutionVersion?: WalletSyncExecutionDiagnosticsVersion,
  includeCircuitBreakers = false,
  includeSubscriptionFacts = false,
): Promise<WorkerDiagnosticsResponse> {
  return getWorkerDiagnosticsSnapshot(
    workerConcurrency,
    walletSyncExecutionVersion === undefined
      ? undefined
      : await collectWalletSyncExecutionDiagnostics(walletSyncExecutionVersion),
    includeCircuitBreakers,
    includeSubscriptionFacts,
  );
}

function activeSubscriptionCheckpointRuntime(): SubscriptionCheckpointRuntime {
  if (!subscriptionCheckpointRuntime) {
    throw new Error('Subscription checkpoint runtime is not initialized');
  }
  return subscriptionCheckpointRuntime;
}

function logCheckpointDispatchFailures(
  context: string,
  result: {
    unavailable: number;
    dispatch: { publicationFailed: number; wakeUnavailable: number };
  },
): void {
  if (result.unavailable === 0
    && result.dispatch.publicationFailed === 0
    && result.dispatch.wakeUnavailable === 0) {
    return;
  }
  log.warn('Subscription checkpoint work remains durable for recovery', {
    context,
    unavailable: result.unavailable,
    publicationFailed: result.dispatch.publicationFailed,
    wakeUnavailable: result.dispatch.wakeUnavailable,
  });
}

function serializeSubscriptionCheckpointMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = subscriptionCheckpointMutationTail
    .catch(() => undefined)
    .then(operation);
  subscriptionCheckpointMutationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function enrollPendingSubscriptionPage(
  network: BitcoinNetwork,
): Promise<void> {
  if (!electrumManager?.isSubscriptionOwner()) return;
  const cursor = subscriptionCheckpointCursors.get(network);
  const result = await activeSubscriptionCheckpointRuntime().enrollPendingPage({
    network,
    ...(cursor !== undefined ? { cursor } : {}),
    limit: SUBSCRIPTION_CHECKPOINT_PAGE_SIZE,
  });
  logCheckpointDispatchFailures(`network:${network}`, result);
  if (result.scanned === SUBSCRIPTION_CHECKPOINT_PAGE_SIZE && result.nextCursor) {
    subscriptionCheckpointCursors.set(network, result.nextCursor);
  } else {
    subscriptionCheckpointCursors.delete(network);
  }
}

async function enrollWalletSubscriptions(
  walletId: string,
  walletNetwork: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const network = resolvePersistedBitcoinNetwork(walletNetwork);
  const runtime = activeSubscriptionCheckpointRuntime();
  await completeWalletSubscriptionEnrollment({ walletId, network, signal }, {
    runtime,
    isSubscriptionOwner: () => electrumManager?.isSubscriptionOwner() ?? false,
    ensureNetworkConnected: async (targetNetwork) => {
      if (!electrumManager) throw new Error('Electrum subscription manager is not initialized');
      await electrumManager.ensureNetworkConnected(targetNetwork);
    },
    // The runtime takes the global mutation lane itself: briefly for its read
    // of pending work, then again for its writes after the Electrum subscribe.
    // It never holds the lane across the subscribe, so wrapping it here would
    // nest the lane and change the lock order.
    serializeMutation: operation => operation(),
    onPageResult: result => logCheckpointDispatchFailures(`wallet:${walletId}`, result),
  });
}

async function recordSubscriptionStatuses(
  network: BitcoinNetwork,
  statuses: Map<string, string | null>,
  source: SubscriptionStatusSource,
): Promise<void> {
  for (const [address, status] of statuses) {
    await recordSubscriptionStatus(
      network,
      addressToScriptHash(address, network),
      status,
      source,
    );
  }
}

async function recordSubscriptionStatus(
  network: BitcoinNetwork,
  scriptHash: string,
  observedStatus: string | null,
  source: SubscriptionStatusSource,
): Promise<void> {
  // Shutdown closes admission before it snapshots the accepted tail map.
  if (isShuttingDown) return;
  const key = `${network}:${scriptHash}`;
  const previous = subscriptionStatusTails.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => (
    recordSubscriptionStatusPages(network, scriptHash, observedStatus, source)
  ));
  subscriptionStatusTails.set(key, current);
  try {
    await current;
  } finally {
    if (subscriptionStatusTails.get(key) === current) {
      subscriptionStatusTails.delete(key);
    }
  }
}

async function recordSubscriptionStatusPages(
  network: BitcoinNetwork,
  scriptHash: string,
  observedStatus: string | null,
  source: SubscriptionStatusSource,
): Promise<void> {
  let cursor: string | undefined;
  do {
    if (!electrumManager?.isSubscriptionOwner()) return;
    const result = await serializeSubscriptionCheckpointMutation(() => (
      activeSubscriptionCheckpointRuntime().recordStatusPage({
        network,
        scriptHash,
        observedStatus,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: SUBSCRIPTION_CHECKPOINT_PAGE_SIZE,
      })
    ));
    logCheckpointDispatchFailures(`status:${network}:${scriptHash}`, result);
    recordSubscriptionStatusMismatch(network, source, result.intentsRaised);
    cursor = result.scanned === SUBSCRIPTION_CHECKPOINT_PAGE_SIZE
      ? result.nextCursor
      : undefined;
  } while (cursor !== undefined);
}

// =============================================================================
// Worker Startup
// =============================================================================

async function startWorker(): Promise<void> {
  log.info('Starting Sanctuary Background Worker...');
  const config = getConfig();

  // A validated encryption key is required before any job handler registers.
  if (!(await ensureWorkerEncryptionKey(log))) {
    exitNow(1);
    return;
  }

  // Wait for OTEL initialization
  await otelPromise;

  // Connect to database
  log.info('Connecting to database...');
  await connectWithRetry();
  // Compose starts the worker before the backend, so it enforces the key check itself.
  await verifyEncryptionKeyBinding();
  await startDatabaseHealthCheck();
  log.info('Database connected');

  // Initialize Redis (required for worker)
  log.info('Connecting to Redis...');
  await initializeRedis();
  if (!isRedisConnected()) {
    throw new Error('Redis is required for worker - check REDIS_URL');
  }
  initializeDistributedLock('redis-required');
  initializeNotificationTelemetry('worker');
  // The worker detects most transaction and confirmation changes; publish the
  // matching cache invalidations so API replicas drop their stale entries.
  initializeCacheInvalidation();

  const uiEventBridgeStarted = startUiEventBridge();
  log.info('Redis connected');

  // Observe capture arms before BullMQ can consume any retained notification jobs.
  await startCaptureParticipant('notification-worker');

  // Initialize job queue
  log.info('Initializing job queue...');
  const workerConcurrency = config.worker.concurrency;

  jobQueue = new WorkerJobQueue({
    concurrency: workerConcurrency,
    concurrencyByQueue: {
      sync: config.sync.maxConcurrentSyncs,
    },
    queues: ['sync', 'notifications', 'confirmations', 'maintenance'],
    autorun: false,
  });

  // Register handlers before BullMQ workers start consuming retained jobs.
  registerWorkerJobs(jobQueue, { enrollWalletSubscriptions });
  await jobQueue.initialize();
  log.info('Job handlers registered', {
    jobs: jobQueue.getRegisteredJobs(),
  });

  recurringScheduleCoordinator = new RecurringScheduleCoordinator(
    jobQueue,
    config,
    async () => ({
      autopilotEnabled: await featureFlagService.isEnabled('treasuryAutopilot'),
      intelligenceEnabled: await featureFlagService.isEnabled(
        'treasuryIntelligence',
      ),
    }),
  );
  // Worker acknowledgement follows snapshot installation and schedule convergence.
  featureFlagService.configureRuntime(
    'worker',
    reconcileApplicableRecurringSchedules,
  );
  await featureFlagService.initialize();
  // Retained jobs can execute only after the durable feature snapshot is
  // installed, conditional schedules converge, the worker acknowledges it,
  // their progress has somewhere to be reported, and the elected subscription
  // runtime can enroll every address before a sync commits current state.
  await uiEventBridgeStarted;

  // Initialize Electrum subscription manager
  log.info('Starting Electrum subscription manager...');
  networkHeaderReconciliationRuntime = createProductionNetworkHeaderReconciliationRuntime(
    () => isShuttingDown
      ? null
      : (electrumManager?.getSubscriptionOwnershipEpoch() ?? null),
  );
  electrumManager = new ElectrumSubscriptionManager({
    onHeaderObservation: (network, observation, fetchHeaders) => {
      if (isShuttingDown || !networkHeaderReconciliationRuntime) {
        return Promise.resolve(null);
      }
      return networkHeaderReconciliationRuntime.observe(network, observation, fetchHeaders);
    },
    onAddressActivity: handleAddressActivity,
    onNetworkReady: enrollPendingSubscriptionPage,
    onNetworkTeardown: (network) => {
      networkHeaderReconciliationRuntime?.onNetworkTeardown(network);
    },
    onSubscriptionStatuses: recordSubscriptionStatuses,
  });
  subscriptionCheckpointRuntime = createProductionSubscriptionCheckpointRuntime(
    ({ network, addresses }) => {
      if (!electrumManager) {
        throw new Error('Electrum subscription manager is not initialized');
      }
      return electrumManager.subscribeCheckpointAddresses(network, addresses);
    },
    () => electrumManager?.isSubscriptionOwner() ?? false,
    releaseSubscriptionBaseline,
    serializeSubscriptionCheckpointMutation,
  );
  await electrumManager.start();
  await networkHeaderReconciliationRuntime.recoverDue();
  workerStartedAt = Date.now();
  // A refresh-age series per network from boot, so the stalled alert has data.
  for (const network of new Set([config.bitcoin.network, ...electrumManager.getManagedNetworks()])) {
    subscriptionStatusRefreshTracker.trackSince(network as BitcoinNetwork, workerStartedAt);
  }
  // The activation gate must observe this boot. Consumers remain stopped
  // until recurring schedules converge and retired stale work is purged.
  diagnosticHeartbeat = new WorkerHeartbeatWriter(
    () => getWorkerDiagnosticsSnapshot(workerConcurrency),
  );
  await diagnosticHeartbeat.write();
  diagnosticHeartbeat.start();
  await reconcileApplicableRecurringSchedules();
  startNetworkHeaderReconciliationTimer();
  startSubscriptionCheckpointTimer();
  startSubscriptionStatusRefreshTimer();
  jobQueue.startConsumers();
  await diagnosticHeartbeat.write();

  // Start health server only after required schedules are present.
  const healthPort = config.worker.healthPort;
  const workerHostname = os.hostname();
  healthServer = startHealthServer({
    port: healthPort,
    diagnostics: {
      secret: config.worker.diagnosticsSecret ?? '',
      timeoutMs: config.worker.diagnosticsTimeoutMs ?? 3000,
      maxBodyBytes: config.worker.diagnosticsMaxBodyBytes ?? 1024,
      maxConcurrentRequests: config.worker.diagnosticsMaxConcurrentRequests ?? 2,
      authWindowMs: config.worker.diagnosticsAuthWindowMs ?? 60_000,
      getSnapshot: (request: WorkerDiagnosticsRequest) =>
        getDirectWorkerDiagnosticsSnapshot(
          workerConcurrency,
          request?.walletSyncExecution === true
            ? request?.walletSyncExecutionVersion ?? 1
            : undefined,
          request?.circuitBreakers === true,
          request?.subscriptionFacts === true,
        ),
    },
    healthProvider: {
      getHealth: async () => {
        const scheduleHealth = await getRecurringScheduleHealth();
        const jobQueueHealthy =
          (jobQueue?.isHealthy() ?? false) && scheduleHealth.healthy;

        return {
          redis: isRedisConnected(),
          electrum: electrumManager?.isConnected() ?? false,
          jobQueue: jobQueueHealthy,
          recurringSchedules: scheduleHealth.healthy,
          // Informational only: a down bridge costs UI visibility, not work,
          // so it must not flip the worker to degraded.
          uiEventBridge: redisBridge.isActive(),
          startedAt: new Date(workerStartedAt).toISOString(),
          walletSyncActivation: walletSyncRecoveryRuntime?.getActivationState() ?? {
            status: 'dormant',
            requiredFloor: WALLET_SYNC_MUTATION_FENCE_FLOOR,
          },
        };
      },
      getMetrics: async () => {
        const queueHealth = await jobQueue?.getHealth();
        const electrumMetrics = electrumManager?.getHealthMetrics();
        const scheduleHealth = await getRecurringScheduleHealth();

        return {
          worker: {
            hostname: workerHostname,
            pid: process.pid,
            startedAt: new Date(workerStartedAt).toISOString(),
            concurrency: workerConcurrency,
            electrumSubscriptionOwner: electrumMetrics?.isRunning ?? false,
          },
          queues: queueHealth?.queues ?? {},
          electrum: {
            isRunning: electrumMetrics?.isRunning ?? false,
            ownershipRetryActive: electrumMetrics?.ownershipRetryActive ?? false,
            subscribedAddresses: electrumMetrics?.totalSubscribedAddresses ?? 0,
            networks: electrumMetrics?.networks ?? {},
          },
          subscriptionFacts: readSubscriptionFacts(electrumManager, electrumMetrics),
          jobCompletions: scheduleHealth.completionTimes,
          recurringSchedules: scheduleHealth,
          walletSyncActivation: walletSyncRecoveryRuntime?.getActivationState() ?? {
            status: 'dormant',
            requiredFloor: WALLET_SYNC_MUTATION_FENCE_FLOOR,
          },
        };
      },
    },
  });
  walletSyncRecoveryRuntime = createProductionWalletSyncRecoveryRuntime();
  await walletSyncRecoveryRuntime.start();

  // Initialize Prometheus metrics service
  metricsService.initialize();

  // Periodically update job queue depth metrics for Prometheus
  metricsTimer = setInterval(async () => {
    if (isShuttingDown || !jobQueue) return;
    try {
      const health = await jobQueue.getHealth();
      for (const [queue, stats] of Object.entries(health.queues)) {
        updateJobQueueMetrics(queue, stats.waiting, stats.active, stats.delayed, stats.failed);
      }
    } catch (error) {
      log.debug('Metrics update failed (best-effort)', { error: getErrorMessage(error) });
    }
  }, 15_000);
  metricsTimer.unref?.();

  startScheduleReconciliationTimer();

  // Start periodic reconciliation of subscriptions
  // This cleans up addresses from deleted wallets and subscribes to new ones
  startReconciliationTimer();

  log.info('Sanctuary Background Worker started successfully', {
    healthPort,
    concurrency: workerConcurrency,
    network: config.bitcoin.network,
    reconciliationInterval: `${RECONCILIATION_INTERVAL_MS / 60000}m`,
  });
}

/**
 * Start the periodic reconciliation timer
 */
function startReconciliationTimer(): void {
  // Run reconciliation periodically
  reconciliationTimer = setInterval(() => {
    if (isShuttingDown || !electrumManager || reconciliationInFlight) return;

    reconciliationInFlight = true;
    reconciliationPromise = (async () => {
      try {
        const network = getConfig().bitcoin.network as BitcoinNetwork;
        await enrollPendingSubscriptionPage(network);
        await electrumManager?.reconcileSubscriptions();
      } catch (error) {
        log.error('Subscription reconciliation failed', {
          error: getErrorMessage(error),
        });
      } finally {
        reconciliationInFlight = false;
        reconciliationPromise = null;
      }
    })();
  }, RECONCILIATION_INTERVAL_MS);
  reconciliationTimer.unref?.();

  log.info('Subscription reconciliation timer started', {
    interval: `${RECONCILIATION_INTERVAL_MS / 60000}m`,
  });
}

function startSubscriptionStatusRefreshTimer(): void {
  subscriptionStatusRefreshTimer = setInterval(() => {
    if (isShuttingDown || !electrumManager?.isSubscriptionOwner()) {
      subscriptionStatusRefreshTracker.clear();
      return;
    }
    if (subscriptionStatusRefreshInFlight) return;
    const networks = electrumManager.getManagedNetworks();
    const network = networks[subscriptionStatusRefreshNetworkIndex % networks.length];
    if (!network) return;
    subscriptionStatusRefreshInFlight = true;
    const cursor = subscriptionStatusRefreshTracker.cursorFor(network);
    const run = electrumManager.refreshSubscriptionStatusPage(network, {
      ...(cursor !== undefined ? { cursor } : {}),
      limit: SUBSCRIPTION_CHECKPOINT_PAGE_SIZE,
    }).then((result) => {
      subscriptionStatusRefreshTracker.recordPage(network, result);
    }).catch((error) => {
      subscriptionStatusRefreshTracker.recordFailure(network);
      log.error('Subscription status refresh failed', { error: getErrorMessage(error), network });
    }).finally(() => {
      subscriptionStatusRefreshInFlight = false;
      subscriptionStatusRefreshPromise = null;
      subscriptionStatusRefreshNetworkIndex += 1;
    });
    subscriptionStatusRefreshPromise = run;
    return run;
  }, SUBSCRIPTION_STATUS_REFRESH_INTERVAL_MS);
  subscriptionStatusRefreshTimer.unref?.();
}

function startSubscriptionCheckpointTimer(): void {
  subscriptionCheckpointTimer = setInterval(() => {
    if (isShuttingDown || !electrumManager?.isSubscriptionOwner()) {
      subscriptionCheckpointCursors.clear();
      return;
    }
    if (subscriptionCheckpointInFlight) return;
    const networks = electrumManager.getManagedNetworks();
    const network = networks[subscriptionCheckpointNetworkIndex % networks.length];
    if (!network) return;
    subscriptionCheckpointInFlight = true;
    const run = enrollPendingSubscriptionPage(network)
      .catch((error) => {
        log.error('Subscription checkpoint recovery failed', { error: getErrorMessage(error), network });
      })
      .finally(() => {
        subscriptionCheckpointInFlight = false;
        subscriptionCheckpointPromise = null;
        subscriptionCheckpointNetworkIndex += 1;
      });
    subscriptionCheckpointPromise = run;
    return run;
  }, SUBSCRIPTION_CHECKPOINT_INTERVAL_MS);
  subscriptionCheckpointTimer.unref?.();
}

// =============================================================================
// Event Handlers
// =============================================================================

function startNetworkHeaderReconciliationTimer(): void {
  networkHeaderReconciliationTimer = setInterval(() => {
    if (isShuttingDown || !networkHeaderReconciliationRuntime) return;
    void networkHeaderReconciliationRuntime.recoverDue().catch((error) => {
      log.error('Durable network-header recovery scan failed', {
        error: getErrorMessage(error),
      });
    });
  }, NETWORK_HEADER_RECONCILIATION_INTERVAL_MS);
  networkHeaderReconciliationTimer.unref?.();
}

/**
 * Handle address activity event from Electrum
 */
function handleAddressActivity(
  network: BitcoinNetwork,
  scriptHash: string,
  status: string | null,
): void {
  void recordSubscriptionStatus(network, scriptHash, status, 'notification').catch(error => {
    log.error('Failed to persist address activity checkpoint', {
      error: getErrorMessage(error),
      network,
      scriptHash,
    });
  });
}

// =============================================================================
// Scheduled Jobs
// =============================================================================

async function scheduleRecurringJobs(): Promise<void> {
  await reconcileApplicableRecurringSchedules();
}

// Test-only hook to exercise recurring job scheduling guard branches.
export async function __testOnlyScheduleRecurringJobs(): Promise<void> {
  await scheduleRecurringJobs();
}

async function reconcileApplicableRecurringSchedules(): Promise<void> {
  if (!recurringScheduleCoordinator) return;
  const result = await recurringScheduleCoordinator.reconcile();
  if (result.healthy) return;

  const failed = [
    ...failedScheduleIds(result.results),
    ...failedScheduleIds(result.removals),
  ];
  throw new Error(
    `Required recurring schedule reconciliation failed: ${failed.join(', ') || 'unknown schedule'}`,
  );
}

function failedScheduleIds(
  results: Record<string, { status: string }>,
): string[] {
  return Object.entries(results)
    .filter(([, result]) => result.status === 'failed')
    .map(([schedulerId]) => schedulerId);
}

async function getRecurringScheduleHealth(): Promise<RecurringScheduleHealth> {
  if (!jobQueue || !recurringScheduleCoordinator) {
    return {
      healthy: false,
      missing: [],
      mismatched: [],
      stale: [],
      unexpected: [],
      inspectionFailures: [],
      reconciliationFailed: true,
      heartbeatHealthy: false,
      completionTimes: {},
    };
  }
  const state = recurringScheduleCoordinator.getState();
  return inspectRecurringScheduleHealth(
    jobQueue,
    state.desired,
    Date.now(),
    state.forbidden,
    state.reconciliationHealthy,
    workerStartedAt,
  );
}

function startScheduleReconciliationTimer(): void {
  scheduleReconciliationTimer = setInterval(() => {
    // The coordinator serializes reconciles, so a hung Redis call would
    // otherwise queue another one every tick without bound.
    if (isShuttingDown || periodicScheduleReconciliation) return;
    periodicScheduleReconciliation = reconcileApplicableRecurringSchedules()
      .catch((error) => {
        log.error('Recurring schedule reconciliation failed', {
          error: getErrorMessage(error),
        });
      })
      .finally(() => {
        periodicScheduleReconciliation = null;
      });
  }, RECURRING_SCHEDULE_RECONCILIATION_INTERVAL_MS);
  scheduleReconciliationTimer.unref?.();
}

// =============================================================================
// Graceful Shutdown
// =============================================================================

async function shutdown(signal: string, exitCode: 0 | 1 = 0): Promise<void> {
  if (isShuttingDown) {
    if (exitCode === 1) {
      shutdownExitCode = 1;
    }
    return;
  }
  isShuttingDown = true;
  shutdownExitCode = exitCode;
  const shutdownDeadline = startWorkerShutdownDeadline(() => {
    shutdownExitCode = 1;
    exitNow(1);
  });

  log.info(`${signal} received, shutting down worker...`);

  // Revoke monitor ownership now and drain it alongside the remaining services.
  const databaseHealthStop = stopDatabaseHealthCheck();

  // Stop timers
  if (reconciliationTimer) {
    clearInterval(reconciliationTimer);
    reconciliationTimer = null;
  }
  if (subscriptionCheckpointTimer) {
    clearInterval(subscriptionCheckpointTimer);
    subscriptionCheckpointTimer = null;
  }
  if (subscriptionStatusRefreshTimer) {
    clearInterval(subscriptionStatusRefreshTimer);
    subscriptionStatusRefreshTimer = null;
  }
  if (networkHeaderReconciliationTimer) {
    clearInterval(networkHeaderReconciliationTimer);
    networkHeaderReconciliationTimer = null;
  }
  if (scheduleReconciliationTimer) {
    clearInterval(scheduleReconciliationTimer);
    scheduleReconciliationTimer = null;
  }
  if (metricsTimer) {
    clearInterval(metricsTimer);
    metricsTimer = null;
  }

  // Address activity callbacks are fire-and-forget at the Electrum boundary.
  // Admission is closed above, so this snapshot owns every accepted tail and
  // keeps its dependencies alive until the complete predecessor chain settles.
  await drainSubscriptionStatusTails(subscriptionStatusTails);

  // Wait for in-flight periodic checkpoint/status-refresh/reconciliation ticks before tearing down dependencies.
  await Promise.allSettled([
    subscriptionCheckpointPromise,
    subscriptionStatusRefreshPromise,
    reconciliationPromise,
  ]);
  subscriptionCheckpointCursors.clear();
  subscriptionStatusRefreshTracker.clear();
  subscriptionCheckpointInFlight = false;
  subscriptionStatusRefreshInFlight = false;
  reconciliationInFlight = false;

  // Stop health server first
  await runWorkerCleanup('Error closing support capture participant', stopCaptureParticipant);
  if (healthServer) {
    const server = healthServer;
    await runWorkerCleanup('Error closing health server', () => server.close());
  }
  if (walletSyncRecoveryRuntime) {
    const runtime = walletSyncRecoveryRuntime;
    await runWorkerCleanup('Error stopping wallet-sync recovery', () => runtime.stop());
    walletSyncRecoveryRuntime = null;
  }

  // Wait for any in-flight periodic schedule reconciliation before closing queues.
  await periodicScheduleReconciliation?.catch(() => undefined);

  // Drain job queue before tearing down Electrum subscriptions and checkpoint
  // runtimes so in-flight sync jobs never see nulled runtime dependencies.
  if (jobQueue) {
    const queue = jobQueue;
    await runWorkerCleanup('Error shutting down job queue', () => queue.shutdown());
  }

  // Stop Electrum subscriptions before stopping network-header reconciliation
  // so no live header event arrives after the reconciliation runtime is nulled.
  if (electrumManager) {
    const manager = electrumManager;
    await runWorkerCleanup('Error stopping Electrum manager', () => manager.stop());
    electrumManager = null;
  }
  if (networkHeaderReconciliationRuntime) {
    const runtime = networkHeaderReconciliationRuntime;
    await runWorkerCleanup('Error stopping network-header reconciliation', () => runtime.stop());
    networkHeaderReconciliationRuntime = null;
  }
  subscriptionCheckpointRuntime = null;

  // Close worker sync queue and Electrum connection pools before Redis closes
  await runWorkerCleanup('Error closing worker sync queue', closeWorkerSyncQueue);

  await runWorkerCleanup('Error shutting down Electrum pool', shutdownElectrumPool);

  // Shutdown notification dispatcher queue
  await runWorkerCleanup('Error shutting down notification dispatcher', shutdownNotificationDispatcher);

  // Shutdown price and push service provider registries
  await runWorkerCleanup('Error shutting down price service', () => getPriceService().shutdown());
  await runWorkerCleanup('Error shutting down push service', () => getPushService().shutdown());

  // Stop publishing WebSocket events before the shared Redis client closes
  if (stopUiEventBridge) {
    const stopBridge = stopUiEventBridge;
    await runWorkerCleanup('Error shutting down Redis WebSocket bridge', () => stopBridge());
    stopUiEventBridge = null;
  }

  // Flush pending cache-invalidation publishes while Redis is still open.
  shutdownCacheInvalidation();

  // Shutdown distributed locking
  shutdownDistributedLock();

  if (diagnosticHeartbeat) {
    await diagnosticHeartbeat.stop();
    diagnosticHeartbeat = null;
  }

  // Close the isolated best-effort telemetry connection before shared Redis.
  await shutdownNotificationTelemetry();
  shutdownNotificationDeadLetterAggregateWriter();

  // Close Redis
  try {
    featureFlagService.shutdownRuntime();
    await shutdownRedis();
  } catch (err) {
    log.error('Error shutting down Redis', { error: getErrorMessage(err) });
  }

  // Close database
  try {
    // The final disconnect must follow any health query or reconnect already in flight.
    await databaseHealthStop;
    await disconnect();
  } catch (err) {
    log.error('Error disconnecting database', { error: getErrorMessage(err) });
  }

  await shutdownOpenTelemetry();

  clearTimeout(shutdownDeadline);
  log.info('Worker shutdown complete');
  exitNow(shutdownExitCode);
}

// =============================================================================
// Main
// =============================================================================

// Start the worker
startWorker().catch((error) => {
  log.error('Worker startup failed', { error: error.message, stack: error.stack });
  exitNow(1);
});

// Graceful shutdown handlers
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
registerFatalProcessHandlers({ log, shutdown, exitNow });
