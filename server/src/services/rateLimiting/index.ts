/**
 * Rate Limiting Service
 *
 * Distributed rate limiting on Redis. There is no in-memory fallback: when Redis
 * cannot answer, the service refuses or admits the request per policy.
 *
 * @module services/rateLimiting
 */

export { rateLimitService } from './rateLimitService';
export { RATE_LIMIT_POLICIES, getPolicy, createPolicy } from './policies';
export { RateLimitBackendError } from './types';
export type {
  RateLimitPolicy,
  BackendErrorAction,
  RateLimitBackendFailure,
  RateLimitResult,
  KeyStrategy,
  IRateLimiter,
  IRateLimitService,
} from './types';
