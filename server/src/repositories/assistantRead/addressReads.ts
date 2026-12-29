import type { Prisma } from '../../generated/prisma/client';
import prisma from '../../models/prisma';
import { getAddressSummary as getWalletAddressSummary } from '../addressRepository';
import { LIVE_TRANSACTION_WHERE } from '../transactions/visibility';

export async function searchAddresses(where: Prisma.AddressWhereInput, limit: number) {
  return prisma.address.findMany({
    where,
    include: { addressLabels: { include: { label: true } } },
    orderBy: { index: 'asc' },
    take: limit,
  });
}

export async function getAddressSummary(walletId: string) {
  const { totalCount, usedCount, unusedCount, totalBalanceResult, usedBalances } =
    await getWalletAddressSummary(walletId);

  return {
    totalCount,
    usedCount,
    unusedCount,
    totalBalance: totalBalanceResult,
    usedBalances,
  };
}

export async function findAddressDetail(
  walletId: string,
  input: { addressId?: string; address?: string }
) {
  const address = await prisma.address.findFirst({
    where: {
      walletId,
      ...(input.addressId ? { id: input.addressId } : { address: input.address }),
    },
    include: {
      addressLabels: { include: { label: true } },
      _count: {
        select: { transactions: { where: LIVE_TRANSACTION_WHERE } },
      },
    },
  });

  if (!address) {
    return null;
  }

  const balance = await prisma.uTXO.aggregate({
    where: { walletId, address: address.address, spent: false },
    _count: { id: true },
    _sum: { amount: true },
  });

  return { address, balance };
}
