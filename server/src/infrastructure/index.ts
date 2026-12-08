/**
 * Infrastructure Module
 *
 * Centralized infrastructure services for the application.
 * Provides distributed cache, event bus, and other cross-cutting concerns.
 */

export {
  initializeRedis,
  shutdownRedis,
  getDistributedCache,
  getNamespacedCache,
  getDistributedEventBus,
  isRedisConnected,
  getRedisClient,
  getBullMqConnectionOptions,
  getBullMqConnectionKey,
  checkRedisHealth,
} from './redis';

export {
  acquireLock,
  releaseLock,
  extendLock,
  withLock,
  isLocked,
  initializeDistributedLock,
  shutdownDistributedLock,
  pendingUnconfirmedLockCount,
  LockAuthorityUnavailableError,
  type DistributedLock,
  type LockAuthorityMode,
  type LockOptions,
} from './distributedLock';

export {
  queueConsolidationSuggestionNotification,
  queueDraftNotification,
  queueTransactionNotification,
  queueWebhookDeliveryNotification,
  shutdownNotificationDispatcher,
  type ConsolidationSuggestionNotificationPayload,
  type DraftNotificationPayload,
  type TransactionNotificationPayload,
  type TransactionEnqueueResult,
  type WebhookDeliveryNotificationPayload,
} from './notificationDispatcher';
