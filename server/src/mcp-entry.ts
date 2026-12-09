import './config/loadEnv';
import { initializeOpenTelemetry, shutdownOpenTelemetry } from './utils/tracing/otel';

const otelPromise = initializeOpenTelemetry();

import { createServer, type Server } from 'node:http';
import config from './config';
import {
  initializeDistributedLock,
  initializeRedis,
  shutdownDistributedLock,
  shutdownRedis,
} from './infrastructure';
import {
  connectWithRetry,
  disconnect,
  startDatabaseHealthCheck,
  stopDatabaseHealthCheck,
} from './models/prisma';
import { metricsService } from './observability';
import { rateLimitService } from './services/rateLimiting';
import { shutdownElectrumPool } from './services/bitcoin/electrumPool';
import {
  startRemoteElectrumConfigChanges,
  stopRemoteElectrumConfigChanges,
} from './services/bitcoin/remoteElectrumConfigChanges';
import { validateEncryptionKey } from './utils/encryption';
import { verifyEncryptionKeyBinding } from './services/encryptionKeyBinding';
import { createLogger } from './utils/logger';
import { getErrorMessage } from './utils/errors';
import { exitNow } from './utils/processExit';
import { registerFatalProcessHandlers } from './utils/fatalProcessHandlers';
import { createMcpHttpApp } from './mcp/transport';

const log = createLogger('MCP:ENTRY');
const SHUTDOWN_TIMEOUT_MS = 15_000;

let httpServer: Server | null = null;
let shuttingDown = false;
let shutdownExitCode: 0 | 1 = 0;

async function startMcpServer(): Promise<void> {
  if (!config.mcp.enabled) {
    log.warn('MCP server is disabled. Set MCP_ENABLED=true to start this entrypoint.');
    exitNow(0);
  }

  await validateEncryptionKey();
  await otelPromise;

  await connectWithRetry();
  // MCP reads encrypted node and provider credentials, so it enforces the
  // same key check as the backend and worker.
  await verifyEncryptionKeyBinding();
  await startDatabaseHealthCheck();
  await initializeRedis();
  initializeDistributedLock('redis-required');
  startRemoteElectrumConfigChanges();
  rateLimitService.initialize();
  metricsService.initialize();

  const app = createMcpHttpApp();
  httpServer = createServer(app);

  httpServer.listen(config.mcp.port, config.mcp.host, () => {
    log.info('Sanctuary MCP server running', {
      host: config.mcp.host,
      port: config.mcp.port,
      endpoint: `http://${config.mcp.host}:${config.mcp.port}/mcp`,
    });
  });
}

async function shutdown(signal: string, exitCode: 0 | 1 = 0): Promise<void> {
  if (shuttingDown) {
    if (exitCode === 1) {
      shutdownExitCode = 1;
    }
    return;
  }
  shuttingDown = true;
  shutdownExitCode = exitCode;
  log.info(`${signal} received, shutting down MCP server`);

  const forceExit = setTimeout(() => {
    log.error('MCP shutdown timed out, forcing exit');
    exitNow(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  // Revoke monitor ownership now and drain it alongside HTTP and Redis teardown.
  const databaseHealthStop = stopDatabaseHealthCheck();

  await new Promise<void>((resolve) => {
    if (!httpServer) {
      resolve();
      return;
    }
    httpServer.close(() => resolve());
  });

  rateLimitService.shutdown();
  stopRemoteElectrumConfigChanges();
  try {
    await shutdownElectrumPool();
  } catch (error) {
    log.error('Error shutting down Electrum pool', { error: getErrorMessage(error) });
  }
  shutdownDistributedLock();
  await shutdownRedis();
  // The final disconnect must follow any health query or reconnect already in flight.
  await databaseHealthStop;
  await disconnect();
  await shutdownOpenTelemetry();

  clearTimeout(forceExit);
  log.info('MCP server stopped');
  exitNow(shutdownExitCode);
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM').catch(error => {
    log.error('MCP shutdown failed', { error: getErrorMessage(error) });
    exitNow(1);
  });
});

process.on('SIGINT', () => {
  shutdown('SIGINT').catch(error => {
    log.error('MCP shutdown failed', { error: getErrorMessage(error) });
    exitNow(1);
  });
});

registerFatalProcessHandlers({ log, shutdown, exitNow });

startMcpServer().catch(error => {
  log.error('Failed to start MCP server', { error: getErrorMessage(error) });
  exitNow(1);
});
