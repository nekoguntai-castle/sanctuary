/**
 * UTXO Repository Tests
 *
 * Tests for UTXO data access layer operations including
 * balance calculations, UTXO queries, and marking spent.
 */

import { vi, Mock } from 'vitest';

// Mock Prisma before importing repository
vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    uTXO: {
      aggregate: vi.fn(),
      groupBy: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));

import prisma from '../../../src/models/prisma';
import { Prisma } from '../../../src/generated/prisma/client';
import {
  isSpendableUtxo,
  spendableUtxoWhere,
  utxoRepository,
  type SpendableUtxoOptions,
} from '../../../src/repositories/utxoRepository';

/** $queryRaw is a tagged template: rebuild the flattened Sql from (strings, ...values). */
function flattenRaw(callIndex: number): { text: string; values: unknown[] } {
  const [strings, ...vals] = (prisma.$queryRaw as Mock).mock.calls[callIndex];
  const sql = Prisma.sql(strings, ...vals);
  return { text: sql.text, values: sql.values };
}

describe('UTXO Repository', () => {
  const mockUtxo = {
    id: 'utxo-123',
    walletId: 'wallet-456',
    txid: 'abc123def456',
    vout: 0,
    amount: BigInt(100000),
    spent: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getUnspentBalance', () => {
    it('should return total unspent balance for wallet', async () => {
      (prisma.uTXO.aggregate as Mock).mockResolvedValue({
        _sum: { amount: BigInt(500000) },
      });

      const balance = await utxoRepository.getUnspentBalance('wallet-456');

      expect(balance).toBe(BigInt(500000));
      expect(prisma.uTXO.aggregate).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: false },
        _sum: { amount: true },
      });
    });

    it('should return 0 when no unspent UTXOs', async () => {
      (prisma.uTXO.aggregate as Mock).mockResolvedValue({
        _sum: { amount: null },
      });

      const balance = await utxoRepository.getUnspentBalance('empty-wallet');

      expect(balance).toBe(BigInt(0));
    });
  });

  describe('getUnspentBalanceForWallets', () => {
    it('should return balance map for multiple wallets', async () => {
      (prisma.uTXO.groupBy as Mock).mockResolvedValue([
        { walletId: 'wallet-1', _sum: { amount: BigInt(100000) } },
        { walletId: 'wallet-2', _sum: { amount: BigInt(200000) } },
      ]);

      const balances = await utxoRepository.getUnspentBalanceForWallets(['wallet-1', 'wallet-2', 'wallet-3']);

      expect(balances.get('wallet-1')).toBe(BigInt(100000));
      expect(balances.get('wallet-2')).toBe(BigInt(200000));
      expect(balances.has('wallet-3')).toBe(false);
      expect(prisma.uTXO.groupBy).toHaveBeenCalledWith({
        by: ['walletId'],
        where: { walletId: { in: ['wallet-1', 'wallet-2', 'wallet-3'] }, spent: false },
        _sum: { amount: true },
      });
    });

    it('should return empty map when no wallets have UTXOs', async () => {
      (prisma.uTXO.groupBy as Mock).mockResolvedValue([]);

      const balances = await utxoRepository.getUnspentBalanceForWallets(['wallet-1']);

      expect(balances.size).toBe(0);
    });

    it('should handle null amounts in group results', async () => {
      (prisma.uTXO.groupBy as Mock).mockResolvedValue([
        { walletId: 'wallet-1', _sum: { amount: null } },
      ]);

      const balances = await utxoRepository.getUnspentBalanceForWallets(['wallet-1']);

      expect(balances.get('wallet-1')).toBe(BigInt(0));
    });
  });

  describe('findByWalletId', () => {
    it('should find all UTXOs for wallet', async () => {
      const utxos = [mockUtxo, { ...mockUtxo, id: 'utxo-456', vout: 1 }];
      (prisma.uTXO.findMany as Mock).mockResolvedValue(utxos);

      const result = await utxoRepository.findByWalletId('wallet-456');

      expect(result).toHaveLength(2);
      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456' },
        skip: undefined,
        take: undefined,
        orderBy: { amount: 'desc' },
      });
    });

    it('should filter by spent flag', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([mockUtxo]);

      await utxoRepository.findByWalletId('wallet-456', { spent: false });

      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: false },
        skip: undefined,
        take: undefined,
        orderBy: { amount: 'desc' },
      });
    });

    it('should support pagination', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([mockUtxo]);

      await utxoRepository.findByWalletId('wallet-456', { skip: 10, take: 20 });

      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456' },
        skip: 10,
        take: 20,
        orderBy: { amount: 'desc' },
      });
    });

    it('should filter spent UTXOs', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([{ ...mockUtxo, spent: true }]);

      await utxoRepository.findByWalletId('wallet-456', { spent: true });

      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: true },
        skip: undefined,
        take: undefined,
        orderBy: { amount: 'desc' },
      });
    });
  });

  describe('findUnspent', () => {
    it('should find all unspent UTXOs for wallet', async () => {
      const utxos = [mockUtxo, { ...mockUtxo, id: 'utxo-456' }];
      (prisma.uTXO.findMany as Mock).mockResolvedValue(utxos);

      const result = await utxoRepository.findUnspent('wallet-456');

      expect(result).toHaveLength(2);
      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: false },
        orderBy: { amount: 'desc' },
      });
    });

    it('should return empty array when no unspent UTXOs', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([]);

      const result = await utxoRepository.findUnspent('wallet-456');

      expect(result).toEqual([]);
    });

    it('should exclude frozen UTXOs when excludeFrozen is true', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([mockUtxo]);

      await utxoRepository.findUnspent('wallet-456', { excludeFrozen: true });

      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: false, frozen: false },
        orderBy: { amount: 'desc' },
      });
    });
  });

  describe('markAsSpent', () => {
    it('should mark UTXO as spent', async () => {
      const spentUtxo = { ...mockUtxo, spent: true };
      (prisma.uTXO.update as Mock).mockResolvedValue(spentUtxo);

      const result = await utxoRepository.markAsSpent('wallet-456', 'abc123def456', 0);

      expect(result?.spent).toBe(true);
      expect(prisma.uTXO.update).toHaveBeenCalledWith({
        where: { walletId_txid_vout: { walletId: 'wallet-456', txid: 'abc123def456', vout: 0 } },
        data: { spent: true },
      });
    });

    it('should return null when UTXO not found', async () => {
      (prisma.uTXO.update as Mock).mockRejectedValue(new Error('Record not found'));

      const result = await utxoRepository.markAsSpent('wallet-456', 'nonexistent', 0);

      expect(result).toBeNull();
    });
  });

  describe('sync transaction client plumbing', () => {
    it('uses the supplied client for bulk spent, create, and chunked SQL batch updates', async () => {
      (prisma.uTXO.updateMany as Mock).mockResolvedValue({ count: 2 });
      (prisma.uTXO.createMany as Mock).mockResolvedValue({ count: 1 });
      (prisma.$executeRaw as Mock).mockResolvedValue(2);

      await expect(utxoRepository.markManyAsSpent(
        ['utxo-1', 'utxo-2'],
        prisma as never,
      )).resolves.toBe(2);
      await expect(utxoRepository.createMany([{
        walletId: 'wallet-456',
        txid: 'abc123def456',
        vout: 0,
        address: 'bc1qaddress',
        amount: BigInt(100000),
        scriptPubKey: '0014',
        confirmations: 1,
        blockHeight: 1,
        spent: false,
      }], { skipDuplicates: true }, prisma as never)).resolves.toEqual({ count: 1 });
      await utxoRepository.batchUpdateByIds(
        [
          { id: 'utxo-1', data: { confirmations: 2, blockHeight: 800000, spent: true, frozen: false } },
          { id: 'utxo-2', data: { confirmations: 0, blockHeight: null } },
        ],
        100,
        prisma as never,
      );

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.uTXO.update).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const [sql] = (prisma.$executeRaw as Mock).mock.calls[0];
      expect(sql.text).toContain('UPDATE "utxos" AS u');
      expect(sql.text).toContain('FROM (VALUES');
      expect(sql.text).toContain('WHERE u."id" = v."id"');
      expect(sql.values).toEqual([
        'utxo-1', true, 2, true, 800000, true, true, true, false,
        'utxo-2', true, 0, true, null, false, null, false, null,
      ]);
    });

    it('supports sparse field updates and rejects unsupported fields in SQL batchUpdateByIds', async () => {
      (prisma.$executeRaw as Mock).mockResolvedValue(1);

      await utxoRepository.batchUpdateByIds(
        [{ id: 'utxo-sparse', data: { spent: false } }],
        100,
        prisma as never,
      );

      const [sql] = (prisma.$executeRaw as Mock).mock.calls[0];
      expect(sql.values).toEqual([
        'utxo-sparse', false, null, false, null, true, false, false, null,
      ]);

      await expect(
        utxoRepository.batchUpdateByIds(
          [{ id: 'utxo-bad', data: { walletId: 'other-wallet' } }],
          100,
          prisma as never,
        )
      ).rejects.toThrow('Unsupported UTXO batch-update field: walletId');
    });

    it('uses prisma.$transaction with per-row updates when no client is supplied to batchUpdateByIds', async () => {
      (prisma.$transaction as Mock).mockImplementation(ops => Promise.all(ops));
      (prisma.uTXO.update as Mock).mockResolvedValue(mockUtxo);

      await utxoRepository.batchUpdateByIds(
        [{ id: 'utxo-1', data: { confirmations: 3 } }],
        100,
      );

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.uTXO.update).toHaveBeenCalledWith({
        where: { id: 'utxo-1' },
        data: { confirmations: 3 },
      });
    });
  });

  describe('restoreUnspentByIds', () => {
    it('guards each restore write to rows still spent: true and sums the applied counts, chunked by batchSize', async () => {
      (prisma.$transaction as Mock).mockImplementation(ops => Promise.all(ops));
      (prisma.uTXO.updateMany as Mock)
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });

      const restored = await utxoRepository.restoreUnspentByIds([
        { id: 'utxo-1', confirmations: 6, blockHeight: 799995 },
        { id: 'utxo-2', confirmations: 0, blockHeight: null },
        { id: 'utxo-3', confirmations: 2, blockHeight: 800001 },
      ], 2);

      expect(restored).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(prisma.uTXO.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'utxo-1', spent: true },
        data: { confirmations: 6, blockHeight: 799995, spent: false },
      });
      expect(prisma.uTXO.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'utxo-2', spent: true },
        data: { confirmations: 0, blockHeight: null, spent: false },
      });
      expect(prisma.uTXO.updateMany).toHaveBeenNthCalledWith(3, {
        where: { id: 'utxo-3', spent: true },
        data: { confirmations: 2, blockHeight: 800001, spent: false },
      });
    });

    it('uses a single chunked guarded SQL UPDATE RETURNING query when a transaction client is supplied', async () => {
      (prisma.$queryRaw as Mock).mockResolvedValue([{ id: 'utxo-4' }]);

      const restored = await utxoRepository.restoreUnspentByIds(
        [
          { id: 'utxo-4', confirmations: 1, blockHeight: 800000 },
          { id: 'utxo-5', confirmations: 0, blockHeight: null },
        ],
        100,
        prisma as never,
      );

      expect(restored).toBe(1);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.uTXO.updateMany).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const [sql] = (prisma.$queryRaw as Mock).mock.calls[0];
      expect(sql.text).toContain('UPDATE "utxos" AS u');
      expect(sql.text).toContain('AND u."spent" = true');
      expect(sql.text).toContain('RETURNING u."id"');
      expect(sql.values).toEqual(['utxo-4', 1, 800000, 'utxo-5', 0, null]);
    });

    it('returns 0 for an empty restore list without calling updateMany or $transaction', async () => {
      const restored = await utxoRepository.restoreUnspentByIds([], 100);

      expect(restored).toBe(0);
      expect(prisma.uTXO.updateMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('deleteByWalletId', () => {
    it('should delete all UTXOs for wallet', async () => {
      (prisma.uTXO.deleteMany as Mock).mockResolvedValue({ count: 50 });

      const count = await utxoRepository.deleteByWalletId('wallet-456');

      expect(count).toBe(50);
      expect(prisma.uTXO.deleteMany).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456' },
      });
    });

    it('should return 0 when no UTXOs to delete', async () => {
      (prisma.uTXO.deleteMany as Mock).mockResolvedValue({ count: 0 });

      const count = await utxoRepository.deleteByWalletId('empty-wallet');

      expect(count).toBe(0);
    });
  });

  describe('deleteByWalletIds', () => {
    it('should delete UTXOs for multiple wallets', async () => {
      (prisma.uTXO.deleteMany as Mock).mockResolvedValue({ count: 150 });

      const count = await utxoRepository.deleteByWalletIds(['wallet-1', 'wallet-2', 'wallet-3']);

      expect(count).toBe(150);
      expect(prisma.uTXO.deleteMany).toHaveBeenCalledWith({
        where: { walletId: { in: ['wallet-1', 'wallet-2', 'wallet-3'] } },
      });
    });
  });

  describe('countByWalletId', () => {
    it('should count all UTXOs', async () => {
      (prisma.uTXO.count as Mock).mockResolvedValue(100);

      const count = await utxoRepository.countByWalletId('wallet-456');

      expect(count).toBe(100);
      expect(prisma.uTXO.count).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456' },
      });
    });

    it('should count spent UTXOs', async () => {
      (prisma.uTXO.count as Mock).mockResolvedValue(25);

      const count = await utxoRepository.countByWalletId('wallet-456', { spent: true });

      expect(count).toBe(25);
      expect(prisma.uTXO.count).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: true },
      });
    });

    it('should count unspent UTXOs', async () => {
      (prisma.uTXO.count as Mock).mockResolvedValue(75);

      const count = await utxoRepository.countByWalletId('wallet-456', { spent: false });

      expect(count).toBe(75);
      expect(prisma.uTXO.count).toHaveBeenCalledWith({
        where: { walletId: 'wallet-456', spent: false },
      });
    });
  });

  describe('findByIdWithAccess', () => {
    it('should return UTXO when user has wallet access', async () => {
      (prisma.uTXO.findFirst as Mock).mockResolvedValue(mockUtxo);

      const result = await utxoRepository.findByIdWithAccess('utxo-123', 'user-456');

      expect(result).toEqual(mockUtxo);
      expect(prisma.uTXO.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'utxo-123',
          wallet: {
            OR: [
              { users: { some: { userId: 'user-456' } } },
              { group: { members: { some: { userId: 'user-456' } } } },
            ],
          },
        },
      });
    });

    it('should return null when user lacks access', async () => {
      (prisma.uTXO.findFirst as Mock).mockResolvedValue(null);

      const result = await utxoRepository.findByIdWithAccess('utxo-123', 'other-user');

      expect(result).toBeNull();
    });
  });

  describe('findUnspentWithDraftLocks', () => {
    it('orders by amount then id so skip/take pages never overlap on ties', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([]);

      await utxoRepository.findUnspentWithDraftLocks('wallet-456', { take: 10, skip: 20 });

      expect(prisma.uTXO.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { walletId: 'wallet-456', spent: false },
          orderBy: [{ amount: 'desc' }, { id: 'desc' }],
          take: 10,
          skip: 20,
        }),
      );
    });
  });

  describe('findByOutpointsForWallet', () => {
    it('should find exact wallet UTXOs with draft lock state', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([
        {
          id: 'utxo-1',
          txid: 'txid-1',
          vout: 0,
          address: 'tb1qfunding',
          amount: BigInt(100000),
          spent: false,
          frozen: false,
          draftLock: null,
        },
      ]);

      const result = await utxoRepository.findByOutpointsForWallet('wallet-456', [
        { txid: 'txid-1', vout: 0 },
        { txid: 'txid-2', vout: 1 },
      ]);

      expect(result).toHaveLength(1);
      expect(prisma.uTXO.findMany).toHaveBeenCalledWith({
        where: {
          walletId: 'wallet-456',
          OR: [
            { txid: 'txid-1', vout: 0 },
            { txid: 'txid-2', vout: 1 },
          ],
        },
        select: {
          id: true,
          txid: true,
          vout: true,
          address: true,
          amount: true,
          spent: true,
          frozen: true,
          scriptPubKey: true,
          draftLock: {
            select: {
              draftId: true,
            },
          },
        },
      });
    });

    it('should not query Prisma for an empty outpoint list', async () => {
      const result = await utxoRepository.findByOutpointsForWallet('wallet-456', []);

      expect(result).toEqual([]);
      expect(prisma.uTXO.findMany).not.toHaveBeenCalled();
    });
  });

  describe('findByOutpoint', () => {
    it('should look up an outpoint within a wallet scope', async () => {
      (prisma.uTXO.findUnique as Mock).mockResolvedValue(mockUtxo);

      const result = await utxoRepository.findByOutpoint('wallet-456', 'abc123def456', 0);

      expect(result).toEqual(mockUtxo);
      expect(prisma.uTXO.findUnique).toHaveBeenCalledWith({
        where: {
          walletId_txid_vout: {
            walletId: 'wallet-456',
            txid: 'abc123def456',
            vout: 0,
          },
        },
      });
    });
  });

  describe('findLargestSpendableByTxid', () => {
    it('finds the largest unspent, unfrozen, unlocked output of a txid ordered by amount desc', async () => {
      (prisma.uTXO.findFirst as Mock).mockResolvedValue(mockUtxo);

      const result = await utxoRepository.findLargestSpendableByTxid('wallet-456', 'abc123def456');

      expect(result).toEqual(mockUtxo);
      expect(prisma.uTXO.findFirst).toHaveBeenCalledWith({
        where: {
          walletId: 'wallet-456',
          txid: 'abc123def456',
          spent: false,
          frozen: false,
          draftLock: null,
        },
        orderBy: { amount: 'desc' },
      });
    });

    it('returns null when no spendable output of the txid exists', async () => {
      (prisma.uTXO.findFirst as Mock).mockResolvedValue(null);

      const result = await utxoRepository.findLargestSpendableByTxid('wallet-456', 'abc123def456');

      expect(result).toBeNull();
    });
  });

  describe('spendable UTXO contract', () => {
    type Row = { spent: boolean; frozen: boolean; confirmations: number; draftLock: { draftId: string } | null };

    /** Evaluate the where-clause terms the builder can emit against one row. */
    const matchesWhere = (row: Row, where: ReturnType<typeof spendableUtxoWhere>): boolean => {
      const { walletId: _walletId, spent, frozen, confirmations, draftLock, ...rest } = where;
      expect(rest).toEqual({});
      if (row.spent !== spent || row.frozen !== frozen) return false;
      if (confirmations !== undefined && !(row.confirmations >= (confirmations as { gte: number }).gte)) return false;
      return !('draftLock' in where) || (draftLock === null && row.draftLock === null);
    };

    const rows: Row[] = [true, false].flatMap(spent => [true, false].flatMap(frozen =>
      [0, 1, 2, 6].flatMap(confirmations => [null, { draftId: 'draft-1' }].map(draftLock => ({
        spent, frozen, confirmations, draftLock,
      })))));
    const optionSets: SpendableUtxoOptions[] = [undefined, 0, 1, 3].flatMap(threshold =>
      [true, false].map(excludeLocked => ({ threshold, excludeLocked })));

    it('answers the same through the where builder and the row predicate', () => {
      for (const options of optionSets) {
        const where = spendableUtxoWhere('wallet-456', options);
        for (const row of rows) {
          expect(isSpendableUtxo(row, options), JSON.stringify({ row, options }))
            .toBe(matchesWhere(row, where));
        }
      }
    });

    it('treats the threshold as inclusive and optional', () => {
      const coin = { spent: false, frozen: false, confirmations: 2, draftLock: null };
      expect(isSpendableUtxo(coin, { threshold: 2, excludeLocked: true })).toBe(true);
      expect(isSpendableUtxo(coin, { threshold: 3, excludeLocked: true })).toBe(false);
      expect(isSpendableUtxo({ ...coin, confirmations: 0 }, { excludeLocked: true })).toBe(true);
      expect(isSpendableUtxo({ ...coin, confirmations: Number.NaN }, { threshold: 1, excludeLocked: true })).toBe(false);
      // A row loaded without the relation counts as unlocked, like the listing's rows.
      expect(isSpendableUtxo({ spent: false, frozen: false, confirmations: 2 }, { threshold: 1, excludeLocked: true })).toBe(true);
    });

    it('builds the transaction-building query from the same contract', async () => {
      (prisma.uTXO.findMany as Mock).mockResolvedValue([]);

      await utxoRepository.findAvailableForSpending('wallet-456', { minConfirmations: 3, excludeDraftLocked: true });
      expect(prisma.uTXO.findMany).toHaveBeenLastCalledWith({
        where: { walletId: 'wallet-456', spent: false, frozen: false, confirmations: { gte: 3 }, draftLock: null },
        orderBy: { amount: 'desc' },
      });

      await utxoRepository.findAvailableForSpending('wallet-456', { minConfirmations: 0 });
      expect(prisma.uTXO.findMany).toHaveBeenLastCalledWith({
        where: { walletId: 'wallet-456', spent: false, frozen: false, confirmations: { gte: 0 } },
        orderBy: { amount: 'desc' },
      });

      await utxoRepository.findAvailableForSpending('wallet-456');
      expect(prisma.uTXO.findMany).toHaveBeenLastCalledWith({
        where: { walletId: 'wallet-456', spent: false, frozen: false },
        orderBy: { amount: 'desc' },
      });
    });
  });

  describe('getConfirmedUnconfirmedBalance', () => {
    it('should return confirmed and unconfirmed balances separately using confirmations', async () => {
      (prisma.uTXO.aggregate as Mock)
        .mockResolvedValueOnce({ _sum: { amount: BigInt(300000) } })
        .mockResolvedValueOnce({ _sum: { amount: BigInt(50000) } });

      const result = await utxoRepository.getConfirmedUnconfirmedBalance('wallet-456');

      expect(result).toEqual({ confirmed: 300000, unconfirmed: 50000 });
      expect(prisma.uTXO.aggregate).toHaveBeenNthCalledWith(1, {
        where: { walletId: 'wallet-456', spent: false, confirmations: { gt: 0 } },
        _sum: { amount: true },
      });
      expect(prisma.uTXO.aggregate).toHaveBeenNthCalledWith(2, {
        where: { walletId: 'wallet-456', spent: false, confirmations: 0 },
        _sum: { amount: true },
      });
    });

    it('should return zeros when no UTXOs exist', async () => {
      (prisma.uTXO.aggregate as Mock)
        .mockResolvedValueOnce({ _sum: { amount: null } })
        .mockResolvedValueOnce({ _sum: { amount: null } });

      const result = await utxoRepository.getConfirmedUnconfirmedBalance('empty-wallet');

      expect(result).toEqual({ confirmed: 0, unconfirmed: 0 });
    });
  });

  describe('freezeIfUnspentAndUnlocked', () => {
    it('freezes an unspent, unlocked UTXO and returns the updated record', async () => {
      const frozenUtxo = { ...mockUtxo, frozen: true };
      (prisma.uTXO.updateMany as Mock).mockResolvedValue({ count: 1 });
      (prisma.uTXO.findUnique as Mock).mockResolvedValue(frozenUtxo);

      const result = await utxoRepository.freezeIfUnspentAndUnlocked('utxo-123');

      expect(result).toEqual(frozenUtxo);
      expect(prisma.uTXO.updateMany).toHaveBeenCalledWith({
        where: { id: 'utxo-123', spent: false, draftLock: null },
        data: { frozen: true },
      });
      expect(prisma.uTXO.findUnique).toHaveBeenCalledWith({
        where: { id: 'utxo-123' },
      });
    });

    it('returns null when the UTXO is spent or locked by a draft', async () => {
      (prisma.uTXO.updateMany as Mock).mockResolvedValue({ count: 0 });

      const result = await utxoRepository.freezeIfUnspentAndUnlocked('utxo-123');

      expect(result).toBeNull();
      expect(prisma.uTXO.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('aggregateUnspentByConfirmationTime', () => {
    const t1 = new Date('2026-01-01T00:00:00Z');
    const t2 = new Date('2026-02-01T00:00:00Z');
    const lastCall = () => flattenRaw(0);

    beforeEach(() => {
      (prisma.$queryRaw as Mock).mockReset();
    });

    it('returns zero when the aggregate row is missing', async () => {
      (prisma.$queryRaw as Mock).mockResolvedValue([]);
      const r = await utxoRepository.aggregateUnspentByConfirmationTime('w1', { includeUnconfirmed: true });
      expect(r).toEqual({ count: 0, sumSats: BigInt(0) });
    });

    it('treats a null sum as zero and parses text sums to bigint', async () => {
      (prisma.$queryRaw as Mock).mockResolvedValueOnce([{ count: 0, sum: null }]);
      expect(await utxoRepository.aggregateUnspentByConfirmationTime('w1', { includeUnconfirmed: false }))
        .toEqual({ count: 0, sumSats: BigInt(0) });
      (prisma.$queryRaw as Mock).mockResolvedValueOnce([{ count: 2, sum: '9007199254740993' }]);
      expect(await utxoRepository.aggregateUnspentByConfirmationTime('w1', { includeUnconfirmed: false }))
        .toEqual({ count: 2, sumSats: BigInt('9007199254740993') });
    });

    it('puts the live-ledger rule in the join and binds the wallet id', async () => {
      (prisma.$queryRaw as Mock).mockResolvedValue([{ count: 1, sum: '5' }]);
      await utxoRepository.aggregateUnspentByConfirmationTime('w1', { includeUnconfirmed: false });
      const { text, values } = lastCall();
      expect(text).toMatch(/LEFT JOIN "transactions" t[\s\S]*t\."rbfStatus" <> 'replaced'[\s\S]*WHERE/);
      expect(text).toContain('t."blockTime" IS NOT NULL');
      expect(values).toEqual(['w1']);
    });

    it.each([
      ['confirmedBefore', { confirmedBefore: t1 }, 't."blockTime" <= $2', [t1]],
      ['confirmedAfter', { confirmedAfter: t1 }, 't."blockTime" > $2', [t1]],
      ['from', { from: t1 }, 't."blockTime" >= $2', [t1]],
      ['to', { to: t2 }, 't."blockTime" < $2', [t2]],
      ['from+to', { from: t1, to: t2 }, 't."blockTime" >= $2 AND t."blockTime" < $3', [t1, t2]],
    ])('binds %s bounds', async (_name, bounds, fragment, params) => {
      (prisma.$queryRaw as Mock).mockResolvedValue([{ count: 0, sum: '0' }]);
      await utxoRepository.aggregateUnspentByConfirmationTime('w1', { ...bounds, includeUnconfirmed: false });
      const { text, values } = lastCall();
      expect(text).toContain(fragment);
      expect(text).not.toContain('IS NULL');
      expect(values).toEqual(['w1', ...params]);
    });

    it('includes unconfirmed coins only when requested', async () => {
      (prisma.$queryRaw as Mock).mockResolvedValue([{ count: 0, sum: '0' }]);
      await utxoRepository.aggregateUnspentByConfirmationTime('w1', { confirmedAfter: t1, includeUnconfirmed: true });
      const { text, values } = lastCall();
      expect(text).toContain('(t."blockTime" IS NULL OR (t."blockTime" > $2))');
      expect(values).toEqual(['w1', t1]);
    });
  });

  describe('aggregateByDateWindow', () => {
    it('windows on block time and keeps the Prisma aggregate shape', async () => {
      const start = new Date('2026-01-01T00:00:00Z');
      const end = new Date('2026-01-02T00:00:00Z');
      (prisma.$queryRaw as Mock).mockReset();
      (prisma.$queryRaw as Mock).mockResolvedValue([{ count: 3, sum: '300' }]);

      const r = await utxoRepository.aggregateByDateWindow('w1', start, end);

      expect(r).toEqual({ _count: { _all: 3 }, _sum: { amount: BigInt(300) } });
      const sql = flattenRaw(0);
      expect(sql.text).toContain('t."blockTime" >= $2 AND t."blockTime" < $3');
      expect(sql.text).not.toContain('IS NULL');
      expect(sql.values).toEqual(['w1', start, end]);
    });
  });
});
