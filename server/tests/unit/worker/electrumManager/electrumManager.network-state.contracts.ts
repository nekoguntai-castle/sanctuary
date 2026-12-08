/**
 * Characterisation of the per-network connection state as it behaves today.
 *
 * `NetworkState.connected` is the only field readers gate on, and it has
 * several writers that set it to false without the same teardown. These tests
 * pin what each path leaves behind, observed through the manager's public
 * surface and the client mocks. Two of them pin known defects (implicit-state
 * audit 2026-12-08, findings 27 and 28) so a later fix has to change them
 * deliberately.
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
import { acquireLock } from '../../../../src/infrastructure';
import { getElectrumClientForNetwork } from '../../../../src/services/bitcoin/electrum';
import { walletRepository } from '../../../../src/repositories';
import { checkHealth } from '../../../../src/worker/electrumManager/healthMonitoring';
import { scheduleReconnect } from '../../../../src/worker/electrumManager/reconnection';
import {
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

    it('finding 27: a failed ping marks the network down but leaves the old client attached beside its replacement', async () => {
      vi.useFakeTimers();
      try {
        await startOwnerWithOneAddress();
        const oldClient = mockClient;
        const oldState = getNetworks().get('mainnet');
        oldClient.ping.mockRejectedValueOnce(new Error('ping timeout'));

        await (manager as any).doCheckHealth();

        // Marked down only: nothing is torn down and the header/address
        // bookkeeping still describes the old connection.
        expect(mainnetMetrics()).toEqual({
          connected: false,
          subscribedToHeaders: true,
          subscribedAddresses: 1,
          lastBlockHeight: 100000,
          reconnectAttempts: 0,
        });
        expect(oldClient.disconnect).not.toHaveBeenCalled();
        expect(attachedEvents(oldClient)).toEqual(HANDLED_EVENTS);
        expect(oldState?.reconnectTimer).not.toBeNull();

        const newClient = new MockElectrumClient();
        mockElectrumClientCtor.mockImplementationOnce(() => newClient);
        await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);

        const newState = getNetworks().get('mainnet');
        expect(newState).not.toBe(oldState);
        expect(newState?.client).toBe(newClient);
        expect(mainnetMetrics()).toMatchObject({ connected: true, subscribedToHeaders: true, subscribedAddresses: 1 });
        expect(newClient.subscribeAddressBatch).toHaveBeenCalledWith(['addr-1']);

        // The old client was never closed or detached, so it still delivers.
        expect(oldClient.disconnect).not.toHaveBeenCalled();
        expect(attachedEvents(oldClient)).toEqual(HANDLED_EVENTS);
        vi.mocked(mockCallbacks.onAddressActivity).mockClear();
        oldClient.emit('addressActivity', { scriptHash: 'old-hash', status: 'old-status' });
        newClient.emit('addressActivity', { scriptHash: 'new-hash', status: 'new-status' });
        expect(mockCallbacks.onAddressActivity).toHaveBeenCalledWith('mainnet', 'old-hash', 'old-status');
        expect(mockCallbacks.onAddressActivity).toHaveBeenCalledWith('mainnet', 'new-hash', 'new-status');

        // When the old socket finally closes, its handler arms a reconnect
        // timer on the live replacement, which stays connected.
        expect(newState?.reconnectTimer).toBeNull();
        oldClient.emit('close');
        expect(oldClient.disconnect).toHaveBeenCalledTimes(1);
        expect(attachedEvents(oldClient)).toEqual([]);
        expect(newState?.connected).toBe(true);
        expect(newState?.reconnectTimer).not.toBeNull();
        expect(newClient.disconnect).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('finding 28: a failed first connect tracks the shared client, and stop strips and disconnects it', async () => {
      vi.useFakeTimers();
      try {
        const sharedClient = new MockElectrumClient();
        vi.mocked(getElectrumClientForNetwork).mockReturnValue(sharedClient as any);
        const foreignListener = vi.fn();
        sharedClient.on('newBlock', foreignListener);
        mockClient.connect.mockRejectedValueOnce(new Error('connection refused'));
        vi.mocked(acquireLock).mockResolvedValueOnce({ key: 'lock', token: 'token' } as any);
        vi.mocked(walletRepository.findRepresentedNetworks).mockResolvedValueOnce(['mainnet'] as any);
        vi.mocked(prisma.address.findMany).mockResolvedValue([]);

        await manager.start();

        const placeholder = getNetworks().get('mainnet');
        expect(placeholder?.client).toBe(sharedClient);
        expect(mainnetMetrics()).toEqual({
          connected: false,
          subscribedToHeaders: false,
          subscribedAddresses: 0,
          lastBlockHeight: 0,
          reconnectAttempts: 1,
        });
        expect(placeholder?.reconnectTimer).not.toBeNull();
        expect(mockClient.disconnect).toHaveBeenCalledTimes(1);

        await manager.stop();

        expect(sharedClient.listenerCount('newBlock')).toBe(0);
        expect(sharedClient.disconnect).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('marks down and disconnects the first tracked state on ownership loss, whatever state it is in', async () => {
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
        expect(sharedClient.disconnect).toHaveBeenCalledTimes(1);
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
        // completes on a state the health check already marked down.
        expect(mainnetMetrics()).toMatchObject({ connected: false, subscribedToHeaders: true });
        expect(mockClient.disconnect).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });
}
