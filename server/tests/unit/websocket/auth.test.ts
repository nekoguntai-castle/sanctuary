import { IncomingMessage } from 'http';
import { WebSocket } from 'ws';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedWebSocket } from '../../../src/websocket/types';

const mockVerifyToken = vi.hoisted(() => vi.fn());
const mockResolveCurrentAccessTokenPayload = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/jwt', () => ({
  TokenAudience: {
    ACCESS: 'sanctuary:access',
  },
  verifyToken: mockVerifyToken,
}));

vi.mock('../../../src/services/accessTokenSessionService', () => ({
  resolveCurrentAccessTokenPayload: mockResolveCurrentAccessTokenPayload,
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { authenticateOnUpgrade, extractToken, handleAuthMessage } from '../../../src/websocket/auth';

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function createClient(): AuthenticatedWebSocket {
  return {
    close: vi.fn(),
    subscriptions: new Set<string>(),
    isAlive: true,
    messageCount: 0,
    lastMessageReset: Date.now(),
    connectionTime: Date.now(),
    totalMessageCount: 0,
    messageQueue: [],
    isProcessingQueue: false,
    isQueueStopped: false,
    droppedMessages: 0,
    readyState: WebSocket.OPEN,
  } as unknown as AuthenticatedWebSocket;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setReadyState(client: AuthenticatedWebSocket, readyState: number): void {
  Object.defineProperty(client, 'readyState', { configurable: true, value: readyState });
}

function createRequest(token: string | null = 'access-token'): IncomingMessage {
  return {
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      host: 'localhost',
    },
    url: '/ws',
    socket: {
      remoteAddress: '127.0.0.1',
    },
  } as IncomingMessage;
}

function createCallbacks() {
  return {
    trackUserConnection: vi.fn(),
    getUserConnections: vi.fn(),
    completeClientRegistration: vi.fn(),
    sendToClient: vi.fn(() => true),
  };
}

describe('websocket auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyToken.mockResolvedValue({
      userId: 'user-1',
      username: 'alice',
      isAdmin: false,
      sessionVersion: 0,
      jti: 'access-jti',
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    mockResolveCurrentAccessTokenPayload.mockImplementation(async (payload) => payload);
  });

  it('verifies upgrade tokens with the access-token audience', async () => {
    const client = createClient();
    const callbacks = createCallbacks();

    const isAsync = authenticateOnUpgrade(client, createRequest(), callbacks);
    await flushMicrotasks();

    expect(isAsync).toBe(true);
    expect(mockVerifyToken).toHaveBeenCalledWith('access-token', 'sanctuary:access');
    expect(mockResolveCurrentAccessTokenPayload).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', sessionVersion: 0 })
    );
    expect(callbacks.trackUserConnection).toHaveBeenCalledWith('user-1', client);
    expect(callbacks.completeClientRegistration).toHaveBeenCalledWith(client);
    expect(client.authJti).toBe('access-jti');
    expect(client.authSessionVersion).toBe(0);
    expect(client.authExpiresAt).toBeGreaterThan(Date.now());
    expect(client.authExpiryTimeout).toBeDefined();
    clearTimeout(client.authExpiryTimeout);
  });

  it.each([WebSocket.CLOSING, WebSocket.CLOSED])(
    'does not admit upgrade auth after the socket enters terminal state %i', async (readyState) => {
      const check = deferred<any>();
      mockResolveCurrentAccessTokenPayload.mockImplementationOnce(() => check.promise);
      const client = createClient();
      const callbacks = createCallbacks();
      authenticateOnUpgrade(client, createRequest(), callbacks);
      await flushMicrotasks();

      setReadyState(client, readyState);
      check.resolve({
        userId: 'user-1', username: 'alice', isAdmin: false, sessionVersion: 0,
        jti: 'late-upgrade', exp: Math.floor(Date.now() / 1000) + 60,
      });
      await flushMicrotasks();

      expect(client.authClaims).toBeUndefined();
      expect(client.authExpiryTimeout).toBeUndefined();
      expect(callbacks.getUserConnections).not.toHaveBeenCalled();
      expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
      expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
    },
  );

  it('does not admit upgrade auth when queue shutdown leaves the socket OPEN', async () => {
    const check = deferred<any>();
    mockResolveCurrentAccessTokenPayload.mockImplementationOnce(() => check.promise);
    const client = createClient();
    const callbacks = createCallbacks();
    authenticateOnUpgrade(client, createRequest(), callbacks);
    await flushMicrotasks();

    client.isQueueStopped = true;
    check.resolve({
      userId: 'user-1', username: 'alice', isAdmin: false, sessionVersion: 0,
      jti: 'late-upgrade-stopped', exp: Math.floor(Date.now() / 1000) + 60,
    });
    await flushMicrotasks();

    expect(client.readyState).toBe(WebSocket.OPEN);
    expect(client.authClaims).toBeUndefined();
    expect(client.authExpiryTimeout).toBeUndefined();
    expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
    expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
  });

  it('does not close or mutate an upgrade client when verification fails after disconnect', async () => {
    const check = deferred<any>();
    mockResolveCurrentAccessTokenPayload.mockImplementationOnce(() => check.promise);
    const client = createClient();
    const callbacks = createCallbacks();
    authenticateOnUpgrade(client, createRequest(), callbacks);
    await flushMicrotasks();

    setReadyState(client, WebSocket.CLOSED);
    check.reject(new Error('session lookup failed'));
    await flushMicrotasks();

    expect(client.close).not.toHaveBeenCalled();
    expect(client.authClaims).toBeUndefined();
    expect(client.authExpiryTimeout).toBeUndefined();
    expect(callbacks.getUserConnections).not.toHaveBeenCalled();
    expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
    expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
  });

  it('does not schedule unauthenticated timeout or registration for an already terminal socket', () => {
    const client = createClient();
    setReadyState(client, WebSocket.CLOSED);
    const callbacks = createCallbacks();

    const isAsync = authenticateOnUpgrade(client, createRequest(null), callbacks);

    expect(isAsync).toBe(true);
    expect(client.authTimeout).toBeUndefined();
    expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
  });

  it('rejects stale session-version tokens during upgrade authentication', async () => {
    mockResolveCurrentAccessTokenPayload.mockRejectedValueOnce(new Error('Token has been revoked'));
    const client = createClient();
    const callbacks = createCallbacks();

    authenticateOnUpgrade(client, createRequest('stale-token'), callbacks);
    await flushMicrotasks();

    expect(mockVerifyToken).toHaveBeenCalledWith('stale-token', 'sanctuary:access');
    expect(client.close).toHaveBeenCalledWith(1008, 'Authentication failed');
    expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
  });

  it('rejects upgrade authentication when required token lineage claims are missing', async () => {
    mockVerifyToken.mockResolvedValueOnce({
      userId: 'user-1', username: 'alice', isAdmin: false, sessionVersion: 0,
    });
    const client = createClient();
    const callbacks = createCallbacks();

    authenticateOnUpgrade(client, createRequest('claimless-token'), callbacks);
    await flushMicrotasks();

    expect(client.close).toHaveBeenCalledWith(1008, 'Authentication failed');
    expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
  });

  it('rejects pending 2FA tokens during upgrade authentication', async () => {
    mockVerifyToken.mockResolvedValueOnce({
      userId: 'user-1',
      username: 'alice',
      isAdmin: false,
      pending2FA: true,
    });
    const client = createClient();
    const callbacks = createCallbacks();

    authenticateOnUpgrade(client, createRequest('two-factor-token'), callbacks);
    await flushMicrotasks();

    expect(mockVerifyToken).toHaveBeenCalledWith('two-factor-token', 'sanctuary:access');
    expect(client.close).toHaveBeenCalledWith(1008, 'Authentication failed');
    expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
  });

  it('verifies auth-message tokens with the access-token audience', async () => {
    const client = createClient();
    const callbacks = createCallbacks();

    await handleAuthMessage(client, { token: 'message-token' }, callbacks);

    expect(mockVerifyToken).toHaveBeenCalledWith('message-token', 'sanctuary:access');
    expect(client.userId).toBe('user-1');
    expect(client.authJti).toBe('access-jti');
    expect(client.authClaims).toEqual(expect.objectContaining({ userId: 'user-1', jti: 'access-jti' }));
    expect(callbacks.sendToClient).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ type: 'authenticated' })
    );
  });

  it.each([WebSocket.CLOSING, WebSocket.CLOSED])(
    'does not mutate auth-message state after the socket enters terminal state %i', async (readyState) => {
      const check = deferred<any>();
      mockResolveCurrentAccessTokenPayload.mockImplementationOnce(() => check.promise);
      const client = createClient();
      const callbacks = createCallbacks();
      const pending = handleAuthMessage(client, { token: 'late-message-token' }, callbacks);
      await flushMicrotasks();
      setReadyState(client, readyState);
      check.resolve({
        userId: 'user-1', username: 'alice', isAdmin: false, sessionVersion: 0,
        jti: 'late-message', exp: Math.floor(Date.now() / 1000) + 60,
      });
      await pending;

      expect(client.authClaims).toBeUndefined();
      expect(client.authExpiryTimeout).toBeUndefined();
      expect(callbacks.getUserConnections).not.toHaveBeenCalled();
      expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
      expect(callbacks.sendToClient).not.toHaveBeenCalled();
    },
  );

  it('does not mutate auth-message state after queue shutdown with the socket OPEN', async () => {
    const check = deferred<any>();
    mockResolveCurrentAccessTokenPayload.mockImplementationOnce(() => check.promise);
    const client = createClient();
    const callbacks = createCallbacks();
    const pending = handleAuthMessage(client, { token: 'late-message-stopped-token' }, callbacks);
    await flushMicrotasks();
    client.isQueueStopped = true;
    check.resolve({
      userId: 'user-1', username: 'alice', isAdmin: false, sessionVersion: 0,
      jti: 'late-message-stopped', exp: Math.floor(Date.now() / 1000) + 60,
    });
    await pending;

    expect(client.readyState).toBe(WebSocket.OPEN);
    expect(client.authClaims).toBeUndefined();
    expect(client.authExpiryTimeout).toBeUndefined();
    expect(callbacks.getUserConnections).not.toHaveBeenCalled();
    expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
    expect(callbacks.sendToClient).not.toHaveBeenCalled();
  });

  it('does not answer or mutate auth-message state when verification fails after queue shutdown', async () => {
    const check = deferred<any>();
    mockResolveCurrentAccessTokenPayload.mockImplementationOnce(() => check.promise);
    const client = createClient();
    const callbacks = createCallbacks();
    const pending = handleAuthMessage(client, { token: 'late-failure-token' }, callbacks);
    await flushMicrotasks();

    client.isQueueStopped = true;
    check.reject(new Error('session lookup failed'));
    await pending;

    expect(client.readyState).toBe(WebSocket.OPEN);
    expect(client.authClaims).toBeUndefined();
    expect(client.authExpiryTimeout).toBeUndefined();
    expect(callbacks.getUserConnections).not.toHaveBeenCalled();
    expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
    expect(callbacks.sendToClient).not.toHaveBeenCalled();
  });

  it('does not answer an already-authenticated terminal socket', async () => {
    const client = createClient();
    client.userId = 'user-1';
    setReadyState(client, WebSocket.CLOSING);
    const callbacks = createCallbacks();

    await handleAuthMessage(client, { token: 'ignored-token' }, callbacks);

    expect(callbacks.sendToClient).not.toHaveBeenCalled();
  });

  it('prevents concurrent auth messages for the same user from leaking expiry timers or double-tracking', async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<any>();
      const second = deferred<any>();
      mockResolveCurrentAccessTokenPayload
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);

      const client = createClient();
      const callbacks = createCallbacks();
      const p1 = handleAuthMessage(client, { token: 'token-1' }, callbacks);
      const p2 = handleAuthMessage(client, { token: 'token-2' }, callbacks);

      const nowSec = Math.floor(Date.now() / 1000);
      first.resolve({
        userId: 'user-1',
        username: 'alice',
        isAdmin: false,
        sessionVersion: 0,
        jti: 'jti-1',
        exp: nowSec + 10,
      });
      await p1;
      const firstTimer = client.authExpiryTimeout;

      second.resolve({
        userId: 'user-1',
        username: 'alice',
        isAdmin: false,
        sessionVersion: 0,
        jti: 'jti-2',
        exp: nowSec + 20,
      });
      await p2;

      expect(client.userId).toBe('user-1');
      expect(client.authJti).toBe('jti-1');
      expect(client.authExpiryTimeout).toBe(firstTimer);
      expect(callbacks.trackUserConnection).toHaveBeenCalledTimes(1);
      expect(callbacks.trackUserConnection).toHaveBeenCalledWith('user-1', client);
      expect(callbacks.sendToClient).toHaveBeenNthCalledWith(1, client, {
        type: 'authenticated',
        data: { success: true, userId: 'user-1' },
      });
      expect(callbacks.sendToClient).toHaveBeenNthCalledWith(2, client, {
        type: 'authenticated',
        data: { success: true, userId: 'user-1', message: 'Already authenticated' },
      });

      clearTimeout(client.authExpiryTimeout);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents concurrent auth messages for different users from stranding a connectionsPerUser slot', async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    mockResolveCurrentAccessTokenPayload
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const client = createClient();
    const callbacks = createCallbacks();
    const p1 = handleAuthMessage(client, { token: 'token-alice' }, callbacks);
    const p2 = handleAuthMessage(client, { token: 'token-bob' }, callbacks);

    const exp = Math.floor(Date.now() / 1000) + 60;
    first.resolve({
      userId: 'user-1',
      username: 'alice',
      isAdmin: false,
      sessionVersion: 0,
      jti: 'jti-alice',
      exp,
    });
    await p1;

    second.resolve({
      userId: 'user-2',
      username: 'bob',
      isAdmin: false,
      sessionVersion: 0,
      jti: 'jti-bob',
      exp,
    });
    await p2;

    expect(client.userId).toBe('user-1');
    expect(client.authJti).toBe('jti-alice');
    expect(callbacks.trackUserConnection).toHaveBeenCalledTimes(1);
    expect(callbacks.trackUserConnection).toHaveBeenCalledWith('user-1', client);
    expect(callbacks.sendToClient).toHaveBeenLastCalledWith(client, {
      type: 'authenticated',
      data: { success: true, userId: 'user-1', message: 'Already authenticated' },
    });

    clearTimeout(client.authExpiryTimeout);
  });

  it('clears any pre-existing authExpiryTimeout before setting a new one', async () => {
    vi.useFakeTimers();
    try {
      const staleFired = vi.fn();
      const client = createClient();
      client.authExpiryTimeout = setTimeout(staleFired, 500);
      const callbacks = createCallbacks();

      mockVerifyToken.mockResolvedValueOnce({
        userId: 'user-1',
        username: 'alice',
        isAdmin: false,
        sessionVersion: 0,
        jti: 'fresh-jti',
        exp: Math.floor(Date.now() / 1000) + 60,
      });

      await handleAuthMessage(client, { token: 'fresh-token' }, callbacks);
      await vi.advanceTimersByTimeAsync(1000);

      expect(staleFired).not.toHaveBeenCalled();
      clearTimeout(client.authExpiryTimeout);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes an authenticated connection when its access token expires', async () => {
    vi.useFakeTimers();
    try {
      mockVerifyToken.mockResolvedValueOnce({
        userId: 'user-1', username: 'alice', isAdmin: false, sessionVersion: 0,
        jti: 'short-lived', exp: Math.floor(Date.now() / 1000) + 1,
      });
      const client = createClient();
      await handleAuthMessage(client, { token: 'short-lived-token' }, createCallbacks());

      await vi.advanceTimersByTimeAsync(1000);

      expect(client.closeReason).toBe('auth_expired');
      expect(client.close).toHaveBeenCalledWith(4003, 'Authentication expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects stale session-version tokens during auth-message authentication', async () => {
    mockResolveCurrentAccessTokenPayload.mockRejectedValueOnce(new Error('Token has been revoked'));
    const client = createClient();
    const callbacks = createCallbacks();

    await handleAuthMessage(client, { token: 'stale-message-token' }, callbacks);

    expect(mockVerifyToken).toHaveBeenCalledWith('stale-message-token', 'sanctuary:access');
    expect(client.userId).toBeUndefined();
    expect(callbacks.sendToClient).toHaveBeenCalledWith(
      client,
      {
        type: 'error',
        data: { message: 'Authentication failed' },
      }
    );
  });

  it('rejects pending 2FA tokens during auth-message authentication', async () => {
    mockVerifyToken.mockResolvedValueOnce({
      userId: 'user-1',
      username: 'alice',
      isAdmin: false,
      pending2FA: true,
    });
    const client = createClient();
    const callbacks = createCallbacks();

    await handleAuthMessage(client, { token: 'two-factor-token' }, callbacks);

    expect(mockVerifyToken).toHaveBeenCalledWith('two-factor-token', 'sanctuary:access');
    expect(client.userId).toBeUndefined();
    expect(callbacks.sendToClient).toHaveBeenCalledWith(
      client,
      {
        type: 'error',
        data: { message: 'Authentication failed' },
      }
    );
  });

  // =========================================================================
  // Phase 3 — extractToken source selection (ADR 0001 / 0002)
  // =========================================================================
  //
  // Phase 3 adds same-origin cookie reading to the WebSocket upgrade path
  // and removes the deprecated ?token=<jwt> query parameter. Same-origin
  // browser WS upgrades automatically attach any cookies set by prior HTTP
  // responses, so `sanctuary_access` is available without any frontend
  // change. Mobile/gateway callers keep using Authorization: Bearer.
  //
  // The query-parameter path was removed because query-string tokens leak
  // via referer headers, server access logs, and browser history.
  describe('extractToken (ADR 0001/0002 Phase 3)', () => {
    function requestWith(headers: Record<string, string>, url = '/ws'): IncomingMessage {
      return {
        headers: { host: 'localhost', ...headers },
        url,
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;
    }

    it('returns the Authorization header token (mobile/gateway path, unchanged)', () => {
      expect(extractToken(requestWith({ authorization: 'Bearer header-token' }))).toBe(
        'header-token',
      );
    });

    it('returns the sanctuary_access cookie when no Authorization header is present', () => {
      expect(extractToken(requestWith({ cookie: 'sanctuary_access=cookie-token' }))).toBe(
        'cookie-token',
      );
    });

    it('prefers the Authorization header over the cookie when both are present', () => {
      const token = extractToken(
        requestWith({
          authorization: 'Bearer header-token',
          cookie: 'sanctuary_access=cookie-token',
        }),
      );
      expect(token).toBe('header-token');
    });

    it('extracts sanctuary_access from a multi-entry Cookie header correctly', () => {
      const token = extractToken(
        requestWith({
          cookie: 'sanctuary_csrf=csrf-value; sanctuary_access=the-real-token; other=x',
        }),
      );
      expect(token).toBe('the-real-token');
    });

    it('returns null when sanctuary_access cookie value is empty', () => {
      expect(extractToken(requestWith({ cookie: 'sanctuary_access=' }))).toBeNull();
    });

    it('returns null when neither Authorization header nor sanctuary_access cookie is present', () => {
      expect(extractToken(requestWith({}))).toBeNull();
    });

    it('rejects the deprecated ?token=<jwt> query parameter (returns null so caller falls back to auth-message)', () => {
      expect(extractToken(requestWith({}, '/ws?token=should-be-rejected'))).toBeNull();
    });

    it('ignores an Authorization header that does not use the Bearer scheme and falls through to the cookie', () => {
      // Matches the HTTP middleware/auth.ts precedence: malformed header
      // is treated as "no header" so the cookie is used instead.
      const token = extractToken(
        requestWith({
          authorization: 'Basic dXNlcjpwYXNzd29yZA==',
          cookie: 'sanctuary_access=cookie-token',
        }),
      );
      expect(token).toBe('cookie-token');
    });
  });

  describe('authenticateOnUpgrade via sanctuary_access cookie', () => {
    it('authenticates a browser WebSocket upgrade that carries only the sanctuary_access cookie', async () => {
      const client = createClient();
      const callbacks = createCallbacks();
      const request = {
        headers: { host: 'localhost', cookie: 'sanctuary_access=cookie-upgrade-token' },
        url: '/ws',
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;

      const isAsync = authenticateOnUpgrade(client, request, callbacks);
      await flushMicrotasks();

      expect(isAsync).toBe(true);
      expect(mockVerifyToken).toHaveBeenCalledWith('cookie-upgrade-token', 'sanctuary:access');
      expect(callbacks.trackUserConnection).toHaveBeenCalledWith('user-1', client);
      expect(callbacks.completeClientRegistration).toHaveBeenCalledWith(client);
    });

    it('rejects a pending 2FA token delivered via sanctuary_access cookie', async () => {
      mockVerifyToken.mockResolvedValueOnce({
        userId: 'user-1',
        username: 'alice',
        isAdmin: false,
        pending2FA: true,
      });
      const client = createClient();
      const callbacks = createCallbacks();
      const request = {
        headers: { host: 'localhost', cookie: 'sanctuary_access=two-factor-cookie-token' },
        url: '/ws',
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;

      authenticateOnUpgrade(client, request, callbacks);
      await flushMicrotasks();

      expect(mockVerifyToken).toHaveBeenCalledWith('two-factor-cookie-token', 'sanctuary:access');
      expect(client.close).toHaveBeenCalledWith(1008, 'Authentication failed');
      expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
    });

    it('falls through to the auth-message path when a deprecated ?token= query parameter is the only token source', async () => {
      // Regression test for Phase 3's removal of the query-parameter path.
      // Before Phase 3, this would have been authenticated on upgrade;
      // after Phase 3, extractToken returns null, authenticateOnUpgrade
      // schedules the auth-message timeout, and the client is expected to
      // either send an auth message or get torn down after AUTH_TIMEOUT_MS.
      const client = createClient();
      const callbacks = createCallbacks();
      const request = {
        headers: { host: 'localhost' },
        url: '/ws?token=legacy-query-token',
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;

      const isAsync = authenticateOnUpgrade(client, request, callbacks);
      await flushMicrotasks();

      expect(isAsync).toBe(false);
      expect(mockVerifyToken).not.toHaveBeenCalled();
      expect(callbacks.trackUserConnection).not.toHaveBeenCalled();
      expect(callbacks.completeClientRegistration).not.toHaveBeenCalled();
    });
  });
});
