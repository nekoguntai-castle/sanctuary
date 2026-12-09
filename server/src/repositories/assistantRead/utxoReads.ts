import type { Prisma } from '../../generated/prisma/client';
import prisma from '../../models/prisma';
import { DEFAULT_CONFIRMATION_THRESHOLD } from '../../constants';
import { SystemSettingSchemas } from '../../utils/safeJson';
import { systemSettingRepository } from '../systemSettingRepository';
import { spendableUtxoWhere } from '../utxoRepository';

/**
 * UTXO state totals for the assistant and MCP read tools. "Spendable" is the
 * wallet's own definition (`spendableUtxoWhere` with the operator's
 * `confirmationThreshold`), so the summary never reports coins as spendable
 * that transaction building would refuse.
 */
export async function getUtxoSummary(walletId: string) {
  const confirmationThreshold = await systemSettingRepository.getParsed('confirmationThreshold', SystemSettingSchemas.number, DEFAULT_CONFIRMATION_THRESHOLD);
  const [total, spendable, frozen, unconfirmed, locked, spent] = await Promise.all([
    prisma.uTXO.aggregate({
      where: { walletId, spent: false },
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.uTXO.aggregate({
      where: spendableUtxoWhere(walletId, { threshold: confirmationThreshold, excludeLocked: true }),
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.uTXO.aggregate({
      where: { walletId, spent: false, frozen: true },
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.uTXO.aggregate({
      where: { walletId, spent: false, confirmations: 0 },
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.uTXO.aggregate({
      where: { walletId, spent: false, draftLock: { isNot: null } },
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.uTXO.aggregate({
      where: { walletId, spent: true },
      _count: { id: true },
      _sum: { amount: true },
    }),
  ]);

  return { total, spendable, frozen, unconfirmed, locked, spent };
}

export async function queryUtxos(where: Prisma.UTXOWhereInput, limit: number) {
  return prisma.uTXO.findMany({
    where,
    include: {
      draftLock: {
        include: {
          draft: { select: { id: true, label: true } },
        },
      },
    },
    orderBy: { amount: 'desc' },
    take: limit,
  });
}
