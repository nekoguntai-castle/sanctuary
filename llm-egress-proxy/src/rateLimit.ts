import type { Request, RequestHandler, Response } from 'express';
import expressRateLimit, { MemoryStore, ipKeyGenerator } from 'express-rate-limit';
import { RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_REQUESTS } from './constants';
import { createLogger } from './logger';

const log = createLogger('AI:RATE_LIMIT');

export const RATE_LIMIT_KEY_HEADER = 'x-llm-egress-rate-key';
const RATE_LIMIT_KEY_PATTERN = /^(user|worker|admin):[A-Za-z0-9_-]{1,64}$/;

/**
 * Returns the backend-supplied principal key (user:/worker:/admin:<id>) when it
 * is well formed, otherwise undefined. The header is only trusted because the
 * shared-secret middleware runs before any rate-limited route.
 */
export function principalRateLimitKey(req: Pick<Request, 'headers'>): string | undefined {
  const value = req.headers?.[RATE_LIMIT_KEY_HEADER];
  return typeof value === 'string' && RATE_LIMIT_KEY_PATTERN.test(value) ? value : undefined;
}

export function formatRateLimitWindow(windowMs: number): string {
  if (windowMs === 60_000) {
    return 'per minute';
  }
  if (windowMs % 60_000 === 0) {
    return `per ${windowMs / 60_000} minutes`;
  }
  return `per ${Math.ceil(windowMs / 1000)}s`;
}

function retryAfterSeconds(res: Response, windowMs: number): number {
  const fromHeader =
    typeof res.getHeader === 'function' ? Number(res.getHeader('Retry-After')) : Number.NaN;
  if (Number.isFinite(fromHeader) && fromHeader > 0) {
    return fromHeader;
  }
  return Math.ceil(windowMs / 1000);
}

// One store for the whole proxy. Every rate-limited route uses the single
// `rateLimit` instance below, so a principal has one budget across all AI
// routes. A second limiter with its own store would give each caller the
// advertised limit twice.
const store = new MemoryStore();

export function stopRateLimitCleanup(): void {
  store.shutdown();
}

const rateLimitMiddleware = expressRateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  limit: RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  store,
  keyGenerator: (req) =>
    principalRateLimitKey(req) ?? ipKeyGenerator(req.ip ?? 'unknown'),
  handler: (req, res, _next, options) => {
    log.warn('Rate limit exceeded', { key: principalRateLimitKey(req) ?? 'ip' });
    const retryAfter = retryAfterSeconds(res, options.windowMs);
    const windowLabel = formatRateLimitWindow(options.windowMs);
    return res.status(429).json({
      error: `Rate limit exceeded. AI requests are limited to ${RATE_LIMIT_MAX_REQUESTS} ${windowLabel}. Please wait ${retryAfter}s before trying again.`,
      retryAfter,
    });
  },
});

export const rateLimit: RequestHandler = (req, res, next) => {
  if (typeof res.setHeader === 'function') {
    return rateLimitMiddleware(req, res, next);
  }
  // Support minimal response stubs in unit tests that omit header methods.
  const headers = new Map<string, string>();
  const compatibleRes = Object.assign(Object.create(res), {
    setHeader(name: string, value: string | number | readonly string[]) {
      headers.set(name.toLowerCase(), String(value));
      return compatibleRes;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
  }) as Response;
  return rateLimitMiddleware(req, compatibleRes, next);
};
