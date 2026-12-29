/**
 * Consolidated Mempool Status Cache
 *
 * Shared single-flight cache for mempool and recent blocks data used by both
 * the public Bitcoin network API route and assistant/MCP read tools.
 */

import { BITCOIN_NON_REGTEST_NETWORKS } from '@sanctuary/shared/constants/bitcoin';
import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';
import * as mempool from './mempool';

const log = createLogger('BITCOIN:MEMPOOL_CACHE');

export const MEMPOOL_CACHE_TTL_MS = 15_000;
export const MEMPOOL_STALE_TTL_MS = 300_000;

export type MempoolNetwork = (typeof BITCOIN_NON_REGTEST_NETWORKS)[number];
export type MempoolStatus = Awaited<ReturnType<typeof mempool.getBlocksAndMempool>>;

interface MempoolCacheEntry {
  data: MempoolStatus;
  timestamp: number;
}

export interface CachedMempoolStatusResult {
  data: MempoolStatus & { stale?: true };
  timestamp: number;
  stale: boolean;
  fromCache: boolean;
}

interface InFlightMempoolFetch {
  promise: Promise<CachedMempoolStatusResult>;
  controller?: AbortController;
  waiters: number;
}

const mempoolStatusCache = new Map<MempoolNetwork, MempoolCacheEntry>();
const inFlightMempoolRequests = new Map<MempoolNetwork, InFlightMempoolFetch>();

export function resetMempoolStatusCacheForTests(): void {
  mempoolStatusCache.clear();
  inFlightMempoolRequests.clear();
}

function clearInFlight(network: MempoolNetwork, flight: InFlightMempoolFetch): void {
  if (inFlightMempoolRequests.get(network) === flight) {
    inFlightMempoolRequests.delete(network);
  }
}

function startSharedMempoolFetch(
  network: MempoolNetwork,
  cached: MempoolCacheEntry | undefined,
  now: number,
  abortable: boolean,
): InFlightMempoolFetch {
  const controller = abortable ? new AbortController() : undefined;
  const flight: InFlightMempoolFetch = {
    controller,
    waiters: 0,
    promise: undefined as unknown as Promise<CachedMempoolStatusResult>,
  };

  flight.promise = (async (): Promise<CachedMempoolStatusResult> => {
    try {
      const data = controller
        ? await mempool.getBlocksAndMempool(network, { signal: controller.signal })
        : await mempool.getBlocksAndMempool(network);
      mempoolStatusCache.set(network, { data, timestamp: now });
      return {
        data,
        timestamp: now,
        stale: false,
        fromCache: false,
      };
    } catch (error) {
      if (cached && now - cached.timestamp < MEMPOOL_STALE_TTL_MS) {
        log.warn('Returning stale mempool cache due to fetch failure', {
          network,
          error: getErrorMessage(error),
        });
        return {
          data: { ...cached.data, stale: true },
          timestamp: cached.timestamp,
          stale: true,
          fromCache: true,
        };
      }
      throw error;
    } finally {
      clearInFlight(network, flight);
    }
  })();

  // Prevent unhandled rejection if all waiters abort before the upstream promise settles.
  flight.promise.catch((error) => {
    log.debug('Shared mempool fetch settled with error', {
      network,
      error: getErrorMessage(error),
    });
  });

  inFlightMempoolRequests.set(network, flight);
  return flight;
}

function awaitWithAbortSignal(
  flight: InFlightMempoolFetch,
  network: MempoolNetwork,
  signal?: AbortSignal,
): Promise<CachedMempoolStatusResult> {
  flight.waiters += 1;
  if (!signal) return flight.promise;

  return new Promise<CachedMempoolStatusResult>((resolve, reject) => {
    const onAbort = (): void => {
      flight.waiters -= 1;
      if (flight.waiters === 0) {
        clearInFlight(network, flight);
        flight.controller!.abort(signal.reason);
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function getCachedMempoolStatus(
  network: MempoolNetwork,
  options?: { signal?: AbortSignal },
): Promise<CachedMempoolStatusResult> {
  if (options?.signal?.aborted) {
    return Promise.reject(options.signal.reason);
  }

  const now = Date.now();
  const cached = mempoolStatusCache.get(network);

  if (cached && now - cached.timestamp < MEMPOOL_CACHE_TTL_MS) {
    return {
      data: cached.data,
      timestamp: cached.timestamp,
      stale: false,
      fromCache: true,
    };
  }

  const flight =
    inFlightMempoolRequests.get(network) ??
    startSharedMempoolFetch(network, cached, now, Boolean(options?.signal));

  return awaitWithAbortSignal(flight, network, options?.signal);
}
