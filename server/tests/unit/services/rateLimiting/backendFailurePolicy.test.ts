/**
 * Rate-limit backend failure policy
 *
 * Wires the real service, the real RedisRateLimiter, the real policies and the
 * real middleware together, with only Redis itself faked. Pins who decides what
 * happens when the backend cannot answer:
 *
 * - Redis command error: the policy's `onBackendError` decides.
 * - Redis disconnected: every policy denies.
 *
 * Either way the failure is counted, and logged at error (throttled).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

vi.unmock('../../../../src/middleware/rateLimit');

const { mockRedis, mockIsRedisConnected, mockLog, mockBackendErrorsInc } = vi.hoisted(() => ({
  mockRedis: { eval: vi.fn(), del: vi.fn(), ping: vi.fn() },
  mockIsRedisConnected: vi.fn(),
  mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  mockBackendErrorsInc: vi.fn(),
}));

vi.mock('../../../../src/infrastructure', () => ({
  getRedisClient: () => mockRedis,
  isRedisConnected: mockIsRedisConnected,
}));

vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => mockLog,
}));

vi.mock('../../../../src/observability/metrics/infrastructureMetrics', () => ({
  rateLimitBackendErrorsTotal: { inc: mockBackendErrorsInc },
}));

import { rateLimitService, RateLimitBackendError } from '../../../../src/services/rateLimiting';
import { rateLimitByIpAndKey, rateLimitByUser } from '../../../../src/middleware/rateLimit';

const DENY_POLICY = 'auth:login';
const ALLOW_POLICY = 'api:default';

function createResponse() {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const res = { setHeader: vi.fn(), status, json, headersSent: false } as unknown as Response;
  return { res, status, json };
}

const request = { ip: '203.0.113.7', socket: {}, body: { username: 'alice' }, headers: {} } as unknown as Request;

describe('rate-limit backend failure policy', () => {
  beforeEach(() => {
    mockIsRedisConnected.mockReturnValue(true);
    rateLimitService.shutdown();
    rateLimitService.initialize();
    vi.clearAllMocks();
    mockIsRedisConnected.mockReturnValue(true);
  });

  describe('Redis command error', () => {
    beforeEach(() => {
      mockRedis.eval.mockRejectedValue(new Error('READONLY replica'));
    });

    it.each(['consume', 'check'] as const)('%s denies a deny policy, logs and counts', async (operation) => {
      const attempt = rateLimitService[operation](DENY_POLICY, '203.0.113.7:alice');

      await expect(attempt).rejects.toBeInstanceOf(RateLimitBackendError);
      await expect(attempt).rejects.toMatchObject({ policy: DENY_POLICY, reason: 'command_error' });
      expect(mockLog.error).toHaveBeenCalledWith('Rate limit check failed', {
        policy: DENY_POLICY,
        reason: 'command_error',
        outcome: 'deny',
        error: 'READONLY replica',
      });
      expect(mockBackendErrorsInc).toHaveBeenCalledExactlyOnceWith({
        policy: DENY_POLICY,
        reason: 'command_error',
        outcome: 'deny',
      });
    });

    it.each(['consume', 'check'] as const)('%s allows an allow policy, still logs and counts', async (operation) => {
      const result = await rateLimitService[operation](ALLOW_POLICY, 'user:1');

      expect(result.allowed).toBe(true);
      expect(result.limit).toBe(rateLimitService.getPolicy(ALLOW_POLICY)?.limit);
      expect(mockLog.error).toHaveBeenCalledWith('Rate limit check failed', {
        policy: ALLOW_POLICY,
        reason: 'command_error',
        outcome: 'allow',
        error: 'READONLY replica',
      });
      expect(mockBackendErrorsInc).toHaveBeenCalledExactlyOnceWith({
        policy: ALLOW_POLICY,
        reason: 'command_error',
        outcome: 'allow',
      });
    });

    it('does not put the caller-supplied key in the error log', async () => {
      await rateLimitService.consume(ALLOW_POLICY, 'user:secret-identifier');

      expect(mockLog.error).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockLog.error.mock.calls)).not.toContain('secret-identifier');
    });

    it('counts every failure but logs each policy at most once per 30 s', async () => {
      vi.useFakeTimers();
      try {
        await rateLimitService.consume(ALLOW_POLICY, 'user:1');
        await rateLimitService.consume(ALLOW_POLICY, 'user:2');
        await expect(rateLimitService.consume(DENY_POLICY, 'ip:alice')).rejects.toBeInstanceOf(RateLimitBackendError);
        expect(mockLog.error).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(29_999);
        await rateLimitService.consume(ALLOW_POLICY, 'user:3');
        expect(mockLog.error).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(1);
        await rateLimitService.consume(ALLOW_POLICY, 'user:4');
        expect(mockLog.error).toHaveBeenCalledTimes(3);
        expect(mockBackendErrorsInc).toHaveBeenCalledTimes(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses with a 503 that hides the backend error text', async () => {
      await expect(rateLimitService.consume(DENY_POLICY, 'ip:alice')).rejects.toMatchObject({
        statusCode: 503,
        message: 'Rate limiting service temporarily unavailable. Please try again.',
        cause: new Error('READONLY replica'),
      });
    });

    it('middleware answers 503, not 429, for a deny policy', async () => {
      const { res, status, json } = createResponse();
      const next = vi.fn();

      await rateLimitByIpAndKey(DENY_POLICY, (req) => req.body?.username)(request, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledExactlyOnceWith(503);
      expect(json).toHaveBeenCalledWith({
        error: 'Service Unavailable',
        message: 'Rate limiting service temporarily unavailable. Please try again.',
      });
    });

    it('middleware admits the request for an allow policy', async () => {
      const { res, status } = createResponse();
      const next = vi.fn();

      await rateLimitByUser(ALLOW_POLICY)(request, res, next);

      expect(next).toHaveBeenCalledExactlyOnceWith();
      expect(status).not.toHaveBeenCalled();
    });
  });

  describe('Redis disconnected', () => {
    beforeEach(() => {
      mockIsRedisConnected.mockReturnValue(false);
    });

    it.each([DENY_POLICY, ALLOW_POLICY])('denies %s, logs and counts', async (policy) => {
      const attempt = rateLimitService.consume(policy, 'user:1');

      await expect(attempt).rejects.toBeInstanceOf(RateLimitBackendError);
      await expect(attempt).rejects.toMatchObject({ policy, reason: 'unavailable' });
      expect(mockRedis.eval).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledWith('Rate limit check failed', {
        policy,
        reason: 'unavailable',
        outcome: 'deny',
        error: 'Redis rate limiter unavailable',
      });
      expect(mockBackendErrorsInc).toHaveBeenCalledExactlyOnceWith({
        policy,
        reason: 'unavailable',
        outcome: 'deny',
      });
    });

    it.each([
      ['deny', () => rateLimitByIpAndKey(DENY_POLICY, (req) => req.body?.username)],
      ['allow', () => rateLimitByUser(ALLOW_POLICY)],
    ] as const)('middleware answers 503, not 429, for a %s policy', async (_setting, build) => {
      const { res, status } = createResponse();
      const next = vi.fn();

      await build()(request, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledExactlyOnceWith(503);
    });
  });
});
