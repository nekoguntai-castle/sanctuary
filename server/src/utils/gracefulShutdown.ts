import { getErrorMessage } from './errors';
import { createShutdownState, type HttpServerDrain, type ShutdownState } from './httpServerDrain';

type ExitCode = 0 | 1;
type Logger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string, context?: { error: string }) => void;
};

export type ShutdownHandler = (signal: string, exitCode?: ExitCode) => Promise<void>;

export interface GracefulShutdownDependencies {
  log: Logger;
  httpServerDrain: HttpServerDrain;
  onShutdownStart?: () => void;
  stopActiveStatsTimer: () => void;
  stopDatabaseHealthCheck: () => Promise<unknown>;
  stopRegisteredServices: () => Promise<void>;
  stopSynchronousServices: () => void;
  shutdownElectrumPool: () => Promise<void>;
  shutdownJobQueue: () => Promise<void>;
  shutdownRedisDependencies: () => Promise<void>;
  shutdownRedis: () => Promise<void>;
  disconnect: () => Promise<void>;
  shutdownOpenTelemetry?: () => Promise<void>;
  exitNow: (code: ExitCode) => void;
  timeoutMs?: number;
}

function runSyncShutdownStep(
  errorMessage: string,
  step: () => unknown,
  log: Logger,
  shutdownState: ShutdownState,
): void {
  try {
    step();
  } catch (error) {
    shutdownState.fail();
    log.error(errorMessage, { error: getErrorMessage(error) });
  }
}

async function runShutdownStep(
  errorMessage: string,
  step: () => unknown | Promise<unknown>,
  log: Logger,
  shutdownState: ShutdownState,
  successMessage?: string,
): Promise<void> {
  try {
    await step();
    if (successMessage) {
      log.info(successMessage);
    }
  } catch (error) {
    shutdownState.fail();
    log.error(errorMessage, { error: getErrorMessage(error) });
  }
}

export function createGracefulShutdownHandler(
  dependencies: GracefulShutdownDependencies,
): ShutdownHandler {
  const timeoutMs = dependencies.timeoutMs ?? 30_000;
  const shutdownState = createShutdownState();

  return async (signal, exitCode = 0) => {
    if (!shutdownState.begin(exitCode)) {
      dependencies.log.warn(`${signal} received again, already shutting down...`);
      return;
    }

    dependencies.log.info(
      `${signal} received, starting graceful shutdown (${timeoutMs / 1000}s timeout)...`,
    );
    const forceExitTimeout = setTimeout(() => {
      dependencies.log.error('Graceful shutdown timed out, forcing exit');
      dependencies.exitNow(1);
    }, timeoutMs);
    forceExitTimeout.unref();

    runSyncShutdownStep(
      'Error running shutdown start hook',
      () => dependencies.onShutdownStart?.(),
      dependencies.log,
      shutdownState,
    );
    runSyncShutdownStep(
      'Error stopping active stats timer',
      () => dependencies.stopActiveStatsTimer(),
      dependencies.log,
      shutdownState,
    );

    const httpCloseErrors = await dependencies.httpServerDrain.begin();
    for (const error of httpCloseErrors) {
      shutdownState.fail();
      dependencies.log.error('Error closing API listener', { error: getErrorMessage(error) });
    }

    let databaseHealthStop: Promise<unknown> | undefined;
    await runShutdownStep(
      'Error initiating database health check stop',
      () => {
        databaseHealthStop = dependencies.stopDatabaseHealthCheck();
      },
      dependencies.log,
      shutdownState,
    );

    await runShutdownStep(
      'Error stopping registered services',
      () => dependencies.stopRegisteredServices(),
      dependencies.log,
      shutdownState,
    );
    await runShutdownStep(
      'Error stopping synchronous services',
      () => dependencies.stopSynchronousServices(),
      dependencies.log,
      shutdownState,
    );
    await runShutdownStep(
      'Error closing Electrum pool',
      () => dependencies.shutdownElectrumPool(),
      dependencies.log,
      shutdownState,
      'Electrum pool closed',
    );
    await runShutdownStep(
      'Error shutting down job queue',
      () => dependencies.shutdownJobQueue(),
      dependencies.log,
      shutdownState,
    );
    await runShutdownStep(
      'Error shutting down Redis dependencies',
      () => dependencies.shutdownRedisDependencies(),
      dependencies.log,
      shutdownState,
    );
    await runShutdownStep(
      'Error shutting down Redis',
      () => dependencies.shutdownRedis(),
      dependencies.log,
      shutdownState,
    );
    await runShutdownStep(
      'Error disconnecting from database',
      async () => {
        if (databaseHealthStop) {
          await databaseHealthStop;
        }
        await dependencies.disconnect();
      },
      dependencies.log,
      shutdownState,
    );
    if (dependencies.shutdownOpenTelemetry) {
      await runShutdownStep(
        'Error shutting down OpenTelemetry',
        () => dependencies.shutdownOpenTelemetry!(),
        dependencies.log,
        shutdownState,
      );
    }

    clearTimeout(forceExitTimeout);
    dependencies.log.info('Server shutdown complete');
    dependencies.exitNow(shutdownState.getExitCode());
  };
}

export function registerGracefulShutdownHandlers(
  handleShutdown: ShutdownHandler,
  registerFatalHandlers: (shutdown: ShutdownHandler) => void,
  processLike: Pick<NodeJS.Process, 'on'> = process,
): void {
  processLike.on('SIGTERM', () => void handleShutdown('SIGTERM'));
  processLike.on('SIGINT', () => void handleShutdown('SIGINT'));
  registerFatalHandlers(handleShutdown);
}
