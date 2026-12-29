import { getErrorMessage } from '@sanctuary/shared/utils/errors';

interface DebugLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Cancel an unconsumed fetch response body so the underlying socket and
 * stream buffers can be released immediately.
 */
export async function cancelResponseBody(
  response: Pick<Response, 'body'>,
  log: DebugLogger,
): Promise<void> {
  try {
    await response.body?.cancel();
  } catch (error) {
    log.debug('Failed to cancel unconsumed response body', {
      error: getErrorMessage(error),
    });
  }
}
