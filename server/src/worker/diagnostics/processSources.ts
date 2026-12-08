/**
 * Reads of this worker process's own state for diagnostics: the Electrum
 * subscription facts and the Telegram circuit. Kept out of the worker entry so
 * the snapshot wiring there stays a list of sources.
 */

import { pendingUnconfirmedLockCount } from '../../infrastructure';
import { circuitBreakerRegistry } from '../../services/circuitBreaker';
import { getTelegramTransportDiagnostics } from '../../services/telegram/api';
import type { ElectrumSubscriptionManager } from '../electrumManager';
import type { WorkerDiagnosticsSource, WorkerSubscriptionFactsSource } from './snapshot';

type ElectrumHealthMetrics = ReturnType<ElectrumSubscriptionManager['getHealthMetrics']>;

/**
 * What is true of the Electrum subscription right now. The older diagnostics
 * fields report the manager's running flag as "owner" and the tracked set as
 * "subscribed". The tracked set is populated before any network connects and
 * keeps addresses whose network dropped or whose subscribe failed.
 */
export function readSubscriptionFacts(
  manager: Pick<ElectrumSubscriptionManager, 'isSubscriptionOwner'> | null,
  metrics: ElectrumHealthMetrics | undefined,
): WorkerSubscriptionFactsSource {
  return {
    lockHeld: manager?.isSubscriptionOwner() ?? false,
    trackedAddresses: metrics?.totalSubscribedAddresses ?? 0,
    subscribedAddresses: metrics?.liveSubscribedAddresses ?? 0,
    pendingUnconfirmedLockReleases: pendingUnconfirmedLockCount(),
  };
}

/** The Telegram breaker registered in this process, if any. */
export function readTelegramCircuit(): WorkerDiagnosticsSource['telegramCircuit'] {
  const health = circuitBreakerRegistry.get('telegram')?.getHealth();
  if (!health) return undefined;
  const transport = getTelegramTransportDiagnostics();
  return {
    state: health.state,
    failures: health.failures,
    totalRequests: health.totalRequests,
    lastFailure: transport.lastFailureAt,
    lastSuccess: transport.lastSuccessAt,
    lastFailureClass: transport.lastFailureClass,
  };
}
