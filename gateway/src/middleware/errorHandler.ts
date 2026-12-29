import type express from 'express';

type HttpError = Error & { status?: unknown; statusCode?: unknown };

interface ErrorHandlerLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

function getClientErrorStatus(err: HttpError): number | null {
  const candidate =
    typeof err.status === 'number'
      ? err.status
      : typeof err.statusCode === 'number'
        ? err.statusCode
        : null;
  if (candidate !== null && Number.isInteger(candidate) && candidate >= 400 && candidate < 500) {
    return candidate;
  }
  return null;
}

function clientErrorLabel(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request';
    case 403:
      return 'Forbidden';
    case 413:
      return 'Payload Too Large';
    default:
      return 'Client Error';
  }
}

export function createGatewayErrorHandler(
  log: ErrorHandlerLogger,
  nodeEnv: string,
): express.ErrorRequestHandler {
  return (err: HttpError, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const clientStatus = getClientErrorStatus(err);
    if (clientStatus !== null) {
      log.warn('Client request error', { status: clientStatus, error: err.message });
      res.status(clientStatus).json({
        error: clientErrorLabel(clientStatus),
        message: err.message,
      });
      return;
    }

    log.error('Unhandled error', { error: err.message, stack: err.stack });
    res.status(500).json({
      error: 'Internal Server Error',
      message: nodeEnv === 'development' ? err.message : 'An unexpected error occurred',
    });
  };
}
