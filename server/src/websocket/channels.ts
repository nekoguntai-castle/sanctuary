/**
 * WebSocket Channel Subscription Management
 *
 * Handles channel subscription/unsubscription logic with:
 * - Subscription limits per connection
 * - Wallet access validation for wallet-specific channels
 * - Batch subscribe/unsubscribe for efficient multi-channel operations
 * - Event-to-channel routing for broadcast fanout
 */

import { checkWalletAccessUncached } from '../services/accessControl';
import {
  getWalletIdFromWebSocketChannel,
  isWebSocketWalletEventType,
  isWebSocketWalletChannel,
  WebSocketChannels,
} from '@sanctuary/shared/types/websocket';
import { createLogger } from '../utils/logger';
import { getErrorMessage } from '../utils/errors';
import {
  websocketRateLimitHits,
  websocketSubscriptions,
} from '../observability/metrics';
import {
  MAX_SUBSCRIPTIONS_PER_CONNECTION,
  AuthenticatedWebSocket,
  WebSocketEvent,
  bumpSubscriptionGeneration,
} from './types';
import { recordRateLimitEvent } from './rateLimiter';
import { isClientLiveForAdmission } from './clientAdmission';

const log = createLogger('WS:CHANNELS');

/**
 * Callback interface for channel operations that need to interact with the server
 */
export interface ChannelCallbacks {
  /** Send a message to the client */
  sendToClient(client: AuthenticatedWebSocket, message: unknown): boolean;
  /** Get the subscriptions map */
  getSubscriptions(): Map<string, Set<AuthenticatedWebSocket>>;
}

function emitSubscriptionLimitExceeded(
  client: AuthenticatedWebSocket,
  channel: string,
  callbacks: ChannelCallbacks
): void {
  log.warn('Subscription limit exceeded', {
    userId: client.userId,
    subscriptionCount: client.subscriptions.size,
    channel,
  });
  websocketRateLimitHits.inc({ reason: 'subscription_limit' });
  recordRateLimitEvent(
    client.userId || null,
    'subscription_limit',
    `${client.subscriptions.size}/${MAX_SUBSCRIPTIONS_PER_CONNECTION} subscriptions`
  );
  callbacks.sendToClient(client, {
    type: 'error',
    data: {
      code: 'SUBSCRIPTION_LIMIT_EXCEEDED',
      message: `Subscription limit of ${MAX_SUBSCRIPTIONS_PER_CONNECTION} exceeded`,
      current: client.subscriptions.size,
      limit: MAX_SUBSCRIPTIONS_PER_CONNECTION,
      hint: 'Consider using fewer subscriptions or increase MAX_WS_SUBSCRIPTIONS',
    },
  });
}

/**
 * Handle subscription request
 * SECURITY: Validates that user has access to wallet-specific channels
 */
export async function handleSubscribe(
  client: AuthenticatedWebSocket,
  data: { channel: string },
  callbacks: ChannelCallbacks
): Promise<void> {
  if (!isClientLiveForAdmission(client)) return;
  const { channel } = data;
  const subscriptions = callbacks.getSubscriptions();

  // Check subscription limit
  if (client.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
    emitSubscriptionLimitExceeded(client, channel, callbacks);
    return;
  }

  // Validate subscription based on authentication
  if (isWebSocketWalletChannel(channel) && !client.userId) {
    callbacks.sendToClient(client, {
      type: 'error',
      data: { message: 'Authentication required for wallet subscriptions' },
    });
    return;
  }

  // Validate wallet access for wallet-specific channels
  if (isWebSocketWalletChannel(channel) && client.userId) {
    const walletId = getWalletIdFromWebSocketChannel(channel);
    if (walletId) {
      let access: Awaited<ReturnType<typeof checkWalletAccessUncached>>;
      try {
        access = await checkWalletAccessUncached(walletId, client.userId);
      } catch (error) {
        // Fail closed: an unverifiable access check must not subscribe or crash the API.
        log.warn('Wallet access check failed during subscribe', {
          userId: client.userId,
          walletId,
          error: getErrorMessage(error),
        });
        if (isClientLiveForAdmission(client)) {
          callbacks.sendToClient(client, {
            type: 'error',
            data: {
              code: 'SUBSCRIPTION_CHECK_FAILED',
              message: 'Unable to verify wallet access; retry later',
              channel,
            },
          });
        }
        return;
      }
      if (!isClientLiveForAdmission(client)) return;
      if (!access.hasAccess) {
        log.warn(`User ${client.userId} denied access to wallet ${walletId}`);
        callbacks.sendToClient(client, {
          type: 'error',
          data: { message: 'Access denied to this wallet' },
        });
        return;
      }
    }
  }

  // Add to subscriptions (re-check cap synchronously after async access check)
  if (!client.subscriptions.has(channel)) {
    if (client.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      emitSubscriptionLimitExceeded(client, channel, callbacks);
      return;
    }
    client.subscriptions.add(channel);
    bumpSubscriptionGeneration(client);
    if (!subscriptions.has(channel)) subscriptions.set(channel, new Set());
    subscriptions.get(channel)!.add(client);
    websocketSubscriptions.inc();
  }

  log.info(`Client subscribed to ${channel} (total subscribers: ${subscriptions.get(channel)!.size})`);

  callbacks.sendToClient(client, {
    type: 'subscribed',
    data: { channel },
  });
}

/**
 * Handle unsubscribe request
 */
export function handleUnsubscribe(
  client: AuthenticatedWebSocket,
  data: { channel: string },
  callbacks: ChannelCallbacks
): void {
  const { channel } = data;
  const subscriptions = callbacks.getSubscriptions();

  // Only process if actually subscribed
  if (!client.subscriptions.has(channel)) return;

  client.subscriptions.delete(channel);
  bumpSubscriptionGeneration(client);

  const subscribers = subscriptions.get(channel);
  if (subscribers) {
    subscribers.delete(client);
    if (subscribers.size === 0) {
      subscriptions.delete(channel);
    }
  }

  // Track subscription gauge
  websocketSubscriptions.dec();

  log.debug(`Client unsubscribed from ${channel}`);

  callbacks.sendToClient(client, {
    type: 'unsubscribed',
    data: { channel },
  });
}

type BatchAccessCheckResult = 'allowed' | 'denied' | 'failed' | 'disconnected';

async function checkBatchWalletAccess(
  client: AuthenticatedWebSocket,
  walletId: string,
  walletAccessCache: Map<string, boolean>
): Promise<BatchAccessCheckResult> {
  let hasAccess = walletAccessCache.get(walletId);
  if (hasAccess === undefined) {
    try {
      const access = await checkWalletAccessUncached(walletId, client.userId!);
      hasAccess = access.hasAccess;
      walletAccessCache.set(walletId, hasAccess);
    } catch (error) {
      log.warn('Wallet access check failed during batch subscribe', {
        userId: client.userId,
        walletId,
        error: getErrorMessage(error),
      });
      return 'failed';
    }
    if (!isClientLiveForAdmission(client)) return 'disconnected';
  }
  return hasAccess ? 'allowed' : 'denied';
}

function admitBatchChannel(
  client: AuthenticatedWebSocket,
  channel: string,
  subscriptions: Map<string, Set<AuthenticatedWebSocket>>,
  subscribed: string[],
  errors: { channel: string; reason: string }[],
): void {
  if (client.subscriptions.has(channel)) {
    subscribed.push(channel);
    return;
  }
  if (client.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
    errors.push({ channel, reason: 'Subscription limit reached' });
    return;
  }

  client.subscriptions.add(channel);
  bumpSubscriptionGeneration(client);

  if (!subscriptions.has(channel)) {
    subscriptions.set(channel, new Set());
  }
  subscriptions.get(channel)!.add(client);
  subscribed.push(channel);
  websocketSubscriptions.inc();
}

/**
 * Handle batch subscribe request (scalable subscription for many channels)
 * Reduces message count from O(N) to O(1) for N channels
 */
export async function handleSubscribeBatch(
  client: AuthenticatedWebSocket,
  data: { channels: string[] },
  callbacks: ChannelCallbacks
): Promise<void> {
  if (!isClientLiveForAdmission(client)) return;
  const { channels } = data;
  const subscriptions = callbacks.getSubscriptions();
  const subscribed: string[] = [];
  const errors: { channel: string; reason: string }[] = [];
  const walletAccessCache = new Map<string, boolean>();

  for (const channel of channels) {
    // Re-subscribing to an already-subscribed channel succeeds even at the limit
    if (client.subscriptions.has(channel)) {
      subscribed.push(channel);
      continue;
    }

    // Check subscription limit
    if (client.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      errors.push({ channel, reason: 'Subscription limit reached' });
      continue;
    }

    // Validate subscription based on authentication
    if (isWebSocketWalletChannel(channel) && !client.userId) {
      errors.push({ channel, reason: 'Authentication required' });
      continue;
    }

    // Validate wallet access for wallet-specific channels
    if (isWebSocketWalletChannel(channel) && client.userId) {
      const walletId = getWalletIdFromWebSocketChannel(channel);
      if (walletId) {
        const accessResult = await checkBatchWalletAccess(client, walletId, walletAccessCache);
        if (accessResult === 'disconnected') return;
        if (accessResult === 'failed') {
          errors.push({ channel, reason: 'Access check failed' });
          continue;
        }
        if (accessResult === 'denied') {
          errors.push({ channel, reason: 'Access denied' });
          continue;
        }
      }
    }

    admitBatchChannel(client, channel, subscriptions, subscribed, errors);
  }

  log.info(`Client batch subscribed to ${subscribed.length} channels (${errors.length} errors)`);

  callbacks.sendToClient(client, {
    type: 'subscribed_batch',
    data: { subscribed, errors: errors.length > 0 ? errors : undefined },
  });
}

/**
 * Handle batch unsubscribe request
 */
export function handleUnsubscribeBatch(
  client: AuthenticatedWebSocket,
  data: { channels: string[] },
  callbacks: ChannelCallbacks
): void {
  const { channels } = data;
  const subscriptions = callbacks.getSubscriptions();
  const unsubscribed: string[] = [];

  for (const channel of channels) {
    if (!client.subscriptions.has(channel)) continue;

    client.subscriptions.delete(channel);
    bumpSubscriptionGeneration(client);

    const subscribers = subscriptions.get(channel);
    if (subscribers) {
      subscribers.delete(client);
      if (subscribers.size === 0) {
        subscriptions.delete(channel);
      }
    }

    unsubscribed.push(channel);

    // Track subscription gauge
    websocketSubscriptions.dec();
  }

  log.debug(`Client batch unsubscribed from ${unsubscribed.length} channels`);

  callbacks.sendToClient(client, {
    type: 'unsubscribed_batch',
    data: { unsubscribed },
  });
}

/**
 * Get channels that should receive this event
 */
export function getChannelsForEvent(event: WebSocketEvent): string[] {
  const channels: string[] = [];

  // Global channels
  if (event.type === 'block' || event.type === 'newBlock') {
    channels.push(WebSocketChannels.blocks());
  }

  if (event.type === 'mempool') {
    channels.push(WebSocketChannels.mempool());
  }

  // Sync events go to global channel for cross-page cache updates
  if (event.type === 'sync') {
    channels.push(WebSocketChannels.syncAll());
  }

  // Transaction events go to global channel for cross-page cache updates
  // This ensures all browser windows receive updates even if wallet-specific
  // subscriptions failed due to auth race conditions
  if (event.type === 'transaction' || event.type === 'balance' || event.type === 'confirmation') {
    channels.push(WebSocketChannels.transactionsAll());
  }

  // Log events go to global channel for multi-window sync log visibility
  if (event.type === 'log') {
    channels.push(WebSocketChannels.logsAll());
  }

  // Wallet-specific channels
  if (event.walletId) {
    channels.push(WebSocketChannels.wallet(event.walletId));
    if (isWebSocketWalletEventType(event.type)) {
      channels.push(WebSocketChannels.walletEvent(event.walletId, event.type));
    }
  }

  // Address-specific channels
  if (event.addressId) {
    channels.push(WebSocketChannels.address(event.addressId));
  }

  return channels;
}
