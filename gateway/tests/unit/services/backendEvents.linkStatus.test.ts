/**
 * Backend link status.
 *
 * Non-regression: nothing reported whether the gateway's backend WebSocket was
 * authenticated. A GATEWAY_SECRET that differs from the backend's reconnects
 * every five seconds forever and push delivery silently never starts.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  setupBackendEventsTestHarness,
  startBackendEvents,
  stopBackendEvents,
  mockDeviceFetchResponse,
  wsInstances,
} from './backendEvents/backendEventsTestHarness';
import { getBackendLinkStatus } from '../../../src/services/backendEvents';

describe('backend link status', () => {
  setupBackendEventsTestHarness();

  it('is connecting until the backend confirms authentication', () => {
    startBackendEvents();
    wsInstances[0].simulateOpen();
    wsInstances[0].simulateMessage({ type: 'auth_challenge', challenge: 'abc' });

    expect(getBackendLinkStatus()).toEqual({ state: 'connecting', lastEventAt: null });
  });

  it('is authenticated after auth_success', () => {
    startBackendEvents();
    wsInstances[0].simulateMessage({ type: 'auth_success' });

    expect(getBackendLinkStatus().state).toBe('authenticated');
  });

  it.each([4001, 4002, 4003])('reports auth_failed when the backend closes with %i', (code) => {
    startBackendEvents();
    wsInstances[0].simulateClose(code, 'Authentication failed');

    expect(getBackendLinkStatus().state).toBe('auth_failed');
  });

  it('keeps auth_failed across the reconnect attempt until a later success', async () => {
    startBackendEvents();
    wsInstances[0].simulateClose(4003, 'Authentication failed');
    await vi.advanceTimersByTimeAsync(5000);
    expect(wsInstances).toHaveLength(2);
    wsInstances[1].simulateOpen();
    expect(getBackendLinkStatus().state).toBe('auth_failed');

    wsInstances[1].simulateMessage({ type: 'auth_success' });
    expect(getBackendLinkStatus().state).toBe('authenticated');
  });

  it('returns to connecting when an authenticated link drops', () => {
    startBackendEvents();
    wsInstances[0].simulateMessage({ type: 'auth_success' });
    wsInstances[0].simulateClose(1006, 'dropped');

    expect(getBackendLinkStatus().state).toBe('connecting');
  });

  it('records when the last backend event arrived', async () => {
    vi.setSystemTime(new Date('2026-12-08T10:00:00.000Z'));
    mockDeviceFetchResponse([]);
    startBackendEvents();
    wsInstances[0].simulateMessage({ type: 'auth_success' });
    expect(getBackendLinkStatus().lastEventAt).toBeNull();

    wsInstances[0].simulateMessage({
      type: 'event',
      event: { type: 'transaction', walletId: 'w', walletName: 'W', userId: 'u', data: {} },
    });

    expect(getBackendLinkStatus().lastEventAt).toBe('2026-12-08T10:00:00.000Z');
    await stopBackendEvents();
  });

  it('is connecting again after a stop', async () => {
    startBackendEvents();
    wsInstances[0].simulateMessage({ type: 'auth_success' });
    await stopBackendEvents();

    expect(getBackendLinkStatus().state).toBe('connecting');
  });
});
