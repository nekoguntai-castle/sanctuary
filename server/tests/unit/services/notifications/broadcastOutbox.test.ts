import { beforeEach, expect, it, vi } from 'vitest';
import { mockPrismaClient, resetPrismaMocks } from '../../../mocks/prisma';
import { deliverBroadcastAlert, drainBroadcastAlerts } from '../../../../src/services/notifications/broadcastOutbox';
import { broadcastAlertsExhausted } from '../../../../src/observability/metrics';
import { getBroadcastAlertBacklog, stageBroadcastAlerts } from '../../../../src/repositories/broadcastNotificationRepository';
import type { PrismaTxClient } from '../../../../src/models/prisma';

const handoff = vi.hoisted(() => vi.fn());
const outboxLog = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../../src/utils/logger', () => ({ createLogger: () => outboxLog }));
vi.mock('../../../../src/models/prisma', () => ({ default: mockPrismaClient }));
vi.mock('../../../../src/services/notifications/dispatch', () => ({ handoffBroadcastAlert: handoff }));

const outbox = mockPrismaClient.broadcastNotification;
const key = { txid: 'a'.repeat(64), walletId: 'wallet' };
const alert = { transactionId: 'row', type: 'sent' as const, amount: 1000n, feeSats: 100n };
beforeEach(() => {
  resetPrismaMocks();
  handoff.mockReset().mockResolvedValue(true);
  outbox.count.mockResolvedValue(0);
  outbox.updateMany.mockResolvedValue({ count: 1 });
  outbox.deleteMany.mockResolvedValue({ count: 1 });
  outboxLog.error.mockClear();
  outboxLog.warn.mockClear();
});

it('stages only the new postings on the caller transaction', async () => {
  const tx = mockPrismaClient as unknown as PrismaTxClient;
  await stageBroadcastAlerts(tx, []);
  expect(outbox.createMany).not.toHaveBeenCalled();
  await stageBroadcastAlerts(tx, [alert]);
  expect(outbox.createMany).toHaveBeenCalledExactlyOnceWith({ data: [alert] });
});

it('skips a lost claim and fences acknowledgement by its lease', async () => {
  outbox.findMany.mockResolvedValue([{ transaction: key }, { transaction: { ...key, walletId: 'other' } }]);
  outbox.updateManyAndReturn.mockResolvedValueOnce([{ ...alert, failures: 0 }]);
  await drainBroadcastAlerts();
  expect(outbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { state: { in: ['due', 'backed_off'] }, leaseToken: null, availableAt: { lte: expect.any(Date) } },
    take: 50,
  }));
  expect(handoff).toHaveBeenCalledOnce();
  const claim = outbox.updateManyAndReturn.mock.calls[0][0];
  expect(claim.where).toEqual({
    transaction: key,
    state: { in: ['due', 'backed_off'] },
    leaseToken: null,
    availableAt: { lte: expect.any(Date) },
  });
  expect(claim.data.state).toBe('leased');
  expect(claim.data.leaseExpiresAt.getTime() - claim.where.availableAt.lte.getTime()).toBe(120_000);
  expect(outbox.deleteMany).toHaveBeenCalledExactlyOnceWith({
    where: { transactionId: 'row', state: 'leased', leaseToken: claim.data.leaseToken },
  });
});

it.each([false, true])('keeps unsuccessful handoff recoverable (exception %s)', async throws => {
  outbox.updateManyAndReturn.mockResolvedValueOnce([{ ...alert, failures: 8 }]);
  if (throws) handoff.mockRejectedValueOnce(new Error('offline'));
  else handoff.mockResolvedValueOnce(false);
  const start = Date.now();
  await deliverBroadcastAlert(key);
  expect(outbox.deleteMany).not.toHaveBeenCalled();
  const retry = outbox.updateMany.mock.calls[0][0];
  expect(retry.where).toEqual({
    transactionId: 'row',
    state: 'leased',
    leaseToken: outbox.updateManyAndReturn.mock.calls[0][0].data.leaseToken,
  });
  expect(retry.data).toMatchObject({
    state: 'backed_off',
    failures: { increment: 1 },
    leaseToken: null,
    leaseExpiresAt: null,
  });
  expect(retry.data.availableAt.getTime()).toBeGreaterThanOrEqual(start + 3_600_000);
  expect(retry.data.availableAt.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
});

it('retains an exhausted alert outside the automatic retry scan', async () => {
  outbox.updateManyAndReturn.mockResolvedValueOnce([{ ...alert, failures: 11 }]);
  handoff.mockResolvedValueOnce(false);
  await deliverBroadcastAlert(key);
  expect(outbox.updateMany.mock.calls[0][0].data).toEqual({
    state: 'exhausted', failures: { increment: 1 }, leaseToken: null, leaseExpiresAt: null, availableAt: null,
  });
  expect(outbox.deleteMany).not.toHaveBeenCalled();
});

it('counts a lease its holder never settled as a failure inside one transaction before reading due alerts', async () => {
  outbox.findMany.mockResolvedValue([]);
  await drainBroadcastAlerts();
  expect(mockPrismaClient.$transaction).toHaveBeenCalledTimes(1);
  const [capped, released] = outbox.updateMany.mock.calls.map(([args]) => args);
  const expired = { state: 'leased', leaseToken: { not: null }, leaseExpiresAt: { lte: expect.any(Date) } };
  expect(capped).toEqual({
    where: { ...expired, failures: { gte: 11 } },
    data: { state: 'exhausted', leaseToken: null, leaseExpiresAt: null, failures: { increment: 1 }, availableAt: null },
  });
  expect(released).toEqual({
    where: expired,
    data: { state: 'due', leaseToken: null, leaseExpiresAt: null, availableAt: expect.any(Date), failures: { increment: 1 } },
  });
  expect(outbox.updateMany.mock.invocationCallOrder[1]).toBeLessThan(outbox.findMany.mock.invocationCallOrder[0]);
  expect(outbox.findMany.mock.calls[0][0].where.availableAt.lte).toBe(released.where.leaseExpiresAt.lte);
});

it('reports the exhausted backlog and logs leases abandoned at the cap', async () => {
  outbox.findMany.mockResolvedValue([]);
  outbox.updateMany.mockResolvedValueOnce({ count: 2 });
  outbox.count.mockResolvedValueOnce(3);
  await expect(drainBroadcastAlerts()).resolves.toEqual({ due: 0, exhausted: 3 });
  expect(outbox.count).toHaveBeenCalledExactlyOnceWith({ where: { state: 'exhausted' } });
  expect((await broadcastAlertsExhausted.get()).values[0].value).toBe(3);
  expect(outboxLog.error).toHaveBeenCalledExactlyOnceWith('Broadcast alert handoff exhausted', { abandonedLeases: 2 });

  outbox.updateMany.mockResolvedValue({ count: 0 });
  await drainBroadcastAlerts();
  expect(outboxLog.error).toHaveBeenCalledOnce();
});

it('splits the backlog into due, leased, backedOff, abandoned, exhausted, and pending alerts', async () => {
  outbox.count
    .mockResolvedValueOnce(1) // due
    .mockResolvedValueOnce(2) // leased
    .mockResolvedValueOnce(3) // backedOff
    .mockResolvedValueOnce(4) // abandoned
    .mockResolvedValueOnce(5); // exhausted
  const now = new Date('2026-12-30T12:00:00.000Z');
  await expect(getBroadcastAlertBacklog(now)).resolves.toEqual({
    due: 1,
    leased: 2,
    backedOff: 3,
    abandoned: 4,
    exhausted: 5,
    pending: 10,
  });
  expect(outbox.count).toHaveBeenNthCalledWith(1, {
    where: { state: { in: ['due', 'backed_off'] }, leaseToken: null, availableAt: { lte: now } },
  });
  expect(outbox.count).toHaveBeenNthCalledWith(2, { where: { state: 'leased', leaseExpiresAt: { gt: now } } });
  expect(outbox.count).toHaveBeenNthCalledWith(3, {
    where: { state: 'backed_off', leaseToken: null, availableAt: { gt: now } },
  });
  expect(outbox.count).toHaveBeenNthCalledWith(4, { where: { state: 'leased', leaseExpiresAt: { lte: now } } });
  expect(outbox.count).toHaveBeenNthCalledWith(5, { where: { state: 'exhausted' } });
});

it.each([true, false])('says so when a handoff outlives its lease (delivered %s)', async delivered => {
  outbox.updateManyAndReturn.mockResolvedValueOnce([{ ...alert, failures: 11 }]);
  handoff.mockResolvedValueOnce(delivered);
  outbox.deleteMany.mockResolvedValueOnce({ count: 0 });
  outbox.updateMany.mockResolvedValueOnce({ count: 0 });
  await deliverBroadcastAlert(key);
  expect(outboxLog.warn).toHaveBeenCalledExactlyOnceWith('Broadcast alert lease lost before settlement', { delivered });
  expect(outboxLog.error).not.toHaveBeenCalled();
});

it('survives an unavailable database without handing off an unclaimed payment', async () => {
  outbox.updateManyAndReturn.mockRejectedValueOnce(new Error('offline'));
  await expect(deliverBroadcastAlert(key)).resolves.toBeUndefined();
  expect(handoff).not.toHaveBeenCalled();
});
