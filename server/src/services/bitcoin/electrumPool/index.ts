/**
 * Electrum Pool - Public API
 *
 * Barrel file re-exporting all public types and functions.
 * External consumers should import from this module.
 */

// Core class
export { ElectrumPool } from './electrumPool';

// Types
export type {
  LoadBalancingStrategy,
  NetworkType,
  ProxyConfig,
  ServerConfig,
  ServerStats,
  HealthCheckResult,
  BackoffConfig,
  ElectrumPoolConfig,
  ConnectionState,
  PooledConnection,
  PoolStats,
  AcquireOptions,
  ElectrumPoolFeatureScope,
  PooledConnectionHandle,
  WaitingRequest,
  ServerState,
} from './types';

// Registry functions
export {
  getExistingElectrumPool,
  getElectrumPoolForNetwork,
  getElectrumPoolForNetworkAndFeatures,
  shutdownElectrumPool,
  resetElectrumPool,
  resetElectrumPoolForNetwork,
  reloadElectrumServers,
} from './poolRegistry';
