import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mockPrismaClient, resetPrismaMocks } from '../../mocks/prisma';

const consolePromptHistoryMock = vi.hoisted(() => ({
  update: vi.fn(),
  findFirst: vi.fn(),
}));

vi.mock('../../../src/models/prisma', async () => {
  const { mockPrismaClient: prisma } = await import('../../mocks/prisma');
  return {
    __esModule: true,
    default: Object.assign(prisma, {
      consolePromptHistory: consolePromptHistoryMock,
    }),
  };
});

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { transferRepository } from '../../../src/repositories/transferRepository';
import { formatTransfer, isExpired } from '../../../src/services/transferService/helpers';
import { sessionRepository } from '../../../src/repositories/sessionRepository';
import { mobilePermissionRepository } from '../../../src/repositories/mobilePermissionRepository';
import { hasAnyOwnerRestriction } from '../../../src/services/mobilePermissions/mobilePermissionService';
import { consoleRepository } from '../../../src/repositories/consoleRepository';

describe('P5 canonical domain predicates and parity invariants', () => {
  beforeEach(() => {
    resetPrismaMocks();
    vi.clearAllMocks();
  });

  it('treats now === expiresAt as expired across transfer helpers and queries', async () => {
    const boundary = new Date('2026-12-30T00:00:00.000Z');
    expect(isExpired(boundary, boundary)).toBe(true);
    expect(transferRepository.isTransferExpired({ status: 'pending', expiresAt: boundary }, boundary)).toBe(true);
    expect(transferRepository.isTransferExpired({ status: 'expired', expiresAt: new Date(boundary.getTime() + 10_000) }, boundary)).toBe(true);
    expect(transferRepository.isTransferExpired({ status: 'completed', expiresAt: boundary }, boundary)).toBe(false);

    mockPrismaClient.wallet.findUnique.mockResolvedValue({ name: 'Vault' });
    const formatted = await formatTransfer({
      id: 'tr-1',
      resourceType: 'wallet',
      resourceId: 'w-1',
      fromUserId: 'u-1',
      toUserId: 'u-2',
      status: 'pending',
      expiresAt: new Date(Date.now() - 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
      acceptedAt: null,
      confirmedAt: null,
      cancelledAt: null,
      keepExistingUsers: false,
      message: null,
      declineReason: null,
    } as any);
    expect(formatted.status).toBe('expired');

    mockPrismaClient.ownershipTransfer.findMany.mockResolvedValue([]);
    await transferRepository.findByUser('u-1', { status: 'expired' });
    expect(mockPrismaClient.ownershipTransfer.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            expect.objectContaining({
              OR: expect.arrayContaining([{ status: 'expired' }]),
            }),
          ]),
        }),
      }),
    );

    await transferRepository.findByUser('u-1', { role: 'initiator', status: 'expired' });
    expect(mockPrismaClient.ownershipTransfer.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          fromUserId: 'u-1',
          OR: expect.arrayContaining([{ status: 'expired' }]),
        }),
      }),
    );
  });

  it('excludes totp-step-consumed rows from revoked JWT count and bulk clear', async () => {
    mockPrismaClient.revokedToken.count.mockResolvedValue(2);
    mockPrismaClient.revokedToken.deleteMany.mockResolvedValue({ count: 2 });

    await expect(sessionRepository.countRevokedTokens()).resolves.toBe(2);
    expect(mockPrismaClient.revokedToken.count).toHaveBeenCalledWith({
      where: { OR: [{ reason: null }, { reason: { not: 'totp-step-consumed' } }] },
    });

    await sessionRepository.deleteAllRevokedTokens();
    expect(mockPrismaClient.revokedToken.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ reason: null }, { reason: { not: 'totp-step-consumed' } }] },
    });
  });

  it('checks actual false caps in hasAnyOwnerRestriction and aligns mobilePermissionRepository.create defaults', async () => {
    expect(hasAnyOwnerRestriction(null)).toBe(false);
    expect(hasAnyOwnerRestriction({})).toBe(false);
    expect(hasAnyOwnerRestriction([])).toBe(false);
    expect(hasAnyOwnerRestriction({ broadcast: true, signPsbt: true })).toBe(false);
    expect(hasAnyOwnerRestriction({ broadcast: false })).toBe(true);

    mockPrismaClient.mobilePermission.create.mockResolvedValue({ id: 'mp-1' } as any);
    await mobilePermissionRepository.create({
      walletId: 'w-1',
      userId: 'u-1',
    });
    expect(mockPrismaClient.mobilePermission.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        canApproveTransaction: true,
        canManagePolicies: true,
      }),
    });
  });

  it('preserves bookmarked console prompts past expiresAt and clears expiresAt on saved=true', async () => {
    consolePromptHistoryMock.update.mockResolvedValue({ id: 'p-1', saved: true, expiresAt: null });
    await consoleRepository.updatePrompt({ id: 'p-1', saved: true });
    expect(consolePromptHistoryMock.update).toHaveBeenCalledWith({
      where: { id: 'p-1' },
      data: { saved: true, expiresAt: null },
    });

    consolePromptHistoryMock.findFirst.mockResolvedValue({ id: 'p-1', saved: true });
    const now = new Date('2026-12-30T00:00:00.000Z');
    await consoleRepository.findPromptForUser('p-1', 'u-1', now);
    expect(consolePromptHistoryMock.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'p-1',
        userId: 'u-1',
        deletedAt: null,
        OR: [{ saved: true }, { expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
  });
});
