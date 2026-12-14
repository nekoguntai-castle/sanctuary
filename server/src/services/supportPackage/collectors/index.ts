/**
 * Support Package Collector Registration
 *
 * Imports all collector modules to trigger their self-registration,
 * then re-exports the registry functions.
 */

// Re-export registry functions
export {
  registerCollector,
  registerShareableCollector,
  getCollectors,
  getShareableCollectors,
} from './registry';

// Import collectors to trigger registration
import './system';
import './health';
import './config';
import './notificationEligibility';
import './notificationQueue';
import './notificationWorker';
import './notificationWorkerFleet';
import './notificationTelemetry';
import './notificationDeadLetters';
import './circuitBreakers';
import './deadLetterQueue';
import './telegram';
import './webhooks';
import './sync';
import './database';
import './wallets';
import './walletSync';
import './schedulerRetirementReadiness';
import './walletLogs';
import './electrumPool';
import './jobQueue';
import './workerHealth';
import './auditLog';
import './cache';
import './push';
import './container';
import './agentWallets';
import './aiIntelligence';
import './backups';
import './broadcastAlerts';
import './devices';
import './drafts';
import './mcp';
import './mobilePermissions';
import './vaultPolicy';
