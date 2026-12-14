import {
  MAX_HANDOFF_FAILURES,
  claimBroadcastAlert,
  countExhaustedBroadcastAlerts,
  listDueBroadcastAlerts,
  releaseExpiredBroadcastLeases,
  settleBroadcastAlert,
  type NotificationKey,
} from '../../repositories/broadcastNotificationRepository';
import { broadcastAlertsExhausted } from '../../observability/metrics';
import { createLogger } from '../../utils/logger';

const log = createLogger('NOTIFY:BROADCAST_OUTBOX');
/** Never let an alert failure change the result of an accepted payment. */
export async function deliverBroadcastAlert(key: NotificationKey): Promise<void> {
  try {
    const alert = await claimBroadcastAlert(key, new Date());
    if (!alert) return;
    const delivered = await import('./dispatch.js')
      .then(({ handoffBroadcastAlert }) => handoffBroadcastAlert(alert))
      .catch(() => false);
    const settled = await settleBroadcastAlert(alert.transactionId, alert.leaseToken, alert.failures, delivered);
    if (!settled) {
      // The handoff outlived its lease, so another pass owns the alert now and
      // may send it again.
      log.warn('Broadcast alert lease lost before settlement', { delivered });
    } else if (!delivered) {
      const failures = alert.failures + 1;
      if (failures >= MAX_HANDOFF_FAILURES) log.error('Broadcast alert handoff exhausted', { failures });
      else log.warn('Broadcast alert handoff deferred', { failures });
    }
  } catch {
    // A failed acknowledgement leaves the lease recoverable. Do not include
    // provider errors, payment data or destination identifiers in these logs.
    log.warn('Broadcast alert handoff interrupted');
  }
}

export async function drainBroadcastAlerts(): Promise<{ due: number; exhausted: number }> {
  const now = new Date();
  const abandoned = await releaseExpiredBroadcastLeases(now);
  if (abandoned.exhausted > 0) log.error('Broadcast alert handoff exhausted', { abandonedLeases: abandoned.exhausted });
  const due = await listDueBroadcastAlerts(now);
  // Claim only when a delivery slot is free, never a whole batch in advance.
  for (let i = 0; i < due.length; i += 5) {
    await Promise.all(due.slice(i, i + 5).map(deliverBroadcastAlert));
  }
  const exhausted = await countExhaustedBroadcastAlerts();
  broadcastAlertsExhausted.set(exhausted);
  return { due: due.length, exhausted };
}
