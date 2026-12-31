/**
 * Health Check Routes
 *
 * Express router for health check endpoints.
 */

import { Router, Request, Response } from 'express';
import { asyncHandler } from '../../errors/errorHandler';
import { API_PROCESS_BREAKER_SCOPE, circuitBreakerRegistry } from '../../services/circuitBreaker';
import type { ComponentHealth, HealthStatus, HealthResponse } from '../../services/health';
import {
  checkDatabase,
  checkDiskSpace,
  checkMemory,
  checkElectrum,
  checkWebSocket,
  checkSync,
  checkWorker,
  checkRedis,
  checkJobQueue,
  isServerDraining,
} from '../../services/health';
import { getStartupStatus } from '../../services/startupManager';
import { checkCircuitBreakers, checkCacheInvalidation, checkStartup, checkSupportPackage } from './infrastructureChecks';
import { PACKAGE_VERSION } from '../../config/packageInfo';

const router = Router();

const startTime = Date.now();

/**
 * Determine overall status from component statuses
 */
function determineOverallStatus(components: Record<string, ComponentHealth>): HealthStatus {
  const statuses = Object.values(components).map(c => c.status);

  // Database unhealthy = overall unhealthy
  if (components.database?.status === 'unhealthy') {
    return 'unhealthy';
  }

  if (components.redis?.status === 'unhealthy') {
    return 'unhealthy';
  }

  // Any unhealthy = overall degraded (unless database)
  if (statuses.includes('unhealthy')) {
    return 'degraded';
  }

  // Any degraded = overall degraded
  if (statuses.includes('degraded')) {
    return 'degraded';
  }

  return 'healthy';
}

/**
 * GET /api/v1/health
 * Comprehensive health check
 */
router.get('/', asyncHandler(async (_req, res) => {
  const [database, redis, jobQueue, disk] = await Promise.all([
    checkDatabase(),
    checkRedis(),
    checkJobQueue(),
    checkDiskSpace(),
  ]);

  const components = {
    database,
    redis,
    electrum: checkElectrum(),
    websocket: checkWebSocket(),
    sync: checkSync(),
    worker: checkWorker(),
    jobQueue,
    cacheInvalidation: checkCacheInvalidation(),
    startup: checkStartup(),
    circuitBreakers: checkCircuitBreakers(),
    supportPackage: checkSupportPackage(),
    memory: checkMemory(),
    disk,
  };

  const status = determineOverallStatus(components);

  const response: HealthResponse = {
    status,
    timestamp: new Date().toISOString(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
    version: PACKAGE_VERSION,
    components,
  };

  // Return 503 for unhealthy, 200 for healthy/degraded
  const httpStatus = status === 'unhealthy' ? 503 : 200;
  res.status(httpStatus).json(response);
}));

/**
 * GET /api/v1/health/live
 * Kubernetes liveness probe - just checks if server is responding
 */
router.get('/live', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'alive' });
});

/**
 * GET /api/v1/health/ready
 * Kubernetes readiness probe - checks if ready to accept traffic
 */
router.get('/ready', asyncHandler(async (_req, res) => {
  if (isServerDraining()) {
    return res.status(503).json({
      status: 'not ready',
      reason: 'Server is shutting down',
    });
  }

  const startup = getStartupStatus();
  if (!startup.started) {
    return res.status(503).json({
      status: 'not ready',
      reason: 'Server startup in progress',
    });
  }
  if (!startup.overallSuccess) {
    return res.status(503).json({
      status: 'not ready',
      reason: 'Server startup failed',
    });
  }

  const [dbHealth, redisHealth] = await Promise.all([
    checkDatabase(),
    checkRedis(),
  ]);

  if (dbHealth.status === 'unhealthy') {
    return res.status(503).json({
      status: 'not ready',
      reason: 'Database unavailable',
    });
  }

  if (redisHealth.status === 'unhealthy') {
    return res.status(503).json({
      status: 'not ready',
      reason: 'Redis unavailable',
    });
  }

  res.status(200).json({ status: 'ready' });
}));

/**
 * GET /api/v1/health/circuits
 * Detailed circuit breaker status for this (API) process
 */
router.get('/circuits', (_req: Request, res: Response) => {
  const breakers = circuitBreakerRegistry.getAllHealth();
  res.json({
    scope: API_PROCESS_BREAKER_SCOPE,
    overall: circuitBreakerRegistry.getOverallStatus(),
    circuits: breakers,
  });
});

export default router;
