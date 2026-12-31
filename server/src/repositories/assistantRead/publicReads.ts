import prisma from '../../models/prisma';
import { normalizeLegacyBitcoinNetwork } from '../../constants/bitcoinNetworks';

export async function checkDatabase(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

export async function getLatestFeeEstimate(network = 'mainnet') {
  return prisma.feeEstimate.findFirst({
    where: { network: normalizeLegacyBitcoinNetwork(network, 'mainnet') },
    orderBy: { createdAt: 'desc' },
  });
}

export async function getLatestPrice(currency: string) {
  return prisma.priceData.findFirst({
    where: { currency },
    orderBy: { createdAt: 'desc' },
  });
}
