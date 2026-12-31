/**
 * Server background service lifecycle wiring.
 *
 * Keep lifecycle ownership out of the HTTP entrypoint so service ordering,
 * retries, and shutdown behavior stay testable.
 */

import { isWorkerHealthMonitorEnabled } from '../config/operationalEnv';
import { notificationService } from '../websocket/notifications';
import { registerService } from './serviceRegistry';
import { initializeRevocationService, shutdownRevocationService } from './tokenRevocation';
import { getSyncService } from './syncService';
import { startWorkerHealthMonitor, stopWorkerHealthMonitor } from './workerHealth';
import { cleanupOrphanedExportSnapshots } from './transactionExport/exportSnapshot';
import { cleanupOrphanedAdminBackups } from './backupService/stagingCleanup';
import { startCaptureParticipant, stopCaptureParticipant } from './supportPackage/captureRuntime';

export function registerServerBackgroundServices(): void {
  registerService({
    name: 'support-capture-participant',
    start: () => startCaptureParticipant('api'),
    stop: () => stopCaptureParticipant(),
    critical: false,
    maxRetries: 1,
    backoffMs: [1000],
  });

  registerService({
    name: 'transaction-export-cleanup',
    start: async () => {
      await cleanupOrphanedExportSnapshots();
    },
    critical: false,
    maxRetries: 1,
    backoffMs: [1000],
  });

  registerService({
    name: 'admin-backup-cleanup',
    start: async () => {
      await cleanupOrphanedAdminBackups();
    },
    critical: false,
    maxRetries: 1,
    backoffMs: [1000],
  });

  registerService({
    name: 'token-revocation',
    start: async () => {
      initializeRevocationService();
    },
    stop: () => shutdownRevocationService(),
    critical: false,
    maxRetries: 1,
    backoffMs: [1000],
  });

  registerService({
    name: 'notifications',
    start: () => notificationService.start(),
    stop: () => notificationService.stop(),
    critical: false,
    maxRetries: 2,
    backoffMs: [1000, 3000],
  });

  // Worker-heartbeat and sync both depend on a live worker process.
  // Test environments (E2E, integration harnesses) run the server alone,
  // so `WORKER_HEALTH_MONITOR_ENABLED=false` lets them skip the critical
  // worker dependency without turning down the whole startup manager.
  if (isWorkerHealthMonitorEnabled()) {
    registerService({
      name: 'worker-heartbeat',
      start: () => startWorkerHealthMonitor(),
      stop: () => stopWorkerHealthMonitor(),
      critical: true,
      maxRetries: 10,
      backoffMs: [1000, 2000, 5000, 10000],
    });

    const syncService = getSyncService();
    registerService({
      name: 'sync',
      start: () => syncService.start(),
      stop: () => syncService.stop(),
      critical: false,
      dependsOn: ['worker-heartbeat'],
      maxRetries: 3,
      backoffMs: [2000, 5000, 10000],
    });
  }
}
