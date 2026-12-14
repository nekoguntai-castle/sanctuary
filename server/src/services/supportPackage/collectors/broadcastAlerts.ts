/**
 * Broadcast Alerts Collector
 *
 * Backlog of the broadcast alert outbox. An exhausted alert has used every
 * handoff retry and stays in the table until an operator looks at it.
 */

import { getBroadcastAlertBacklog } from '../../../repositories/broadcastNotificationRepository';
import { getErrorMessage } from '../../../utils/errors';
import { registerCollector } from './registry';

registerCollector('broadcastAlerts', async () => {
  try {
    return await getBroadcastAlertBacklog();
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
});
