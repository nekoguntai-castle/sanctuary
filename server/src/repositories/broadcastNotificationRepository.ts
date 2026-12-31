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
    where: { state: { in: ['due', 'backed_off'] }, leaseToken: null, availableAt: { lte: now } },
    select: { transaction: { select: { txid: true, walletId: true } } },
    orderBy: [{ availableAt: 'asc' }, { transactionId: 'asc' }],
    take: 50,
  });
  return rows.map(row => row.transaction);
}

export async function claimBroadcastAlert(key: NotificationKey, now: Date) {
  const leaseToken = randomUUID();
  const [alert] = await prisma.broadcastNotification.updateManyAndReturn({
    where: { transaction: key, state: { in: ['due', 'backed_off'] }, leaseToken: null, availableAt: { lte: now } },
    data: { state: 'leased', leaseToken, leaseExpiresAt: new Date(now.getTime() + 120_000) },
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
  const expired = { state: 'leased', leaseToken: { not: null }, leaseExpiresAt: { lte: now } };
  const released = { leaseToken: null, leaseExpiresAt: null, failures: { increment: 1 } };
  return prisma.$transaction(async tx => {
    // Order matters: the first statement takes capped rows out of the second's reach.
    const { count } = await tx.broadcastNotification.updateMany({
      where: { ...expired, failures: { gte: MAX_HANDOFF_FAILURES - 1 } },
      data: { ...released, state: 'exhausted', availableAt: null },
    });
    await tx.broadcastNotification.updateMany({
      where: expired,
      data: { ...released, state: 'due', availableAt: now },
    });
    return { exhausted: count };
  });
}

/** Exhausted rows have used every handoff retry and are kept for diagnosis. */
export function countExhaustedBroadcastAlerts(): Promise<number> {
  return prisma.broadcastNotification.count({ where: { state: 'exhausted' } });
}

export type BroadcastAlertBacklog = {
  due: number;
  leased: number;
  backedOff: number;
  abandoned: number;
  exhausted: number;
  pending: number;
};

export async function getBroadcastAlertBacklog(now = new Date()): Promise<BroadcastAlertBacklog> {
  const [due, leased, backedOff, abandoned, exhausted] = await Promise.all([
    prisma.broadcastNotification.count({
      where: { state: { in: ['due', 'backed_off'] }, leaseToken: null, availableAt: { lte: now } },
    }),
    prisma.broadcastNotification.count({ where: { state: 'leased', leaseExpiresAt: { gt: now } } }),
    prisma.broadcastNotification.count({
      where: { state: 'backed_off', leaseToken: null, availableAt: { gt: now } },
    }),
    prisma.broadcastNotification.count({ where: { state: 'leased', leaseExpiresAt: { lte: now } } }),
    countExhaustedBroadcastAlerts(),
  ]);
  return {
    due,
    leased,
    backedOff,
    abandoned,
    exhausted,
    pending: due + leased + backedOff + abandoned,
  };
}

/** Resolves false when the lease was lost, so nothing was settled. */
export async function settleBroadcastAlert(
  transactionId: string, leaseToken: string, failures: number, delivered: boolean,
): Promise<boolean> {
  const where = { transactionId, state: 'leased', leaseToken };
  if (delivered) {
    return (await prisma.broadcastNotification.deleteMany({ where })).count > 0;
  }
  const exhausted = failures + 1 >= MAX_HANDOFF_FAILURES;
  const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(7, failures));
  const { count } = await prisma.broadcastNotification.updateMany({
    where,
    data: {
      state: exhausted ? 'exhausted' : 'backed_off',
      leaseToken: null,
      leaseExpiresAt: null,
      availableAt: exhausted ? null : new Date(Date.now() + delay),
      failures: { increment: 1 },
    },
  });
  return count > 0;
}
