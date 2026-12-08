/**
 * Sync Service - Compatibility re-export
 *
 * This file preserves the original import path so existing code continues to work.
 * The remaining compatibility implementation is modularized into services/sync/:
 *
 *   sync/syncService.ts        - Status, confirmation, and subscription coordination
 *   sync/syncIntentAdmission.ts - Canonical durable wallet-history admission
 *   sync/types.ts              - Shared types
 *   sync/index.ts              - Barrel re-exports
 */

export { default, getSyncService } from './sync';
export type { SyncResult, SyncHealthMetrics, SubscriptionOwnership, PollingMode } from './sync';
