// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  getLastWs,
  installMockWebSocket,
  resetMockWebSocketInstances,
} from './websocket/websocketTestHarness';
import { WebSocketClient } from '../../src/services/websocket';

describe('WebSocketClient state transitions', () => {
  let client: WebSocketClient;

  beforeEach(() => {
    vi.useFakeTimers();
    resetMockWebSocketInstances();
    installMockWebSocket();
    client = new WebSocketClient('ws://localhost:3000/ws');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('notifies state listeners immediately on connecting, connected, error, close, and disconnect transitions', () => {
    const states: string[] = [];
    const badListener = vi.fn().mockImplementation(() => {
      throw new Error('state listener boom');
    });
    const listener = vi.fn((state: string) => {
      states.push(state);
    });

    client.onStateChange(badListener);
    client.onStateChange(listener);

    client.connect();
    expect(states).toEqual(['connecting']);

    getLastWs().simulateOpen();
    expect(states).toEqual(['connecting', 'connected']);

    client.disconnect();
    expect(states).toEqual(['connecting', 'connected', 'disconnected']);

    client.connect();
    getLastWs().simulateError(new Event('error'));
    getLastWs().simulateClose();
    expect(states).toEqual([
      'connecting',
      'connected',
      'disconnected',
      'connecting',
      'disconnected',
      'disconnected',
    ]);

    client.offStateChange(listener);
    client.offStateChange(badListener);
    const countBefore = states.length;
    client.connect();
    expect(states.length).toBe(countBefore);
  });

  it('notifies state listeners as disconnected if WebSocket constructor throws', () => {
    const OriginalWebSocket = globalThis.WebSocket;
    const listener = vi.fn();
    client.onStateChange(listener);

    (globalThis as any).WebSocket = class {
      static OPEN = 1;
      constructor() {
        throw new Error('constructor failed');
      }
    };

    try {
      client.connect();
      expect(listener).toHaveBeenNthCalledWith(1, 'connecting');
      expect(listener).toHaveBeenNthCalledWith(2, 'disconnected');
    } finally {
      globalThis.WebSocket = OriginalWebSocket;
    }
  });
});
