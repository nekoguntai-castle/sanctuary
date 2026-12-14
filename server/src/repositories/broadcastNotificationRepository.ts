import { randomUUID } from 'node:crypto';
import prisma, { type PrismaTxClient } from '../models/prisma';
import type { PersistedTransactionType } from '@sanctuary/shared/constants/transactions';

// Retain exhausted records for diagnosis, outside the due-time scan.
export const MAX_HANDOFF_FAILURES = 12;

export interface NotificationKey {
  txid: string;
  walletId: string;
}

export interface BroadcastAlert extends NotificationKey {
  type: PersistedTransactionType;
  amount: bigint;
  feeSats: bigint | null;
}

export type StagedBroadcastAlert = Omit<BroadcastAlert, keyof NotificationKey> & { transactionId: string };

// Only call from the ledger insert transaction, and only for insert winners.
export async function stageBroadcastAlerts(tx: PrismaTxClient, data: StagedBroadcastAlert[]) {
  if (data.length) await tx.broadcastNotification.createMany({ data });
}

export async function listDueBroadcastAlerts(now: Date) {
  const rows = await prisma.broadcastNotification.findMany({
    where: { availableAt: { lte: now } },
    select: { transaction: { select: { txid: true, walletId: true } } },
    orderBy: [{ availableAt: 'asc' }, { transactionId: 'asc' }],
    take: 50,
  });
  return rows.map(row => row.transaction);
}

export async function claimBroadcastAlert(key: NotificationKey, now: Date) {
  const leaseToken = randomUUID();
  const [alert] = await prisma.broadcastNotification.updateManyAndReturn({
    where: { transaction: key, availableAt: { lte: now } },
    data: { leaseToken, availableAt: new Date(now.getTime() + 120_000) },
  });
  if (!alert) return null;
  // The migration constrains this column to the persisted transaction types.
  return { ...alert, ...key, type: alert.type as PersistedTransactionType, leaseToken };
}

/**
 * A lease that expired with its token still set means its holder died or
 * stalled mid-handoff. Count that as a failed attempt, so a row that keeps
 * killing its worker reaches the cap instead of being retried forever. Released
 * rows stay due: one bulk update cannot apply a per-row backoff.
 */
export async function releaseExpiredBroadcastLeases(now: Date): Promise<{ exhausted: number }> {
  const expired = { leaseToken: { not: null }, availableAt: { lte: now } };
  const released = { leaseToken: null, failures: { increment: 1 } };
  // Order matters: the first statement takes capped rows out of the second's reach.
  const { count } = await prisma.broadcastNotification.updateMany({
    where: { ...expired, failures: { gte: MAX_HANDOFF_FAILURES - 1 } },
    data: { ...released, availableAt: null },
  });
  await prisma.broadcastNotification.updateMany({ where: expired, data: released });
  return { exhausted: count };
}

/** Exhausted rows have used every handoff retry and are kept for diagnosis. */
export function countExhaustedBroadcastAlerts(): Promise<number> {
  return prisma.broadcastNotification.count({ where: { availableAt: null } });
}

export async function getBroadcastAlertBacklog(): Promise<{ pending: number; exhausted: number }> {
  const [total, exhausted] = await Promise.all([
    prisma.broadcastNotification.count(),
    countExhaustedBroadcastAlerts(),
  ]);
  return { pending: total - exhausted, exhausted };
}

/** Resolves false when the lease was lost, so nothing was settled. */
export async function settleBroadcastAlert(
  transactionId: string, leaseToken: string, failures: number, delivered: boolean,
): Promise<boolean> {
  const where = { transactionId, leaseToken };
  if (delivered) {
    return (await prisma.broadcastNotification.deleteMany({ where })).count > 0;
  }
  const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(7, failures));
  const { count } = await prisma.broadcastNotification.updateMany({
    where,
    data: { leaseToken: null, availableAt: failures + 1 >= MAX_HANDOFF_FAILURES ? null : new Date(Date.now() + delay), failures: { increment: 1 } },
  });
  return count > 0;
}
