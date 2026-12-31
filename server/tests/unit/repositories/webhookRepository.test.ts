import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { Prisma } from '../../../src/generated/prisma/client';

const { mockTx } = vi.hoisted(() => ({
  mockTx: {
    $queryRaw: vi.fn(),
    webhookDelivery: {
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      upsert: vi.fn(),
    },
    webhookEndpoint: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn((callback: (tx: typeof mockTx) => unknown) => callback(mockTx)),
    webhookDelivery: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      upsert: vi.fn(),
    },
    webhookEndpoint: {
      create: vi.fn(),
      deleteMany: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

import prisma from '../../../src/models/prisma';
import { webhookRepository } from '../../../src/repositories/webhookRepository';

describe('webhookRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued Once values; replay cases queue $queryRaw rows
    // that must not leak into the endpoint-update cases below.
    mockTx.$queryRaw.mockReset();
  });

  it('lists and finds webhook endpoints with scoped queries', async () => {
    const endpoint = makeEndpoint();
    (prisma.webhookEndpoint.findMany as Mock).mockResolvedValueOnce([endpoint]);
    (prisma.webhookEndpoint.findFirst as Mock).mockResolvedValueOnce(endpoint);
    (prisma.webhookEndpoint.findUnique as Mock).mockResolvedValueOnce(endpoint);

    await expect(webhookRepository.listEndpoints('wallet-1')).resolves.toEqual([endpoint]);
    await expect(webhookRepository.findEndpointForWallet('wallet-1', 'endpoint-1')).resolves.toBe(endpoint);
    await expect(webhookRepository.findEndpointById('endpoint-1')).resolves.toBe(endpoint);

    expect(prisma.webhookEndpoint.findMany).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1' },
      orderBy: [{ enabled: 'desc' }, { createdAt: 'desc' }],
    });
    expect(prisma.webhookEndpoint.findFirst).toHaveBeenCalledWith({
      where: { id: 'endpoint-1', walletId: 'wallet-1' },
    });
    expect(prisma.webhookEndpoint.findUnique).toHaveBeenCalledWith({ where: { id: 'endpoint-1' } });
  });

  it('finds enabled endpoints for exact, global, and prefix wildcard events', async () => {
    (prisma.webhookEndpoint.findMany as Mock).mockResolvedValueOnce([makeEndpoint()]);

    await webhookRepository.findEnabledEndpointsForEvent('wallet-1', 'wallet.transaction.received');
    await webhookRepository.findEnabledEndpointsForEvent('wallet-1', 'wallet');

    expect(prisma.webhookEndpoint.findMany).toHaveBeenNthCalledWith(1, {
      where: {
        walletId: 'wallet-1',
        enabled: true,
        OR: [
          { eventTypes: { has: 'wallet.transaction.received' } },
          { eventTypes: { has: '*' } },
          { eventTypes: { has: 'wallet.transaction.*' } },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(prisma.webhookEndpoint.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([{ eventTypes: { has: '*' } }]),
      }),
    }));
  });

  it('creates endpoints with defaults and preserves explicit nullable JSON', async () => {
    const endpoint = makeEndpoint();
    (prisma.webhookEndpoint.create as Mock).mockResolvedValue(endpoint);

    await webhookRepository.createEndpoint({
      walletId: 'wallet-1',
      name: 'Endpoint',
      url: 'https://example.com/hook',
      eventTypes: ['*'],
      filters: null,
      headerConfig: null,
      profileConfig: null,
      retryConfig: null,
    });
    await webhookRepository.createEndpoint({
      walletId: 'wallet-1',
      name: 'Endpoint',
      enabled: false,
      url: 'https://example.com/hook',
      eventTypes: ['wallet.transaction.received'],
      filters: { minAmountSats: '1000' },
      payloadProfile: 'mapped_json_v1',
      authType: 'bearer',
      secretEncrypted: 'encrypted-secret',
      headerConfig: { headers: { 'x-static': 'value' } },
      profileConfig: { body: { id: { path: 'eventId' } } },
      retryConfig: { initialDelayMs: 1000 },
      maxAttempts: 3,
      failureNotificationEnabled: false,
      createdByUserId: 'user-1',
    });

    expect(prisma.webhookEndpoint.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        enabled: true,
        filters: Prisma.JsonNull,
        payloadProfile: 'sanctuary_wallet_event_v1',
        authType: 'none',
        secretEncrypted: null,
        maxAttempts: 5,
        failureNotificationEnabled: true,
        createdByUserId: null,
      }),
    });
    expect(prisma.webhookEndpoint.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        enabled: false,
        filters: { minAmountSats: '1000' },
        payloadProfile: 'mapped_json_v1',
        authType: 'bearer',
        secretEncrypted: 'encrypted-secret',
        maxAttempts: 3,
        failureNotificationEnabled: false,
        createdByUserId: 'user-1',
      }),
    });
  });

  it('updates endpoints only after wallet ownership is confirmed', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([]);
    await expect(webhookRepository.updateEndpoint('wallet-1', 'missing', () => ({ name: 'Nope' })))
      .resolves.toBeNull();
    expect(mockTx.webhookEndpoint.update).not.toHaveBeenCalled();

    mockTx.$queryRaw
      .mockResolvedValueOnce([{ id: 'endpoint-1' }])
      .mockResolvedValueOnce([{ id: 'endpoint-1' }])
      .mockResolvedValueOnce([{ id: 'endpoint-1' }]);
    mockTx.webhookEndpoint.findUniqueOrThrow
      .mockResolvedValueOnce(makeEndpoint())
      .mockResolvedValueOnce(makeEndpoint())
      .mockResolvedValueOnce(makeEndpoint());
    mockTx.webhookEndpoint.update
      .mockResolvedValueOnce(makeEndpoint({ name: 'Existing' }))
      .mockResolvedValueOnce(makeEndpoint({ name: 'Updated' }))
      .mockResolvedValueOnce(makeEndpoint({ name: 'Json Updated' }));

    await webhookRepository.updateEndpoint('wallet-1', 'endpoint-1', () => ({}));
    await webhookRepository.updateEndpoint('wallet-1', 'endpoint-1', () => ({
      name: 'Updated',
      enabled: false,
      url: 'https://receiver.example/hook',
      eventTypes: ['*'],
      filters: null,
      payloadProfile: 'mapped_json_v1',
      authType: 'configured_hmac_sha256',
      secretEncrypted: null,
      headerConfig: null,
      profileConfig: null,
      retryConfig: null,
      maxAttempts: 2,
      failureNotificationEnabled: false,
    }));
    await webhookRepository.updateEndpoint('wallet-1', 'endpoint-1', () => ({
      filters: { minAmountSats: '1000' },
      headerConfig: { headers: { 'x-static': 'value' } },
      profileConfig: { body: { id: { path: 'eventId' } } },
      retryConfig: { maxDelayMs: 1000 },
    }));

    expect(mockTx.webhookEndpoint.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'endpoint-1' },
      data: {},
    });
    expect(mockTx.webhookEndpoint.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'endpoint-1' },
      data: expect.objectContaining({
        name: 'Updated',
        enabled: false,
        filters: Prisma.JsonNull,
        secretEncrypted: null,
        failureNotificationEnabled: false,
      }),
    });
    expect(mockTx.webhookEndpoint.update).toHaveBeenNthCalledWith(3, {
      where: { id: 'endpoint-1' },
      data: expect.objectContaining({
        filters: { minAmountSats: '1000' },
        headerConfig: { headers: { 'x-static': 'value' } },
        profileConfig: { body: { id: { path: 'eventId' } } },
        retryConfig: { maxDelayMs: 1000 },
      }),
    });
  });

  it('merges header config only after locking and re-reading the endpoint', async () => {
    const endpoint = makeEndpoint({ headerConfig: { headers: { A: 'old' } } });
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: endpoint.id }]);
    mockTx.webhookEndpoint.findUniqueOrThrow.mockResolvedValueOnce(endpoint);
    mockTx.webhookEndpoint.update.mockResolvedValueOnce(endpoint);
    const buildUpdate = vi.fn(() => ({ headerConfig: { headers: { A: 'new' } } }));

    await webhookRepository.updateEndpoint('wallet-1', endpoint.id, buildUpdate);

    expect(buildUpdate).toHaveBeenCalledWith(endpoint);
    expect(mockTx.webhookEndpoint.update).toHaveBeenCalledWith({
      where: { id: endpoint.id },
      data: expect.objectContaining({
        headerConfig: { headers: { A: 'new' } },
      }),
    });
  });

  it('deletes endpoints and reports whether a row was removed', async () => {
    (prisma.webhookEndpoint.deleteMany as Mock)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(webhookRepository.deleteEndpoint('wallet-1', 'endpoint-1')).resolves.toBe(true);
    await expect(webhookRepository.deleteEndpoint('wallet-1', 'missing')).resolves.toBe(false);
  });

  it('lists deliveries and redacted support package endpoint data', async () => {
    (prisma.webhookDelivery.findMany as Mock).mockResolvedValueOnce([makeDelivery()]);
    (prisma.webhookEndpoint.findMany as Mock).mockResolvedValueOnce([makeEndpoint()]);

    await webhookRepository.listDeliveries('wallet-1', 'endpoint-1', 25);
    await webhookRepository.listSupportPackageEndpoints();

    expect(prisma.webhookDelivery.findMany).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1', endpointId: 'endpoint-1' },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    expect(prisma.webhookEndpoint.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        secretEncrypted: true,
        deliveries: expect.objectContaining({ take: 25 }),
      }),
    }));
  });

  it('locks and checks the endpoint identity before idempotently upserting a delivery', async () => {
    const callOrder: string[] = [];
    mockTx.webhookDelivery.upsert.mockImplementationOnce(async () => {
      callOrder.push('upsert');
      return makeDelivery();
    }).mockResolvedValueOnce(makeDelivery());
    mockTx.$queryRaw.mockImplementationOnce(async query => {
      callOrder.push('lock');
      return [{ id: 'endpoint-1' }];
    });
    mockTx.webhookEndpoint.findUniqueOrThrow.mockImplementationOnce(async () => {
      callOrder.push('identity');
      return makeEndpoint({ secretEncrypted: 'ciphertext-A' });
    });
    const result = await webhookRepository.createDelivery({
      endpointId: 'endpoint-1',
      walletId: 'wallet-1',
      expectedUrl: 'https://example.com/hook',
      expectedSecretEncrypted: 'ciphertext-A',
      eventId: 'event-1',
      eventType: 'wallet.transaction.received',
      payloadProfile: 'sanctuary_wallet_event_v1',
      targetUrl: 'https://example.com/hook',
      eventPayload: { eventId: 'event-1' },
    });
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
    mockTx.webhookEndpoint.findUniqueOrThrow.mockResolvedValueOnce(makeEndpoint({ secretEncrypted: 'ciphertext-A' }));
    await webhookRepository.createDelivery({
      endpointId: 'endpoint-1',
      walletId: 'wallet-1',
      expectedUrl: 'https://example.com/hook',
      expectedSecretEncrypted: 'ciphertext-A',
      eventId: 'event-2',
      eventType: 'wallet.transaction.sent',
      payloadProfile: 'mapped_json_v1',
      targetUrl: 'https://example.com/hook',
      eventPayload: { eventId: 'event-2' },
      requestBody: { id: 'event-2' },
      requestBodyHash: 'a'.repeat(64),
    });

    expect(result).toEqual({ accepted: true, delivery: makeDelivery() });
    expect(mockTx.$queryRaw).toHaveBeenCalledTimes(2);
    const lockQuery = mockTx.$queryRaw.mock.calls[0][0] as { sql: string; text: string; values: unknown[] };
    expect(lockQuery.text).toContain('WHERE "id" = $1 AND "walletId" = $2');
    expect(lockQuery.text).toContain('FOR NO KEY UPDATE');
    expect(lockQuery.values).toEqual(['endpoint-1', 'wallet-1']);
    expect(mockTx.webhookEndpoint.findUniqueOrThrow).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual(['lock', 'identity', 'upsert']);
    expect(mockTx.webhookDelivery.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
      create: expect.objectContaining({
        requestBody: undefined,
        requestBodyHash: null,
      }),
    }));
    expect(mockTx.webhookDelivery.upsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: {
        endpointId_eventId_payloadProfile: {
          endpointId: 'endpoint-1',
          eventId: 'event-2',
          payloadProfile: 'mapped_json_v1',
        },
      },
      create: expect.objectContaining({
        requestBody: { id: 'event-2' },
        requestBodyHash: 'a'.repeat(64),
      }),
    }));
  });

  it.each([
    ['URL changed', 'https://other.example/hook', 'ciphertext-A'],
    ['secret rotated', 'https://example.com/hook', 'ciphertext-B'],
  ])('refuses automatic delivery admission when %s', async (_label, currentUrl, currentSecret) => {
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
    mockTx.webhookEndpoint.findUniqueOrThrow.mockResolvedValueOnce(makeEndpoint({
      url: currentUrl,
      secretEncrypted: currentSecret,
    }));

    const result = await webhookRepository.createDelivery({
      endpointId: 'endpoint-1',
      walletId: 'wallet-1',
      expectedUrl: 'https://example.com/hook',
      expectedSecretEncrypted: 'ciphertext-A',
      eventId: 'event-1',
      eventType: 'wallet.transaction.received',
      payloadProfile: 'sanctuary_wallet_event_v1',
      targetUrl: 'https://example.com/hook',
      eventPayload: { eventId: 'event-1' },
    });

    expect(result).toEqual({ accepted: false, reason: 'endpoint_identity_changed' });
    expect(mockTx.webhookDelivery.upsert).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('ciphertext');
  });

  it('refuses admission when the endpoint is missing or outside the wallet scope', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([]);

    const result = await webhookRepository.createDelivery({
      endpointId: 'endpoint-1',
      walletId: 'wallet-1',
      expectedUrl: 'https://example.com/hook',
      expectedSecretEncrypted: null,
      eventId: 'event-1',
      eventType: 'wallet.transaction.received',
      payloadProfile: 'sanctuary_wallet_event_v1',
      targetUrl: 'https://example.com/hook',
      eventPayload: { eventId: 'event-1' },
    });

    expect(result).toEqual({ accepted: false, reason: 'endpoint_unavailable' });
    expect(mockTx.webhookEndpoint.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(mockTx.webhookDelivery.upsert).not.toHaveBeenCalled();
  });

  it('finds deliveries with endpoint config', async () => {
    (prisma.webhookDelivery.findUnique as Mock).mockResolvedValueOnce(makeDelivery());

    await webhookRepository.findDeliveryById('delivery-1');

    expect(prisma.webhookDelivery.findUnique).toHaveBeenCalledWith({
      where: { id: 'delivery-1' },
      include: { endpoint: true },
    });
  });

  it('resets replay state only for a row with no live lease', async () => {
    queueReplayRows({ status: 'delivered' });
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.webhookDelivery.findUniqueOrThrow.mockResolvedValueOnce(makeDelivery({ status: 'pending' }));

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 1, delivery: makeDelivery({ status: 'pending' }) });
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'delivery-1',
        OR: [
          { attemptLeaseToken: null },
          { attemptLeaseExpiresAt: { lte: expect.any(Date) } },
        ],
      },
      data: expect.objectContaining({
        status: 'pending',
        retiredReason: null,
        attemptCount: 0,
        attemptLeaseToken: null,
        attemptLeaseExpiresAt: null,
        lastAttemptAt: null,
        deliveredAt: null,
        lastStatusCode: null,
        lastError: null,
        responseBodyHash: null,
      }),
    });
    expect(mockTx.webhookDelivery.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'delivery-1' },
    });
  });

  it('leaves a leased delivery untouched when replay races an in-flight attempt', async () => {
    queueReplayRows({ status: 'failed' });
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 0, delivery: null });
    expect(mockTx.webhookDelivery.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('does not let a replayed delivery clobber a concurrent delivered outcome', async () => {
    // claimDeliveryAttempt (attempt 1) succeeds and leases the row.
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.webhookDelivery.findUniqueOrThrow.mockResolvedValueOnce({
      ...makeDelivery({ attemptCount: 0, attemptLeaseToken: 'lease-1' }),
      endpoint: makeEndpoint(),
    });
    const claimed = await webhookRepository.claimDeliveryAttempt({
      deliveryId: 'delivery-1',
      expectedAttempt: 1,
      leaseToken: 'lease-1',
      now: new Date('2026-05-22T02:00:00.000Z'),
      leaseExpiresAt: new Date('2026-05-22T02:02:00.000Z'),
    });
    expect(claimed).not.toBeNull();

    // A replay resets the row (lease already expired from the caller's point of view).
    queueReplayRows({ status: 'pending' });
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.webhookDelivery.findUniqueOrThrow.mockResolvedValueOnce(
      makeDelivery({ attemptCount: 0, attemptLeaseToken: null }),
    );
    const replayReset = await webhookRepository.markDeliveryPendingForReplay('delivery-1');
    expect(replayReset).toEqual({
      count: 1,
      delivery: makeDelivery({ attemptCount: 0, attemptLeaseToken: null }),
    });

    // The original worker's markDeliveryDelivered call for attempt 1 / lease-1 is now stale:
    // the row it expects (attemptCount 0, attemptLeaseToken lease-1) no longer matches.
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(webhookRepository.markDeliveryDelivered('delivery-1', {
      expectedAttempt: 1,
      leaseToken: 'lease-1',
      statusCode: 200,
      requestBody: { id: 'event-1' },
      requestBodyHash: 'a'.repeat(64),
    })).resolves.toBeNull();
    expect(mockTx.webhookEndpoint.update).not.toHaveBeenCalled();
  });

  it('refuses a delivery whose recorded target differs from the endpoint URL', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
    mockTx.$queryRaw.mockResolvedValueOnce([{
      endpointUrl: 'https://new.example/hook',
      endpointIdentityVersionCurrent: 1,
      targetUrl: 'https://example.com/hook',
      endpointIdentityVersion: 1,
      retiredReason: null,
    }]);

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 0, delivery: null, refusal: 'endpoint_identity_changed' });
    expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a delivery when the endpoint is disabled', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
    mockTx.$queryRaw.mockResolvedValueOnce([{
      endpointUrl: 'https://example.com/hook',
      endpointEnabled: false,
      endpointIdentityVersionCurrent: 1,
      targetUrl: 'https://example.com/hook',
      endpointIdentityVersion: 1,
      retiredReason: null,
    }]);

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 0, delivery: null, refusal: 'endpoint_disabled' });
    expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a delivery retired by an endpoint change', async () => {
    queueReplayRows({
      retiredReason: webhookRepository.WEBHOOK_DELIVERY_RETIRED_ENDPOINT_CHANGED,
    });

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 0, delivery: null, refusal: 'endpoint_identity_changed' });
    expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('returns not found when the delivery row is gone', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([]);

    const noLockRow = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(noLockRow).toEqual({ count: 0, delivery: null });
    expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();

    mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
    mockTx.$queryRaw.mockResolvedValueOnce([]);

    const noDataRow = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(noDataRow).toEqual({ count: 0, delivery: null });
    expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('still replays a same-URL dead delivery that was not retired by an endpoint change', async () => {
    queueReplayRows({ retiredReason: webhookRepository.WEBHOOK_DELIVERY_RETIRED_BACKUP_RESTORE });
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.webhookDelivery.findUniqueOrThrow.mockResolvedValueOnce(makeDelivery({ status: 'pending' }));

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 1, delivery: makeDelivery({ status: 'pending' }) });
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'delivery-1' }),
      data: expect.objectContaining({ status: 'pending', retiredReason: null, lastError: null }),
    }));
  });

  it('refuses a previously delivered same-URL delivery after secret-only rotation bumped identityVersion', async () => {
    queueReplayRows({ endpointIdentityVersion: 1, endpointIdentityVersionCurrent: 2 });

    const result = await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(result).toEqual({ count: 0, delivery: null, refusal: 'endpoint_identity_changed' });
    expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('share-locks the endpoint row before a fresh unlocked read of the replay state', async () => {
    queueReplayRows({ status: 'delivered' });
    mockTx.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 0 });

    await webhookRepository.markDeliveryPendingForReplay('delivery-1');

    expect(mockTx.$queryRaw).toHaveBeenCalledTimes(2);
    const lockQuery = mockTx.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
    expect(lockQuery.text).toContain('FROM "webhook_endpoints"');
    expect(lockQuery.text).toContain('FOR SHARE');
    expect(lockQuery.text).not.toContain('FOR UPDATE');
    expect(lockQuery.values).toEqual(['delivery-1']);
    const dataQuery = mockTx.$queryRaw.mock.calls[1][0] as { text: string; values: unknown[] };
    expect(dataQuery.text).not.toMatch(/\bFOR\s+(UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)\b/);
    expect(dataQuery.values).toEqual(['delivery-1']);
  });

  it('lists only due unleased or expired-lease deliveries in stable batches', async () => {
    const now = new Date('2026-05-22T02:00:00.000Z');
    (prisma.webhookDelivery.findMany as Mock).mockResolvedValueOnce([makeDelivery()]);

    await webhookRepository.listDueDeliveries(now, 25);

    expect(prisma.webhookDelivery.findMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['pending', 'failed'] },
        nextAttemptAt: { lte: now },
        OR: [
          { attemptLeaseExpiresAt: null },
          { attemptLeaseExpiresAt: { lte: now } },
        ],
      },
      orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
      take: 25,
    });
  });

  it('atomically claims only the expected due attempt and returns its endpoint', async () => {
    const now = new Date('2026-05-22T02:00:00.000Z');
    const leaseExpiresAt = new Date('2026-05-22T02:02:00.000Z');
    const claimed = { ...makeDelivery(), endpoint: makeEndpoint() };
    mockTx.webhookDelivery.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    mockTx.webhookDelivery.findUniqueOrThrow.mockResolvedValueOnce(claimed);

    await expect(webhookRepository.claimDeliveryAttempt({
      deliveryId: 'delivery-1',
      expectedAttempt: 2,
      leaseToken: 'lease-1',
      now,
      leaseExpiresAt,
    })).resolves.toEqual(claimed);
    await expect(webhookRepository.claimDeliveryAttempt({
      deliveryId: 'delivery-1',
      expectedAttempt: 2,
      leaseToken: 'lease-2',
      now,
      leaseExpiresAt,
    })).resolves.toBeNull();

    expect(mockTx.webhookDelivery.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'delivery-1',
        status: { in: ['pending', 'failed'] },
        attemptCount: 1,
        nextAttemptAt: { lte: now },
        OR: [
          { attemptLeaseExpiresAt: null },
          { attemptLeaseExpiresAt: { lte: now } },
        ],
      },
      data: {
        attemptLeaseToken: 'lease-1',
        attemptLeaseExpiresAt: leaseExpiresAt,
      },
    });
    expect(mockTx.webhookDelivery.findUniqueOrThrow).toHaveBeenCalledTimes(1);
  });

  it('marks deliveries delivered, failed, and dead while updating endpoint health', async () => {
    mockTx.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
    mockTx.webhookDelivery.findUniqueOrThrow
      .mockResolvedValueOnce(makeDelivery({ status: 'delivered' }))
      .mockResolvedValueOnce(makeDelivery({ status: 'delivered' }))
      .mockResolvedValueOnce(makeDelivery({ status: 'failed' }))
      .mockResolvedValueOnce({ ...makeDelivery({ status: 'dead' }), endpoint: makeEndpoint() })
      .mockResolvedValueOnce({ ...makeDelivery({ status: 'dead' }), endpoint: makeEndpoint() });
    mockTx.webhookEndpoint.update.mockResolvedValue(makeEndpoint());

    await webhookRepository.markDeliveryDelivered('delivery-1', {
      expectedAttempt: 1,
      leaseToken: 'lease-1',
      statusCode: 204,
      requestBody: { id: 'event-1' },
      requestBodyHash: 'a'.repeat(64),
      requestHeadersRedacted: { authorization: '[REDACTED]' },
      responseBodyHash: null,
    });
    await webhookRepository.markDeliveryDelivered('delivery-2', {
      expectedAttempt: 1,
      leaseToken: 'lease-2',
      statusCode: 200,
      requestBody: { id: 'event-2' },
      requestBodyHash: 'd'.repeat(64),
    });
    await webhookRepository.markDeliveryFailed({
      deliveryId: 'delivery-1',
      expectedAttempt: 2,
      leaseToken: 'lease-3',
      statusCode: null,
      error: 'network timeout',
      nextAttemptAt: new Date('2026-05-22T03:00:00.000Z'),
    });
    await webhookRepository.markDeliveryDead({
      deliveryId: 'delivery-1',
      expectedAttempt: 5,
      leaseToken: 'lease-4',
      statusCode: 503,
      error: 'Webhook endpoint returned HTTP 503',
      requestBody: { id: 'event-1' },
      requestBodyHash: 'b'.repeat(64),
      requestHeadersRedacted: null,
      responseBodyHash: 'c'.repeat(64),
    });
    await webhookRepository.markDeliveryDead({
      deliveryId: 'delivery-2',
      expectedAttempt: 1,
      leaseToken: 'lease-5',
      error: 'policy blocked',
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(5);
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({ attemptCount: 0, attemptLeaseToken: 'lease-1' }),
      data: expect.objectContaining({
        status: 'delivered',
        nextAttemptAt: null,
        attemptLeaseToken: null,
        responseBodyHash: null,
      }),
    }));
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({
        status: 'delivered',
        requestHeadersRedacted: undefined,
      }),
    }));
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenNthCalledWith(3, expect.objectContaining({
      data: expect.objectContaining({
        status: 'failed',
        lastStatusCode: null,
        requestBody: undefined,
      }),
    }));
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenNthCalledWith(4, expect.objectContaining({
      data: expect.objectContaining({
        status: 'dead',
        lastStatusCode: 503,
        requestHeadersRedacted: undefined,
      }),
    }));
    expect(mockTx.webhookDelivery.updateMany).toHaveBeenNthCalledWith(5, expect.objectContaining({
      data: expect.objectContaining({
        status: 'dead',
        lastStatusCode: null,
        requestBody: undefined,
        requestBodyHash: undefined,
        responseBodyHash: null,
      }),
    }));
    expect(mockTx.webhookEndpoint.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ lastDeliveryStatus: 'dead' }),
    }));
  });

  it('rejects stale lease tokens without changing delivery or endpoint state', async () => {
    mockTx.webhookDelivery.updateMany.mockResolvedValue({ count: 0 });

    await expect(webhookRepository.markDeliveryDelivered('delivery-1', {
      expectedAttempt: 2,
      leaseToken: 'stale-1',
      statusCode: 204,
      requestBody: { id: 'event-1' },
      requestBodyHash: 'a'.repeat(64),
    })).resolves.toBeNull();
    await expect(webhookRepository.markDeliveryFailed({
      deliveryId: 'delivery-1',
      expectedAttempt: 2,
      leaseToken: 'stale-2',
      error: 'network timeout',
      nextAttemptAt: new Date('2026-05-22T03:00:00.000Z'),
    })).resolves.toBeNull();
    await expect(webhookRepository.markDeliveryDead({
      deliveryId: 'delivery-1',
      expectedAttempt: 2,
      leaseToken: 'stale-3',
      error: 'policy blocked',
    })).resolves.toBeNull();

    expect(mockTx.webhookDelivery.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(mockTx.webhookEndpoint.update).not.toHaveBeenCalled();
  });
  describe('retiring outstanding deliveries on endpoint change', () => {
    /**
     * The retirement has to land in the same transaction as the endpoint
     * update. If it did not, there would be a window where the new destination
     * is committed and the old deliveries are still claimable — which is the
     * exact bug, just narrowed to a race.
     */
    it('retires pending, failed, and dead deliveries when the predicate says so', async () => {
      mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
      mockTx.webhookEndpoint.findUniqueOrThrow.mockResolvedValueOnce(makeEndpoint());
      mockTx.webhookEndpoint.update.mockResolvedValueOnce(makeEndpoint());

      await webhookRepository.updateEndpoint(
        'wallet-1',
        'endpoint-1',
        () => ({ url: 'https://new.example/hook' }),
        () => true,
      );

      expect(mockTx.webhookEndpoint.update).toHaveBeenCalledWith({
        where: { id: 'endpoint-1' },
        data: expect.objectContaining({
          url: 'https://new.example/hook',
          identityVersion: { increment: 1 },
        }),
      });
      expect(mockTx.webhookDelivery.updateMany).toHaveBeenCalledWith({
        where: { endpointId: 'endpoint-1', status: { in: ['pending', 'failed', 'dead'] } },
        data: {
          status: 'dead',
          retiredReason: webhookRepository.WEBHOOK_DELIVERY_RETIRED_ENDPOINT_CHANGED,
          nextAttemptAt: null,
          attemptLeaseToken: null,
          attemptLeaseExpiresAt: null,
          lastError: webhookRepository.DELIVERY_ENDPOINT_CHANGED_REASON,
        },
      });
    });

    it('leaves deliveries alone when the predicate declines', async () => {
      mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
      mockTx.webhookEndpoint.findUniqueOrThrow.mockResolvedValueOnce(makeEndpoint());
      mockTx.webhookEndpoint.update.mockResolvedValueOnce(makeEndpoint());

      await webhookRepository.updateEndpoint(
        'wallet-1',
        'endpoint-1',
        () => ({ name: 'Renamed' }),
        () => false,
      );

      expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
    });

    it('leaves deliveries alone when no predicate is supplied', async () => {
      mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
      mockTx.webhookEndpoint.findUniqueOrThrow.mockResolvedValueOnce(makeEndpoint());
      mockTx.webhookEndpoint.update.mockResolvedValueOnce(makeEndpoint());

      await webhookRepository.updateEndpoint('wallet-1', 'endpoint-1', () => ({ name: 'Renamed' }));

      expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
    });

    it('does not retire anything when the endpoint row is not found', async () => {
      mockTx.$queryRaw.mockResolvedValueOnce([]);

      await expect(
        webhookRepository.updateEndpoint('wallet-1', 'missing', () => ({}), () => true),
      ).resolves.toBeNull();

      expect(mockTx.webhookDelivery.updateMany).not.toHaveBeenCalled();
    });
  });

});

function makeEndpoint(overrides: Record<string, unknown> = {}) {
  return {
    id: 'endpoint-1',
    walletId: 'wallet-1',
    name: 'Endpoint',
    enabled: true,
    url: 'https://example.com/hook',
    identityVersion: 1,
    eventTypes: ['wallet.transaction.received'],
    filters: null,
    payloadProfile: 'sanctuary_wallet_event_v1',
    authType: 'none',
    secretEncrypted: null,
    headerConfig: null,
    profileConfig: null,
    retryConfig: null,
    maxAttempts: 5,
    failureNotificationEnabled: true,
    createdByUserId: 'user-1',
    lastDeliveryStatus: null,
    lastDeliveredAt: null,
    lastError: null,
    createdAt: new Date('2026-05-22T00:00:00.000Z'),
    updatedAt: new Date('2026-05-22T00:00:00.000Z'),
    ...overrides,
  };
}

function queueReplayRows(row: {
  status?: string;
  endpointIdentityVersion?: number;
  endpointIdentityVersionCurrent?: number;
  retiredReason?: string | null;
}) {
  mockTx.$queryRaw.mockResolvedValueOnce([{ id: 'endpoint-1' }]);
  mockTx.$queryRaw.mockResolvedValueOnce([{
    endpointUrl: 'https://example.com/hook',
    endpointIdentityVersionCurrent: 1,
    targetUrl: 'https://example.com/hook',
    endpointIdentityVersion: 1,
    retiredReason: null,
    ...row,
  }]);
}

function makeDelivery(overrides: Record<string, unknown> = {}) {
  return {
    id: 'delivery-1',
    endpointId: 'endpoint-1',
    walletId: 'wallet-1',
    eventId: 'event-1',
    eventType: 'wallet.transaction.received',
    payloadProfile: 'sanctuary_wallet_event_v1',
    targetUrl: 'https://example.com/hook',
    endpointIdentityVersion: 1,
    retiredReason: null,
    eventPayload: { eventId: 'event-1' },
    requestBody: null,
    requestBodyHash: null,
    requestHeadersRedacted: null,
    status: 'pending',
    attemptCount: 0,
    attemptLeaseToken: null,
    attemptLeaseExpiresAt: null,
    nextAttemptAt: null,
    lastAttemptAt: null,
    deliveredAt: null,
    lastStatusCode: null,
    lastError: null,
    responseBodyHash: null,
    createdAt: new Date('2026-05-22T00:00:00.000Z'),
    updatedAt: new Date('2026-05-22T00:00:00.000Z'),
    ...overrides,
  };
}
