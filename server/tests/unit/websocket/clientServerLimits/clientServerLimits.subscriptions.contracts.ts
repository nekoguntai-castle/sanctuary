import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  activeServers,
  createClient,
  loadServer,
  metricMocks,
  mockCheckWalletAccess,
  mockCheckWalletAccessCached,
  mockLogger,
  parseLastSend,
  flushMicrotasks,
} from './clientServerLimitsTestHarness';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export const registerClientServerLimitSubscriptionContracts = () => {
  it('enforces single subscribe limit and rejects extra subscriptions', async () => {
    process.env.MAX_WS_SUBSCRIPTIONS = '1';
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient();
    client.subscriptions.add('system');

    await (server as any).handleSubscribe(client, { channel: 'mempool' });

    const payload = parseLastSend(client);
    expect(payload.type).toBe('error');
    expect(payload.data.code).toBe('SUBSCRIPTION_LIMIT_EXCEEDED');
  });

  it('rejects wallet subscription when access control denies user', async () => {
    mockCheckWalletAccess.mockResolvedValueOnce({ hasAccess: false, canEdit: false, role: 'viewer' });
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient({ userId: 'user-1' });

    await (server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' });

    const payload = parseLastSend(client);
    expect(payload.type).toBe('error');
    expect(payload.data.message).toBe('Access denied to this wallet');
  });

  it('subscribes and unsubscribes a regular channel', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient();

    await (server as any).handleSubscribe(client, { channel: 'system' });
    expect(client.subscriptions.has('system')).toBe(true);
    expect((server as any).subscriptions.get('system')?.has(client)).toBe(true);

    (server as any).handleUnsubscribe(client, { channel: 'system' });
    const payload = parseLastSend(client);
    expect(payload.type).toBe('unsubscribed');
    expect(client.subscriptions.has('system')).toBe(false);
    expect((server as any).subscriptions.has('system')).toBe(false);
  });

  it('subscribes wallet channel when regex does not match and skips access check', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const existingClient = createClient();
    const client = createClient({ userId: 'user-1' });
    (server as any).subscriptions.set('wallet:INVALID_ID', new Set([existingClient]));

    await (server as any).handleSubscribe(client, { channel: 'wallet:INVALID_ID' });

    expect(mockCheckWalletAccess).not.toHaveBeenCalled();
    expect((server as any).subscriptions.get('wallet:INVALID_ID')?.has(existingClient)).toBe(true);
    expect((server as any).subscriptions.get('wallet:INVALID_ID')?.has(client)).toBe(true);
  });

  it('subscribes wallet channel when access check passes', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient({ userId: 'user-1' });

    await (server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' });

    expect(mockCheckWalletAccess).toHaveBeenCalledWith('deadbeef', 'user-1');
    const payload = parseLastSend(client);
    expect(payload.type).toBe('subscribed');
    expect(payload.data.channel).toBe('wallet:deadbeef');
  });

  it.each([WebSocket.CLOSING, WebSocket.CLOSED])(
    'does not admit a single wallet subscription after close state %i', async (readyState) => {
      const Server = await loadServer();
      const server = new Server();
      activeServers.push(server);
      const client = createClient({ userId: 'user-1' });
      (server as any).handleConnection(client, { headers: {}, socket: { remoteAddress: '127.0.0.1' } });
      client.send.mockClear();
      const check = deferred<any>();
      mockCheckWalletAccess.mockImplementationOnce(() => check.promise);
      const pending = (server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' });
      await flushMicrotasks();

      client.readyState = readyState;
      client.emit('close');
      check.resolve({ hasAccess: true, canEdit: false, role: 'viewer' });
      await pending;

      expect(client.isQueueStopped).toBe(true);
      expect(client.subscriptions.has('wallet:deadbeef')).toBe(false);
      expect((server as any).subscriptions.has('wallet:deadbeef')).toBe(false);
      expect(client.subscriptionGeneration).toBe(0);
      expect(metricMocks.websocketSubscriptions.inc).not.toHaveBeenCalled();
      expect(client.send).not.toHaveBeenCalled();
    },
  );

  it.each(['close', 'queue shutdown'] as const)(
    'does not admit a batch wallet or later global channel after %s', async (terminalAction) => {
      const Server = await loadServer();
      const server = new Server();
      activeServers.push(server);
      const client = createClient({ userId: 'user-1' });
      (server as any).handleConnection(client, { headers: {}, socket: { remoteAddress: '127.0.0.1' } });
      client.send.mockClear();
      const check = deferred<any>();
      mockCheckWalletAccess.mockImplementationOnce(() => check.promise);
      const pending = (server as any).handleSubscribeBatch(client, {
        channels: ['wallet:deadbeef', 'system'],
      });
      await flushMicrotasks();

      if (terminalAction === 'close') {
        client.readyState = WebSocket.CLOSED;
        client.emit('close');
      } else {
        client.isQueueStopped = true;
      }
      check.resolve({ hasAccess: true, canEdit: false, role: 'viewer' });
      await pending;

      expect(client.isQueueStopped).toBe(true);
      expect(client.subscriptions.size).toBe(0);
      expect((server as any).subscriptions.size).toBe(0);
      expect(client.subscriptionGeneration).toBe(0);
      expect(metricMocks.websocketSubscriptions.inc).not.toHaveBeenCalled();
      expect(mockCheckWalletAccess).toHaveBeenCalledTimes(1);
      expect(client.send).not.toHaveBeenCalled();
    },
  );

  it('does not admit global channels for clients already terminal at entry', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const singleClient = createClient({ readyState: WebSocket.CLOSED });
    const batchClient = createClient({ readyState: WebSocket.CLOSING });

    await (server as any).handleSubscribe(singleClient, { channel: 'system' });
    await (server as any).handleSubscribeBatch(batchClient, { channels: ['system', 'blocks'] });

    expect(singleClient.subscriptions.size).toBe(0);
    expect(batchClient.subscriptions.size).toBe(0);
    expect((server as any).subscriptions.size).toBe(0);
    expect(metricMocks.websocketSubscriptions.inc).not.toHaveBeenCalled();
    expect(singleClient.send).not.toHaveBeenCalled();
    expect(batchClient.send).not.toHaveBeenCalled();
  });

  it('does not admit single or batch channels while an OPEN client queue is terminal', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const singleClient = createClient({ isQueueStopped: true });
    const batchClient = createClient({ isQueueStopped: true });

    await (server as any).handleSubscribe(singleClient, { channel: 'system' });
    await (server as any).handleSubscribeBatch(batchClient, { channels: ['system', 'blocks'] });

    expect(singleClient.readyState).toBe(WebSocket.OPEN);
    expect(batchClient.readyState).toBe(WebSocket.OPEN);
    expect(singleClient.subscriptions.size).toBe(0);
    expect(batchClient.subscriptions.size).toBe(0);
    expect((server as any).subscriptions.size).toBe(0);
    expect(metricMocks.websocketSubscriptions.inc).not.toHaveBeenCalled();
    expect(singleClient.send).not.toHaveBeenCalled();
    expect(batchClient.send).not.toHaveBeenCalled();
  });

  it('acknowledges an existing subscription without duplicating it', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient();
    client.subscriptions.add('system');
    client.subscriptionGeneration = 1;
    (server as any).subscriptions.set('system', new Set([client]));

    await (server as any).handleSubscribe(client, { channel: 'system' });

    expect(client.subscriptions).toEqual(new Set(['system']));
    expect((server as any).subscriptions.get('system')).toEqual(new Set([client]));
    expect(client.subscriptionGeneration).toBe(1);
    expect(metricMocks.websocketSubscriptions.inc).not.toHaveBeenCalled();
    expect(parseLastSend(client).data.channel).toBe('system');
  });

  it('bypasses cached wallet access when admitting a subscription', async () => {
    mockCheckWalletAccessCached.mockResolvedValueOnce({ hasAccess: true, canEdit: true, role: 'owner' });
    mockCheckWalletAccess.mockResolvedValueOnce({ hasAccess: false, canEdit: false, role: 'viewer' });
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient({ userId: 'user-1' });

    await (server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' });

    expect(mockCheckWalletAccessCached).not.toHaveBeenCalled();
    expect(mockCheckWalletAccess).toHaveBeenCalledWith('deadbeef', 'user-1');
    expect(client.subscriptions.has('wallet:deadbeef')).toBe(false);
    expect(parseLastSend(client).data.message).toBe('Access denied to this wallet');
  });

  it('returns early when unsubscribing a channel client is not subscribed to', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient();

    (server as any).handleUnsubscribe(client, { channel: 'missing' });

    expect(client.send).not.toHaveBeenCalled();
  });

  it('unsubscribes even when server channel set is missing', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient();
    client.subscriptions.add('ghost');

    (server as any).handleUnsubscribe(client, { channel: 'ghost' });

    const payload = parseLastSend(client);
    expect(payload.type).toBe('unsubscribed');
    expect(payload.data.channel).toBe('ghost');
    expect((server as any).subscriptions.has('ghost')).toBe(false);
  });

  it('keeps channel subscription set when other subscribers remain on unsubscribe', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient();
    const other = createClient();
    client.subscriptions.add('system');
    other.subscriptions.add('system');
    (server as any).subscriptions.set('system', new Set([client, other]));

    (server as any).handleUnsubscribe(client, { channel: 'system' });

    expect((server as any).subscriptions.has('system')).toBe(true);
    expect((server as any).subscriptions.get('system')?.has(other)).toBe(true);
  });

  it('uses send completion to resume delivery even when the socket reports buffering', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const callbacks: Array<() => void> = [];
    const client = createClient({
      bufferedAmount: 70000,
      messageQueue: ['first', 'second'],
      send: vi.fn((_data: string, callback: () => void) => callbacks.push(callback)),
    });

    server.processClientQueue(client);
    expect(client.send).toHaveBeenCalledWith('first', expect.any(Function));
    expect(client.messageQueue).toEqual(['second']);
    callbacks[0]();
    await Promise.resolve();
    expect(client.send).toHaveBeenLastCalledWith('second', expect.any(Function));
    callbacks[1]();
    await Promise.resolve();
    expect(client.isProcessingQueue).toBe(false);
    expect(client.once).not.toHaveBeenCalledWith('drain', expect.any(Function));
  });

  it('fails closed with an error when the single subscribe access check rejects', async () => {
    mockCheckWalletAccess.mockRejectedValueOnce(new Error('pool timeout'));
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient({ userId: 'user-1' });

    await expect((server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' })).resolves.toBeUndefined();

    const payload = parseLastSend(client);
    expect(payload.type).toBe('error');
    expect(payload.data.code).toBe('SUBSCRIPTION_CHECK_FAILED');
    expect(payload.data.channel).toBe('wallet:deadbeef');
    expect(client.subscriptions.has('wallet:deadbeef')).toBe(false);
  });

  it('stays silent when the access check rejects for a client that is no longer live', async () => {
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient({ userId: 'user-1' });
    mockCheckWalletAccess.mockImplementationOnce(async () => {
      client.readyState = WebSocket.CLOSING;
      throw new Error('pool timeout');
    });

    await (server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' });

    expect(client.send).not.toHaveBeenCalled();
    expect(client.subscriptions.size).toBe(0);
  });

  it('reports a failed batch access check and still admits the remaining channels', async () => {
    mockCheckWalletAccess.mockRejectedValueOnce(new Error('pool timeout'));
    mockCheckWalletAccess.mockResolvedValueOnce({ hasAccess: true, canEdit: true, role: 'owner' });
    const Server = await loadServer();
    const server = new Server();
    activeServers.push(server);
    const client = createClient({ userId: 'user-1' });

    await (server as any).handleSubscribeBatch(client, { channels: ['wallet:aaaa', 'wallet:bbbb'] });

    const payload = parseLastSend(client);
    expect(payload.type).toBe('subscribed_batch');
    expect(payload.data.subscribed).toEqual(['wallet:bbbb']);
    expect(payload.data.errors).toEqual([{ channel: 'wallet:aaaa', reason: 'Access check failed' }]);
    expect(client.subscriptions.has('wallet:aaaa')).toBe(false);
  });

  it('contains a rejected access check when subscribe is dispatched from handleMessage', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      mockCheckWalletAccess.mockRejectedValueOnce(new Error('pool timeout'));
      const Server = await loadServer();
      const server = new Server();
      activeServers.push(server);
      const client = createClient({ userId: 'user-1' });

      (server as any).handleMessage(
        client,
        Buffer.from(JSON.stringify({ type: 'subscribe', data: { channel: 'wallet:deadbeef' } }))
      );
      await flushMicrotasks();
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(parseLastSend(client).data.code).toBe('SUBSCRIPTION_CHECK_FAILED');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it.each([
    ['handleSubscribe', { type: 'subscribe', data: { channel: 'system' } }],
    ['handleSubscribeBatch', { type: 'subscribe_batch', data: { channels: ['system'] } }],
  ])('logs instead of leaking when %s itself rejects', async (method, message) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const Server = await loadServer();
      const server = new Server();
      activeServers.push(server);
      const client = createClient({ userId: 'user-1' });
      vi.spyOn(server as any, method).mockRejectedValue(new Error('boom'));

      (server as any).handleMessage(client, Buffer.from(JSON.stringify(message)));
      await flushMicrotasks();
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(mockLogger.error).toHaveBeenCalledWith('Subscribe handler failed', { error: 'boom' });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces MAX_SUBSCRIPTIONS_PER_CONNECTION across concurrent async wallet subscribe requests', async () => {
    const prevLimit = process.env.MAX_WS_SUBSCRIPTIONS;
    process.env.MAX_WS_SUBSCRIPTIONS = '2';
    try {
      let resolveFirst!: (val: { hasAccess: boolean; canEdit: boolean; role: string }) => void;
      let resolveSecond!: (val: { hasAccess: boolean; canEdit: boolean; role: string }) => void;
      mockCheckWalletAccess
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
        .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

      const Server = await loadServer();
      const server = new Server();
      activeServers.push(server);
      const client = createClient({ userId: 'user-1' });
      // Fill to limit - 1 so only ONE of the two concurrent wallet subscribes may be admitted.
      client.subscriptions.add('existing:0');

      const p1 = (server as any).handleSubscribe(client, { channel: 'wallet:deadbeef' });
      const p2 = (server as any).handleSubscribe(client, { channel: 'wallet:cafebabe' });

      resolveFirst({ hasAccess: true, canEdit: true, role: 'owner' });
      resolveSecond({ hasAccess: true, canEdit: true, role: 'owner' });
      await Promise.all([p1, p2]);

      expect(client.subscriptions.size).toBe(2);
      expect(client.subscriptions.has('wallet:deadbeef')).toBe(true);
      expect(client.subscriptions.has('wallet:cafebabe')).toBe(false);
    } finally {
      if (prevLimit === undefined) delete process.env.MAX_WS_SUBSCRIPTIONS;
      else process.env.MAX_WS_SUBSCRIPTIONS = prevLimit;
    }
  });

  it('deduplicates and enforces MAX_SUBSCRIPTIONS_PER_CONNECTION across concurrent async batch subscribes', async () => {
    const prevLimit = process.env.MAX_WS_SUBSCRIPTIONS;
    process.env.MAX_WS_SUBSCRIPTIONS = '2';
    try {
      let resolveBatch1!: (val: { hasAccess: boolean; canEdit: boolean; role: string }) => void;
      let resolveBatch2a!: (val: { hasAccess: boolean; canEdit: boolean; role: string }) => void;
      let resolveBatch2b!: (val: { hasAccess: boolean; canEdit: boolean; role: string }) => void;
      mockCheckWalletAccess
        .mockImplementationOnce(() => new Promise((r) => { resolveBatch1 = r; }))
        .mockImplementationOnce(() => new Promise((r) => { resolveBatch2a = r; }))
        .mockImplementationOnce(() => new Promise((r) => { resolveBatch2b = r; }));

      const Server = await loadServer();
      const server = new Server();
      activeServers.push(server);
      const client = createClient({ userId: 'user-1' });
      client.subscriptions.add('existing:0');

      const b1 = (server as any).handleSubscribeBatch(client, { channels: ['wallet:deadbeef'] });
      const b2 = (server as any).handleSubscribeBatch(client, { channels: ['wallet:deadbeef'] });
      const b3 = (server as any).handleSubscribeBatch(client, { channels: ['wallet:cafebabe'] });

      resolveBatch1({ hasAccess: true, canEdit: true, role: 'owner' });
      await b1;
      resolveBatch2a({ hasAccess: true, canEdit: true, role: 'owner' });
      await b2;
      resolveBatch2b({ hasAccess: true, canEdit: true, role: 'owner' });
      await b3;

      expect(client.subscriptions.size).toBe(2);
      expect(client.subscriptions.has('wallet:deadbeef')).toBe(true);
      expect(client.subscriptions.has('wallet:cafebabe')).toBe(false);
      const payload = parseLastSend(client);
      expect(payload.data.subscribed).toEqual([]);
      expect(payload.data.errors).toEqual([{ channel: 'wallet:cafebabe', reason: 'Subscription limit reached' }]);
    } finally {
      if (prevLimit === undefined) delete process.env.MAX_WS_SUBSCRIPTIONS;
      else process.env.MAX_WS_SUBSCRIPTIONS = prevLimit;
    }
  });
};
