import { beforeEach, describe, expect, it, vi } from 'vitest';

function createReadyPubSubClient() {
  const client: any = {
    status: 'ready',
    once: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    subscribe: vi.fn().mockResolvedValue(1),
    unsubscribe: vi.fn().mockResolvedValue(1),
    quit: vi.fn().mockResolvedValue('OK'),
    publish: vi.fn().mockResolvedValue(1),
  };
  return client;
}

async function loadBridge(publisher = createReadyPubSubClient(), subscriber = createReadyPubSubClient()) {
  vi.resetModules();

  const rootClient = {
    duplicate: vi.fn().mockReturnValueOnce(publisher).mockReturnValueOnce(subscriber),
  };

  vi.doMock('../../../src/infrastructure/redis', () => ({
    getRedisClient: vi.fn(() => rootClient),
    isRedisConnected: vi.fn(() => true),
  }));

  vi.doMock('../../../src/utils/logger', () => ({
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  }));

  const mod = await import('../../../src/websocket/redisBridge');
  return { ...mod, publisher, subscriber };
}

describe('RedisWebSocketBridge lifecycle invariants (P3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports isActive false when publisher or subscriber status is no longer ready', async () => {
    const { initializeRedisBridge, shutdownRedisBridge, redisBridge, publisher, subscriber } = await loadBridge();
    await initializeRedisBridge();
    expect(redisBridge.isActive()).toBe(true);

    subscriber.status = 'reconnecting';
    expect(redisBridge.isActive()).toBe(false);

    subscriber.status = 'ready';
    publisher.status = 'close';
    expect(redisBridge.isActive()).toBe(false);

    await shutdownRedisBridge();
  });

  it('awaits an in-flight initialize attempt during shutdown before returning', async () => {
    let releaseSubscribe!: () => void;
    const publisher = createReadyPubSubClient();
    const subscriber = createReadyPubSubClient();
    subscriber.subscribe.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseSubscribe = resolve;
    }));
    const { initializeRedisBridge, shutdownRedisBridge, redisBridge } = await loadBridge(
      publisher,
      subscriber,
    );

    const initPromise = initializeRedisBridge();
    await vi.waitFor(() => expect(releaseSubscribe).toBeTypeOf('function'));
    let shutdownCompleted = false;
    const stopPromise = shutdownRedisBridge().then(() => { shutdownCompleted = true; });
    await Promise.resolve();
    expect(shutdownCompleted).toBe(false);

    releaseSubscribe();
    await Promise.all([initPromise, stopPromise]);

    expect(shutdownCompleted).toBe(true);
    expect(redisBridge.isActive()).toBe(false);
    expect(publisher.quit).toHaveBeenCalled();
    expect(subscriber.quit).toHaveBeenCalled();
  });
});
