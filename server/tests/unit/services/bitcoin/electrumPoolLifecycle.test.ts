import { describe, expect, it, vi } from 'vitest';
import {
  disconnectServerConnections,
  reconnectConnection,
} from '../../../../src/services/bitcoin/electrumPool/connectionManager';
import { getSubscriptionConnection } from '../../../../src/services/bitcoin/electrumPool/subscriptionConnection';
import { computePoolStats } from '../../../../src/services/bitcoin/electrumPool/metricsExporter';
import {
  performConnectionHealthChecks,
  sendKeepalives,
} from '../../../../src/services/bitcoin/electrumPool/healthChecker';
import {
  DEFAULT_POOL_CONFIG,
  type PooledConnection,
} from '../../../../src/services/bitcoin/electrumPool/types';

function makeConn(overrides: Partial<PooledConnection> = {}): PooledConnection {
  const client = {
    isConnected: vi.fn(() => true),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    getServerVersion: vi.fn().mockResolvedValue({ server: 'test', protocol: '1.4' }),
    getBlockHeight: vi.fn().mockResolvedValue(800_000),
    ping: vi.fn().mockResolvedValue(undefined),
  } as any;

  return {
    id: 'conn-1',
    client,
    state: 'idle',
    createdAt: new Date(),
    lastUsedAt: new Date(),
    lastHealthCheck: new Date(),
    useCount: 0,
    isDedicated: false,
    serverId: 'srv-1',
    serverLabel: 'Primary',
    serverHost: 'electrum.local',
    serverPort: 50002,
    ...overrides,
  };
}

describe('ElectrumPool lifecycle invariants (P3)', () => {
  it('marks removed server connections closed so an in-flight reconnect aborts instead of reconnecting', async () => {
    let failFirstConnect!: (err: Error) => void;
    const conn = makeConn({ isDedicated: true, state: 'active' });
    (conn.client.connect as any)
      .mockImplementationOnce(() => new Promise((_res, rej) => { failFirstConnect = rej; }))
      .mockResolvedValue(undefined);

    const connections = new Map([[conn.id, conn]]);
    const subId = { value: conn.id };
    const config = { ...DEFAULT_POOL_CONFIG, maxReconnectAttempts: 3, reconnectDelayMs: 5 };

    const reconnecting = reconnectConnection(
      conn,
      config,
      connections,
      subId,
      vi.fn(),
      undefined,
      () => conn.state === 'closed' || !connections.has(conn.id),
    );

    await vi.waitFor(() => expect(conn.client.connect).toHaveBeenCalledTimes(1));

    // Remove the server while reconnect is in flight.
    disconnectServerConnections('srv-1', connections, subId);
    expect(conn.state).toBe('closed');
    expect(connections.has(conn.id)).toBe(false);
    expect(subId.value).toBeNull();

    failFirstConnect(new Error('reset'));
    await reconnecting;

    // Must not attempt a second connect to the removed server.
    expect(conn.client.connect).toHaveBeenCalledTimes(1);
    expect(conn.state).toBe('closed');
  });

  it('restores dedicated connection state to active on reconnect and excludes dedicated sockets from idleConnections', async () => {
    const conn = makeConn({ isDedicated: true, state: 'active' });
    const connections = new Map([[conn.id, conn]]);
    const subId = { value: conn.id };
    const onReconnected = vi.fn();

    await reconnectConnection(conn, DEFAULT_POOL_CONFIG, connections, subId, onReconnected);

    expect(conn.state).toBe('active');
    expect(onReconnected).toHaveBeenCalledWith(conn.client);

    // Even if a dedicated connection somehow had state idle, computePoolStats must not count it as idle capacity.
    const stats = computePoolStats(connections, [], new Map(), 0, {
      totalAcquisitions: 0,
      totalAcquisitionTimeMs: 0,
      healthCheckFailures: 0,
    });
    expect(stats.idleConnections).toBe(0);
    expect(stats.activeConnections).toBe(1);

    conn.state = 'idle';
    const statsDedicatedIdle = computePoolStats(connections, [], new Map(), 0, {
      totalAcquisitions: 0,
      totalAcquisitionTimeMs: 0,
      healthCheckFailures: 0,
    });
    expect(statsDedicatedIdle.idleConnections).toBe(0);
  });

  it('clears isDedicated on a dead previous subscription connection before designating a replacement', async () => {
    const deadSub = makeConn({ id: 'old-sub', isDedicated: true, state: 'reconnecting' });
    (deadSub.client.isConnected as any).mockReturnValue(false);
    const replacement = makeConn({ id: 'new-sub', isDedicated: false, state: 'idle' });
    const connections = new Map([
      [deadSub.id, deadSub],
      [replacement.id, replacement],
    ]);
    const subId = { value: deadSub.id };

    const client = await getSubscriptionConnection(connections, subId, DEFAULT_POOL_CONFIG, {
      findIdleConnection: () => replacement,
      createConnection: vi.fn(),
      reconnectConnection: vi.fn(),
      hasAvailableCapacity: () => true,
    });

    expect(client).toBe(replacement.client);
    expect(deadSub.isDedicated).toBe(false);
    expect(replacement.isDedicated).toBe(true);
    expect(subId.value).toBe('new-sub');
  });

  it('reserves idle non-dedicated connections during health check probes and keepalive pings', async () => {
    const conn = makeConn({ id: 'idle-1', state: 'idle', isDedicated: false });
    const statesDuringHealthCheck: string[] = [];
    const statesDuringPing: string[] = [];
    (conn.client.getBlockHeight as any).mockImplementation(async () => {
      statesDuringHealthCheck.push(conn.state);
      return 800_000;
    });
    (conn.client.ping as any).mockImplementation(async () => {
      statesDuringPing.push(conn.state);
    });
    const connections = new Map([[conn.id, conn]]);

    await performConnectionHealthChecks(
      connections,
      'mainnet',
      { healthCheckFailures: 0 },
      vi.fn(),
      vi.fn(),
    );
    expect(statesDuringHealthCheck).toEqual(['active']);
    expect(conn.state).toBe('idle');

    await sendKeepalives(connections, false);
    expect(statesDuringPing).toEqual(['active']);
    expect(conn.state).toBe('idle');

    // If a connection transitions to closed mid-ping, sendKeepalives must not flip it back to idle.
    (conn.client.ping as any).mockImplementationOnce(async () => {
      conn.state = 'closed';
    });
    await sendKeepalives(connections, false);
    expect(conn.state).toBe('closed');
  });

  it('replaces a stale subscriptionConnectionId whose connection was already removed from the pool map', async () => {
    const replacement = makeConn({ id: 'fresh-sub', isDedicated: false, state: 'idle' });
    const connections = new Map([[replacement.id, replacement]]);
    const subId = { value: 'already-evicted-sub' };

    const client = await getSubscriptionConnection(connections, subId, DEFAULT_POOL_CONFIG, {
      findIdleConnection: () => replacement,
      createConnection: vi.fn(),
      reconnectConnection: vi.fn(),
      hasAvailableCapacity: () => true,
    });

    expect(client).toBe(replacement.client);
    expect(replacement.isDedicated).toBe(true);
    expect(subId.value).toBe('fresh-sub');
  });

  it('awaits a rejecting in-flight subscription acquisition during ElectrumPool.shutdown()', async () => {
    const { ElectrumPool } = await import('../../../../src/services/bitcoin/electrumPool/electrumPool');
    const pool = new ElectrumPool({ enabled: true, maxConnections: 2 });
    let rejectSub!: (err: Error) => void;
    (pool as any).subscriptionConnectionPromise = new Promise((_resolve, reject) => {
      rejectSub = reject;
    });

    let shutdownDone = false;
    const shutdownPromise = pool.shutdown().then(() => { shutdownDone = true; });
    await Promise.resolve();
    expect(shutdownDone).toBe(false);

    rejectSub(new Error('acquisition aborted'));
    await shutdownPromise;
    expect(shutdownDone).toBe(true);
    expect((pool as any).subscriptionConnectionPromise).toBeNull();
  });
});
