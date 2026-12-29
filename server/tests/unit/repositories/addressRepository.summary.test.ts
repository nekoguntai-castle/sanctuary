import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    address: {
      groupBy: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
    },
    uTXO: {
      aggregate: vi.fn(),
      groupBy: vi.fn(),
    },
    $queryRaw: vi.fn(),
  },
}));

import prisma from '../../../src/models/prisma';
import { addressRepository } from '../../../src/repositories/addressRepository';

describe('addressRepository.getAddressSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('collapses total, used, and unused counts into a single groupBy query', async () => {
    (prisma.address.groupBy as Mock).mockResolvedValue([
      { used: true, _count: { _all: 4 } },
      { used: false, _count: { _all: 6 } },
    ]);
    (prisma.uTXO.aggregate as Mock).mockResolvedValue({ _sum: { amount: 2500n } });
    (prisma.$queryRaw as Mock).mockResolvedValue([{ used: true, balance: 2500n }]);

    const summary = await addressRepository.getAddressSummary('wallet-1');

    expect(summary).toEqual({
      totalCount: 10,
      usedCount: 4,
      unusedCount: 6,
      totalBalanceResult: { _sum: { amount: 2500n } },
      usedBalances: [{ used: true, balance: 2500n }],
    });
    expect(prisma.address.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.address.groupBy).toHaveBeenCalledWith({
      by: ['used'],
      where: { walletId: 'wallet-1' },
      _count: { _all: true },
    });
    expect(prisma.address.count).not.toHaveBeenCalled();
  });

  it('defaults missing used/unused groups to zero', async () => {
    (prisma.address.groupBy as Mock).mockResolvedValue([]);
    (prisma.uTXO.aggregate as Mock).mockResolvedValue({ _sum: { amount: null } });
    (prisma.$queryRaw as Mock).mockResolvedValue([]);

    const summary = await addressRepository.getAddressSummary('wallet-empty');

    expect(summary).toEqual({
      totalCount: 0,
      usedCount: 0,
      unusedCount: 0,
      totalBalanceResult: { _sum: { amount: null } },
      usedBalances: [],
    });
  });

  it('findUtxoBalancesByAddresses returns early on empty input and uses groupBy otherwise', async () => {
    await expect(
      addressRepository.findUtxoBalancesByAddresses('wallet-456', []),
    ).resolves.toEqual([]);
    expect(prisma.uTXO.groupBy).not.toHaveBeenCalled();

    (prisma.uTXO.groupBy as Mock).mockResolvedValue([
      { address: 'bc1qaddr1', _sum: { amount: 2500n } },
      { address: 'bc1qaddr2', _sum: { amount: null } },
    ]);

    const result = await addressRepository.findUtxoBalancesByAddresses(
      'wallet-456',
      ['bc1qaddr1', 'bc1qaddr2'],
    );

    expect(result).toEqual([
      { address: 'bc1qaddr1', amount: 2500n },
      { address: 'bc1qaddr2', amount: 0n },
    ]);
    expect(prisma.uTXO.groupBy).toHaveBeenCalledWith({
      by: ['address'],
      where: {
        walletId: 'wallet-456',
        spent: false,
        address: { in: ['bc1qaddr1', 'bc1qaddr2'] },
      },
      _sum: { amount: true },
    });
  });

  it('findByAddressesForUser uses buildWalletAccessWhere so group-shared wallets are included', async () => {
    const rows = [
      { address: 'bc1qgroup', wallet: { id: 'w-group', name: 'Group Wallet' } },
    ];
    (prisma.address.findMany as Mock).mockResolvedValue(rows);

    const result = await addressRepository.findByAddressesForUser(['bc1qgroup'], 'user-1');

    expect(result).toEqual(rows);
    expect(prisma.address.findMany).toHaveBeenCalledWith({
      where: {
        address: { in: ['bc1qgroup'] },
        wallet: {
          OR: [
            { users: { some: { userId: 'user-1' } } },
            { group: { members: { some: { userId: 'user-1' } } } },
          ],
        },
      },
      select: {
        address: true,
        wallet: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  });
});
