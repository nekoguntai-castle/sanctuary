import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Prisma } from '../../../src/generated/prisma/client';

vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    draftTransaction: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

import prisma from '../../../src/models/prisma';
import {
  lockDraftsForUpdate,
  create,
  countByStatus,
  countByWalletId,
  deleteManyByIds,
  deleteExpired,
  draftRepository,
  findById,
  findByIdInWallet,
  findAgentDraftByIdForUser,
  findPendingAgentDraftByIdForUser,
  findPendingAgentDraftsForUser,
  findByUserId,
  findByWalletId,
  findExpired,
  BROADCASTED_DRAFT_STATUS,
  removeActionable,
  update,
  updateApprovalStatus,
  withDraftTransaction,
} from '../../../src/repositories/draftRepository';

describe('draftRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('locks unique draft IDs in deterministic order and returns existing IDs', async () => {
    const query = vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'c' }]);
    const tx = { $queryRaw: query } as unknown as Parameters<typeof lockDraftsForUpdate>[1];

    await expect(lockDraftsForUpdate([], tx)).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
    await expect(lockDraftsForUpdate(['c', 'b', 'c', 'a'], tx)).resolves.toEqual(['a', 'c']);
    const statement = query.mock.calls[0][0];
    expect(statement.values).toEqual(['a', 'b', 'c']);
    expect(statement.sql).toMatch(/FROM "draft_transactions"[\s\S]*ORDER BY "id" ASC\s+FOR UPDATE/);
  });

  it('owns draft transaction execution', async () => {
    const operation = vi.fn().mockResolvedValue('created');
    (prisma.$transaction as Mock).mockImplementation(operation => operation({ draftTransaction: {} }));

    await expect(withDraftTransaction(operation)).resolves.toBe('created');
    expect(prisma.$transaction).toHaveBeenCalledWith(operation);
  });

  it('findByWalletId queries wallet drafts ordered by createdAt desc', async () => {
    (prisma.draftTransaction.findMany as Mock).mockResolvedValue([{ id: 'd1' }]);

    const result = await findByWalletId('wallet-1');

    expect(result).toEqual([{ id: 'd1' }]);
    expect(prisma.draftTransaction.findMany).toHaveBeenCalledWith({
      where: {
        walletId: 'wallet-1',
        status: { in: ['unsigned', 'partial', 'signed'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('findById and findByIdInWallet call Prisma lookups', async () => {
    (prisma.draftTransaction.findUnique as Mock).mockResolvedValue({ id: 'd1' });
    (prisma.draftTransaction.findFirst as Mock).mockResolvedValue({ id: 'd1', walletId: 'wallet-1' });

    await expect(findById('d1')).resolves.toEqual({ id: 'd1' });
    await expect(findByIdInWallet('d1', 'wallet-1')).resolves.toEqual({ id: 'd1', walletId: 'wallet-1' });

    expect(prisma.draftTransaction.findUnique).toHaveBeenCalledWith({ where: { id: 'd1' } });
    expect(prisma.draftTransaction.findFirst).toHaveBeenCalledWith({
      where: { id: 'd1', walletId: 'wallet-1' },
    });
  });

  it('findByUserId and findExpired use expected filters', async () => {
    (prisma.draftTransaction.findMany as Mock)
      .mockResolvedValueOnce([{ id: 'u1' }])
      .mockResolvedValueOnce([{ id: 'expired-1' }]);

    await expect(findByUserId('user-1')).resolves.toEqual([{ id: 'u1' }]);
    await expect(findExpired()).resolves.toEqual([{ id: 'expired-1' }]);

    expect(prisma.draftTransaction.findMany).toHaveBeenNthCalledWith(1, {
      where: {
        userId: 'user-1',
        status: { in: ['unsigned', 'partial', 'signed'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(prisma.draftTransaction.findMany).toHaveBeenNthCalledWith(2, {
      where: {
        status: { in: ['unsigned', 'partial', 'signed'] },
        expiresAt: { lte: expect.any(Date) },
      },
    });
  });

  it('findPendingAgentDraftsForUser applies wallet access, pending filters, and limit', async () => {
    (prisma.draftTransaction.findMany as Mock).mockResolvedValue([{ id: 'agent-draft-1' }]);

    const result = await findPendingAgentDraftsForUser('user-1', 25);

    expect(result).toEqual([{ id: 'agent-draft-1' }]);
    expect(prisma.draftTransaction.findMany).toHaveBeenCalledWith({
      where: {
        agentId: { not: null },
        status: { in: ['unsigned', 'partial', 'signed'] },
        approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
        wallet: {
          is: {
            OR: [
              { users: { some: { userId: 'user-1' } } },
              { group: { members: { some: { userId: 'user-1' } } } },
            ],
          },
        },
      },
      include: {
        wallet: {
          select: {
            id: true,
            name: true,
            type: true,
            network: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
  });

  it('findPendingAgentDraftByIdForUser applies draft id and pending review filters', async () => {
    (prisma.draftTransaction.findFirst as Mock).mockResolvedValue({ id: 'draft-1' });

    await expect(findPendingAgentDraftByIdForUser('user-1', 'draft-1')).resolves.toEqual({ id: 'draft-1' });

    expect(prisma.draftTransaction.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'draft-1',
        agentId: { not: null },
        status: { in: ['unsigned', 'partial', 'signed'] },
        approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
      }),
    }));
  });

  it('findAgentDraftByIdForUser keeps rejected drafts addressable after review decisions', async () => {
    (prisma.draftTransaction.findFirst as Mock).mockResolvedValue({ id: 'draft-1', approvalStatus: 'rejected' });

    await expect(findAgentDraftByIdForUser('user-1', 'draft-1')).resolves.toEqual({
      id: 'draft-1',
      approvalStatus: 'rejected',
    });

    expect(prisma.draftTransaction.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'draft-1',
        agentId: { not: null },
        wallet: expect.any(Object),
      }),
      include: expect.any(Object),
    }));
    expect(prisma.draftTransaction.findFirst).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        approvalStatus: expect.any(Object),
      }),
    }));
  });

  it('create applies defaults for nullable and JSON fields', async () => {
    const mockDraft = { id: 'draft-created' };
    (prisma.draftTransaction.create as Mock).mockResolvedValue(mockDraft);

    const result = await create({
      walletId: 'wallet-1',
      userId: 'user-1',
      recipient: 'tb1qrecipient',
      amount: BigInt(1000),
      feeRate: 12,
      selectedUtxoIds: ['u1'],
      enableRBF: true,
      subtractFees: false,
      sendMax: false,
      isRBF: false,
      psbtBase64: 'psbt',
      fee: BigInt(100),
      totalInput: BigInt(1100),
      totalOutput: BigInt(1000),
      changeAmount: BigInt(0),
      effectiveAmount: BigInt(1000),
      inputPaths: ["m/84'/0'/0'/0/0"],
      signingIntentId: 'intent-1',
      signingIntentDigest: 'a'.repeat(64),
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(result).toBe(mockDraft);
    expect(prisma.draftTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        outputs: Prisma.DbNull,
        inputs: Prisma.DbNull,
        decoyOutputs: Prisma.DbNull,
        payjoinUrl: null,
        label: null,
        memo: null,
        signedPsbtBase64: null,
        changeAddress: null,
        status: 'unsigned',
        signedDeviceIds: [],
      }),
    });
  });

  it('create preserves provided nullable and JSON fields', async () => {
    const mockDraft = { id: 'draft-created-with-optionals' };
    (prisma.draftTransaction.create as Mock).mockResolvedValue(mockDraft);

    const outputs = [{ address: 'tb1qrecipient', amount: 1000 }];
    const inputs = [{ txid: 'a'.repeat(64), vout: 0 }];
    const decoyOutputs = [{ address: 'tb1qdecoy', amount: 100 }];

    const result = await create({
      walletId: 'wallet-1',
      userId: 'user-1',
      recipient: 'tb1qrecipient',
      amount: BigInt(1000),
      feeRate: 12,
      selectedUtxoIds: ['u1'],
      enableRBF: true,
      subtractFees: false,
      sendMax: false,
      outputs,
      inputs,
      decoyOutputs,
      payjoinUrl: 'https://example.com/payjoin',
      isRBF: false,
      label: 'Savings',
      memo: 'memo text',
      psbtBase64: 'psbt',
      signedPsbtBase64: 'signed-psbt',
      signedDeviceIds: ['device-agent'],
      status: 'partial',
      approvalStatus: 'pending',
      fee: BigInt(100),
      totalInput: BigInt(1100),
      totalOutput: BigInt(1000),
      changeAmount: BigInt(0),
      changeAddress: 'tb1qchange',
      effectiveAmount: BigInt(1000),
      inputPaths: ["m/84'/0'/0'/0/0"],
      signingIntentId: 'intent-1',
      signingIntentDigest: 'a'.repeat(64),
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(result).toBe(mockDraft);
    expect(prisma.draftTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        outputs,
        inputs,
        decoyOutputs,
        payjoinUrl: 'https://example.com/payjoin',
        label: 'Savings',
        memo: 'memo text',
        signedPsbtBase64: 'signed-psbt',
        signedDeviceIds: ['device-agent'],
        status: 'partial',
        approvalStatus: 'pending',
        changeAddress: 'tb1qchange',
      }),
    });
  });

  it('update without expectedUpdatedAt only updates actionable drafts', async () => {
    const updated = { id: 'd1', status: 'partial' };
    (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 1 });
    (prisma.draftTransaction.findUnique as Mock).mockResolvedValue(updated);

    const result = await update('d1', {
      status: 'partial',
      signedDeviceIds: ['dev-1'],
      signedPsbtBase64: 'signed-psbt',
      label: 'label',
      memo: 'memo',
    });

    expect(result).toEqual(updated);
    expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        status: { in: ['unsigned', 'partial', 'signed'] },
        approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
      },
      data: expect.objectContaining({
        status: 'partial',
        signedDeviceIds: ['dev-1'],
        signedPsbtBase64: 'signed-psbt',
        label: 'label',
        memo: 'memo',
        updatedAt: expect.any(Date),
      }),
    });
  });

  it('update without expectedUpdatedAt throws conflict when draft is archived or missing', async () => {
    (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 0 });

    await expect(update('d1', { status: 'signed' })).rejects.toThrow('DRAFT_UPDATE_CONFLICT');
    expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        status: { in: ['unsigned', 'partial', 'signed'] },
        approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
      },
      data: expect.objectContaining({
        status: 'signed',
        updatedAt: expect.any(Date),
      }),
    });
  });

  it('update with expectedUpdatedAt throws conflict when no rows updated', async () => {
    (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 0 });

    await expect(
      update('d1', {
        expectedUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'signed',
      })
    ).rejects.toThrow('DRAFT_UPDATE_CONFLICT');
  });

  it('update with expectedUpdatedAt throws when updated record cannot be reloaded', async () => {
    (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 1 });
    (prisma.draftTransaction.findUnique as Mock).mockResolvedValue(null);

    await expect(
      update('d1', {
        expectedUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'signed',
      })
    ).rejects.toThrow('Draft not found after update');
  });

  it('update with expectedUpdatedAt returns reloaded record', async () => {
    const reloaded = { id: 'd1', status: 'signed' };
    (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 1 });
    (prisma.draftTransaction.findUnique as Mock).mockResolvedValue(reloaded);

    const result = await update('d1', {
      expectedUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
      status: 'signed',
    });

    expect(result).toEqual(reloaded);
    expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        status: { in: ['unsigned', 'partial', 'signed'] },
        approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      data: expect.objectContaining({
        status: 'signed',
        updatedAt: expect.any(Date),
      }),
    });
  });

  it('removeActionable deletes only an actionable draft in the wallet and reports whether it did', async () => {
    (prisma.draftTransaction.deleteMany as Mock).mockResolvedValue({ count: 1 });
    await expect(removeActionable('d1', 'wallet-1')).resolves.toBe(true);
    (prisma.draftTransaction.deleteMany as Mock).mockResolvedValue({ count: 0 });
    await expect(removeActionable('d1', 'wallet-1')).resolves.toBe(false);
    expect(prisma.draftTransaction.deleteMany).toHaveBeenCalledWith({
      where: { id: 'd1', walletId: 'wallet-1', status: { in: ['unsigned', 'partial', 'signed'] } },
    });
  });

  it('deleteExpired, countByWalletId and countByStatus delegate to Prisma', async () => {
    (prisma.draftTransaction.deleteMany as Mock).mockResolvedValue({ count: 3 });
    (prisma.draftTransaction.count as Mock)
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(4);

    const expiredCount = await deleteExpired();
    const walletCount = await countByWalletId('wallet-1');
    const statusCount = await countByStatus('wallet-1', 'signed');

    expect(prisma.draftTransaction.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['unsigned', 'partial', 'signed'] },
        expiresAt: { lte: expect.any(Date) },
      },
    });
    expect(prisma.draftTransaction.count).toHaveBeenNthCalledWith(1, {
      where: { walletId: 'wallet-1', status: { in: ['unsigned', 'partial', 'signed'] } },
    });
    expect(prisma.draftTransaction.count).toHaveBeenNthCalledWith(2, {
      where: { walletId: 'wallet-1', status: 'signed' },
    });
    expect(expiredCount).toBe(3);
    expect(walletCount).toBe(11);
    expect(statusCount).toBe(4);
  });

  it('deleteManyByIds only deletes actionable drafts', async () => {
    (prisma.draftTransaction.deleteMany as Mock).mockResolvedValue({ count: 2 });

    const count = await deleteManyByIds(['draft-1', 'draft-2']);

    expect(count).toBe(2);
    expect(prisma.draftTransaction.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['draft-1', 'draft-2'] },
        status: { in: ['unsigned', 'partial', 'signed'] },
      },
    });
  });

  describe('updateApprovalStatus', () => {
    it('uses a transaction client passed directly by an existing caller', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const client = { draftTransaction: { updateMany } } as unknown as typeof prisma;

      await expect(updateApprovalStatus('d1', 'rejected', client)).resolves.toBe(false);

      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'd1',
          status: { in: ['unsigned', 'partial', 'signed'] },
          approvalStatus: { notIn: expect.arrayContaining(['rejected', 'vetoed', 'expired']) },
        },
        data: { approvalStatus: 'rejected' },
      });
      expect(prisma.draftTransaction.updateMany).not.toHaveBeenCalled();
    });

    it('should atomically CAS actionable drafts without reversing terminal statuses', async () => {
      (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 1 });

      const updated = await updateApprovalStatus('d1', 'rejected', { allowedFrom: ['pending'] });

      expect(updated).toBe(true);
      expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'd1',
          status: { in: ['unsigned', 'partial', 'signed'] },
          approvalStatus: { in: ['pending'] },
        },
        data: { approvalStatus: 'rejected' },
      });
    });

    it('should return false when CAS guard does not match (e.g. broadcasted or already rejected)', async () => {
      (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 0 });

      const updated = await updateApprovalStatus('d1', 'approved', { allowedFrom: ['pending'] });

      expect(updated).toBe(false);
    });

    it('should set approvedAt and optional approvedBy when status is approved', async () => {
      (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 1 });

      const updated = await updateApprovalStatus('d1', 'approved', {
        allowedFrom: ['pending'],
        approvedBy: 'approver-1',
      });

      expect(updated).toBe(true);
      expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'd1',
          status: { in: ['unsigned', 'partial', 'signed'] },
          approvalStatus: { in: ['pending'] },
        },
        data: {
          approvalStatus: 'approved',
          approvedAt: expect.any(Date),
          approvedBy: 'approver-1',
        },
      });
    });

    it('should guard against overwriting terminal approval statuses when allowedFrom is omitted', async () => {
      (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 1 });

      const updated = await updateApprovalStatus('d1', 'pending');

      expect(updated).toBe(true);
      expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'd1',
          status: { in: ['unsigned', 'partial', 'signed'] },
          approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
        },
        data: { approvalStatus: 'pending' },
      });
    });
  });

  it('update guards against resolved approvalStatus and expired drafts', async () => {
    (prisma.draftTransaction.updateMany as Mock).mockResolvedValue({ count: 0 });

    await expect(update('d1', { label: 'new' })).rejects.toThrow('DRAFT_UPDATE_CONFLICT');
    expect(prisma.draftTransaction.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        status: { in: ['unsigned', 'partial', 'signed'] },
        approvalStatus: { notIn: ['rejected', 'vetoed', 'expired'] },
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
      },
      data: expect.objectContaining({
        label: 'new',
        updatedAt: expect.any(Date),
      }),
    });
  });

  it('exports all operations via namespace and default object', () => {
    expect(draftRepository.withTransaction).toBe(withDraftTransaction);
    expect(draftRepository.findById).toBe(findById);
    expect(draftRepository.create).toBe(create);
    expect(draftRepository.update).toBe(update);
    expect(draftRepository.updateApprovalStatus).toBe(updateApprovalStatus);
    expect(draftRepository.findPendingAgentDraftsForUser).toBe(findPendingAgentDraftsForUser);
    expect(draftRepository.findPendingAgentDraftByIdForUser).toBe(findPendingAgentDraftByIdForUser);
    expect(draftRepository.findAgentDraftByIdForUser).toBe(findAgentDraftByIdForUser);
    expect(draftRepository.deleteManyByIds).toBe(deleteManyByIds);
    expect(BROADCASTED_DRAFT_STATUS).toBe('broadcasted');
  });
});
