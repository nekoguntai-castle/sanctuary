/**
 * Fee Monitor
 *
 * Records fee snapshots to Redis sorted set and provides
 * fee trend analysis for autopilot consolidation decisions.
 */

import { getRedisClient, isRedisConnected } from '../../infrastructure';
import { getAdvancedFeeEstimates } from '../bitcoin/advancedTx/feeEstimation';
import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';
import { safeJsonParseUntyped } from '../../utils/safeJson';
import type { FeeSnapshot } from './types';
import { getConfig } from '../../config';
import type { NetworkType } from '../../config/types';

const log = createLogger('AUTOPILOT:SVC_FEES');

const REDIS_KEY_PREFIX = 'autopilot:fees';
/** Keep ~24h of snapshots at 10-min intervals */
const MAX_SNAPSHOTS = 144;

function getFeeRedisKey(network?: string): string {
  const resolved = network || getConfig().bitcoin.network;
  return `${REDIS_KEY_PREFIX}:${resolved}`;
}

/**
 * Record a fee snapshot to Redis for the given (or configured) network.
 * Called by the recurring worker job every 10 minutes.
 */
export async function recordFeeSnapshot(network?: NetworkType): Promise<void> {
  const redis = getRedisClient();
  if (!redis || !isRedisConnected()) {
    log.warn('Redis not available, skipping fee snapshot');
    return;
  }

  const targetNetwork: NetworkType = network ?? getConfig().bitcoin.network;
  const redisKey = getFeeRedisKey(targetNetwork);

  try {
    const fees = await getAdvancedFeeEstimates(targetNetwork);
    const now = Date.now();

    const snapshot: FeeSnapshot = {
      timestamp: now,
      fastest: fees.fastest.feeRate,
      halfHour: fees.fast.feeRate,
      hour: fees.medium.feeRate,
      economy: fees.slow.feeRate,
      minimum: fees.minimum.feeRate,
    };

    // Add to sorted set (score = timestamp)
    await redis.zadd(redisKey, now, JSON.stringify(snapshot));

    // Prune old entries beyond MAX_SNAPSHOTS
    const count = await redis.zcard(redisKey);
    if (count > MAX_SNAPSHOTS) {
      await redis.zremrangebyrank(redisKey, 0, count - MAX_SNAPSHOTS - 1);
    }

    log.debug('Recorded fee snapshot', {
      network: targetNetwork,
      economy: fees.slow.feeRate,
      minimum: fees.minimum.feeRate,
    });
  } catch (error) {
    log.error('Failed to record fee snapshot', { error: getErrorMessage(error) });
  }
}

/**
 * Get recent fee snapshots within the given window for the given (or configured) network.
 */
export async function getRecentFees(windowMinutes: number = 60, network?: string): Promise<FeeSnapshot[]> {
  const redis = getRedisClient();
  if (!redis || !isRedisConnected()) return [];

  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const entries = await redis.zrangebyscore(getFeeRedisKey(network), cutoff, '+inf');

  const snapshots: FeeSnapshot[] = [];
  for (const entry of entries) {
    const snapshot = safeJsonParseUntyped<FeeSnapshot | null>(entry, null, 'fee snapshot');
    /* v8 ignore next -- malformed Redis history entries are discarded defensively */
    if (snapshot) {
      snapshots.push(snapshot);
    }
  }
  return snapshots;
}

/**
 * Get the latest fee snapshot for the given (or configured) network.
 */
export async function getLatestFeeSnapshot(network?: string): Promise<FeeSnapshot | null> {
  const redis = getRedisClient();
  if (!redis || !isRedisConnected()) return null;

  const entries = await redis.zrevrange(getFeeRedisKey(network), 0, 0);
  if (entries.length === 0) return null;

  return safeJsonParseUntyped<FeeSnapshot | null>(entries[0], null, 'latest fee snapshot');
}

/**
 * Check if the current economy fee rate is at or below the threshold.
 */
export async function isFeeLow(maxFeeRate: number, network?: string): Promise<boolean> {
  const latest = await getLatestFeeSnapshot(network);
  if (!latest) return false;

  return latest.economy <= maxFeeRate;
}
