import {
  MAX_HANDOFF_FAILURES,
  claimBroadcastAlert,
  listDueBroadcastAlerts,
  settleBroadcastAlert,
  type NotificationKey,
} from '../../repositories/broadcastNotificationRepository';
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
    await settleBroadcastAlert(alert.transactionId, alert.leaseToken, alert.failures, delivered);
    if (!delivered) {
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

export async function drainBroadcastAlerts(): Promise<void> {
  const due = await listDueBroadcastAlerts(new Date());
  // Claim only when a delivery slot is free, never a whole batch in advance.
  for (let i = 0; i < due.length; i += 5) {
    await Promise.all(due.slice(i, i + 5).map(deliverBroadcastAlert));
  }
}
