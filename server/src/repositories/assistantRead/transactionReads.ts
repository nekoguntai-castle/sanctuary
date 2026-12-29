import type { Prisma } from '../../generated/prisma/client';
import prisma from '../../models/prisma';
import { PENDING_TRANSACTION_WHERE } from '../transactions/confirmationState';
import { LIVE_TRANSACTION_WHERE, withLiveTransactionWhere } from '../transactions/visibility';

export async function getTransactionStats(walletId: string) {
  const [typeStats, feeStats, lastTransaction] = await Promise.all([
    prisma.transaction.groupBy({
      by: ['type'],
      where: { walletId, ...LIVE_TRANSACTION_WHERE },
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.transaction.aggregate({
      where: {
        walletId,
        type: { in: ['sent', 'consolidation'] },
        fee: { gt: 0 },
        ...LIVE_TRANSACTION_WHERE,
      },
      _count: { id: true },
      _sum: { fee: true },
    }),
    prisma.transaction.findFirst({
      where: { walletId, ...LIVE_TRANSACTION_WHERE },
      orderBy: [
        { blockTime: { sort: 'desc', nulls: 'first' } },
        { createdAt: 'desc' },
        // Match recalculation's final chronological row when timestamps tie.
        { id: 'desc' },
      ],
      select: { balanceAfter: true },
    }),
  ]);

  return { typeStats, feeStats, lastTransaction };
}

const ASSISTANT_TRANSACTION_LIST_SELECT = {
  id: true,
  txid: true,
  walletId: true,
  type: true,
  amount: true,
  fee: true,
  balanceAfter: true,
  confirmations: true,
  blockHeight: true,
  blockTime: true,
  label: true,
  memo: true,
  counterpartyAddress: true,
  rbfStatus: true,
  replacedByTxid: true,
  replacementForTxid: true,
  createdAt: true,
  updatedAt: true,
  transactionLabels: { include: { label: true } },
} satisfies Prisma.TransactionSelect;

export async function findPendingTransactions(walletId: string, limit: number) {
  return prisma.transaction.findMany({
    where: {
      walletId,
      ...PENDING_TRANSACTION_WHERE,
    },
    select: ASSISTANT_TRANSACTION_LIST_SELECT,
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

export async function findWalletTransactions(
  walletId: string,
  options: { limit: number; offset?: number }
) {
  return prisma.transaction.findMany({
    where: { walletId, ...LIVE_TRANSACTION_WHERE },
    select: ASSISTANT_TRANSACTION_LIST_SELECT,
    orderBy: [{ blockTime: 'desc' }, { createdAt: 'desc' }],
    take: options.limit,
    /* v8 ignore start -- list callers provide explicit offsets */
    skip: options.offset ?? 0,
    /* v8 ignore stop */
  });
}

export async function findWalletTransactionDetail(walletId: string, txid: string) {
  // A direct txid lookup is an audit read, so replaced history remains
  // addressable even though list, aggregate, and balance reads hide it.
  return prisma.transaction.findFirst({
    where: { walletId, txid },
    include: {
      wallet: { select: { id: true, name: true, type: true, network: true } },
      address: true,
      inputs: { orderBy: { inputIndex: 'asc' } },
      outputs: { orderBy: { outputIndex: 'asc' } },
      transactionLabels: { include: { label: true } },
    },
  });
}

/** Search the live ledger; replaced audit rows are excluded from every caller filter. */
export async function queryTransactions(where: Prisma.TransactionWhereInput, limit: number) {
  return prisma.transaction.findMany({
    where: withLiveTransactionWhere(where),
    select: ASSISTANT_TRANSACTION_LIST_SELECT,
    orderBy: [{ blockTime: 'desc' }, { createdAt: 'desc' }],
    take: limit,
  });
}

export async function aggregateFees(walletId: string, cutoff: Date) {
  return prisma.transaction.aggregate({
    where: {
      walletId,
      type: { in: ['sent', 'consolidation'] },
      fee: { gt: 0 },
      blockTime: { gte: cutoff },
      ...LIVE_TRANSACTION_WHERE,
    },
    _count: { id: true },
    _sum: { fee: true },
    _avg: { fee: true },
  });
}
