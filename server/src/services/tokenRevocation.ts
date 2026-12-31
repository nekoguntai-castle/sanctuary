/**
 * Token Revocation Service (SEC-003)
 *
 * PostgreSQL-based token revocation for JWT invalidation.
 * Tracks revoked token IDs (jti) to enable logout and token invalidation.
 *
 * ## Security Design
 *
 * - Uses jti (JWT ID) claims to uniquely identify tokens
 * - Persisted in PostgreSQL for durability across restarts
 * - Distributed cache (Redis) for fast lookups across instances
 * - Automatic cleanup of expired entries every 5 minutes
 * - Supports multi-instance deployments
 *
 * ## Usage
 *
 * 1. When generating tokens, include a unique jti claim
 * 2. On logout/revoke, call revokeToken(jti, expiresAt)
 * 3. In auth middleware, call isTokenRevoked(jti)
 */

import { sessionRepository, userRepository } from '../repositories';
import { createLogger } from '../utils/logger';
import { getErrorMessage } from '../utils/errors';
import { getNamespacedCache } from '../infrastructure/redis';
import type { ICacheService } from './cache/cacheService';
import {
  disconnectWebSocketAccessToken,
  disconnectWebSocketUser,
} from './websocketAuthorizationInvalidation';

const log = createLogger('TOKEN_REVOCATION:SVC');

/**
 * Cleanup interval in milliseconds (5 minutes)
 */
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Cache entry wrapper to distinguish "not revoked" from "cache miss"
 */
interface CachedRevocationStatus {
  revoked: boolean;
}

/**
 * Get the token revocation cache instance
 * Redis-backed. Outside an initialized Redis (startup, shutdown, tests) the
 * accessor hands out a process-local cache and reports it at error.
 */
function getRevocationCache(): ICacheService {
  return getNamespacedCache('token-revocation');
}

function secondsUntil(expiresAt: Date): number {
  return Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
}

/** Publish a durable revocation after its database transaction commits. */
export async function publishRevokedToken(jti: string, expiresAt: Date): Promise<void> {
  try {
    await getRevocationCache().set<CachedRevocationStatus>(
      jti,
      { revoked: true },
      secondsUntil(expiresAt)
    );
  } catch (error) {
    log.debug('Failed to cache durable revocation', { error: getErrorMessage(error) });
  }
}

/**
 * Revoke a token by its jti
 *
 * @param jti - The JWT ID to revoke
 * @param expiresAt - When the token would have expired (for automatic cleanup)
 * @param userId - Optional user ID who owned the token
 * @param reason - Optional reason for revocation (for logging)
 */
export async function revokeToken(
  jti: string,
  expiresAt: Date,
  userId?: string,
  reason?: string
): Promise<void> {
  if (!jti) {
    log.warn('Attempted to revoke token with empty jti');
    return;
  }

  try {
    await sessionRepository.upsertRevokedToken(jti, expiresAt, userId, reason);
    await publishRevokedToken(jti, expiresAt);
    await disconnectWebSocketAccessToken(jti);
    log.debug('Token revoked', { jti: jti.substring(0, 8) + '...', reason });
  } catch (error) {
    log.error('Failed to revoke token', { error: getErrorMessage(error), jti: jti.substring(0, 8) + '...' });
    throw error;
  }
}

/**
 * Check if a token is revoked
 * Uses distributed cache (Redis) for fast lookups across instances
 *
 * @param jti - The JWT ID to check
 * @returns true if the token is revoked, false otherwise
 */
export async function isTokenRevoked(jti: string): Promise<boolean> {
  if (!jti) {
    return false; // Tokens without jti cannot be revoked
  }

  const cache = getRevocationCache();

  // Check distributed cache first
  try {
    const cached = await cache.get<CachedRevocationStatus>(jti);
    if (cached !== null && typeof cached === 'object' && cached.revoked === true) {
      return true;
    }
  } catch (error) {
    log.debug('Revocation cache lookup failed, continuing to DB', { error: getErrorMessage(error) });
  }

  try {
    const revoked = await sessionRepository.findRevokedTokenByJti(jti);

    const isRevoked = revoked !== null;

    if (isRevoked) {
      await publishRevokedToken(jti, revoked.expiresAt);
    }

    return isRevoked;
  } catch (error) {
    log.error('Failed to check token revocation', { error: getErrorMessage(error), jti: jti.substring(0, 8) + '...' });
    // Fail secure - treat as revoked if we can't check
    return true;
  }
}

/**
 * Get the count of revoked tokens (for monitoring)
 */
export async function getRevokedTokenCount(): Promise<number> {
  try {
    return await sessionRepository.countRevokedTokens();
  } catch (error) {
    log.error('Failed to get revoked token count', { error: getErrorMessage(error) });
    return 0;
  }
}

/**
 * Cleanup expired entries from the revocation list
 * Tokens that have passed their expiration time no longer need to be tracked
 */
async function cleanupExpiredEntries(): Promise<void> {
  try {
    const [revokedCount, totpCount] = await Promise.all([
      sessionRepository.cleanupExpiredRevokedTokens(),
      sessionRepository.cleanupExpiredConsumedTotpSteps(),
    ]);

    if (revokedCount > 0 || totpCount > 0) {
      log.debug('Cleaned up expired revocation entries', {
        count: revokedCount,
        consumedTotpSteps: totpCount,
      });
    }
  } catch (error) {
    log.error('Failed to cleanup expired tokens', { error: getErrorMessage(error) });
  }
}

/**
 * Revoke all tokens for a user (e.g., password change, security concern)
 *
 * @param userId - The user ID whose tokens should be revoked
 * @param reason - Reason for revocation
 * @returns Number of tokens revoked
 */
export async function revokeAllUserTokens(userId: string, reason?: string): Promise<number> {
  log.info('Revoke all user tokens requested', { userId, reason });

  try {
    const sessionVersion = await userRepository.incrementSessionVersion(userId);

    // Delete all refresh tokens for the user
    const count = await sessionRepository.revokeAllUserTokens(userId);
    await disconnectWebSocketUser(userId);

    log.info('Revoked all user tokens', { userId, count, sessionVersion });
    return count;
  } catch (error) {
    log.error('Failed to revoke all user tokens', { error: getErrorMessage(error), userId });
    throw error;
  }
}

/**
 * Clear all revoked tokens (for testing only)
 */
export async function clearAllRevokedTokens(): Promise<void> {
  try {
    await sessionRepository.deleteAllRevokedTokens();
    log.debug('All revoked tokens cleared');
  } catch (error) {
    log.error('Failed to clear all revoked tokens', { error: getErrorMessage(error) });
    throw error;
  }
}

// Cleanup timer
let cleanupInterval: NodeJS.Timeout | null = null;

/**
 * Initialize the revocation service
 */
export function initializeRevocationService(): void {
  if (cleanupInterval) {
    return; // Already initialized
  }

  cleanupInterval = setInterval(() => {
    cleanupExpiredEntries().catch((err) => {
      log.error('Cleanup interval error', { error: getErrorMessage(err) });
    });
  }, CLEANUP_INTERVAL_MS);

  // Prevent interval from keeping process alive (important for tests)
  cleanupInterval.unref();

  log.info('Token revocation service initialized (PostgreSQL-backed)');
}

/**
 * Shutdown the revocation service
 */
export function shutdownRevocationService(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    log.info('Token revocation service shutdown');
  }
}
