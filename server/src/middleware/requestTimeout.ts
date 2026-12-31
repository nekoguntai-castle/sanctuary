/**
 * Request Timeout Middleware
 *
 * Prevents requests from hanging indefinitely by enforcing timeouts.
 * - Default timeout: 30 seconds for most routes
 * - Configurable per-route timeouts for long-running operations
 * - Returns 408 Request Timeout when exceeded
 * - Logs timeout events for monitoring
 */

import { Request, Response, NextFunction } from 'express';
import { createLogger } from '../utils/logger';
import { requestContext } from '../utils/requestContext';
import { abortRequest, ensureRequestAbortController } from '../utils/requestAbort';

const log = createLogger('MW:TIMEOUT');

/**
 * Default request timeout in milliseconds
 */
const DEFAULT_TIMEOUT_MS = 30000; // 30 seconds
const AI_REQUEST_TIMEOUT_MS = 130000; // natural query handler deadline (125s) + 5s; local/LAN models can be slow
const CONSOLE_REQUEST_TIMEOUT_MS = 280000; // planner + tools + synthesis

/**
 * Routes that need longer timeouts (pattern -> timeout ms)
 */
const EXTENDED_TIMEOUT_ROUTES: Array<{
  pattern: RegExp;
  timeout: number;
  reason: string;
}> = [
  // Backup/restore operations handle large data
  { pattern: /^\/api\/v1\/admin\/backup/, timeout: 120000, reason: 'backup/restore' },
  { pattern: /^\/api\/v1\/admin\/restore/, timeout: 120000, reason: 'backup/restore' },
  // Full wallet sync may take time with many UTXOs
  { pattern: /^\/api\/v1\/sync\/.*\/full/, timeout: 90000, reason: 'full sync' },
  // Transaction broadcasts may have network delays
  { pattern: /^\/api\/v1\/wallets\/.*\/transactions\/broadcast/, timeout: 60000, reason: 'tx broadcast' },
  { pattern: /^\/api\/v1\/wallets\/.*\/psbt\/broadcast/, timeout: 60000, reason: 'tx broadcast' },
  // AI natural query must precede the generic AI entry (first match wins)
  { pattern: /^\/api\/v1\/ai\/query$/, timeout: AI_REQUEST_TIMEOUT_MS, reason: 'AI natural query' },
  // Intelligence chat persists both messages, so outlast the 35s provider deadline
  { pattern: /^\/api\/v1\/intelligence\/conversations\/[^/]+\/messages$/, timeout: 45000, reason: 'Intelligence chat' },
  // AI analysis endpoints
  { pattern: /^\/api\/v1\/ai\//, timeout: 60000, reason: 'AI analysis' },
  { pattern: /^\/internal\/ai\//, timeout: 60000, reason: 'AI analysis' },
  // Console turn/replay routes wait for planning, read-only tool execution, and synthesis
  { pattern: /^\/api\/v1\/console\/turns$/, timeout: CONSOLE_REQUEST_TIMEOUT_MS, reason: 'Console AI turn' },
  { pattern: /^\/api\/v1\/console\/prompts\/[^/]+\/replay$/, timeout: CONSOLE_REQUEST_TIMEOUT_MS, reason: 'Console AI replay' },
];

/**
 * Routes to exclude from timeout (health checks, WebSocket upgrades)
 */
const EXCLUDED_ROUTES = ['/health', '/api/v1/health', '/ws', '/gateway', '/metrics'];

/**
 * Get the appropriate timeout for a given path
 */
function getTimeoutForPath(path: string): { timeout: number; reason?: string } {
  // Check excluded routes first
  if (EXCLUDED_ROUTES.some((r) => path === r || path.startsWith(r))) {
    return { timeout: 0 }; // No timeout
  }

  // Check for extended timeout routes
  for (const route of EXTENDED_TIMEOUT_ROUTES) {
    if (route.pattern.test(path)) {
      return { timeout: route.timeout, reason: route.reason };
    }
  }

  return { timeout: DEFAULT_TIMEOUT_MS };
}

/**
 * Track the active timeout cleanup per request so a route-level `withTimeout()`
 * cleanly replaces any earlier global `requestTimeout` timer instead of leaving
 * both timers active.
 */
const activeRequestTimeouts = new WeakMap<Request, () => void>();

function attachRequestTimeout(
  req: Request,
  res: Response,
  next: NextFunction,
  timeoutMs: number,
  logTitle: string,
  getExtraLogContext?: () => Record<string, unknown>,
): void {
  // Replace any previously registered timeout on this request before arming the new one.
  activeRequestTimeouts.get(req)?.();

  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  ensureRequestAbortController(req);

  const onFinish = () => {
    cleanup();
  };

  const onClose = () => {
    cleanup();
    abortRequest(req, 'client_closed');
  };

  const cleanup = () => {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    res.off('finish', onFinish);
    res.off('close', onClose);
    activeRequestTimeouts.delete(req);
  };

  timeoutHandle = setTimeout(() => {
    timedOut = true;
    cleanup();
    abortRequest(req, 'timeout');

    const requestId = requestContext.getRequestId();
    log.error(logTitle, {
      requestId,
      method: req.method,
      path: req.path,
      timeout: `${timeoutMs}ms`,
      ...getExtraLogContext?.(),
    });

    // Don't send response if headers already sent
    if (!res.headersSent) {
      res.status(408).json({
        error: 'Request Timeout',
        message: 'The request took too long to process',
        timeout: `${timeoutMs}ms`,
      });
    }
  }, timeoutMs);

  activeRequestTimeouts.set(req, cleanup);
  res.on('finish', onFinish);
  res.on('close', onClose);

  if (!timedOut) {
    next();
  }
}

/**
 * Request timeout middleware
 *
 * Wraps requests with a timeout handler that responds with 408
 * if the request takes too long.
 */
export function requestTimeout(req: Request, res: Response, next: NextFunction): void {
  const { timeout, reason } = getTimeoutForPath(req.path);

  // Skip timeout for excluded routes
  if (timeout === 0) {
    return next();
  }

  attachRequestTimeout(req, res, next, timeout, 'Request timeout', () => ({
    duration: `${requestContext.getDuration()}ms`,
    reason: reason || 'default timeout',
  }));
}

/**
 * Create a custom timeout middleware for specific routes
 *
 * Replaces any earlier global `requestTimeout` timer on the same request.
 *
 * @param timeoutMs - Timeout in milliseconds
 * @returns Express middleware function
 *
 * @example
 * router.post('/long-operation', withTimeout(120000), handler);
 */
export function withTimeout(timeoutMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    attachRequestTimeout(req, res, next, timeoutMs, 'Custom route timeout');
  };
}

export default requestTimeout;
