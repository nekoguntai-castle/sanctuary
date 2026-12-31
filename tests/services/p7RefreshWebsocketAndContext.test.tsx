import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetRefreshModuleForTests, onRefreshComplete, refreshAccessToken } from '../../src/api/refresh';
import { WebSocketClient } from '../../src/services/websocket';
import { AppNotificationProvider, useAppNotifications } from '../../src/contexts/AppNotificationContext';
import { useImportState } from '../../src/components/ImportWallet/hooks/useImportState';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = FakeWebSocket.CLOSED;
  });

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
}

class FakeBroadcastChannel {
  static channels: FakeBroadcastChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(public name: string) {
    FakeBroadcastChannel.channels.push(this);
  }

  postMessage(data: unknown) {
    for (const peer of FakeBroadcastChannel.channels) {
      if (peer !== this && peer.name === this.name) {
        peer.onmessage?.({ data } as MessageEvent);
      }
    }
  }

  close() {
    const idx = FakeBroadcastChannel.channels.indexOf(this);
    if (idx >= 0) FakeBroadcastChannel.channels.splice(idx, 1);
  }
}

describe('P7 refresh, WebSocket recovery, notification dedupe, and import wizard state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeWebSocket.instances = [];
    FakeBroadcastChannel.channels = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    __resetRefreshModuleForTests();
  });

  afterEach(() => {
    __resetRefreshModuleForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('notifies onRefreshComplete listeners on local and cross-tab refresh and isolates listener throws', async () => {
    const goodListener = vi.fn();
    const throwingListener = vi.fn(() => {
      throw new Error('listener boom');
    });
    const unsubGood = onRefreshComplete(goodListener);
    const unsubBad = onRefreshComplete(throwingListener);

    const futureIso = new Date(Date.now() + 600_000).toISOString();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name === 'X-Access-Expires-At' ? futureIso : null) },
    }));

    await refreshAccessToken();
    expect(goodListener).toHaveBeenCalledTimes(1);
    expect(throwingListener).toHaveBeenCalledTimes(1);

    // Cross-tab broadcast also invokes refresh-complete listeners
    const peerChannel = new FakeBroadcastChannel('sanctuary-auth');
    peerChannel.postMessage({ type: 'refresh-complete', expiresAtIso: futureIso });
    expect(goodListener).toHaveBeenCalledTimes(2);

    unsubGood();
    unsubBad();
    peerChannel.postMessage({ type: 'refresh-complete', expiresAtIso: futureIso });
    expect(goodListener).toHaveBeenCalledTimes(2);
  });

  it('wakes WebSocketClient immediately from reconnect backoff via recoverAfterAuthRefresh()', () => {
    vi.useFakeTimers();
    const client = new WebSocketClient('ws://localhost/ws');

    // No-op when disconnected with no pending reconnect timer
    client.recoverAfterAuthRefresh();
    expect(FakeWebSocket.instances).toHaveLength(0);

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // No-op while connecting
    client.recoverAfterAuthRefresh();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Simulate failed connection triggering reconnect timer
    FakeWebSocket.instances[0].onclose?.({ code: 1008, reason: 'auth expired' });

    // Recovering after auth refresh cancels the backoff timer and connects immediately
    client.recoverAfterAuthRefresh();
    expect(FakeWebSocket.instances).toHaveLength(2);

    // No-op when already OPEN
    FakeWebSocket.instances[1].readyState = FakeWebSocket.OPEN;
    FakeWebSocket.instances[1].onopen?.();
    client.recoverAfterAuthRefresh();
    expect(FakeWebSocket.instances).toHaveLength(2);

    client.disconnect();
  });

  it('returns the original retained notification ID when addNotification deduplicates by type and scopeId', () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <AppNotificationProvider>{children}</AppNotificationProvider>
    );
    const { result } = renderHook(() => useAppNotifications(), { wrapper });

    let firstId = '';
    let duplicateId = '';
    act(() => {
      firstId = result.current.addNotification({
        type: 'sync_error',
        scope: 'wallet',
        scopeId: 'w-1',
        title: 'Sync failed',
      });
    });
    act(() => {
      duplicateId = result.current.addNotification({
        type: 'sync_error',
        scope: 'wallet',
        scopeId: 'w-1',
        title: 'Sync failed again',
      });
    });

    expect(duplicateId).toBe(firstId);
    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.notifications[0].id).toBe(firstId);
    expect(result.current.notifications[0].title).toBe('Sync failed again');
  });

  it('clears importData, walletName, importError, hardware, and QR state when switching format in useImportState', () => {
    const { result } = renderHook(() => useImportState('mainnet'));

    act(() => {
      result.current.setFormat('descriptor');
      result.current.setImportData('wpkh([aabbccdd/84h/0h/0h]xpub...)');
      result.current.setWalletName('Old Vault');
      result.current.setImportError('Previous error');
      result.current.setQrScanned(true);
    });

    // Re-selecting the same format (including via functional updater) keeps current inputs
    act(() => {
      result.current.setFormat(prev => prev);
    });
    expect(result.current.importData).toContain('wpkh');
    expect(result.current.walletName).toBe('Old Vault');

    // Switching to a different format clears all prior format-scoped inputs
    act(() => {
      result.current.setFormat('json');
    });
    expect(result.current.format).toBe('json');
    expect(result.current.importData).toBe('');
    expect(result.current.walletName).toBe('');
    expect(result.current.importError).toBeNull();
    expect(result.current.qrScanned).toBe(false);
  });
});
