import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  create: vi.fn(),
  updateMany: vi.fn(),
  findUnique: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  findDraft: vi.fn(),
}));

import { Prisma } from '../../../src/generated/prisma/client';

vi.mock('../../../src/models/prisma', () => ({
  default: {
    $transaction: mocks.transaction,
    transactionSigningIntent: {
      findUnique: mocks.findUnique,
      findMany: mocks.findMany,
      findFirst: mocks.findFirst,
      updateMany: mocks.updateMany,
    },
  },
}));

import {
  MAX_RECONCILE_ATTEMPTS,
  create,
  findById,
  claimBroadcast,
  markBroadcastAccepted,
  markBroadcastComplete,
  markBroadcastUnknown,
  releaseRejectedBroadcast,
  markBroadcastStalled,
  markBroadcastWithheld,
  listUnresolvedBroadcasts,
  listBroadcastsForReconciliation,
  listStalledBroadcastsForLookup,
  claimStalledBroadcastLookup,
  markStalledBroadcastAccepted,
  deferAcceptedReconciliation,
  findPayjoinReplacementFor,
  isPayjoinDisclosed,
  markPayjoinDisclosed,
  lockDraftableIntent,
  hasStartedBroadcast,
  restorePayjoinOriginal,
  PAYJOIN_ORIGINAL_RESTORE_CONFLICT,
  SIGNING_INTENT_SUPERSESSION_CONFLICT,
  SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND,
  transactionSigningIntentRepository,
} from '../../../src/repositories/transactionSigningIntentRepository';

const record = {
  id: 'intent-1',
  walletId: 'wallet-1',
  createdByUserId: 'user-1',
  network: 'testnet3',
  source: 'standard',
  snapshotVersion: 1,
  snapshot: { version: 1 },
  snapshotDigest: 'a'.repeat(64),
  unsignedPsbtBase64: 'cHNi',
  unsignedPsbtSha256: 'b'.repeat(64),
  expiresAt: new Date('2030-01-01T00:00:00Z'),
};

describe('transactionSigningIntentRepository', () => {
  it('selects only the wallet-scoped public recovery fields', async () => {
    await listUnresolvedBroadcasts('wallet', 21);
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: {
        walletId: 'wallet', broadcastState: { in: ['accepted', 'claimed', 'unknown'] },
        broadcastTxid: { not: null },
      },
      select: {
        id: true, createdAt: true, broadcastTxid: true, broadcastState: true, broadcastHoldReason: true,
        broadcastAttemptCount: true, broadcastLastAttemptAt: true, broadcastAcceptedAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 21,
    });
    const createdAt = new Date();
    await listUnresolvedBroadcasts('wallet', 21, { createdAt, id: 'end' });
    expect(mocks.findMany.mock.calls[1][0].where).toMatchObject({
      walletId: 'wallet',
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: 'end' } }],
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async callback => callback({
      transactionSigningIntent: {
        create: mocks.create,
        updateMany: mocks.updateMany,
        findUnique: mocks.findUnique,
        findUniqueOrThrow: mocks.findUniqueOrThrow,
        findFirst: mocks.findFirst,
      },
      draftTransaction: { findFirst: mocks.findDraft },
    }));
    mocks.findDraft.mockResolvedValue(null);
    mocks.create.mockResolvedValue(record);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findUniqueOrThrow.mockResolvedValue(record);
  });

  it('creates an intent without a supersession transition', async () => {
    await expect(create(record)).resolves.toEqual(record);
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        walletId: 'wallet-1',
        snapshotDigest: 'a'.repeat(64),
      }),
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('atomically supersedes the exact active predecessor', async () => {
    await create({ ...record, supersedesIntentId: 'intent-old' });

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'intent-old',
        walletId: 'wallet-1',
        supersededById: null,
        consumedAt: null,
        broadcastState: 'ready',
      },
      data: { supersededById: 'intent-1' },
    });
  });

  it('rolls back when the predecessor is no longer active', async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(create({ ...record, supersedesIntentId: 'intent-old' }))
      .rejects.toThrow(SIGNING_INTENT_SUPERSESSION_CONFLICT);
    expect(SIGNING_INTENT_SUPERSESSION_CONFLICT).toBe('SIGNING_INTENT_SUPERSESSION_CONFLICT');
  });

  it('rolls back when a draft was bound to the predecessor after the caller checked (C-D9)', async () => {
    mocks.findDraft.mockResolvedValueOnce({ id: 'draft-1' });

    await expect(create({ ...record, supersedesIntentId: 'intent-old' }))
      .rejects.toThrow(SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND);
    expect(SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND).toBe('SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND');
    // Re-read after the predecessor row is locked by the supersession update.
    expect(mocks.findDraft).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1', signingIntentId: 'intent-old' },
      select: { id: true },
    });
    expect(mocks.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.findDraft.mock.invocationCallOrder[0]);
  });

  it('creates an intent on an external transaction client without opening a nested transaction', async () => {
    const extCreate = vi.fn().mockResolvedValue(record);
    const extClient = {
      transactionSigningIntent: { create: extCreate, updateMany: vi.fn() },
      draftTransaction: { findFirst: vi.fn() },
    };

    await expect(create(record, extClient as never)).resolves.toEqual(record);
    expect(extCreate).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('loads an intent by its unique identifier', async () => {
    mocks.findUnique.mockResolvedValueOnce(record);
    await expect(findById('intent-1')).resolves.toEqual(record);
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { id: 'intent-1' } });
  });

  const claimInput = () => ({
    id: 'intent-1', digest: 'a'.repeat(64), txid: 'c'.repeat(64), rawTx: '00',
    metadata: { amount: 1 }, leaseToken: 'lease-1', now: new Date('2030-01-01T00:00:00Z'),
    leaseExpiresAt: new Date('2030-01-01T00:01:00Z'),
  });

  const guards = {
    id: 'intent-1',
    snapshotDigest: 'a'.repeat(64),
    supersededById: null,
    payjoinParkedAt: null,
    consumedAt: null,
  };
  const sameArtifact = { broadcastTxid: 'c'.repeat(64), broadcastRawTx: '00' };

  it('claims a ready intent first, with the exact digest guards, and reports priorState ready', async () => {
    await expect(claimBroadcast(claimInput())).resolves.toEqual({ status: 'claimed', record, priorState: 'ready' });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { ...guards, broadcastState: 'ready' },
      data: expect.objectContaining({
        broadcastState: 'claimed',
        broadcastTxid: 'c'.repeat(64),
        broadcastLeaseToken: 'lease-1',
        broadcastAttemptCount: { increment: 1 },
      }),
    });
  });

  it('reclaims an expired claim or an unknown exact artifact as resumed', async () => {
    const input = claimInput();
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(claimBroadcast(input)).resolves.toEqual({ status: 'claimed', record, priorState: 'resumed' });
    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        ...guards,
        OR: [
          { broadcastState: 'claimed', ...sameArtifact, broadcastLeaseExpiresAt: { lte: input.now } },
          { broadcastState: 'unknown', ...sameArtifact, broadcastHoldReason: null },
        ],
      },
      data: expect.objectContaining({ broadcastState: 'claimed', broadcastHoldReason: null }),
    });
  });

  it('skips the ready step for a resume-only claim and reports a released intent as a conflict', async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findUnique.mockResolvedValueOnce({
      ...record, broadcastState: 'ready', broadcastTxid: null, broadcastRawTx: null, consumedAt: null,
    });
    await expect(claimBroadcast({ ...claimInput(), allowStalled: true, resumeOnly: true }))
      .resolves.toEqual({ status: 'conflict' });
    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ broadcastState: 'ready' }),
    }));
  });

  it('resumes an unknown exact artifact under a resume-only claim', async () => {
    await expect(claimBroadcast({ ...claimInput(), resumeOnly: true }))
      .resolves.toEqual({ status: 'claimed', record, priorState: 'resumed' });
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
  });

  it('claims a stalled exact artifact only when allowStalled is set', async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 });
    await expect(claimBroadcast({ ...claimInput(), allowStalled: true }))
      .resolves.toEqual({ status: 'claimed', record, priorState: 'stalled' });
    expect(mocks.updateMany).toHaveBeenCalledTimes(3);
    expect(mocks.updateMany).toHaveBeenNthCalledWith(3, {
      where: { ...guards, broadcastState: 'unknown', ...sameArtifact, broadcastHoldReason: { not: null } },
      data: expect.objectContaining({ broadcastState: 'claimed', broadcastHoldReason: null, broadcastLeaseToken: 'lease-1' }),
    });
  });

  describe('keepHeldReservations', () => {
    const heldMetadata = { amount: 1, policyReservations: [{ windowId: 'w1', amount: '1' }] };

    it('refuses to resume an attempt whose metadata already holds policy reservations', async () => {
      mocks.updateMany.mockResolvedValue({ count: 0 });
      mocks.findUnique
        .mockResolvedValueOnce({ broadcastMetadata: heldMetadata })
        .mockResolvedValueOnce({ ...record, broadcastState: 'unknown', ...sameArtifact, consumedAt: null });
      await expect(claimBroadcast({ ...claimInput(), allowStalled: true, keepHeldReservations: true }))
        .resolves.toEqual({ status: 'busy' });
      expect(mocks.updateMany).toHaveBeenCalledTimes(1);
      expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { ...guards, broadcastState: 'ready' },
      }));
    });

    it.each([
      ['legacy metadata without reservations', { amount: 1 }, { equals: { amount: 1 } }],
      ['no metadata', null, { equals: Prisma.AnyNull }],
      [
        'a no-external-output attempt that holds no reservations',
        { amount: 0, policyReservations: [] },
        { equals: { amount: 0, policyReservations: [] } },
      ],
    ])('resumes %s only while that metadata is unchanged', async (_label, broadcastMetadata, metadataGuard) => {
      mocks.updateMany.mockResolvedValueOnce({ count: 0 });
      mocks.findUnique.mockResolvedValueOnce({ broadcastMetadata });
      await expect(claimBroadcast({ ...claimInput(), keepHeldReservations: true }))
        .resolves.toEqual({ status: 'claimed', record, priorState: 'resumed' });
      expect(mocks.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
        where: expect.objectContaining({ broadcastMetadata: metadataGuard }),
      }));
    });

    it('lets a resume-only claim reuse the held reservations as before', async () => {
      await expect(claimBroadcast({ ...claimInput(), resumeOnly: true }))
        .resolves.toEqual({ status: 'claimed', record, priorState: 'resumed' });
      expect(mocks.findUnique).not.toHaveBeenCalled();
    });
  });

  it.each([{}, { allowStalled: false }])('does not claim a stalled row without allowStalled: %j', async (extra) => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findUnique.mockResolvedValueOnce({
      ...record, broadcastState: 'unknown', broadcastAttemptCount: 60, ...sameArtifact, consumedAt: null,
    });
    await expect(claimBroadcast({ ...claimInput(), ...extra })).resolves.toEqual({ status: 'busy' });
    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['complete', { broadcastState: 'complete', consumedAt: null }, 'complete'],
    ['accepted', { broadcastState: 'accepted', consumedAt: null }, 'accepted'],
    ['consumed', { broadcastState: 'claimed', consumedAt: new Date() }, 'accepted'],
  ])('reports a lost claim race on a %s exact artifact', async (_label, state, status) => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findUnique.mockResolvedValueOnce({ ...record, ...sameArtifact, ...state });
    await expect(claimBroadcast(claimInput())).resolves.toEqual({ status });
  });

  it.each([
    ['missing record', null],
    ['digest', { ...record, snapshotDigest: 'd'.repeat(64), broadcastTxid: 'c'.repeat(64), broadcastRawTx: '00' }],
    ['txid', { ...record, snapshotDigest: 'a'.repeat(64), broadcastTxid: 'd'.repeat(64), broadcastRawTx: '00' }],
    ['witness', { ...record, snapshotDigest: 'a'.repeat(64), broadcastTxid: 'c'.repeat(64), broadcastRawTx: '01' }],
  ])('rejects a lost claim race with conflicting %s evidence', async (_label, current) => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findUnique.mockResolvedValueOnce(current);
    await expect(claimBroadcast(claimInput())).resolves.toEqual({ status: 'conflict' });
  });

  it('uses lease-token compare-and-swap for unknown and accepted outcomes', async () => {
    await expect(markBroadcastUnknown('intent-1', 'lease', 'timeout')).resolves.toBe(true);
    await expect(releaseRejectedBroadcast('intent-1', 'lease', 'rejected')).resolves.toBe(true);
    await expect(markBroadcastAccepted('intent-1', 'lease')).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: 'intent-1', broadcastState: 'claimed', broadcastLeaseToken: 'lease' },
      data: expect.objectContaining({ broadcastState: 'accepted', consumedAt: expect.any(Date) }),
    }));
    expect(mocks.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({
        broadcastState: 'ready',
        broadcastTxid: null,
        broadcastRawTx: null,
        broadcastMetadata: expect.anything(),
      }),
    }));
  });

  it('reports failed lease-token and completion compare-and-swap transitions', async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(markBroadcastUnknown('intent-1', 'wrong-lease', 'timeout')).resolves.toBe(false);
    await expect(markBroadcastComplete('intent-1', 'c'.repeat(64))).resolves.toBe(false);
  });

  it('lists durable uncertain broadcasts with an explicit or default batch limit', async () => {
    mocks.findMany.mockResolvedValue([]);
    const now = new Date('2030-01-01T00:00:00Z');
    await listBroadcastsForReconciliation(now);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
    await listBroadcastsForReconciliation(now, 7);
    expect(mocks.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 7 }));
  });

  it('completes only an accepted record bound to the exact txid', async () => {
    await expect(markBroadcastComplete('intent-1', 'c'.repeat(64))).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'intent-1', broadcastTxid: 'c'.repeat(64), broadcastState: 'accepted' },
      data: { broadcastState: 'complete', broadcastCompletedAt: expect.any(Date) },
    });
  });

  it('gives back the claim attempt only when countAttempt is false', async () => {
    await markBroadcastUnknown('intent-1', 'lease', 'timeout');
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({ broadcastAttemptCount: expect.anything() }),
    }));
    await markBroadcastUnknown('intent-1', 'lease', 'timeout', { countAttempt: true });
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({ broadcastAttemptCount: expect.anything() }),
    }));
    await markBroadcastUnknown('intent-1', 'lease', 'timeout', { countAttempt: false });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'intent-1', broadcastState: 'claimed', broadcastLeaseToken: 'lease' },
      data: expect.objectContaining({
        broadcastState: 'unknown',
        broadcastAttemptCount: { decrement: 1 },
      }),
    });
  });

  it('pins the attempt cap that defines a stalled intent', () => {
    expect(MAX_RECONCILE_ATTEMPTS).toBe(60);
  });

  it('stalls a claimed intent under the lease token at the cap and keeps the raw transaction', async () => {
    await expect(markBroadcastStalled('intent-1', 'lease', 'node said no')).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'intent-1',
        broadcastState: 'claimed',
        broadcastLeaseToken: 'lease',
        broadcastAttemptCount: { gte: 60 },
      },
      data: {
        broadcastState: 'unknown',
        broadcastHoldReason: 'stalled',
        broadcastLeaseToken: null,
        broadcastLeaseExpiresAt: null,
        broadcastLastError: 'node said no',
      },
    });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(markBroadcastStalled('intent-1', 'wrong', 'x')).resolves.toBe(false);
  });

  it('withholds a claimed intent below the cap without overwriting broadcastAttemptCount', async () => {
    await expect(markBroadcastWithheld('intent-1', 'lease', 'CPFP parent confirmed; child withheld')).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'intent-1', broadcastState: 'claimed', broadcastLeaseToken: 'lease' },
      data: {
        broadcastState: 'unknown',
        broadcastHoldReason: 'withheld',
        broadcastLeaseToken: null,
        broadcastLeaseExpiresAt: null,
        broadcastLastError: 'CPFP parent confirmed; child withheld',
      },
    });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(markBroadcastWithheld('intent-1', 'wrong', 'x')).resolves.toBe(false);
  });

  it('excludes held unknown intents from the reconciliation list', async () => {
    mocks.findMany.mockResolvedValue([]);
    await listBroadcastsForReconciliation(new Date('2030-01-01T00:00:00Z'));
    const where = mocks.findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ broadcastState: 'unknown', broadcastHoldReason: null });
    expect(where.OR).toContainEqual({ broadcastState: 'accepted' });
  });

  it('lists stalled broadcasts last attempted at least an hour ago, with an explicit or default limit', async () => {
    mocks.findMany.mockResolvedValue([]);
    const now = new Date('2030-01-01T12:00:00Z');
    await listStalledBroadcastsForLookup(now);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 50,
      where: expect.objectContaining({
        broadcastState: 'unknown',
        broadcastHoldReason: { not: null },
        broadcastLastAttemptAt: { lte: new Date('2030-01-01T11:00:00Z') },
      }),
    }));
    await listStalledBroadcastsForLookup(now, 7);
    expect(mocks.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 7 }));
  });

  it('bumps the stalled lookup time conditionally and reports a lost race', async () => {
    const now = new Date('2030-01-01T12:00:00Z');
    await expect(claimStalledBroadcastLookup('intent-1', now)).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'intent-1',
        broadcastState: 'unknown',
        broadcastHoldReason: { not: null },
        broadcastLastAttemptAt: { lte: new Date('2030-01-01T11:00:00Z') },
      },
      data: { broadcastLastAttemptAt: now },
    });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(claimStalledBroadcastLookup('intent-1', now)).resolves.toBe(false);
  });

  it('accepts a stalled intent without a lease, setting the markBroadcastAccepted field set', async () => {
    const now = new Date('2030-01-01T12:00:00Z');
    await expect(markStalledBroadcastAccepted('intent-1', 'c'.repeat(64), now)).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'intent-1', broadcastState: 'unknown', broadcastHoldReason: { not: null }, broadcastTxid: 'c'.repeat(64),
      },
      data: {
        broadcastState: 'accepted',
        broadcastHoldReason: null,
        broadcastLeaseToken: null,
        broadcastLeaseExpiresAt: null,
        broadcastAcceptedAt: now,
        consumedAt: now,
        broadcastLastError: null,
      },
    });
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(markStalledBroadcastAccepted('intent-1', 'c'.repeat(64))).resolves.toBe(false);
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ broadcastAcceptedAt: expect.any(Date) }),
    }));
  });

  it('moves a failing accepted intent to the back of the reconciliation order', async () => {
    const now = new Date('2030-01-01T12:00:00Z');
    const result = { count: 1 };
    mocks.updateMany.mockResolvedValueOnce(result);
    await expect(deferAcceptedReconciliation('intent-1', now)).resolves.toBe(result);
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'intent-1', broadcastState: 'accepted' },
      data: { broadcastLastAttemptAt: now },
    });
  });
});

describe('payjoin original restoration', () => {
  const digest = 'a'.repeat(64);
  const originalWhere = { id: 'original-1', walletId: 'wallet-1', snapshotDigest: digest, consumedAt: null };
  const parkWhere = {
    id: 'replacement-1',
    walletId: 'wallet-1',
    source: 'payjoin',
    supersededById: null,
    payjoinParkedAt: null,
    consumedAt: null,
    broadcastState: 'ready',
    broadcastTxid: null,
  };
  const replacement = { source: 'payjoin', walletId: 'wallet-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async callback => callback({
      transactionSigningIntent: {
        findFirst: mocks.findFirst,
        findUnique: mocks.findUnique,
        updateMany: mocks.updateMany,
      },
      draftTransaction: { findFirst: mocks.findDraft },
    }));
    mocks.findDraft.mockResolvedValue(null);
    mocks.findFirst.mockResolvedValue({ supersededById: 'replacement-1' });
    mocks.findUnique.mockResolvedValue(replacement);
    mocks.updateMany.mockResolvedValue({ count: 1 });
  });

  it('row-locks a current non-payjoin intent through the draft transaction with a no-op write', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce(null);
    const tx = { transactionSigningIntent: { updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }), findFirst } };

    await expect(lockDraftableIntent('original-1', 'wallet-1', tx as never)).resolves.toBe(true);
    expect(tx.transactionSigningIntent.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'original-1',
        walletId: 'wallet-1',
        supersededById: null,
        payjoinDisclosedAt: null,
        payjoinParkedAt: null,
        source: { not: 'payjoin' },
        consumedAt: null,
        broadcastState: 'ready',
      },
      data: { supersededById: null },
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1', parentIntentId: 'original-1', source: 'payjoin' },
      select: { id: true },
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to lock a restored original that has a payjoin replacement under row lock (C-D9)', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({ id: 'replacement-1' });
    const tx = { transactionSigningIntent: { updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }), findFirst } };

    await expect(lockDraftableIntent('original-1', 'wallet-1', tx as never)).resolves.toBe(false);
    expect(tx.transactionSigningIntent.updateMany).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1', parentIntentId: 'original-1', source: 'payjoin' },
      select: { id: true },
    });
  });

  it('durably marks payjoin disclosure under row lock and checks bound drafts (C-D9)', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    await expect(markPayjoinDisclosed('original-1', 'wallet-1', digest, now)).resolves.toBeUndefined();
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'original-1',
        walletId: 'wallet-1',
        snapshotDigest: digest,
        supersededById: null,
        payjoinParkedAt: null,
        consumedAt: null,
        broadcastState: 'ready',
        source: { not: 'payjoin' },
      },
      data: { payjoinDisclosedAt: now },
    });
    expect(mocks.findDraft).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1', signingIntentId: 'original-1' },
      select: { id: true },
    });

    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(markPayjoinDisclosed('original-1', 'wallet-1', digest, now))
      .rejects.toThrow(SIGNING_INTENT_SUPERSESSION_CONFLICT);

    mocks.findDraft.mockResolvedValueOnce({ id: 'draft-1' });
    await expect(markPayjoinDisclosed('original-1', 'wallet-1', digest, now))
      .rejects.toThrow(SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND);
  });

  it('reports whether an intent has been disclosed to a payjoin receiver', async () => {
    mocks.findFirst.mockResolvedValueOnce({ id: 'original-1' }).mockResolvedValueOnce(null);
    await expect(isPayjoinDisclosed('original-1', 'wallet-1')).resolves.toBe(true);
    await expect(isPayjoinDisclosed('original-1', 'wallet-1')).resolves.toBe(false);
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { id: 'original-1', walletId: 'wallet-1', payjoinDisclosedAt: { not: null } },
      select: { id: true },
    });
  });

  it('reports whether a current intent has a broadcast claimed, uncertain or accepted', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({ id: 'original-1' }).mockResolvedValueOnce(null);
    const tx = { transactionSigningIntent: { findFirst } };

    await expect(hasStartedBroadcast('original-1', 'wallet-1', tx as never)).resolves.toBe(true);
    await expect(hasStartedBroadcast('original-1', 'wallet-1', tx as never)).resolves.toBe(false);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: 'original-1',
        walletId: 'wallet-1',
        supersededById: null,
        NOT: { consumedAt: null, broadcastState: 'ready' },
      },
      select: { id: true },
    });
  });

  it('reports an intent that is superseded, payjoin, or missing as not lockable', async () => {
    const tx = { transactionSigningIntent: { updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }) } };

    await expect(lockDraftableIntent('original-1', 'wallet-1', tx as never)).resolves.toBe(false);
  });

  it('finds the payjoin replacement minted from an intent via parentIntentId', async () => {
    mocks.findFirst.mockResolvedValueOnce({ id: 'replacement-1' });

    await expect(findPayjoinReplacementFor('wallet-1', 'original-1')).resolves.toEqual({ id: 'replacement-1' });
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1', parentIntentId: 'original-1', source: 'payjoin' },
      select: { id: true },
    });
  });

  it('parks the ready replacement with payjoinParkedAt and restores the original without inverting supersededById', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest, now)).resolves.toBe('restored');

    expect(mocks.findFirst).toHaveBeenCalledWith({ where: originalWhere, select: { supersededById: true } });
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { id: 'replacement-1' },
      select: { source: true, walletId: true },
    });
    expect(mocks.updateMany).toHaveBeenNthCalledWith(1, {
      where: parkWhere,
      data: { payjoinParkedAt: now },
    });
    expect(mocks.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'original-1', supersededById: 'replacement-1', consumedAt: null },
      data: { supersededById: null },
    });
  });

  it('reports a missing or digest-mismatched original as not_found', async () => {
    mocks.findFirst.mockResolvedValueOnce(null);

    await expect(restorePayjoinOriginal('original-1', 'wallet-1', 'f'.repeat(64))).resolves.toBe('not_found');
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { ...originalWhere, snapshotDigest: 'f'.repeat(64) },
      select: { supersededById: true },
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('is an idempotent no-op for an original that is not superseded', async () => {
    mocks.findFirst.mockResolvedValueOnce({ supersededById: null });

    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest)).resolves.toBe('not_superseded');
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing replacement', null],
    ['a standard replacement', { source: 'standard', walletId: 'wallet-1' }],
    ['a replacement in another wallet', { source: 'payjoin', walletId: 'wallet-2' }],
  ])('refuses %s as not_payjoin', async (_name, stored) => {
    mocks.findUnique.mockResolvedValueOnce(stored);

    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest)).resolves.toBe('not_payjoin');
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('reports a claimed, unknown, accepted or consumed replacement as in_flight', async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    mocks.findUnique.mockResolvedValueOnce(replacement).mockResolvedValueOnce({ payjoinParkedAt: null });

    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest)).resolves.toBe('in_flight');
    expect(mocks.findUnique).toHaveBeenLastCalledWith({
      where: { id: 'replacement-1' },
      select: { payjoinParkedAt: true },
    });
    expect(mocks.updateMany).toHaveBeenCalledOnce();
  });

  it('treats a replacement a concurrent release already parked as not_superseded', async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    mocks.findUnique
      .mockResolvedValueOnce(replacement)
      .mockResolvedValueOnce({ payjoinParkedAt: new Date('2030-01-01T00:00:00Z') });

    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest)).resolves.toBe('not_superseded');
    expect(mocks.updateMany).toHaveBeenCalledOnce();
  });

  it('reports a replacement that vanished during the re-read as in_flight', async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    mocks.findUnique.mockResolvedValueOnce(replacement).mockResolvedValueOnce(null);

    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest)).resolves.toBe('in_flight');
  });

  it('rolls back when the original changed between the read and the restore', async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    // The code is the rolled-back error's message; callers match on it.
    expect(PAYJOIN_ORIGINAL_RESTORE_CONFLICT).toBe('PAYJOIN_ORIGINAL_RESTORE_CONFLICT');
    await expect(restorePayjoinOriginal('original-1', 'wallet-1', digest))
      .rejects.toThrow(PAYJOIN_ORIGINAL_RESTORE_CONFLICT);
  });

  it('exposes all repository operations on the namespace export', () => {
    expect(transactionSigningIntentRepository).toMatchObject({
      create,
      findById,
      findPayjoinReplacementFor,
      lockDraftableIntent,
      hasStartedBroadcast,
      restorePayjoinOriginal,
      claimBroadcast,
      markBroadcastUnknown,
      markBroadcastStalled,
      markBroadcastWithheld,
      releaseRejectedBroadcast,
      markBroadcastAccepted,
      markBroadcastComplete,
      listBroadcastsForReconciliation,
      listStalledBroadcastsForLookup,
      claimStalledBroadcastLookup,
      markStalledBroadcastAccepted,
      deferAcceptedReconciliation,
    });
  });
});
