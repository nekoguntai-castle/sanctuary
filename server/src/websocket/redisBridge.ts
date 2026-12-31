/**
 * Redis WebSocket Bridge
 *
 * Enables WebSocket broadcasts to propagate across multiple server instances
 * via Redis pub/sub. This is essential for horizontal scaling.
 *
 * ## Architecture
 *
 * When a broadcast occurs on Instance A:
 * 1. Event is published to Redis channel
 * 2. Instance B receives event via subscription
 * 3. Instance B broadcasts to its local WebSocket clients
 * 4. Instance A also broadcasts locally (instance ID prevents loops)
 *
 * ## Graceful Degradation
 *
 * If Redis is unavailable, broadcasts are local-only (single instance mode).
 */

import { Redis } from 'ioredis';
import { randomBytes } from 'crypto';
import { createLogger } from '../utils/logger';
import { getErrorMessage } from '../utils/errors';
import { safeJsonParseUntyped } from '../utils/safeJson';
import { getRedisClient, isRedisConnected } from '../infrastructure/redis';
import { parseGatewayPushEvent, type GatewayPushEvent, type WebSocketEvent } from './types';
import type { WebSocketAuthorizationControl } from './authorizationControl';

const log = createLogger('WS:REDIS_BRIDGE');

// Channel for WebSocket broadcasts
const WS_BROADCAST_CHANNEL = 'sanctuary:ws:broadcast';
const WS_AUTHORIZATION_CONTROL_CHANNEL = 'sanctuary:ws:authorization-control';
/**
 * Gateway-only channel. Events here carry a private push audience (`userIds`)
 * and are handed to the push gateway connection only, never to browser clients.
 */
const WS_GATEWAY_CHANNEL = 'sanctuary:ws:gateway';

/**
 * Unique instance identifier for deduplication
 * Prevents processing our own published events
 */
const instanceId = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;

/**
 * Envelope for WebSocket events sent via Redis
 */
interface WebSocketEnvelope {
  event: WebSocketEvent;
  instanceId: string;
  timestamp: number;
}

interface GatewayEventEnvelope {
  event: GatewayPushEvent;
  instanceId: string;
  timestamp: number;
}

interface AuthorizationControlEnvelope {
  control: WebSocketAuthorizationControl;
  instanceId: string;
  timestamp: number;
}

/**
 * Bridge initialization options
 */
export interface RedisWebSocketBridgeOptions {
  /**
   * Publish without subscribing.
   *
   * The worker process has no WebSocket clients of its own, so it only ever
   * needs the publisher half. Skipping the subscriber avoids a second Redis
   * connection that would parse every fleet-wide broadcast and discard it.
   */
  publishOnly?: boolean;
}

/**
 * Callback type for handling remote broadcasts
 */
type BroadcastHandler = (event: WebSocketEvent) => void;
type ControlHandler = (control: WebSocketAuthorizationControl) => Promise<void> | void;
type GatewayEventHandler = (event: GatewayPushEvent) => void;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isAuthorizationControl(value: unknown): value is WebSocketAuthorizationControl {
  if (!value || typeof value !== 'object') return false;
  const control = value as Record<string, unknown>;
  if (control.version !== 1 || typeof control.type !== 'string') return false;
  if (control.type === 'wallet-access-changed') return isNonEmptyString(control.walletId);
  if (control.type === 'access-token-revoked') return isNonEmptyString(control.jti);
  if (control.type === 'user-access-revoked') return isNonEmptyString(control.userId);
  return false;
}

/** Validate the envelope and rebuild its event from validated fields only. */
function parseGatewayEventEnvelope(value: unknown): GatewayEventEnvelope | null {
  if (!value || typeof value !== 'object') return null;
  const envelope = value as Record<string, unknown>;
  const event = parseGatewayPushEvent(envelope.event);
  if (!event || !isNonEmptyString(envelope.instanceId) || typeof envelope.timestamp !== 'number') {
    return null;
  }
  return { event, instanceId: envelope.instanceId, timestamp: envelope.timestamp };
}

function isControlEnvelope(value: unknown): value is AuthorizationControlEnvelope {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as Record<string, unknown>;
  return isNonEmptyString(envelope.instanceId) &&
    typeof envelope.timestamp === 'number' &&
    isAuthorizationControl(envelope.control);
}

const BRIDGE_RETRY_INITIAL_MS = 1_000;
const BRIDGE_RETRY_MAX_MS = 30_000;

/**
 * Redis WebSocket Bridge for cross-instance broadcasting
 */
class RedisWebSocketBridge {
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;
  private isInitialized = false;
  private publishOnly = false;
  // A failed start is retried: without this the bridge stayed local-only for
  // the life of the process and every cross-process event was dropped.
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelayMs = BRIDGE_RETRY_INITIAL_MS;
  private attemptInFlight = false;
  private connectPromise: Promise<void> | null = null;
  private connectAbortController: AbortController | null = null;
  private reportedLocalOnly = false;
  /** A start requested while an attempt was in flight; see initialize(). */
  private queuedStart: RedisWebSocketBridgeOptions | null = null;
  /** Bumped on shutdown so an attempt that finishes afterwards discards itself. */
  private lifecycle = 0;
  private broadcastHandler: BroadcastHandler | null = null;
  private controlHandler: ControlHandler | null = null;
  private gatewayEventHandler: GatewayEventHandler | null = null;

  // Metrics
  private metrics = {
    published: 0,
    received: 0,
    errors: 0,
    skippedSelf: 0,
  };

  /**
   * Initialize the bridge with Redis pub/sub connections
   * Must be called after Redis is connected
   */
  async initialize(options: RedisWebSocketBridgeOptions = {}): Promise<void> {
    if (this.isInitialized) {
      log.warn('Redis WebSocket bridge already initialized');
      return;
    }
    if (this.attemptInFlight) {
      // Usually a duplicate call. After a shutdown, though, the in-flight
      // attempt is abandoned and will discard itself, so remember this start
      // and run it once that attempt has released its connections.
      this.queuedStart = options;
      return;
    }

    this.clearRetry();
    this.attemptInFlight = true;
    const lifecycle = this.lifecycle;
    let connected = false;
    const attempt = (async () => {
      try {
        connected = await this.connect(options);
        // Shut down while connecting: release what this attempt opened before
        // any later attempt can store its own connections in the same fields.
        if (connected && lifecycle !== this.lifecycle) await this.cleanup();
      } finally {
        this.attemptInFlight = false;
      }
    })();
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      this.connectPromise = null;
    }

    const queuedStart = this.queuedStart;
    this.queuedStart = null;
    if (lifecycle !== this.lifecycle) {
      if (queuedStart) await this.initialize(queuedStart);
      return;
    }
    if (connected) {
      this.isInitialized = true;
      this.retryDelayMs = BRIDGE_RETRY_INITIAL_MS;
      this.reportedLocalOnly = false;
      log.info('Redis WebSocket bridge initialized', { instanceId, publishOnly: this.publishOnly });
      return;
    }
    this.scheduleRetry(options);
  }

  /** Open the pub/sub connections. Resolves false when the bridge could not start. */
  private async connect(options: RedisWebSocketBridgeOptions): Promise<boolean> {
    if (!isRedisConnected()) {
      // Warn once; a process running without Redis would otherwise repeat this
      // on every retry for as long as it runs.
      const report = this.reportedLocalOnly ? log.debug : log.warn;
      this.reportedLocalOnly = true;
      report('Redis not connected, WebSocket bridge running in local-only mode');
      return false;
    }

    const abortController = new AbortController();
    this.connectAbortController = abortController;

    try {
      const redisClient = getRedisClient();
      if (!redisClient) {
        log.warn('Redis client not available, WebSocket bridge running in local-only mode');
        return false;
      }

      this.publishOnly = options.publishOnly === true;

      // Create dedicated pub/sub connections (required by Redis)
      // Subscriber connection enters pub/sub mode and can't be used for other commands
      this.publisher = redisClient.duplicate();
      this.subscriber = this.publishOnly ? null : redisClient.duplicate();

      // Wait for connections to be command-ready. Duplicate clients can reach
      // ready before listeners are attached, so handle already-ready clients.
      await Promise.all([
        this.waitForReady(this.publisher, 'Publisher', abortController.signal),
        ...(this.subscriber ? [this.waitForReady(this.subscriber, 'Subscriber', abortController.signal)] : []),
      ]);

      if (this.subscriber) {
        // Subscribe to broadcast channel
        await this.subscriber.subscribe(
          WS_BROADCAST_CHANNEL,
          WS_AUTHORIZATION_CONTROL_CHANNEL,
          WS_GATEWAY_CHANNEL,
        );

        // Handle incoming messages
        this.subscriber.on('message', (channel: string, message: string) => {
          if (channel === WS_BROADCAST_CHANNEL) {
            this.handleBroadcastMessage(message);
          } else if (channel === WS_AUTHORIZATION_CONTROL_CHANNEL) {
            void this.handleControlMessage(message);
          } else if (channel === WS_GATEWAY_CHANNEL) {
            this.handleGatewayMessage(message);
          }
        });

        this.subscriber.on('error', (err) => {
          log.error('Redis WebSocket bridge subscriber error', { error: err.message });
          this.metrics.errors++;
        });
      }

      // Handle connection errors
      this.publisher.on('error', (err) => {
        log.error('Redis WebSocket bridge publisher error', { error: err.message });
        this.metrics.errors++;
      });

      return true;
    } catch (error) {
      if (abortController.signal.aborted) {
        log.debug('Redis WebSocket bridge initialization aborted during shutdown');
      } else {
        log.error('Failed to initialize Redis WebSocket bridge', {
          error: getErrorMessage(error),
        });
      }
      // Clean up partial initialization
      await this.cleanup();
      return false;
    } finally {
      this.connectAbortController = null;
    }
  }

  private scheduleRetry(options: RedisWebSocketBridgeOptions): void {
    const delayMs = this.retryDelayMs;
    this.retryDelayMs = Math.min(delayMs * 2, BRIDGE_RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.initialize(options);
    }, delayMs);
    this.retryTimer.unref();
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Set the handler for remote broadcasts
   * This should be called by the WebSocket server to receive events from other instances
   */
  setBroadcastHandler(handler: BroadcastHandler): void {
    this.broadcastHandler = handler;
  }

  setControlHandler(handler: ControlHandler): void {
    this.controlHandler = handler;
  }

  /**
   * Set the handler for gateway-only push events from other instances. It must
   * forward to the push gateway connection only, never to browser clients.
   */
  setGatewayEventHandler(handler: GatewayEventHandler): void {
    this.gatewayEventHandler = handler;
  }

  private waitForReady(client: Redis | null, label: string, signal?: AbortSignal): Promise<void> {
    /* v8 ignore next -- constructor wiring guarantees Redis clients before readiness waits */
    if (!client) {
      return Promise.reject(new Error(`${label} client is not available`));
    }

    if (client.status === 'ready') {
      return Promise.resolve();
    }

    /* v8 ignore next 3 -- defensive guard if signal was aborted before listener registration */
    if (signal?.aborted) {
      return Promise.reject(new Error(`${label} connection aborted`));
    }

    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`${label} connection timeout`));
      }, 5000);

      const cleanup = () => {
        clearTimeout(timeout);
        client.removeListener('ready', onReady);
        client.removeListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };

      const onReady = () => {
        cleanup();
        resolve();
      };

      /* v8 ignore next 3 -- Redis readiness error race is exercised in connected-bridge integration tests */
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      const onAbort = () => {
        cleanup();
        reject(new Error(`${label} connection aborted`));
      };

      client.once('ready', onReady);
      client.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Publish a WebSocket event to Redis for other instances
   */
  publishBroadcast(event: WebSocketEvent): void {
    if (!this.isInitialized || !this.publisher) {
      // Local-only mode - no Redis publishing
      return;
    }

    try {
      const envelope: WebSocketEnvelope = {
        event,
        instanceId,
        timestamp: Date.now(),
      };

      const published = this.publisher.publish(WS_BROADCAST_CHANNEL, JSON.stringify(envelope));
      void Promise.resolve(published).catch((error) => {
        log.error('Failed to publish WebSocket broadcast', {
          error: getErrorMessage(error), eventType: event.type,
        });
        this.metrics.errors++;
      });
      this.metrics.published++;
    } catch (error) {
      log.error('Failed to publish WebSocket broadcast', {
        error: getErrorMessage(error),
        eventType: event.type,
      });
      this.metrics.errors++;
    }
  }

  /**
   * Publish a gateway-only push event for the instances that hold a gateway
   * connection. Resolves to the number of *other* instances subscribed to the
   * channel: Redis PUBLISH's receiver count, minus this bridge's own
   * subscriber when it has one (its own message is dropped as self), floored
   * at 0. Resolves 0 when the bridge is not initialized; a failed publish
   * rejects so the caller can report it.
   */
  async publishGatewayEvent(event: GatewayPushEvent): Promise<number> {
    if (!this.isInitialized || !this.publisher) return 0;
    const envelope: GatewayEventEnvelope = { event, instanceId, timestamp: Date.now() };
    const ownSubscribers = this.subscriber ? 1 : 0;
    try {
      const receivers = await this.publisher.publish(WS_GATEWAY_CHANNEL, JSON.stringify(envelope));
      this.metrics.published++;
      return Math.max(0, receivers - ownSubscribers);
    } catch (error) {
      log.error('Failed to publish gateway push event', {
        error: getErrorMessage(error), eventType: event.type,
      });
      this.metrics.errors++;
      throw error;
    }
  }

  publishControl(control: WebSocketAuthorizationControl): void {
    if (!this.isInitialized || !this.publisher) return;
    const envelope: AuthorizationControlEnvelope = {
      control,
      instanceId,
      timestamp: Date.now(),
    };
    try {
      const published = this.publisher.publish(
        WS_AUTHORIZATION_CONTROL_CHANNEL,
        JSON.stringify(envelope),
      );
      void Promise.resolve(published).catch((error) => {
        log.error('Failed to publish WebSocket authorization control', {
          error: getErrorMessage(error), controlType: control.type,
        });
        this.metrics.errors++;
      });
      this.metrics.published++;
    } catch (error) {
      log.error('Failed to publish WebSocket authorization control', {
        error: getErrorMessage(error), controlType: control.type,
      });
      this.metrics.errors++;
    }
  }

  /**
   * Handle incoming message from Redis
   */
  private handleBroadcastMessage(message: string): void {
    try {
      const envelope = safeJsonParseUntyped<WebSocketEnvelope | null>(message, null, 'websocket broadcast');
      if (!envelope) {
        this.metrics.errors++;
        return;
      }

      // Skip our own messages (deduplication)
      if (envelope.instanceId === instanceId) {
        this.metrics.skippedSelf++;
        return;
      }

      // Invoke the broadcast handler
      if (this.broadcastHandler) {
        this.broadcastHandler(envelope.event);
        this.metrics.received++;
        log.debug('Received remote broadcast', {
          type: envelope.event.type,
          fromInstance: envelope.instanceId.substring(0, 8),
        });
      }
    } catch (error) {
      log.error('Failed to handle WebSocket broadcast message', {
        error: getErrorMessage(error),
      });
      this.metrics.errors++;
    }
  }

  private handleGatewayMessage(message: string): void {
    try {
      const parsed = parseGatewayEventEnvelope(
        safeJsonParseUntyped<unknown>(message, null, 'websocket gateway event'),
      );
      if (!parsed) {
        log.warn('Rejected malformed gateway push event');
        this.metrics.errors++;
        return;
      }
      if (parsed.instanceId === instanceId) {
        this.metrics.skippedSelf++;
        return;
      }
      if (!this.gatewayEventHandler) return;
      this.gatewayEventHandler(parsed.event);
      this.metrics.received++;
    } catch (error) {
      log.error('Failed to handle gateway push event', {
        error: getErrorMessage(error),
      });
      this.metrics.errors++;
    }
  }

  private async handleControlMessage(message: string): Promise<void> {
    try {
      const parsed = safeJsonParseUntyped<unknown>(message, null, 'websocket authorization control');
      if (!isControlEnvelope(parsed)) {
        log.warn('Rejected malformed WebSocket authorization control');
        this.metrics.errors++;
        return;
      }
      if (parsed.instanceId === instanceId) {
        this.metrics.skippedSelf++;
        return;
      }
      if (!this.controlHandler) return;
      await this.controlHandler(parsed.control);
      this.metrics.received++;
    } catch (error) {
      log.error('Failed to handle WebSocket authorization control', {
        error: getErrorMessage(error),
      });
      this.metrics.errors++;
    }
  }

  /**
   * Clean up Redis connections
   */
  private async cleanup(): Promise<void> {
    if (this.subscriber) {
      try {
        await this.subscriber.unsubscribe(
          WS_BROADCAST_CHANNEL,
          WS_AUTHORIZATION_CONTROL_CHANNEL,
          WS_GATEWAY_CHANNEL,
        );
        await this.subscriber.quit();
      } catch (error) {
        log.debug('Redis WebSocket subscriber cleanup failed', { error: getErrorMessage(error) });
        // Ignore cleanup errors
      }
      this.subscriber = null;
    }

    if (this.publisher) {
      try {
        await this.publisher.quit();
      } catch (error) {
        log.debug('Redis WebSocket publisher cleanup failed', { error: getErrorMessage(error) });
        // Ignore cleanup errors
      }
      this.publisher = null;
    }
  }

  /**
   * Graceful shutdown
   */
  async shutdown(): Promise<void> {
    this.lifecycle++;
    this.queuedStart = null;
    this.clearRetry();
    this.retryDelayMs = BRIDGE_RETRY_INITIAL_MS;
    this.reportedLocalOnly = false;
    this.connectAbortController?.abort();
    if (this.connectPromise) {
      await this.connectPromise;
    }
    if (!this.isInitialized) {
      return;
    }

    log.info('Shutting down Redis WebSocket bridge', {
      metrics: this.getMetrics(),
    });

    await this.cleanup();
    this.isInitialized = false;
    this.publishOnly = false;
    this.broadcastHandler = null;
    this.controlHandler = null;
    this.gatewayEventHandler = null;
  }

  /**
   * Check if bridge is active (Redis connected and initialized)
   */
  isActive(): boolean {
    if (!this.isInitialized || this.publisher === null || this.publisher.status !== 'ready') {
      return false;
    }
    return this.publishOnly || (this.subscriber !== null && this.subscriber.status === 'ready');
  }

  /**
   * Get bridge metrics for monitoring
   */
  getMetrics(): {
    published: number;
    received: number;
    errors: number;
    skippedSelf: number;
    isActive: boolean;
    instanceId: string;
  } {
    return {
      ...this.metrics,
      isActive: this.isActive(),
      instanceId,
    };
  }

  /**
   * Reset metrics (for testing)
   */
  resetMetrics(): void {
    this.metrics = {
      published: 0,
      received: 0,
      errors: 0,
      skippedSelf: 0,
    };
  }

  /**
   * Get instance ID (for testing/debugging)
   */
  getInstanceId(): string {
    return instanceId;
  }
}

/**
 * Singleton bridge instance
 */
export const redisBridge = new RedisWebSocketBridge();

/**
 * Initialize the Redis WebSocket bridge
 * Call after Redis is connected
 */
export async function initializeRedisBridge(
  options: RedisWebSocketBridgeOptions = {},
): Promise<void> {
  await redisBridge.initialize(options);
}

/**
 * Shutdown the Redis WebSocket bridge
 * Call during graceful shutdown
 */
export async function shutdownRedisBridge(): Promise<void> {
  await redisBridge.shutdown();
}
