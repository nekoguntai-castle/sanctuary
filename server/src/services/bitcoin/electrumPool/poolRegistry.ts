/**
 * Pool Registry
 *
 * Per-network and feature-scoped Electrum pool registry.
 */

import { createLogger } from '../../../utils/logger';
import { getErrorMessage } from '../../../utils/errors';
import { singleFlight } from '../../../utils/async';
import { ElectrumPool } from './electrumPool';
import { loadPoolConfigFromDatabase } from './poolConfig';
import {
  normalizeRequiredFeatures,
  resolveFeaturePoolUsage,
} from '../electrum/capabilities';
import type {
  ElectrumFeature,
  ElectrumServerUsage,
} from '../electrum/capabilities';
import type {
  ElectrumPoolFeatureScope,
  NetworkType,
} from './types';
import { loadElectrumPoolEnvConfig } from '../../../config/electrumEnv';

const log = createLogger('ELECTRUM_POOL:SVC_REGISTRY');

// Per-network pool registry
const networkPools = new Map<NetworkType, ElectrumPool>();
const networkPoolInitPromises = new Map<NetworkType, Promise<ElectrumPool>>();

// Feature-scoped pool registry. These pools are filtered by network, usage,
// and required capability set before any connections are opened.
const featurePools = new Map<string, ElectrumPool>();
const featurePoolInitPromises = new Map<string, Promise<ElectrumPool>>();
const MAX_FEATURE_POOL_INSTANCES = 16;

// Reset generation fences prevent an in-flight createPool/initialize call that
// spanned a network reset or global shutdown from committing a zombie pool.
let globalResetGeneration = 0;
const networkResetGenerations: Partial<Record<NetworkType, number>> = {};

function getNetworkResetGeneration(network: NetworkType): string {
  return `${globalResetGeneration}:${networkResetGenerations[network] ?? 0}`;
}

function bumpNetworkResetGeneration(network: NetworkType): void {
  networkResetGenerations[network] = (networkResetGenerations[network] ?? 0) + 1;
}

/**
 * Read-only lookup for an already-created Electrum pool without instantiating one.
 */
export function getExistingElectrumPool(network: NetworkType = 'mainnet'): ElectrumPool | null {
  return networkPools.get(network) ?? null;
}

/**
 * Pools built while the node-config read failed (empty defaults), keyed by
 * registry key (a network, or a feature-pool key). Without this a pool kept
 * zero configured servers until a reset or restart. Each entry knows the scope
 * to re-read and how to recover once that read succeeds.
 */
export const DEGRADED_POOL_RETRY_MS = 30_000;
interface DegradedPool {
  pool: ElectrumPool;
  retryAt: number;
  network: NetworkType;
  scope: ElectrumPoolFeatureScope;
  recover: () => Promise<void>;
}
const degradedPools = new Map<string, DegradedPool>();
const degradedPoolProbes = new Map<string, Promise<void>>();

/** Registry keys for a network: its network pool and every feature pool. */
function isRegistryKeyFor(network: NetworkType, key: string): boolean {
  return key === network || key.startsWith(`${network}:`);
}

function markDegraded(key: string, entry: Omit<DegradedPool, 'retryAt'>): void {
  degradedPools.set(key, { ...entry, retryAt: Date.now() + DEGRADED_POOL_RETRY_MS });
}

function forgetDegraded(predicate: (key: string) => boolean): void {
  for (const key of [...degradedPools.keys()]) {
    if (predicate(key)) degradedPools.delete(key);
  }
}

function probeDegradedPool(key: string): void {
  const degraded = degradedPools.get(key);
  if (!degraded || degradedPoolProbes.has(key) || Date.now() < degraded.retryAt) return;
  degraded.retryAt = Date.now() + DEGRADED_POOL_RETRY_MS;

  void singleFlight(degradedPoolProbes, key, async () => {
    const result = await loadPoolConfigFromDatabase(degraded.network, degraded.scope);
    if (result.loadFailed) return;
    // Readable again: stop probing, and recover if this pool is still the
    // registered one.
    if (degradedPools.get(key)?.pool !== degraded.pool) return;
    degradedPools.delete(key);
    await degraded.recover();
    log.info('Electrum pool recovered after a failed config read', { key });
  }).catch((error: unknown) => {
    log.warn('Degraded Electrum pool config probe failed', { key, error: getErrorMessage(error) });
  });
}

function buildFeaturePoolKey(
  network: NetworkType,
  requiredFeatures: readonly ElectrumFeature[],
  serverUsage: ElectrumServerUsage,
  capabilityStaleAfterMs?: number,
): string {
  const features = normalizeRequiredFeatures(requiredFeatures).join(',');
  return `${network}:${serverUsage}:${features}:${capabilityStaleAfterMs ?? 'default'}`;
}

async function shutdownPoolSafely(
  pool: ElectrumPool,
  context: Record<string, unknown>,
): Promise<void> {
  const shutdownError = await pool.shutdown().then(
    () => null,
    (error: unknown) => error,
  );
  if (shutdownError) {
    log.warn('Electrum pool shutdown failed', {
      ...context,
      error: getErrorMessage(shutdownError),
    });
  }
}

async function shutdownFeaturePoolEntries(
  entries: Array<[string, ElectrumPool]>,
): Promise<void> {
  await Promise.all(entries.map(async ([key, pool]) => {
    const shutdownError = await pool.shutdown().then(
      () => null,
      (error: unknown) => error,
    );
    if (shutdownError) {
      log.warn('Feature-scoped Electrum pool shutdown failed', {
        key,
        error: getErrorMessage(shutdownError),
      });
    }
    if (featurePools.get(key) === pool) {
      featurePools.delete(key);
      if (degradedPools.get(key)?.pool === pool) degradedPools.delete(key);
    }
  }));
}

async function trimFeaturePoolRegistry(maxPools: number): Promise<void> {
  if (featurePools.size <= maxPools) {
    return;
  }

  const entriesToEvict = [...featurePools.entries()].slice(
    0,
    featurePools.size - maxPools,
  );
  await shutdownFeaturePoolEntries(entriesToEvict);
}

async function createPool(
  network: NetworkType,
  scope: ElectrumPoolFeatureScope,
): Promise<{ pool: ElectrumPool; serverCount: number; configLoadFailed: boolean }> {
  const { config: dbConfig, servers, proxy, loadFailed } = await loadPoolConfigFromDatabase(
    network,
    scope,
  );
  const envConfig = loadElectrumPoolEnvConfig();
  const pool = new ElectrumPool({
    ...envConfig,
    ...dbConfig,
  });

  pool.setNetwork(network);

  if (proxy) {
    pool.setProxyConfig(proxy);
  }

  if (servers.length > 0) {
    pool.setServers(servers);
  }

  await pool.initialize();
  return { pool, serverCount: servers.length, configLoadFailed: loadFailed === true };
}

/**
 * Get or create an Electrum pool for a specific network
 * This loads settings from the database and filters servers by network.
 * @param network Network to get pool for
 */
export async function getElectrumPoolForNetwork(network: NetworkType): Promise<ElectrumPool> {
  // Fast path: pool already exists for this network
  const existingPool = networkPools.get(network);
  if (existingPool) {
    probeDegradedPool(network);
    return existingPool;
  }

  // Another caller is already initializing this network's pool - wait for their result
  const existingPromise = networkPoolInitPromises.get(network);
  if (existingPromise) {
    return existingPromise;
  }

  // We're the first caller for this network - create and store the init promise
  const generation = getNetworkResetGeneration(network);
  const initPromise = (async () => {
    // Double-check in case of race
    const poolCheck = networkPools.get(network);
    if (poolCheck) {
      return poolCheck;
    }

    log.info(`Initializing Electrum pool for network: ${network}`);

    const generalScope: ElectrumPoolFeatureScope = { serverUsage: 'general' };
    const { pool, serverCount, configLoadFailed } = await createPool(network, generalScope);

    if (getNetworkResetGeneration(network) !== generation) {
      await shutdownPoolSafely(pool, { network, scope: 'network', reason: 'invalidated-during-init' });
      throw new Error(`Electrum pool initialization for ${network} was invalidated by a reset`);
    }

    // Store in registry
    networkPools.set(network, pool);
    if (configLoadFailed) {
      markDegraded(network, { pool, network, scope: generalScope, recover: () => pool.reloadServers() });
    }

    log.info(`Electrum pool for ${network} initialized with ${serverCount} servers`);

    return pool;
  })();

  networkPoolInitPromises.set(network, initPromise);

  try {
    return await initPromise;
  } finally {
    // Clear only our own init promise once resolved
    if (networkPoolInitPromises.get(network) === initPromise) {
      networkPoolInitPromises.delete(network);
    }
  }
}

/**
 * Get or create a feature-scoped Electrum pool for a network.
 */
export async function getElectrumPoolForNetworkAndFeatures(
  network: NetworkType,
  requiredFeatures: ElectrumFeature[],
  scope: Omit<ElectrumPoolFeatureScope, 'requiredFeatures'> = {},
): Promise<ElectrumPool> {
  const normalizedFeatures = normalizeRequiredFeatures(requiredFeatures);
  const serverUsage = resolveFeaturePoolUsage(
    normalizedFeatures,
    scope.serverUsage,
  );

  const onlyBaseElectrum = normalizedFeatures.every(
    (feature) => feature === 'base_electrum',
  );
  if (serverUsage === 'general' && (normalizedFeatures.length === 0 || onlyBaseElectrum)) {
    return getElectrumPoolForNetwork(network);
  }

  const key = buildFeaturePoolKey(
    network,
    normalizedFeatures,
    serverUsage,
    scope.capabilityStaleAfterMs,
  );
  const existingPool = featurePools.get(key);
  if (existingPool) {
    probeDegradedPool(key);
    return existingPool;
  }

  const existingPromise = featurePoolInitPromises.get(key);
  if (existingPromise) {
    return existingPromise;
  }

  const generation = getNetworkResetGeneration(network);
  const initPromise = (async () => {
    const poolCheck = featurePools.get(key);
    if (poolCheck) {
      return poolCheck;
    }

    log.info('Initializing feature-scoped Electrum pool', {
      network,
      requiredFeatures: normalizedFeatures,
      serverUsage,
    });

    const featureScope: ElectrumPoolFeatureScope = {
      ...scope,
      requiredFeatures: normalizedFeatures,
      serverUsage,
    };
    const { pool, serverCount, configLoadFailed } = await createPool(network, featureScope);
    if (getNetworkResetGeneration(network) !== generation) {
      await shutdownPoolSafely(pool, { network, key, scope: 'feature', reason: 'invalidated-during-init' });
      throw new Error(`Feature-scoped Electrum pool initialization for ${network} was invalidated by a reset`);
    }
    await trimFeaturePoolRegistry(MAX_FEATURE_POOL_INSTANCES - 1);
    if (getNetworkResetGeneration(network) !== generation) {
      await shutdownPoolSafely(pool, { network, key, scope: 'feature', reason: 'invalidated-during-trim' });
      throw new Error(`Feature-scoped Electrum pool initialization for ${network} was invalidated by a reset`);
    }
    featurePools.set(key, pool);
    if (configLoadFailed) {
      // `reloadServers()` would reload unscoped servers, so retire the pool
      // instead; the next caller rebuilds it with this scope. Feature pools
      // are fetched per use and never held (trim and reset retire them too),
      // so a caller still holding this one finishes its request and drops it.
      markDegraded(key, {
        pool,
        network,
        scope: featureScope,
        recover: () => shutdownFeaturePoolEntries([[key, pool]]),
      });
    }
    log.info('Feature-scoped Electrum pool initialized', {
      network,
      requiredFeatures: normalizedFeatures,
      serverUsage,
      serverCount,
    });
    return pool;
  })();

  featurePoolInitPromises.set(key, initPromise);

  try {
    return await initPromise;
  } finally {
    if (featurePoolInitPromises.get(key) === initPromise) {
      featurePoolInitPromises.delete(key);
    }
  }
}

/**
 * Reset the pool for a specific network (for testing or config changes)
 */
export async function resetElectrumPoolForNetwork(network: NetworkType): Promise<void> {
  bumpNetworkResetGeneration(network);
  networkPoolInitPromises.delete(network);
  const pool = networkPools.get(network);
  if (pool) {
    await shutdownPoolSafely(pool, { network, scope: 'network' });
    if (networkPools.get(network) === pool) {
      networkPools.delete(network);
    }
    log.info(`Electrum pool for ${network} has been reset`);
  }
  forgetDegraded((key) => isRegistryKeyFor(network, key));
  const featureEntries = [...featurePools.entries()]
    .filter(([key]) => key !== network && isRegistryKeyFor(network, key));
  const featureInitKeys = [...featurePoolInitPromises.keys()]
    .filter((key) => key !== network && isRegistryKeyFor(network, key));
  for (const key of featureInitKeys) {
    featurePoolInitPromises.delete(key);
  }
  await shutdownFeaturePoolEntries(featureEntries);
}

/**
 * Shutdown all Electrum pools
 */
export async function shutdownElectrumPool(): Promise<void> {
  globalResetGeneration += 1;
  networkPoolInitPromises.clear();
  featurePoolInitPromises.clear();
  degradedPools.clear();

  const networkEntries = [...networkPools.entries()];
  await Promise.all(networkEntries.map(async ([network, pool]) => {
    await shutdownPoolSafely(pool, { network, scope: 'network' });
    if (networkPools.get(network) === pool) {
      networkPools.delete(network);
    }
  }));
  await shutdownFeaturePoolEntries([...featurePools.entries()]);
}

/**
 * Reset all Electrum pools (for testing or config changes)
 */
export async function resetElectrumPool(): Promise<void> {
  await shutdownElectrumPool();
}

/**
 * Reload servers from database (call after adding/removing servers)
 */
export async function reloadElectrumServers(network?: NetworkType): Promise<void> {
  if (network) {
    await resetElectrumPoolForNetwork(network);
    return;
  }

  const networks = [...networkPools.keys()];
  for (const poolNetwork of networks) {
    await resetElectrumPoolForNetwork(poolNetwork);
  }

  await shutdownFeaturePoolEntries([...featurePools.entries()]);
}
