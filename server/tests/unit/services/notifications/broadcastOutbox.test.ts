import { beforeEach, expect, it, vi } from 'vitest';
import { mockPrismaClient, resetPrismaMocks } from '../../../mocks/prisma';
import { deliverBroadcastAlert, drainBroadcastAlerts } from '../../../../src/services/notifications/broadcastOutbox';
import { stageBroadcastAlerts } from '../../../../src/repositories/broadcastNotificationRepository';
import type { PrismaTxClient } from '../../../../src/models/prisma';

const handoff = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/models/prisma', () => ({ default: mockPrismaClient }));
vi.mock('../../../../src/services/notifications/dispatch', () => ({ handoffBroadcastAlert: handoff }));

const outbox = mockPrismaClient.broadcastNotification;
const key = { txid: 'a'.repeat(64), walletId: 'wallet' };
const alert = { transactionId: 'row', type: 'sent' as const, amount: 1000n, feeSats: 100n };
beforeEach(() => {
  resetPrismaMocks();
  handoff.mockReset().mockResolvedValue(true);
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
  expect(outbox.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
  expect(handoff).toHaveBeenCalledOnce();
  const claim = outbox.updateManyAndReturn.mock.calls[0][0];
  expect(claim.where).toEqual({ transaction: key, availableAt: { lte: expect.any(Date) } });
  expect(claim.data.availableAt.getTime() - claim.where.availableAt.lte.getTime()).toBe(120_000);
  expect(outbox.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { transactionId: 'row', leaseToken: claim.data.leaseToken } });
});

it.each([false, true])('keeps unsuccessful handoff recoverable (exception %s)', async throws => {
  outbox.updateManyAndReturn.mockResolvedValueOnce([{ ...alert, failures: 8 }]);
  if (throws) handoff.mockRejectedValueOnce(new Error('offline'));
  else handoff.mockResolvedValueOnce(false);
  const start = Date.now();
  await deliverBroadcastAlert(key);
  expect(outbox.deleteMany).not.toHaveBeenCalled();
  const retry = outbox.updateMany.mock.calls[0][0];
  expect(retry.where).toEqual({ transactionId: 'row', leaseToken: outbox.updateManyAndReturn.mock.calls[0][0].data.leaseToken });
  expect(retry.data).toMatchObject({ failures: { increment: 1 }, leaseToken: null });
  expect(retry.data.availableAt.getTime()).toBeGreaterThanOrEqual(start + 3_600_000);
  expect(retry.data.availableAt.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
});

it('retains an exhausted alert outside the automatic retry scan', async () => {
  outbox.updateManyAndReturn.mockResolvedValueOnce([{ ...alert, failures: 11 }]);
  handoff.mockResolvedValueOnce(false);
  await deliverBroadcastAlert(key);
  expect(outbox.updateMany.mock.calls[0][0].data).toEqual({
    failures: { increment: 1 }, leaseToken: null, availableAt: null,
  });
  expect(outbox.deleteMany).not.toHaveBeenCalled();
});

it('survives an unavailable database without handing off an unclaimed payment', async () => {
  outbox.updateManyAndReturn.mockRejectedValueOnce(new Error('offline'));
  await expect(deliverBroadcastAlert(key)).resolves.toBeUndefined();
  expect(handoff).not.toHaveBeenCalled();
});
