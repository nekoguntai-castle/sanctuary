/**
 * Transfer Repository Tests
 *
 * Tests for ownership transfer data access operations.
 */

import { vi, Mock } from 'vitest';

vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(),
    device: {
      findFirst: vi.fn(),
    },
    deviceUser: {
      findFirst: vi.fn(),
    },
    ownershipTransfer: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    wallet: {
      findFirst: vi.fn(),
    },
    walletUser: {
      findFirst: vi.fn(),
    },
  },
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import prisma from '../../../src/models/prisma';
import { transferRepository } from '../../../src/repositories/transferRepository';

describe('Transfer Repository', () => {
  const mockTransfer = {
    id: 'transfer-1',
    fromUserId: 'user-1',
    toUserId: 'user-2',
    resourceType: 'wallet',
    resourceId: 'wallet-1',
    status: 'pending',
    expiresAt: new Date('2025-12-31'),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockTransferWithUsers = {
    ...mockTransfer,
    fromUser: { id: 'user-1', username: 'alice' },
    toUser: { id: 'user-2', username: 'bob' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('findById', () => {
    it('should find transfer by id', async () => {
      (prisma.ownershipTransfer.findUnique as Mock).mockResolvedValue(mockTransfer);

      const result = await transferRepository.findById('transfer-1');

      expect(result).toEqual(mockTransfer);
      expect(prisma.ownershipTransfer.findUnique).toHaveBeenCalledWith({
        where: { id: 'transfer-1' },
      });
    });

    it('should return null when not found', async () => {
      (prisma.ownershipTransfer.findUnique as Mock).mockResolvedValue(null);

      const result = await transferRepository.findById('missing');

      expect(result).toBeNull();
    });

    it('should use transaction client when provided', async () => {
      const mockTx = {
        ownershipTransfer: {
          findUnique: vi.fn().mockResolvedValue(mockTransfer),
        },
      };

      const result = await transferRepository.findById('transfer-1', mockTx as any);

      expect(result).toEqual(mockTransfer);
      expect(mockTx.ownershipTransfer.findUnique).toHaveBeenCalled();
      expect(prisma.ownershipTransfer.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('findByIdWithUsers', () => {
    it('should find transfer with user relations', async () => {
      (prisma.ownershipTransfer.findUnique as Mock).mockResolvedValue(mockTransferWithUsers);

      const result = await transferRepository.findByIdWithUsers('transfer-1');

      expect(result).toEqual(mockTransferWithUsers);
      expect(prisma.ownershipTransfer.findUnique).toHaveBeenCalledWith({
        where: { id: 'transfer-1' },
        include: {
          fromUser: { select: { id: true, username: true } },
          toUser: { select: { id: true, username: true } },
        },
      });
    });

    it('should use transaction client when provided', async () => {
      const mockTx = {
        ownershipTransfer: {
          findUnique: vi.fn().mockResolvedValue(mockTransferWithUsers),
        },
      };

      const result = await transferRepository.findByIdWithUsers('transfer-1', mockTx as any);

      expect(result).toEqual(mockTransferWithUsers);
      expect(mockTx.ownershipTransfer.findUnique).toHaveBeenCalled();
    });
  });

  describe('findByUser', () => {
    it('should find all transfers for user (default: all roles)', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([mockTransferWithUsers]);

      const result = await transferRepository.findByUser('user-1');

      expect(result).toEqual([mockTransferWithUsers]);
      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith({
        where: {
          OR: [{ fromUserId: 'user-1' }, { toUserId: 'user-1' }],
        },
        include: {
          fromUser: { select: { id: true, username: true } },
          toUser: { select: { id: true, username: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('should filter by initiator role', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([]);

      await transferRepository.findByUser('user-1', { role: 'initiator' });

      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { fromUserId: 'user-1' },
        })
      );
    });

    it('should filter by recipient role', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([]);

      await transferRepository.findByUser('user-1', { role: 'recipient' });

      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { toUserId: 'user-1' },
        })
      );
    });

    it('should filter by active status including live expiry check', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([]);

      await transferRepository.findByUser('user-1', { status: 'active' });

      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['pending', 'accepted'] },
            expiresAt: { gt: expect.any(Date) },
          }),
        })
      );
    });

    it('should filter by specific status', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([]);

      await transferRepository.findByUser('user-1', { status: 'completed' });

      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'completed' }),
        })
      );
    });

    it('should filter by resource type', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([]);

      await transferRepository.findByUser('user-1', { resourceType: 'wallet' });

      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ resourceType: 'wallet' }),
        })
      );
    });

    it('should apply all filters simultaneously', async () => {
      (prisma.ownershipTransfer.findMany as Mock).mockResolvedValue([]);

      await transferRepository.findByUser('user-1', {
        role: 'initiator',
        status: 'pending',
        resourceType: 'wallet',
      });

      expect(prisma.ownershipTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            fromUserId: 'user-1',
            status: 'pending',
            expiresAt: { gt: expect.any(Date) },
            resourceType: 'wallet',
          },
        })
      );
    });
  });

  describe('countByUser', () => {
    it('should count transfers for user', async () => {
      (prisma.ownershipTransfer.count as Mock).mockResolvedValue(5);

      const result = await transferRepository.countByUser('user-1');

      expect(result).toBe(5);
    });

    it('should count with filters', async () => {
      (prisma.ownershipTransfer.count as Mock).mockResolvedValue(2);

      const result = await transferRepository.countByUser('user-1', {
        role: 'recipient',
        status: 'active',
      });

      expect(result).toBe(2);
      expect(prisma.ownershipTransfer.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          toUserId: 'user-1',
          status: { in: ['pending', 'accepted'] },
        }),
      });
    });
  });

  describe('hasActiveTransfer', () => {
    it('should return true when active transfer exists', async () => {
      (prisma.ownershipTransfer.count as Mock).mockResolvedValue(1);

      const result = await transferRepository.hasActiveTransfer('wallet', 'wallet-1');

      expect(result).toBe(true);
      expect(prisma.ownershipTransfer.count).toHaveBeenCalledWith({
        where: {
          resourceType: 'wallet',
          resourceId: 'wallet-1',
          status: { in: ['pending', 'accepted'] },
          expiresAt: { gt: expect.any(Date) },
        },
      });
    });

    it('should return false when no active transfer exists', async () => {
      (prisma.ownershipTransfer.count as Mock).mockResolvedValue(0);

      const result = await transferRepository.hasActiveTransfer('wallet', 'wallet-1');

      expect(result).toBe(false);
    });

    it('should use transaction client when provided', async () => {
      const mockTx = {
        ownershipTransfer: {
          count: vi.fn().mockResolvedValue(1),
        },
      };

      const result = await transferRepository.hasActiveTransfer(
        'wallet',
        'wallet-1',
        mockTx as any
      );

      expect(result).toBe(true);
      expect(mockTx.ownershipTransfer.count).toHaveBeenCalled();
    });
  });

  describe('resource ownership', () => {
    it('uses the transaction client for wallet owner and target checks', async () => {
      const tx = {
        walletUser: {
          findFirst: vi.fn()
            .mockResolvedValueOnce({ role: 'owner' })
            .mockResolvedValueOnce({ role: 'viewer' }),
        },
        wallet: { findFirst: vi.fn() },
      };

      await expect(transferRepository.isDirectResourceOwner(
        'wallet',
        'wallet-1',
        'owner-1',
        tx as any,
      )).resolves.toBe(true);
      await expect(transferRepository.isDirectResourceOwner(
        'wallet',
        'wallet-1',
        'target-1',
        tx as any,
      )).resolves.toBe(false);

      expect(tx.walletUser.findFirst).toHaveBeenCalledTimes(2);
      expect(tx.wallet.findFirst).not.toHaveBeenCalled();
    });

    it('preserves group-owner fallback when no direct wallet access exists', async () => {
      const tx = {
        walletUser: { findFirst: vi.fn().mockResolvedValue(null) },
        wallet: { findFirst: vi.fn().mockResolvedValue({ groupRole: 'owner' }) },
      };

      await expect(transferRepository.isEffectiveResourceOwner(
        'wallet',
        'wallet-1',
        'group-owner',
        tx as any,
      )).resolves.toBe(true);
    });

    it('uses direct and group ownership semantics for devices', async () => {
      const directTx = {
        deviceUser: { findFirst: vi.fn().mockResolvedValue({ role: 'owner' }) },
        device: { findFirst: vi.fn() },
      };
      const groupTx = {
        deviceUser: { findFirst: vi.fn().mockResolvedValue(null) },
        device: { findFirst: vi.fn().mockResolvedValue({ groupRole: 'owner' }) },
      };

      await expect(transferRepository.isDirectResourceOwner(
        'device',
        'device-1',
        'direct-owner',
        directTx as any,
      )).resolves.toBe(true);
      await expect(transferRepository.isEffectiveResourceOwner(
        'device',
        'device-1',
        'direct-owner',
        directTx as any,
      )).resolves.toBe(true);
      await expect(transferRepository.isEffectiveResourceOwner(
        'device',
        'device-1',
        'group-owner',
        groupTx as any,
      )).resolves.toBe(true);
    });

    it.each([
      ['wallet', 'wallet-1', 'wallets'],
      ['device', 'device-1', 'devices'],
    ] as const)(
      'creates a canonical transaction-scoped MVCC ownership fence for %s',
      async (resourceType, resourceId, table) => {
        const tx = { $executeRaw: vi.fn().mockResolvedValue(0) };

        await transferRepository.lockResourceOwnership(
          resourceType,
          resourceId,
          tx as any,
        );

        expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
        const template = tx.$executeRaw.mock.calls[0]![0] as TemplateStringsArray;
        const interpolation = tx.$executeRaw.mock.calls[0]![1];
        expect(template.join('?')).toContain(
          `UPDATE "${table}" SET "updatedAt" = "updatedAt" WHERE "id" = ?`,
        );
        expect(interpolation).toBe(resourceId);
      },
    );
  });

  describe('getPendingIncomingCount', () => {
    it('should count live pending incoming transfers', async () => {
      (prisma.ownershipTransfer.count as Mock).mockResolvedValue(3);

      const result = await transferRepository.getPendingIncomingCount('user-2');

      expect(result).toBe(3);
      expect(prisma.ownershipTransfer.count).toHaveBeenCalledWith({
        where: {
          toUserId: 'user-2',
          status: 'pending',
          expiresAt: { gt: expect.any(Date) },
        },
      });
    });
  });

  describe('getAwaitingConfirmationCount', () => {
    it('should count live transfers awaiting owner confirmation', async () => {
      (prisma.ownershipTransfer.count as Mock).mockResolvedValue(2);

      const result = await transferRepository.getAwaitingConfirmationCount('user-1');

      expect(result).toBe(2);
      expect(prisma.ownershipTransfer.count).toHaveBeenCalledWith({
        where: {
          fromUserId: 'user-1',
          status: 'accepted',
          expiresAt: { gt: expect.any(Date) },
        },
      });
    });
  });

  describe('atomicStatusUpdate', () => {
    it('should update status with conditions and return count', async () => {
      (prisma.ownershipTransfer.updateMany as Mock).mockResolvedValue({ count: 1 });

      const result = await transferRepository.atomicStatusUpdate(
        'transfer-1',
        { status: 'pending', fromUserId: 'user-1' },
        { status: 'cancelled' }
      );

      expect(result).toBe(1);
      expect(prisma.ownershipTransfer.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'transfer-1',
          status: 'pending',
          fromUserId: 'user-1',
        },
        data: { status: 'cancelled' },
      });
    });

    it('should return 0 when conditions not met (race lost)', async () => {
      (prisma.ownershipTransfer.updateMany as Mock).mockResolvedValue({ count: 0 });

      const result = await transferRepository.atomicStatusUpdate(
        'transfer-1',
        { status: 'completed' },
        { status: 'cancelled' }
      );

      expect(result).toBe(0);
    });
  });

  describe('create', () => {
    it('should create a transfer with user includes', async () => {
      (prisma.ownershipTransfer.create as Mock).mockResolvedValue(mockTransferWithUsers);

      const result = await transferRepository.create({
        fromUserId: 'user-1',
        toUserId: 'user-2',
        resourceType: 'wallet',
        resourceId: 'wallet-1',
        status: 'pending',
        expiresAt: new Date('2026-01-08T00:00:00.000Z'),
      });

      expect(result).toEqual(mockTransferWithUsers);
      expect(prisma.ownershipTransfer.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromUserId: 'user-1',
          toUserId: 'user-2',
        }),
        include: {
          fromUser: { select: { id: true, username: true } },
          toUser: { select: { id: true, username: true } },
        },
      });
    });

    it('should use transaction client when provided', async () => {
      const mockTx = {
        ownershipTransfer: {
          create: vi.fn().mockResolvedValue(mockTransferWithUsers),
        },
      };

      await transferRepository.create(
        {
          fromUserId: 'user-1',
          toUserId: 'user-2',
          resourceType: 'wallet',
          resourceId: 'wallet-1',
          status: 'pending',
          expiresAt: new Date('2026-01-08T00:00:00.000Z'),
        },
        mockTx as any
      );

      expect(mockTx.ownershipTransfer.create).toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should update a transfer by id', async () => {
      const updated = { ...mockTransfer, status: 'accepted' };
      (prisma.ownershipTransfer.update as Mock).mockResolvedValue(updated);

      const result = await transferRepository.update('transfer-1', {
        status: 'accepted',
      });

      expect(result).toEqual(updated);
      expect(prisma.ownershipTransfer.update).toHaveBeenCalledWith({
        where: { id: 'transfer-1' },
        data: { status: 'accepted' },
      });
    });

    it('should use transaction client when provided', async () => {
      const mockTx = {
        ownershipTransfer: {
          update: vi.fn().mockResolvedValue(mockTransfer),
        },
      };

      await transferRepository.update(
        'transfer-1',
        { status: 'completed' },
        mockTx as any
      );

      expect(mockTx.ownershipTransfer.update).toHaveBeenCalled();
    });
  });

  it('expires only overdue live transfers for the given resource without an explicit transaction', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    (prisma.ownershipTransfer.updateMany as Mock).mockResolvedValue({ count: 2 });

    await expect(transferRepository.expireOverdueForResource('wallet', 'w1', undefined, now)).resolves.toBe(2);
    expect(prisma.ownershipTransfer.updateMany).toHaveBeenCalledWith({
      where: {
        resourceType: 'wallet',
        resourceId: 'w1',
        status: { in: ['pending', 'accepted'] },
        expiresAt: { lte: now },
      },
      data: { status: 'expired' },
    });
  });

  describe('expireOverdue', () => {
    it('should expire overdue transfers and return count', async () => {
      (prisma.ownershipTransfer.updateMany as Mock).mockResolvedValue({ count: 3 });

      const result = await transferRepository.expireOverdue();

      expect(result).toBe(3);
      expect(prisma.ownershipTransfer.updateMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['pending', 'accepted'] },
          expiresAt: { lte: expect.any(Date) },
        },
        data: { status: 'expired' },
      });
    });

    it('should return 0 when no overdue transfers', async () => {
      (prisma.ownershipTransfer.updateMany as Mock).mockResolvedValue({ count: 0 });

      const result = await transferRepository.expireOverdue();

      expect(result).toBe(0);
    });
  });
});
