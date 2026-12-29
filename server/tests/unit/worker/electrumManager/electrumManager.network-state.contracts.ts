/**
 * Characterisation of the per-network connection state as it behaves today.
 *
 * `NetworkState.connected` is the only field readers gate on, and it has
 * several writers that set it to false without the same teardown. These tests
 * pin what each path leaves behind, observed through the manager's public
 * surface and the client mocks. The finding 27 and 28 tests (implicit-state
 * audit 2026-12-08) pin the fixes: a failed ping is a full teardown, and a
 * reconnect placeholder never detaches or closes the shared client.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MockElectrumClient,
  getNetworks,
  manager,
  mockCallbacks,
  mockClient,
  mockElectrumClientCtor,
} from './electrumManagerTestHarness';
import prisma from '../../../../src/models/prisma';
import { acquireLock, extendLock } from '../../../../src/infrastructure';
import { getElectrumClientForNetwork } from '../../../../src/services/bitcoin/electrum';
import { walletRepository } from '../../../../src/repositories';
import { checkHealth } from '../../../../src/worker/electrumManager/healthMonitoring';
import { connectNetwork } from '../../../../src/worker/electrumManager/networkConnection';
import { scheduleReconnect } from '../../../../src/worker/electrumManager/reconnection';
import {
  HEALTH_CHECK_INTERVAL_MS,
  RECONNECT_BASE_DELAY_MS,
  type BitcoinNetwork,
  type NetworkState,
} from '../../../../src/worker/electrumManager/types';

const HANDLED_EVENTS = ['newBlock', 'addressActivity', 'subscriptionResponse', 'close', 'error'];

async function startOwnerWithOneAddress() {
  vi.mocked(acquireLock).mockResolvedValueOnce({ key: 'lock', token: 'token' } as any);
  vi.mocked(walletRepository.findRepresentedNetworks).mockResolvedValueOnce(['mainnet'] as any);
  vi.mocked(prisma.address.findMany).mockResolvedValue([
    { id: 'a1', address: 'addr-1', walletId: 'wallet-1', wallet: { network: 'mainnet' } },
  ] as any);
  await manager.start();
}

function mainnetMetrics() {
  return manager.getHealthMetrics().networks.mainnet;
}

function attachedEvents(client: MockElectrumClient): string[] {
  return HANDLED_EVENTS.filter((event) => client.listenerCount(event) > 0);
}

export function registerElectrumManagerNetworkStateContracts() {
  describe('network connection state (characterisation)', () => {
    it('reports a network as connected while its header subscription is still in flight', async () => {
      let releaseHeaders!: (header: { height: number; hex: string }) => void;
      mockClient.subscribeHeaders.mockImplementationOnce(() => new Promise((resolve) => {
        releaseHeaders = resolve;
      }));
      vi.mocked(acquireLock).mockResolvedValueOnce({ key: 'lock', token: 'token' } as any);
      vi.mocked(walletRepository.findRepresentedNetworks).mockResolvedValueOnce(['mainnet'] as any);
      vi.mocked(prisma.address.findMany).mockResolvedValue([]);

      const started = manager.start();
      await vi.waitFor(() => expect(mockClient.subscribeHeaders).toHaveBeenCalledOnce());

      expect(manager.isConnected()).toBe(true);
      expect(mainnetMetrics()).toMatchObject({ connected: true, subscribedToHeaders: false });
      expect(attachedEvents(mockClient)).toEqual(HANDLED_EVENTS);

      releaseHeaders({ height: 100000, hex: '00'.repeat(80) });
      await started;

      expect(mainnetMetrics()).toEqual({
        connected: true,
        subscribedToHeaders: true,
        subscribedAddresses: 0,
        lastBlockHeight: 100000,
        reconnectAttempts: 0,
      });
    });

    it('clears every live field and closes the client when the connection closes', async () => {
      vi.useFakeTimers();
      try {
        await startOwnerWithOneAddress();
        expect(mainnetMetrics()).toMatchObject({ connected: true, subscribedAddresses: 1 });

        mockClient.emit('close');

        expect(mainnetMetrics()).toEqual({
          connected: false,
          subscribedToHeaders: false,
          subscribedAddresses: 0,
          lastBlockHeight: 100000,
          reconnectAttempts: 0,
        });
        expect(attachedEvents(mockClient)).toEqual([]);
        expect(mockClient.disconnect).toHaveBeenCalledTimes(1);
        expect(getNetworks().get('mainnet')?.reconnectTimer).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('finding 27: a failed ping tears the connection down like a close, so the old client cannot run beside its replacement', async () => {
      vi.useFakeTimers();
      try {
        await startOwnerWithOneAddress();
        const oldClient = mockClient;
        const oldState = getNetworks().get('mainnet');
        oldClient.ping.mockRejectedValueOnce(new Error('ping timeout'));
        const timersBefore = vi.getTimerCount();

        await (manager as any).doCheckHealth();

        // Same end state as the 'close' path above: nothing live is left, the
        // client is detached and closed, and exactly one reconnect is armed.
        expect(mainnetMetrics()).toEqual({
          connected: false,
          subscribedToHeaders: false,
          subscribedAddresses: 0,
          lastBlockHeight: 100000,
          reconnectAttempts: 0,
        });
        expect(oldClient.disconnect).toHaveBeenCalledTimes(1);
        expect(attachedEvents(oldClient)).toEqual([]);
        expect(oldState?.reconnectTimer).not.toBeNull();
        expect(vi.getTimerCount()).toBe(timersBefore + 1);

        const newClient = new MockElectrumClient();
        mockElectrumClientCtor.mockImplementationOnce(() => newClient);
        await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);

        const newState = getNetworks().get('mainnet');
        expect(newState).not.toBe(oldState);
        expect(newState?.client).toBe(newClient);
        expect(mainnetMetrics()).toMatchObject({ connected: true, subscribedToHeaders: true, subscribedAddresses: 1 });
        expect(newClient.subscribeAddressBatch).toHaveBeenCalledTimes(1);
        expect(newClient.subscribeAddressBatch).toHaveBeenCalledWith(['addr-1']);

        // Only the replacement delivers.
        vi.mocked(mockCallbacks.onAddressActivity).mockClear();
        oldClient.emit('addressActivity', { scriptHash: 'old-hash', status: 'old-status' });
        newClient.emit('addressActivity', { scriptHash: 'new-hash', status: 'new-status' });
        expect(mockCallbacks.onAddressActivity).toHaveBeenCalledTimes(1);
        expect(mockCallbacks.onAddressActivity).toHaveBeenCalledWith('mainnet', 'new-hash', 'new-status');

        // The old socket closing later is nobody's business.
        oldClient.emit('close');
        await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
        expect(oldClient.disconnect).toHaveBeenCalledTimes(1);
        expect(newState?.connected).toBe(true);
        expect(newState?.reconnectTimer).toBeNull();
        expect(newState?.reconnectAttempts).toBe(0);
        expect(newClient.disconnect).not.toHaveBeenCalled();
        expect(newClient.subscribeAddressBatch).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores a close already being delivered for a client that has been replaced', async () => {
      vi.useFakeTimers();
      try {
        await startOwnerWithOneAddress();
        const oldClient = mockClient;
        // A listener captured before teardown stands in for a 'close' dispatch
        // that was already under way when the handlers were detached.
        const staleClose = oldClient.listeners('close')[0] as () => void;
        oldClient.ping.mockRejectedValueOnce(new Error('ping timeout'));
        await (manager as any).doCheckHealth();
        const newClient = new MockElectrumClient();
        mockElectrumClientCtor.mockImplementationOnce(() => newClient);
        await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
        const newState = getNetworks().get('mainnet');
        expect(newState?.client).toBe(newClient);
        const timersBefore = vi.getTimerCount();

        staleClose();

        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(newState?.reconnectTimer).toBeNull();
        expect(mainnetMetrics()).toMatchObject({ connected: true, subscribedToHeaders: true, subscribedAddresses: 1 });
        expect(attachedEvents(newClient)).toEqual(HANDLED_EVENTS);
        expect(newClient.disconnect).not.toHaveBeenCalled();
        expect(oldClient.disconnect).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('finding 28: a failed first connect never detaches or closes the shared client, on config change or stop', async () => {
      vi.useFakeTimers();
      try {
        const sharedClient = new MockElectrumClient();
        vi.mocked(getElectrumClientForNetwork).mockReturnValue(sharedClient as any);
        const foreignListeners = new Map(HANDLED_EVENTS.map((event) => [event, vi.fn()]));
        for (const [event, listener] of foreignListeners) sharedClient.on(event, listener);
        mockClient.connect.mockRejectedValueOnce(new Error('connection refused'));
        vi.mocked(acquireLock).mockResolvedValueOnce({ key: 'lock', token: 'token' } as any);
        vi.mocked(walletRepository.findRepresentedNetworks).mockResolvedValueOnce(['mainnet'] as any);
        vi.mocked(prisma.address.findMany).mockResolvedValue([]);

        await manager.start();

        const placeholder = getNetworks().get('mainnet');
        expect(mainnetMetrics()).toEqual({
          connected: false,
          subscribedToHeaders: false,
          subscribedAddresses: 0,
          lastBlockHeight: 0,
          reconnectAttempts: 1,
        });
        expect(placeholder?.reconnectTimer).not.toBeNull();
        expect(mockClient.disconnect).toHaveBeenCalledTimes(1);
        const timersBefore = vi.getTimerCount();

        (manager as any).reconnectSubscriptionsForConfigChange();

        expect(attachedEvents(sharedClient)).toEqual(HANDLED_EVENTS);
        expect(sharedClient.disconnect).not.toHaveBeenCalled();
        expect(getNetworks().get('mainnet')).toBe(placeholder);
        expect(placeholder?.reconnectTimer).not.toBeNull();
        expect(vi.getTimerCount()).toBe(timersBefore);

        await manager.stop();

        for (const event of HANDLED_EVENTS) expect(sharedClient.listenerCount(event)).toBe(1);
        expect(sharedClient.disconnect).not.toHaveBeenCalled();
        expect(getNetworks().size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('marks a reconnect placeholder down on ownership loss without closing the shared client', async () => {
      const sharedClient = new MockElectrumClient();
      vi.mocked(getElectrumClientForNetwork).mockReturnValue(sharedClient as any);
      const networks = new Map<BitcoinNetwork, NetworkState>();
      vi.useFakeTimers();
      try {
        scheduleReconnect('mainnet', networks, new Map(), mockCallbacks, () => false, vi.fn());
        const placeholder = networks.get('mainnet');
        const schedule = vi.fn();

        await checkHealth(networks, schedule, () => false);

        expect(placeholder?.connected).toBe(false);
        expect(sharedClient.disconnect).not.toHaveBeenCalled();
        expect(schedule).not.toHaveBeenCalled();
        clearTimeout(placeholder?.reconnectTimer ?? undefined);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a late header subscription result on a state that was already marked down', async () => {
      let releaseHeaders!: (header: { height: number; hex: string }) => void;
      mockClient.subscribeHeaders.mockImplementationOnce(() => new Promise((resolve) => {
        releaseHeaders = resolve;
      }));
      mockClient.ping.mockRejectedValueOnce(new Error('ping timeout'));
      vi.mocked(acquireLock).mockResolvedValueOnce({ key: 'lock', token: 'token' } as any);
      vi.mocked(walletRepository.findRepresentedNetworks).mockResolvedValueOnce(['mainnet'] as any);
      vi.mocked(prisma.address.findMany).mockResolvedValue([]);
      vi.useFakeTimers();
      try {
        const started = manager.start();
        await vi.waitFor(() => expect(mockClient.subscribeHeaders).toHaveBeenCalledOnce());

        await (manager as any).doCheckHealth();
        expect(mainnetMetrics()).toMatchObject({ connected: false, subscribedToHeaders: false });

        releaseHeaders({ height: 100000, hex: '00'.repeat(80) });
        await started;

        // connected and subscribedToHeaders are independent: the handshake
        // completes on a state the health check already tore down. (The real
        // client rejects the in-flight request when it is closed; this mock
        // resolves it late.)
        expect(mainnetMetrics()).toMatchObject({ connected: false, subscribedToHeaders: true });
        expect(mockClient.disconnect).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves reconnectAttempts backoff when subscribeHeaders fails after TCP connect and clears pending reconnectTimer', async () => {
      vi.useFakeTimers();
      try {
        const networks = new Map<BitcoinNetwork, NetworkState>();
        const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
        const pendingTimer = setTimeout(() => undefined, 60_000);
        networks.set('mainnet', {
          network: 'mainnet',
          client: new MockElectrumClient() as any,
          connected: false,
          subscribedToHeaders: false,
          subscribedAddresses: new Set(),
          lastBlockHeight: 0,
          reconnectTimer: pendingTimer,
          reconnectAttempts: 3,
        });

        const failingClient = new MockElectrumClient();
        failingClient.subscribeHeaders.mockRejectedValueOnce(new Error('header subscribe failed'));
        mockElectrumClientCtor.mockImplementationOnce(() => failingClient);

        const scheduleSpy = vi.fn();
        await connectNetwork('mainnet', networks, new Map(), mockCallbacks, () => true, scheduleSpy);

        expect(clearTimeoutSpy).toHaveBeenCalledWith(pendingTimer);
        expect(scheduleSpy).toHaveBeenCalledWith('mainnet');
        // Backoff attempt count must be preserved instead of reset to 0.
        expect(networks.get('mainnet')?.reconnectAttempts).toBe(3);
        expect(networks.get('mainnet')?.connected).toBe(false);
        clearTimeoutSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it('guards overlapping healthCheckTimer ticks and logs rejected health checks', async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(extendLock).mockResolvedValue({ key: 'lock', token: 'token' } as any);
        await startOwnerWithOneAddress();
        let resolveFirst!: () => void;
        const doCheckSpy = vi.spyOn(manager as any, 'doCheckHealth')
          .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
          .mockRejectedValueOnce(new Error('health check exploded'));

        await vi.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);
        expect(doCheckSpy).toHaveBeenCalledTimes(1);

        // Second interval while first is still in flight must be skipped.
        await vi.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);
        expect(doCheckSpy).toHaveBeenCalledTimes(1);

        resolveFirst();
        await Promise.resolve();
        await Promise.resolve();

        // Next interval runs and catches rejection cleanly without unhandled rejection.
        await vi.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);
        expect(doCheckSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });
}
