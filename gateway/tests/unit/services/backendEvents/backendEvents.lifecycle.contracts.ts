import { describe, expect, it, vi } from 'vitest';

import {
  getBackendEventQueueLimits,
  setupBackendEventsTestHarness,
  startBackendEvents,
  stopBackendEvents,
  logger,
  mockDeviceFetchResponse,
  mockFetch,
  push,
  wsConstructorSpy,
  wsInstances,
} from './backendEventsTestHarness';
import { getDroppedEventCount } from '../../../../src/services/backendEvents';

describe('Backend Events Service lifecycle', () => {
  setupBackendEventsTestHarness();

  describe('startBackendEvents', () => {
    it('should create WebSocket connection to backend with handshake timeout', () => {
      startBackendEvents();

      expect(wsConstructorSpy).toHaveBeenCalledWith('ws://localhost:3000/gateway', {
        handshakeTimeout: 10_000,
      });
    });

    it('terminates a retired or shutting-down socket if its open event arrives late', async () => {
      startBackendEvents();
      const first = wsInstances[0];
      await stopBackendEvents();

      first.simulateOpen();
      expect(first.terminate).toHaveBeenCalledTimes(1);

      startBackendEvents();
      const second = wsInstances[1];
      second.simulateClose(1006, 'dropped');
      vi.advanceTimersByTime(5000);
      expect(wsInstances).toHaveLength(3);

      // Late open on the superseded second socket must terminate it without arming watchdog.
      second.simulateOpen();
      expect(second.terminate).toHaveBeenCalledTimes(1);
    });

    it('should set up event handlers on WebSocket', () => {
      startBackendEvents();

      const ws = wsInstances[0];
      expect(ws.listenerCount('open')).toBe(1);
      expect(ws.listenerCount('message')).toBe(1);
      expect(ws.listenerCount('close')).toBe(1);
      expect(ws.listenerCount('error')).toBe(1);
    });

    it('does not create duplicate sockets when called while already connecting or open', () => {
      startBackendEvents();
      const first = wsInstances[0];
      first.readyState = 0; // CONNECTING
      startBackendEvents();
      expect(wsInstances).toHaveLength(1);

      first.simulateOpen();
      startBackendEvents();
      expect(wsInstances).toHaveLength(1);
    });

    it('clears a pending reconnect timer before opening a new socket', () => {
      startBackendEvents();
      wsInstances[0].simulateClose(1006, 'dropped');
      expect(wsInstances).toHaveLength(1);

      // Restarting while the 5s reconnect timer is still armed must cancel it
      // so the timer cannot later fire and spawn a racing socket.
      startBackendEvents();
      expect(wsInstances).toHaveLength(2);

      vi.advanceTimersByTime(10_000);
      expect(wsInstances).toHaveLength(2);
    });
  });

  describe('backend heartbeat', () => {
    it('drops a connection the backend has stopped pinging', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      vi.advanceTimersByTime(74_000);
      expect(ws.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      // Half-open TCP: terminate so the close handler reconnects.
      expect(ws.terminate).toHaveBeenCalledTimes(1);
    });

    it('keeps a connection alive while pings arrive', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(30_000);
        ws.emit('ping');
      }

      expect(ws.terminate).not.toHaveBeenCalled();
    });

    it('ignores the watchdog of a socket that was already replaced', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();
      ws.simulateClose();

      vi.advanceTimersByTime(80_000);

      expect(ws.terminate).not.toHaveBeenCalled();
    });

    it('stops the watchdog on shutdown', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();
      stopBackendEvents();

      vi.advanceTimersByTime(80_000);

      expect(ws.terminate).not.toHaveBeenCalled();
    });
  });

  describe('stopBackendEvents', () => {
    it('should close WebSocket connection', () => {
      startBackendEvents();
      const ws = wsInstances[0];

      stopBackendEvents();

      expect(ws.close).toHaveBeenCalled();
    });

    it('should clear reconnect timer', () => {
      startBackendEvents();

      const ws = wsInstances[0];
      ws.simulateClose();

      stopBackendEvents();

      vi.advanceTimersByTime(10000);

      expect(wsInstances.length).toBe(1);
    });

    it('waits for an accepted device lookup before stopping', async () => {
      let resolveFetch!: (value: unknown) => void;
      mockFetch.mockReturnValue(new Promise(resolve => { resolveFetch = resolve; }));
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateMessage({ type: 'auth_success' });
      ws.simulateMessage({
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          walletName: 'Main Wallet',
          userId: 'user-123',
          data: { txid: 'abc123', type: 'received', amount: 50000 },
        },
      });

      let stopped = false;
      const stopping = stopBackendEvents().then(() => { stopped = true; });
      await Promise.resolve();
      expect(stopped).toBe(false);

      resolveFetch({ ok: true, json: () => Promise.resolve([]) });
      await stopping;
      expect(stopped).toBe(true);
    });

    it('waits for every accepted event before stopping', async () => {
      let resolveFirst!: (value: unknown) => void;
      let resolveSecond!: (value: unknown) => void;
      mockFetch
        .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
        .mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve; }));
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateMessage({ type: 'auth_success' });
      for (const txid of ['first', 'second']) {
        ws.simulateMessage({
          type: 'event',
          event: {
            type: 'transaction',
            walletId: 'wallet-1',
            userId: 'user-123',
            data: { txid, type: 'received', amount: 1 },
          },
        });
      }
      const stopping = stopBackendEvents();
      let stopped = false;
      void stopping.then(() => { stopped = true; });

      resolveFirst({ ok: true, json: () => Promise.resolve([]) });
      await Promise.resolve();
      await Promise.resolve();
      expect(stopped).toBe(false);
      resolveSecond({ ok: true, json: () => Promise.resolve([]) });
      await stopping;
      expect(stopped).toBe(true);
    });

    it('defers a restart until accepted work has drained', async () => {
      let resolveFetch!: (value: unknown) => void;
      mockFetch.mockReturnValue(new Promise(resolve => { resolveFetch = resolve; }));
      startBackendEvents();
      wsInstances[0].simulateMessage({ type: 'auth_success' });
      wsInstances[0].simulateMessage({
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          userId: 'user-123',
          data: { txid: 'abc123', type: 'received', amount: 1 },
        },
      });

      const stopping = stopBackendEvents();
      startBackendEvents();
      expect(wsInstances).toHaveLength(1);
      resolveFetch({ ok: true, json: () => Promise.resolve([]) });
      await stopping;
      await Promise.resolve();

      expect(wsInstances).toHaveLength(2);
    });

    it('cancels a deferred restart when stop is requested again', async () => {
      let resolveFetch!: (value: unknown) => void;
      mockFetch.mockReturnValue(new Promise(resolve => { resolveFetch = resolve; }));
      startBackendEvents();
      wsInstances[0].simulateMessage({ type: 'auth_success' });
      wsInstances[0].simulateMessage({
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          userId: 'user-123',
          data: { txid: 'abc123', type: 'received', amount: 1 },
        },
      });

      const firstStop = stopBackendEvents();
      startBackendEvents();
      const secondStop = stopBackendEvents();
      expect(secondStop).toBe(firstStop);
      resolveFetch({ ok: true, json: () => Promise.resolve([]) });
      await secondStop;
      await Promise.resolve();

      expect(wsInstances).toHaveLength(1);
    });

    it('ignores buffered messages from a retired socket after restart', async () => {
      startBackendEvents();
      const retiredSocket = wsInstances[0];
      await stopBackendEvents();
      startBackendEvents();
      expect(wsInstances).toHaveLength(2);

      retiredSocket.simulateMessage({
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          userId: 'user-123',
          data: { txid: 'stale', type: 'received', amount: 1 },
        },
      });
      retiredSocket.simulateMessage({
        type: 'auth_challenge',
        challenge: 'stale-challenge',
      });
      await Promise.resolve();

      expect(mockFetch).not.toHaveBeenCalled();
      expect(retiredSocket.send).not.toHaveBeenCalled();

      retiredSocket.simulateClose();
      vi.advanceTimersByTime(5000);
      expect(wsInstances).toHaveLength(2);
    });

    it('waits for accepted provider delivery and ignores later events', async () => {
      let resolveDelivery!: (value: unknown) => void;
      mockDeviceFetchResponse();
      push.sendToDevices.mockReturnValue(new Promise(resolve => { resolveDelivery = resolve; }));
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateMessage({ type: 'auth_success' });
      const event = {
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          walletName: 'Main Wallet',
          userId: 'user-123',
          data: { txid: 'abc123', type: 'received', amount: 50000 },
        },
      };
      ws.simulateMessage(event);
      await vi.waitFor(() => expect(push.sendToDevices).toHaveBeenCalledOnce());

      let stopped = false;
      const stopping = stopBackendEvents().then(() => { stopped = true; });
      ws.simulateMessage(event);
      await Promise.resolve();
      expect(stopped).toBe(false);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      resolveDelivery({ success: 1, failed: 0, invalidTokens: [] });
      await stopping;
      expect(stopped).toBe(true);
    });

    it('contains rejected accepted work and removes it from the drain', async () => {
      mockDeviceFetchResponse();
      push.sendToDevices.mockRejectedValue(new Error('provider unavailable'));
      startBackendEvents();
      wsInstances[0].simulateMessage({ type: 'auth_success' });
      wsInstances[0].simulateMessage({
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          walletName: 'Main Wallet',
          userId: 'user-123',
          data: { txid: 'abc123', type: 'received', amount: 50000 },
        },
      });

      await stopBackendEvents();

      expect(logger.error).toHaveBeenCalledWith('Error handling backend event', {
        error: 'provider unavailable',
      });
      await expect(stopBackendEvents()).resolves.toBeUndefined();
    });

    it('caps concurrent event handling and drains queued events in FIFO order', async () => {
      const flushMicrotasks = async (turns = 12): Promise<void> => {
        for (let i = 0; i < turns; i++) {
          await Promise.resolve();
        }
      };
      const { maxConcurrentEvents } = getBackendEventQueueLimits();
      const resolvers: Array<() => void> = [];
      const startedUsers: string[] = [];
      let activeCount = 0;
      let maxObservedConcurrency = 0;

      mockFetch.mockImplementation((url: string) => {
        const userId = url.split('/').pop()!;
        startedUsers.push(userId);
        activeCount += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
        return new Promise((resolve) => {
          resolvers.push(() => {
            activeCount -= 1;
            resolve({ ok: true, json: () => Promise.resolve([]) });
          });
        });
      });

      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateMessage({ type: 'auth_success' });

      const totalEvents = maxConcurrentEvents + 3;
      for (let i = 0; i < totalEvents; i++) {
        ws.simulateMessage({
          type: 'event',
          event: {
            type: 'transaction',
            walletId: 'wallet-1',
            userId: `user-${i}`,
            data: { txid: `tx-${i}`, type: 'received', amount: 1000 },
          },
        });
      }

      await flushMicrotasks();
      expect(mockFetch).toHaveBeenCalledTimes(maxConcurrentEvents);
      expect(maxObservedConcurrency).toBe(maxConcurrentEvents);
      expect(startedUsers).toEqual(
        Array.from({ length: maxConcurrentEvents }, (_, i) => `user-${i}`)
      );

      while (resolvers.length > 0) {
        resolvers.shift()!();
        await flushMicrotasks();
      }

      await stopBackendEvents();
      expect(maxObservedConcurrency).toBe(maxConcurrentEvents);
      expect(startedUsers).toEqual(
        Array.from({ length: totalEvents }, (_, i) => `user-${i}`)
      );
    });

    it('drops overflow events with a warning and drains accepted queued events on shutdown', async () => {
      const flushMicrotasks = async (turns = 12): Promise<void> => {
        for (let i = 0; i < turns; i++) {
          await Promise.resolve();
        }
      };
      const { maxConcurrentEvents, maxQueuedEvents } = getBackendEventQueueLimits();
      const resolvers: Array<() => void> = [];
      let activeCount = 0;
      let maxObservedConcurrency = 0;

      mockFetch.mockImplementation(() => {
        activeCount += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
        return new Promise((resolve) => {
          resolvers.push(() => {
            activeCount -= 1;
            resolve({ ok: true, json: () => Promise.resolve([]) });
          });
        });
      });

      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateMessage({ type: 'auth_success' });

      const droppedBefore = getDroppedEventCount();
      const overflowCount = 3;
      const acceptedCount = maxConcurrentEvents + maxQueuedEvents;
      for (let i = 0; i < acceptedCount + overflowCount; i++) {
        ws.simulateMessage({
          type: 'event',
          event: {
            type: 'transaction',
            walletId: 'wallet-1',
            userId: `user-${i}`,
            data: { txid: `tx-${i}`, type: 'received', amount: 1000 },
          },
        });
      }

      await flushMicrotasks();
      expect(mockFetch).toHaveBeenCalledTimes(maxConcurrentEvents);
      expect(maxObservedConcurrency).toBe(maxConcurrentEvents);

      const dropWarnings = logger.warn.mock.calls.filter(
        ([message]) => message === 'Dropping backend event: event queue full'
      );
      expect(dropWarnings).toHaveLength(overflowCount);
      expect(dropWarnings[0]?.[1]).toEqual({
        type: 'transaction',
        walletId: 'wallet-1',
        queueSize: maxQueuedEvents,
        droppedCount: droppedBefore + 1,
      });
      expect(getDroppedEventCount()).toBe(droppedBefore + overflowCount);

      let stopped = false;
      const stopping = stopBackendEvents().then(() => { stopped = true; });
      await flushMicrotasks();
      expect(stopped).toBe(false);

      while (resolvers.length > 0) {
        const batch = resolvers.splice(0, resolvers.length);
        for (const resolve of batch) {
          resolve();
        }
        await flushMicrotasks();
      }

      await stopping;
      expect(stopped).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(acceptedCount);
      expect(maxObservedConcurrency).toBe(maxConcurrentEvents);
    });
  });

  describe('HMAC authentication', () => {
    it('should respond to auth_challenge with HMAC signature', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      ws.simulateMessage({
        type: 'auth_challenge',
        challenge: 'test-challenge-123',
      });

      expect(ws.send).toHaveBeenCalled();
      const sentData = JSON.parse(ws.send.mock.calls[0][0]);
      expect(sentData.type).toBe('auth_response');
      expect(sentData.response).toBeDefined();
      expect(typeof sentData.response).toBe('string');
      expect(sentData.response.length).toBe(64);
    });

    it('should handle auth_success message', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      ws.simulateMessage({ type: 'auth_success' });
    });

    it('ignores event frames received before auth_success', async () => {
      mockDeviceFetchResponse();
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      ws.simulateMessage({
        type: 'event',
        event: {
          type: 'transaction',
          walletId: 'wallet-1',
          walletName: 'Main Wallet',
          userId: 'user-123',
          data: { txid: 'unauth-tx', type: 'received', amount: 50000 },
        },
      });

      await Promise.resolve();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(push.sendToDevices).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        'Ignoring backend event received before authentication',
      );
    });

    it('should handle auth_challenge without challenge data', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      ws.simulateMessage({ type: 'auth_challenge' });

      expect(ws.send).not.toHaveBeenCalled();
    });
  });

  describe('reconnection', () => {
    it('should schedule reconnection after connection close', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateClose(1000, 'Normal closure');

      expect(wsInstances.length).toBe(1);

      vi.advanceTimersByTime(5000);

      expect(wsInstances.length).toBe(2);
    });

    it('should not reconnect when shutting down', () => {
      startBackendEvents();
      const ws = wsInstances[0];

      stopBackendEvents();
      ws.simulateClose();

      vi.advanceTimersByTime(10000);

      expect(wsInstances.length).toBe(1);
    });

    it('should handle WebSocket errors gracefully', () => {
      startBackendEvents();
      const ws = wsInstances[0];

      ws.simulateError(new Error('Connection failed'));

      expect(wsInstances.length).toBe(1);
    });
  });

  describe('message parsing', () => {
    it('should handle invalid JSON messages', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      ws.emit('message', 'not valid json');
    });

    it('should handle unknown message types', () => {
      startBackendEvents();
      const ws = wsInstances[0];
      ws.simulateOpen();

      ws.simulateMessage({ type: 'unknown_type', data: {} });
    });
  });
});
