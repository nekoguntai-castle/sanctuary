/**
 * Observability Module
 *
 * Centralized observability infrastructure.
 *
 * @module observability
 */

export {
  metricsService,
  httpRequestDuration,
  httpRequestsTotal,
  httpRequestSize,
  httpResponseSize,
  websocketConnections,
  websocketMessagesTotal,
  walletSyncsTotal,
  walletSyncDuration,
  transactionBroadcastsTotal,
  broadcastAlertsExhausted,
  activeWallets,
  activeUsers,
  authCsrfSessionStaleTotal,
  circuitBreakerState,
  rateLimitHitsTotal,
  rateLimitBackendErrorsTotal,
  redisUninitializedAccessTotal,
  cacheOperationsTotal,
  jobQueueDepth,
  jobProcessingDuration,
  notificationJobResultsTotal,
  dbQueryDuration,
  dbConnectionPool,
  // Electrum pool metrics
  electrumPoolConnections,
  electrumPoolWaitingRequests,
  electrumPoolAcquisitionsTotal,
  electrumPoolAcquisitionDuration,
  electrumPoolHealthCheckFailures,
  electrumServerHealth,
  electrumServerConnections,
  electrumServerBackoffLevel,
  electrumServerWeight,
  electrumCircuitBreakerState,
  // Helper functions
  normalizePath,
  recordCircuitBreakerState,
  recordCacheOperation,
  updateJobQueueMetrics,
  updateElectrumPoolMetrics,
} from './metrics';
