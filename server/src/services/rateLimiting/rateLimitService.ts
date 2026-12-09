/**
 * Rate Limit Service
 *
 * Distributed rate limiting service backed by Redis. There is no in-memory
 * fallback.
 *
 * ## Features
 *
 * - Sliding window algorithm for accurate rate limiting
 * - Redis-backed for distributed deployments
 * - Policy-based configuration
 * - Health monitoring
 *
 * ## When Redis cannot answer
 *
 * This service is the only owner of that decision. Every failure is counted
 * in `sanctuary_rate_limit_backend_errors_total` and logged at error, at most
 * once per 30 s for each policy and reason.
 *
 * - Redis disconnected (or service not initialized): every policy is refused.
 * - Redis command error: the policy's `onBackendError` decides.
 *
 * A refusal rejects with `RateLimitBackendError`, which callers answer with 503.
 *
 * ## Usage
 *
 * ```typescript
 * import { rateLimitService } from './services/rateLimiting';
 *
 * // Check and consume
 * // Rejects with RateLimitBackendError when the backend fails and the policy refuses
 * const result = await rateLimitService.consume('auth:login', 'user:123');
 * if (!result.allowed) {
 *   res.status(429).json({ retryAfter: result.retryAfter });
 * }
 * ```
 */

import { getRedisClient, isRedisConnected } from '../../infrastructure';
import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';
import { rateLimitBackendErrorsTotal } from '../../observability/metrics/infrastructureMetrics';
import {
  RateLimitBackendError,
  type IRateLimiter,
  type IRateLimitService,
  type RateLimitBackendFailure,
  type RateLimitPolicy,
  type RateLimitResult,
} from './types';
import { RedisRateLimiter } from './redisRateLimiter';
import { RATE_LIMIT_POLICIES } from './policies';

const log = createLogger('RATE_LIMIT:SVC');

// During a Redis fault every request fails the same way. The counter carries
// the rate; the log reports each policy and reason at most this often.
const BACKEND_FAILURE_LOG_INTERVAL_MS = 30_000;

class RateLimitService implements IRateLimitService {
  private redisLimiter: RedisRateLimiter | null = null;
  private policies: Map<string, RateLimitPolicy> = new Map();
  private initialized = false;
  // Last error log per `${policy}:${reason}`; bounded by policies x 2 reasons
  private backendFailureLoggedAt: Map<string, number> = new Map();

  constructor() {
    // Register default policies
    for (const policy of Object.values(RATE_LIMIT_POLICIES)) {
      this.policies.set(policy.name, policy);
    }
  }

  /**
   * Initialize the service (called after Redis is ready)
   */
  initialize(): void {
    if (this.initialized) return;

    const redisClient = getRedisClient();
    if (!redisClient || !isRedisConnected()) {
      throw new Error('Redis is required for rate limiting');
    }

    this.redisLimiter = new RedisRateLimiter(redisClient);
    log.info('Rate limit service initialized with Redis backend');

    this.initialized = true;
  }

  /**
   * Get the Redis limiter. Throws when Redis is disconnected or the service is
   * not initialized.
   */
  private getLimiter(): IRateLimiter {
    if (this.redisLimiter && isRedisConnected()) {
      return this.redisLimiter;
    }

    throw new Error('Redis rate limiter unavailable');
  }

  /**
   * Run one consume or check for a policy. Both ways the backend can fail to
   * answer end in `resolveBackendFailure`.
   */
  private async withBackend(
    policy: RateLimitPolicy,
    run: (limiter: IRateLimiter) => Promise<RateLimitResult>
  ): Promise<RateLimitResult> {
    let reason: RateLimitBackendFailure = 'unavailable';
    try {
      const limiter = this.getLimiter();
      reason = 'command_error';
      return await run(limiter);
    } catch (error) {
      return this.resolveBackendFailure(policy, reason, error);
    }
  }

  /**
   * The single place that decides what a backend failure means. A disconnected
   * Redis refuses every policy; a command error follows the policy.
   *
   * The key is not logged: it can carry an IP address or a typed username.
   * Every failure is counted; the error log is throttled per policy and reason.
   */
  private resolveBackendFailure(
    policy: RateLimitPolicy,
    reason: RateLimitBackendFailure,
    error: unknown
  ): RateLimitResult {
    const outcome = reason === 'unavailable' ? 'deny' : policy.onBackendError;

    rateLimitBackendErrorsTotal.inc({ policy: policy.name, reason, outcome });

    const logKey = `${policy.name}:${reason}`;
    const now = Date.now();
    const lastLoggedAt = this.backendFailureLoggedAt.get(logKey);
    if (lastLoggedAt === undefined || now - lastLoggedAt >= BACKEND_FAILURE_LOG_INTERVAL_MS) {
      this.backendFailureLoggedAt.set(logKey, now);
      log.error('Rate limit check failed', {
        policy: policy.name,
        reason,
        outcome,
        error: getErrorMessage(error),
      });
    }

    if (outcome === 'deny') {
      throw new RateLimitBackendError(policy.name, reason, error);
    }

    return {
      allowed: true,
      remaining: policy.limit,
      limit: policy.limit,
      resetAt: Date.now() + policy.windowSeconds * 1000,
    };
  }

  registerPolicy(policy: RateLimitPolicy): void {
    this.policies.set(policy.name, policy);
    log.debug('Registered rate limit policy', { policy: policy.name });
  }

  async consume(
    policyName: string,
    key: string,
    cost = 1
  ): Promise<RateLimitResult> {
    const policy = this.policies.get(policyName);
    if (!policy) {
      log.warn('Unknown rate limit policy', { policy: policyName });
      // Allow request if policy not found
      return {
        allowed: true,
        remaining: 999,
        limit: 1000,
        resetAt: Date.now() + 60000,
      };
    }

    const fullKey = `${policy.name}:${key}`;
    const result = await this.withBackend(policy, (limiter) =>
      limiter.consume(fullKey, policy.limit, policy.windowSeconds, cost)
    );

    if (!result.allowed) {
      log.debug('Rate limit exceeded', {
        policy: policyName,
        key,
        remaining: result.remaining,
        retryAfter: result.retryAfter,
      });
    }

    return result;
  }

  async check(policyName: string, key: string): Promise<RateLimitResult> {
    const policy = this.policies.get(policyName);
    if (!policy) {
      return {
        allowed: true,
        remaining: 999,
        limit: 1000,
        resetAt: Date.now() + 60000,
      };
    }

    const fullKey = `${policy.name}:${key}`;
    return this.withBackend(policy, (limiter) =>
      limiter.check(fullKey, policy.limit, policy.windowSeconds)
    );
  }

  async reset(policyName: string, key: string): Promise<void> {
    const policy = this.policies.get(policyName);
    if (!policy) return;

    const limiter = this.getLimiter();
    const fullKey = `${policy.name}:${key}`;

    await limiter.reset(fullKey);
    log.debug('Rate limit reset', { policy: policyName, key });
  }

  async getRemaining(policyName: string, key: string): Promise<number> {
    const policy = this.policies.get(policyName);
    if (!policy) return 999;

    // Through check(), so a backend failure gets the same decision, log and count.
    return (await this.check(policyName, key)).remaining;
  }

  async getHealth(): Promise<{
    healthy: boolean;
    backend: string;
    latencyMs?: number;
  }> {
    try {
      const limiter = this.getLimiter();
      const start = Date.now();
      const healthy = await limiter.isHealthy();
      const latencyMs = Date.now() - start;

      return {
        healthy,
        backend: limiter.getType(),
        latencyMs,
      };
    } catch (error) {
      log.debug('Rate limiter health check failed', { error: String(error) });
      return {
        healthy: false,
        backend: 'redis',
      };
    }
  }

  /**
   * Get policy configuration
   */
  getPolicy(name: string): RateLimitPolicy | undefined {
    return this.policies.get(name);
  }

  /**
   * Get all policy names
   */
  getPolicyNames(): string[] {
    return Array.from(this.policies.keys());
  }

  /**
   * Shutdown the service
   */
  shutdown(): void {
    this.initialized = false;
    this.redisLimiter = null;
    this.backendFailureLoggedAt.clear();
    log.info('Rate limit service shutdown');
  }
}

// Singleton instance
export const rateLimitService = new RateLimitService();

export default rateLimitService;
