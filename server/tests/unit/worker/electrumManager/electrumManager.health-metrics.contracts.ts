import { describe, expect, it } from 'vitest';
import {
  manager,
} from './electrumManagerTestHarness';
import { getHealthMetrics } from '../../../../src/worker/electrumManager/healthMonitoring';

export function registerElectrumManagerHealthMetricContracts() {
  describe('getHealthMetrics', () => {
    it('should return correct metrics', () => {
      const metrics = manager.getHealthMetrics();

      expect(metrics).toHaveProperty('isRunning');
      expect(metrics).toHaveProperty('networks');
      expect(metrics).toHaveProperty('totalSubscribedAddresses');
      expect(typeof metrics.totalSubscribedAddresses).toBe('number');
    });

    it('counts live subscriptions separately from tracked addresses', () => {
      // Non-regression: totalSubscribedAddresses is the tracked set. It kept
      // counting addresses of a disconnected network and failed subscribes.
      const networks = new Map<string, any>([
        ['mainnet', { connected: true, subscribedToHeaders: true, subscribedAddresses: new Set(['a', 'b']), lastBlockHeight: 1, reconnectAttempts: 0 }],
        ['testnet', { connected: false, subscribedToHeaders: false, subscribedAddresses: new Set(['c']), lastBlockHeight: 0, reconnectAttempts: 4 }],
      ]);
      const tracked = new Map<string, any>(
        ['a', 'b', 'c', 'd', 'e'].map((address) => [address, { walletId: 'w', network: 'mainnet' }]),
      );

      const metrics = getHealthMetrics(true, networks as any, tracked as any);

      expect(metrics.totalSubscribedAddresses).toBe(5);
      expect(metrics.liveSubscribedAddresses).toBe(2);
    });
  });
}
