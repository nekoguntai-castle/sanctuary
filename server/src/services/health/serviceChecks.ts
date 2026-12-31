/**
 * Service Health Checks
 *
 * Checks for Electrum, WebSocket, sync, Redis, and job queue services.
 */

import { circuitBreakerRegistry } from '../circuitBreaker';
import { getSyncService } from '../syncService';
import { getWorkerHealthStatus } from '../workerHealth';
import { getWebSocketServer } from '../../websocket/server';
import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';
import { checkRedisHealth } from '../../infrastructure/redis';
import { jobQueue } from '../../jobs';
import { API_PROCESS_SCOPE } from '../../constants/processScope';
import type { ComponentHealth } from './types';

const log = createLogger('HEALTH:SERVICE');

/**
 * Check Electrum/blockchain service status as seen by the API process.
 *
 * Breakers are per process. Sync runs in the worker, whose Electrum breakers
 * are separate, so every result carries `details.scope` and "healthy" here
 * means only that this process's breakers (if any) are closed.
 */
export function checkElectrum(): ComponentHealth {
  const breakers = circuitBreakerRegistry.getAllHealth().filter(b => b.name.includes('electrum'));

  if (breakers.length === 0) {
    return {
      status: 'healthy',
      message: 'No circuit breaker registered in the API process',
      details: { scope: API_PROCESS_SCOPE },
    };
  }

  // One breaker per pool (network/feature scope): the worst state wins so an open pool is never hidden.
  const electrumBreaker =
    breakers.find(b => b.state === 'open') ??
    breakers.find(b => b.state === 'half-open') ??
    breakers[0];
  const breakerSummaries = breakers.map(b => ({ name: b.name, state: b.state, failures: b.failures }));

  if (electrumBreaker.state === 'open') {
    return {
      status: 'unhealthy',
      message: 'Circuit open - service unavailable',
      details: {
        scope: API_PROCESS_SCOPE,
        failures: electrumBreaker.failures,
        lastFailure: electrumBreaker.lastFailure,
        breakers: breakerSummaries,
      },
    };
  }

  if (electrumBreaker.state === 'half-open') {
    return {
      status: 'degraded',
      message: 'Circuit half-open - recovering',
      details: {
        scope: API_PROCESS_SCOPE,
        successes: electrumBreaker.successes,
        breakers: breakerSummaries,
      },
    };
  }

  return {
    status: 'healthy',
    details: {
      scope: API_PROCESS_SCOPE,
      totalRequests: electrumBreaker.totalRequests,
      lastSuccess: electrumBreaker.lastSuccess,
      breakers: breakerSummaries,
    },
  };
}

/**
 * Check WebSocket server status
 */
export function checkWebSocket(): ComponentHealth {
  try {
    const wsServer = getWebSocketServer();
    if (!wsServer) {
      return {
        status: 'degraded',
        message: 'WebSocket server not initialized',
      };
    }

    const stats = wsServer.getStats();
    return {
      status: 'healthy',
      details: {
        scope: API_PROCESS_SCOPE,
        connections: stats.clients,
        maxConnections: stats.maxClients,
        subscriptions: stats.subscriptions,
        uniqueUsers: stats.uniqueUsers,
      },
    };
  } catch {
    return {
      status: 'degraded',
      message: 'WebSocket stats unavailable',
    };
  }
}

/**
 * Check sync service status
 */
export function checkSync(): ComponentHealth {
  try {
    const syncService = getSyncService();
    const metrics = syncService.getHealthMetrics();

    if (!metrics.isRunning) {
      return {
        status: 'degraded',
        message: 'Sync service not running',
        details: { scope: API_PROCESS_SCOPE },
      };
    }

    return {
      status: 'healthy',
      details: {
        scope: API_PROCESS_SCOPE,
        subscribedAddresses: metrics.subscribedAddresses,
        subscriptionsEnabled: metrics.subscriptionsEnabled,
        subscriptionOwnership: metrics.subscriptionOwnership,
        pollingMode: metrics.pollingMode,
      },
    };
  } catch {
    return {
      status: 'degraded',
      message: 'Sync stats unavailable',
    };
  }
}

/**
 * Check background worker health as monitored by the API process.
 */
export function checkWorker(): ComponentHealth {
  const worker = getWorkerHealthStatus();
  const latency = worker.responseTimeMs ?? undefined;

  if (worker.healthy) {
    return {
      status: 'healthy',
      latency,
      details: { ...worker },
    };
  }

  if (worker.status === 'degraded') {
    return {
      status: 'degraded',
      message: worker.error || 'Worker degraded',
      latency,
      details: { ...worker },
    };
  }

  return {
    status: 'unhealthy',
    message: worker.error || 'Worker unavailable',
    latency,
    details: { ...worker },
  };
}

/**
 * Check Redis status
 */
export async function checkRedis(): Promise<ComponentHealth> {
  const redisHealth = await checkRedisHealth();

  if (redisHealth.status === 'healthy') {
    return {
      status: 'healthy',
      latency: redisHealth.latencyMs,
    };
  }

  return {
    status: redisHealth.status === 'degraded' ? 'degraded' : 'unhealthy',
    message: redisHealth.error,
    latency: redisHealth.latencyMs,
  };
}

/**
 * Check job queue status
 *
 * In the worker-owned architecture, the API process does not initialize
 * the job queue locally - only the worker process does. When the queue
 * is not available in this process, report it as not applicable rather
 * than unhealthy, to avoid false degraded status on health checks.
 */
export async function checkJobQueue(): Promise<ComponentHealth> {
  try {
    const hasIsAvailable = typeof (jobQueue as { isAvailable?: unknown }).isAvailable === 'function';
    const queueAvailable = hasIsAvailable ? jobQueue.isAvailable() : false;

    if (!queueAvailable) {
      return {
        status: 'healthy',
        message: 'Job queue runs in worker process',
        details: { process: 'api', queueLocal: false },
      };
    }

    if (typeof (jobQueue as { getHealth?: unknown }).getHealth !== 'function') {
      return {
        status: 'degraded',
        message: 'Job queue health unavailable',
        details: { process: 'api', queueLocal: true },
      };
    }

    const health = await jobQueue.getHealth();
    const status = health.healthy ? 'healthy' : 'unhealthy';

    return {
      status,
      details: {
        queueName: health.queueName,
        waiting: health.waiting,
        active: health.active,
        completed: health.completed,
        failed: health.failed,
        delayed: health.delayed,
        paused: health.paused,
      },
    };
  } catch (error) {
    log.warn('Job queue health check unavailable', {
      error: getErrorMessage(error, 'Unknown job queue error'),
    });

    return {
      status: 'degraded',
      message: 'Job queue health check unavailable',
    };
  }
}
