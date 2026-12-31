/**
 * Block Height Utilities
 *
 * Handles block height caching and fetching for fast confirmation calculations.
 */

import { getNodeClient, resetNodeClient, type NodeRequestOptions } from "../nodeClient";
import type { NetworkType } from "@sanctuary/shared/constants/bitcoin";
import { createLogger } from "../../../utils/logger";
import { getErrorMessage } from "../../../utils/errors";

const log = createLogger("BITCOIN:SVC_BLOCK_HEIGHT");

export type Network = NetworkType;

const TRANSIENT_BLOCK_HEIGHT_ERROR_PARTS = [
  "connection ended",
  "connection closed",
  "socket closed",
  "socket hang up",
  "econnreset",
];

// Per-network cached block heights for accurate confirmation calculations
// Each network has its own block height (e.g., mainnet ~880k, testnet ~2.9M)
const cachedBlockHeights = new Map<Network, { height: number; time: number }>();

// Maximum age of a cached block height accepted as an offline fallback.
export const MAX_STALE_FALLBACK_AGE_MS = 10 * 60 * 1000;

/**
 * Get the cached block height for a specific network
 * Returns 0 if not yet cached for this network
 *
 * @param network - Bitcoin network (defaults to mainnet for backwards compatibility)
 */
export function getCachedBlockHeight(network: Network = "mainnet"): number {
  return cachedBlockHeights.get(network)?.height ?? 0;
}

/**
 * Set the cached block height for a specific network
 * Called from sync service when block headers are received
 *
 * @param height - Current block height
 * @param network - Bitcoin network (defaults to mainnet for backwards compatibility)
 */
export function setCachedBlockHeight(
  height: number,
  network: Network = "mainnet",
): void {
  const current = cachedBlockHeights.get(network);
  if (!current || height > current.height) {
    cachedBlockHeights.set(network, { height, time: Date.now() });
    log.debug(`Cached block height for ${network} updated to ${height}`);
  } else if (height === current.height) {
    // Keep timestamp fresh when the same chain tip is re-observed so a long
    // inter-block interval does not falsely expire the fallback cache.
    current.time = Date.now();
  }
}

/**
 * Replace the cache with a fully reconciled chain height. Unlike the monotonic
 * observation cache, this deliberately accepts a lower height after a proven
 * reorg. Callers must complete durable header reconciliation first.
 */
export function setAuthoritativeBlockHeight(
  height: number,
  network: Network = "mainnet",
  invalidateTimestampsFromHeight?: number,
): void {
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new Error("Authoritative block height must be a non-negative safe integer");
  }
  if (
    invalidateTimestampsFromHeight !== undefined
    && (!Number.isSafeInteger(invalidateTimestampsFromHeight) || invalidateTimestampsFromHeight < 0)
  ) {
    throw new Error("Timestamp invalidation height must be a non-negative safe integer");
  }
  const previous = cachedBlockHeights.get(network);
  cachedBlockHeights.set(network, { height, time: Date.now() });
  const reorgFloor = previous && height < previous.height ? height : undefined;
  const invalidationHeight = invalidateTimestampsFromHeight !== undefined && reorgFloor !== undefined
    ? Math.min(invalidateTimestampsFromHeight, reorgFloor)
    : (invalidateTimestampsFromHeight ?? reorgFloor);
  if (invalidationHeight !== undefined) {
    invalidateBlockTimestampCache(network, invalidationHeight);
  }
  log.debug(`Authoritative block height for ${network} set to ${height}`);
}

/**
 * Get current block height from node
 * Updates the per-network cache on success
 */
export async function getBlockHeight(
  network: Network = "mainnet",
  options?: NodeRequestOptions,
): Promise<number> {
  options?.signal?.throwIfAborted();
  try {
    const height = await fetchBlockHeight(network, options);
    setCachedBlockHeight(height, network);
    return height;
  } catch (error) {
    options?.signal?.throwIfAborted();
    if (shouldRetryBlockHeight(error)) {
      try {
        log.warn("Retrying block height after transient connection error", {
          error: getErrorMessage(error),
          network,
        });
        await resetNodeClient(network);
        options?.signal?.throwIfAborted();
        const height = await fetchBlockHeight(network, options);
        setCachedBlockHeight(height, network);
        return height;
      } catch (retryError) {
        options?.signal?.throwIfAborted();
        log.error("Failed to get block height after retry", {
          error: getErrorMessage(retryError),
          originalError: getErrorMessage(error),
          network,
        });
        return getCachedOrThrow(network, retryError);
      }
    }

    log.error("Failed to get block height", {
      error: getErrorMessage(error),
      network,
    });
    return getCachedOrThrow(network, error);
  }
}

async function fetchBlockHeight(network: Network, options?: NodeRequestOptions): Promise<number> {
  const client = options
    ? await getNodeClient(network, options)
    : await getNodeClient(network);
  return options ? client.getBlockHeight(options) : client.getBlockHeight();
}

/**
 * Prove the chain is actually reachable right now, throwing if it is not.
 *
 * Deliberately not `getBlockHeight`: that falls back to the process cache on
 * failure, so a warm cache reports success against a node that is down. Callers
 * about to do something destructive need the live answer, not the last one.
 */
export async function assertChainReachable(
  network: Network = "mainnet",
  options?: NodeRequestOptions,
): Promise<number> {
  const height = await fetchBlockHeight(network, options);
  setCachedBlockHeight(height, network);
  return height;
}

function shouldRetryBlockHeight(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return TRANSIENT_BLOCK_HEIGHT_ERROR_PARTS.some((part) =>
    message.includes(part),
  );
}

function getCachedOrThrow(network: Network, error: unknown): number {
  const cached = cachedBlockHeights.get(network);
  if (
    cached
    && cached.height > 0
    && Date.now() - cached.time <= MAX_STALE_FALLBACK_AGE_MS
  ) {
    return cached.height;
  }
  throw error;
}

/**
 * Simple LRU cache using Map's insertion order
 * When max size reached, evicts oldest entries
 */
export class LRUCache<K, V> {
  private cache: Map<K, V>;
  private maxSize: number;

  constructor(maxSize: number) {
    this.cache = new Map();
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      // Move to end (most recently used)
      this.cache.delete(key);
      this.cache.set(key, value);
    }
    return value;
  }

  has(key: K): boolean {
    return this.cache.has(key);
  }

  set(key: K, value: V): void {
    // If key exists, delete first to update position
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxSize) {
      // Evict oldest (first) entry
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, value);
  }

  delete(key: K): boolean {
    return this.cache.delete(key);
  }

  keys(): IterableIterator<K> {
    return this.cache.keys();
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

// Cache for block timestamps to avoid repeated lookups (max 1000 blocks)
const blockTimestampCache = new LRUCache<string, Date>(1000);

/**
 * Invalidate cached block timestamps at or above `fromHeight` for `network`
 * (e.g., after a chain reorganization orphans blocks).
 */
export function invalidateBlockTimestampCache(
  network: Network,
  fromHeight: number,
): void {
  const prefix = `${network}:`;
  for (const key of [...blockTimestampCache.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const height = Number(key.slice(prefix.length));
    if (Number.isFinite(height) && height >= fromHeight) {
      blockTimestampCache.delete(key);
    }
  }
}

/**
 * Get block timestamp from block height
 * Block header is 80 bytes hex; timestamp is at bytes 68-72 (little-endian uint32)
 */
export async function getBlockTimestamp(
  height: number,
  network: Network = "mainnet",
  options?: NodeRequestOptions,
): Promise<Date | null> {
  options?.signal?.throwIfAborted();
  if (height <= 0) return null;

  // Check cache first
  const cacheKey = `${network}:${height}`;
  const cached = blockTimestampCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const client = await getNodeClient(network, options);
    const headerHex = await client.getBlockHeader(height, options);
    options?.signal?.throwIfAborted();

    // Block header structure (80 bytes):
    // - version: 4 bytes (0-3)
    // - prev_block_hash: 32 bytes (4-35)
    // - merkle_root: 32 bytes (36-67)
    // - timestamp: 4 bytes (68-71) - little-endian uint32
    // - bits: 4 bytes (72-75)
    // - nonce: 4 bytes (76-79)

    // Extract timestamp bytes (68-71, each byte is 2 hex chars)
    const timestampHex = headerHex.slice(136, 144); // bytes 68-71 = chars 136-143

    // Convert from little-endian hex to number
    const timestampBuffer = Buffer.from(timestampHex, "hex");
    const timestamp = timestampBuffer.readUInt32LE(0);

    const date = new Date(timestamp * 1000);

    // Cache the result
    blockTimestampCache.set(cacheKey, date);

    return date;
  } catch (error) {
    options?.signal?.throwIfAborted();
    log.warn(`Failed to get block timestamp for height ${height}`, {
      error: getErrorMessage(error),
    });
    return null;
  }
}
