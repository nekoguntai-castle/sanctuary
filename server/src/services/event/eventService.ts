/**
 * Event Service
 *
 * Unified service for emitting transaction events across the application.
 * Coordinates between the internal event bus and WebSocket broadcasts.
 */

import * as transactionEvents from './transactionEvents';
import type {
  TransactionBroadcastResult,
  TransactionReceivedData,
  TransactionConfirmationData,
} from './types';

/**
 * Unified Event Service
 */
class EventService {
  emitTransactionSent(data: TransactionBroadcastResult): void {
    transactionEvents.emitTransactionSent(data);
  }

  emitTransactionReceived(data: TransactionReceivedData): void {
    transactionEvents.emitTransactionReceived(data);
  }

  emitTransactionConfirmed(data: TransactionConfirmationData): void {
    transactionEvents.emitTransactionConfirmed(data);
  }
}

export const eventService = new EventService();
export default eventService;
