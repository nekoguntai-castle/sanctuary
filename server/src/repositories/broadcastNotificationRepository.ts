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

export async function settleBroadcastAlert(
  transactionId: string, leaseToken: string, failures: number, delivered: boolean,
) {
  const where = { transactionId, leaseToken };
  if (delivered) {
    await prisma.broadcastNotification.deleteMany({ where });
    return;
  }
  const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(7, failures));
  await prisma.broadcastNotification.updateMany({
    where,
    data: { leaseToken: null, availableAt: failures + 1 >= MAX_HANDOFF_FAILURES ? null : new Date(Date.now() + delay), failures: { increment: 1 } },
  });
}
