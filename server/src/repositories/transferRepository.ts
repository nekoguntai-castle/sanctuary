/**
 * Transfer Repository
 *
 * Abstracts database operations for ownership transfers.
 * Provides centralized access patterns for transfer queries and mutations.
 */

import prisma from '../models/prisma';
import type { OwnershipTransfer, Prisma } from '../generated/prisma/client';
import { createLogger } from '../utils/logger';

import type { PrismaTxClient } from '../models/prisma';
const log = createLogger('TRANSFER:REPO');

type PrismaTx = PrismaTxClient;
type TransferResourceType = 'wallet' | 'device';

const userSelect = { id: true, username: true } as const;

const withUsers = {
  fromUser: { select: userSelect },
  toUser: { select: userSelect },
} as const;

/** Transfer with user relations */
export type TransferWithUsers = OwnershipTransfer & {
  fromUser?: { id: string; username: string } | null;
  toUser?: { id: string; username: string } | null;
};

/** Filter options for user transfer queries */
export interface TransferQueryFilters {
  role?: 'initiator' | 'recipient' | 'all';
  status?: string;
  resourceType?: string;
}

/** Conditions for atomic status updates */
export interface AtomicUpdateConditions {
  status?: string | { in: string[] };
  fromUserId?: string;
  toUserId?: string;
  expiresAt?: { gt: Date };
}

/**
 * Find a transfer by ID
 */
export async function findById(
  transferId: string,
  tx?: PrismaTx
): Promise<OwnershipTransfer | null> {
  const client = tx ?? prisma;
  return client.ownershipTransfer.findUnique({
    where: { id: transferId },
  });
}

/**
 * Find a transfer by ID with user relations
 */
export async function findByIdWithUsers(
  transferId: string,
  tx?: PrismaTx
): Promise<TransferWithUsers | null> {
  const client = tx ?? prisma;
  return client.ownershipTransfer.findUnique({
    where: { id: transferId },
    include: withUsers,
  });
}

/** Shared predicate for live (unexpired pending/accepted) transfers. */
export function liveTransferWhere(
  now: Date = new Date()
): Prisma.OwnershipTransferWhereInput {
  return {
    status: { in: ['pending', 'accepted'] },
    expiresAt: { gt: now },
  };
}

/** Shared predicate for overdue (expired pending/accepted) transfers. */
export function expiredTransferWhere(
  now: Date = new Date()
): Prisma.OwnershipTransferWhereInput {
  return {
    status: { in: ['pending', 'accepted'] },
    expiresAt: { lte: now },
  };
}

/** True when a transfer row is effectively expired (either marked expired or overdue). */
export function isTransferExpired(
  transfer: Pick<OwnershipTransfer, 'status' | 'expiresAt'>,
  now: Date = new Date()
): boolean {
  if (transfer.status === 'expired') return true;
  return (transfer.status === 'pending' || transfer.status === 'accepted') && now >= transfer.expiresAt;
}

/**
 * Build where clause for user transfer queries
 */
function buildUserTransferWhere(
  userId: string,
  filters: TransferQueryFilters = {},
  now: Date = new Date()
): Prisma.OwnershipTransferWhereInput {
  const { role = 'all', status = 'all', resourceType } = filters;
  const where: Prisma.OwnershipTransferWhereInput = {};

  // Role filter
  if (role === 'initiator') {
    where.fromUserId = userId;
  } else if (role === 'recipient') {
    where.toUserId = userId;
  } else {
    where.OR = [{ fromUserId: userId }, { toUserId: userId }];
  }

  // Status filter
  if (status === 'active') {
    Object.assign(where, liveTransferWhere(now));
  } else if (status === 'pending' || status === 'accepted') {
    where.status = status;
    where.expiresAt = { gt: now };
  } else if (status === 'expired') {
    const expiredCondition: Prisma.OwnershipTransferWhereInput = {
      OR: [{ status: 'expired' }, expiredTransferWhere(now)],
    };
    if (where.OR) {
      where.AND = [{ OR: where.OR }, expiredCondition];
      delete where.OR;
    } else {
      Object.assign(where, expiredCondition);
    }
  } else if (status !== 'all') {
    where.status = status;
  }

  // Resource type filter
  if (resourceType) {
    where.resourceType = resourceType;
  }

  return where;
}

/**
 * Find transfers for a user with optional filters
 */
export async function findByUser(
  userId: string,
  filters: TransferQueryFilters = {}
): Promise<TransferWithUsers[]> {
  const where = buildUserTransferWhere(userId, filters);
  return prisma.ownershipTransfer.findMany({
    where,
    include: withUsers,
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Count transfers for a user with optional filters (for pagination)
 */
export async function countByUser(
  userId: string,
  filters: TransferQueryFilters = {}
): Promise<number> {
  const where = buildUserTransferWhere(userId, filters);
  return prisma.ownershipTransfer.count({ where });
}

/**
 * Check if a resource has an active (unexpired pending or accepted) transfer
 */
export async function hasActiveTransfer(
  resourceType: string,
  resourceId: string,
  tx?: PrismaTx
): Promise<boolean> {
  const client = tx ?? prisma;
  const count = await client.ownershipTransfer.count({
    where: {
      resourceType,
      resourceId,
      ...liveTransferWhere(),
    },
  });
  return count > 0;
}

/**
 * Lazily expire overdue pending/accepted transfers for a single resource.
 */
export async function expireOverdueForResource(
  resourceType: string,
  resourceId: string,
  tx?: PrismaTx,
  now: Date = new Date()
): Promise<number> {
  const client = tx ?? prisma;
  const result = await client.ownershipTransfer.updateMany({
    where: {
      resourceType,
      resourceId,
      status: { in: ['pending', 'accepted'] },
      expiresAt: { lte: now },
    },
    data: {
      status: 'expired',
    },
  });
  return result.count;
}

/**
 * Check direct resource ownership inside the caller's transaction snapshot.
 * Group-derived ownership intentionally does not authorize initiating a
 * transfer because only a directly assigned owner can relinquish ownership.
 */
export async function isDirectResourceOwner(
  resourceType: TransferResourceType,
  resourceId: string,
  userId: string,
  tx: PrismaTx,
): Promise<boolean> {
  if (resourceType === 'wallet') {
    const direct = await tx.walletUser.findFirst({
      where: { walletId: resourceId, userId },
      select: { role: true },
    });
    return direct?.role === 'owner';
  }

  const direct = await tx.deviceUser.findFirst({
    where: { deviceId: resourceId, userId },
    select: { role: true },
  });
  return direct?.role === 'owner';
}

/**
 * Check effective ownership inside the caller's transaction snapshot.
 * A direct assignment takes precedence; group-derived ownership is considered
 * only when the user has no direct assignment for the resource.
 */
export async function isEffectiveResourceOwner(
  resourceType: TransferResourceType,
  resourceId: string,
  userId: string,
  tx: PrismaTx,
): Promise<boolean> {
  if (resourceType === 'wallet') {
    const direct = await tx.walletUser.findFirst({
      where: { walletId: resourceId, userId },
      select: { role: true },
    });
    if (direct) return direct.role === 'owner';

    const grouped = await tx.wallet.findFirst({
      where: {
        id: resourceId,
        group: { members: { some: { userId } } },
      },
      select: { groupRole: true },
    });
    return grouped?.groupRole === 'owner';
  }

  const direct = await tx.deviceUser.findFirst({
    where: { deviceId: resourceId, userId },
    select: { role: true },
  });
  if (direct) return direct.role === 'owner';

  const grouped = await tx.device.findFirst({
    where: {
      id: resourceId,
      group: { members: { some: { userId } } },
    },
    select: { groupRole: true },
  });
  return grouped?.groupRole === 'owner';
}

/**
 * Fence ownership changes on the canonical resource row.
 * Call before ownership reads inside a serializable transaction; concurrent
 * ownership writes force the caller to retry with a fresh snapshot.
 */
export async function lockResourceOwnership(
  resourceType: TransferResourceType,
  resourceId: string,
  tx: PrismaTx,
): Promise<void> {
  // A logical no-op UPDATE creates an MVCC write fence on the canonical
  // resource row. Under Serializable isolation, a waiter whose ownership
  // snapshot became stale receives P2034 and retries the whole workflow with a
  // fresh snapshot. A transaction advisory lock alone is insufficient because
  // acquiring it establishes the stale snapshot before the wait.
  if (resourceType === 'wallet') {
    await tx.$executeRaw`
      UPDATE "wallets" SET "updatedAt" = "updatedAt" WHERE "id" = ${resourceId}
    `;
    return;
  }

  await tx.$executeRaw`
    UPDATE "devices" SET "updatedAt" = "updatedAt" WHERE "id" = ${resourceId}
  `;
}

/**
 * Get count of live pending incoming transfers for a user (notification badge)
 */
export async function getPendingIncomingCount(userId: string): Promise<number> {
  return prisma.ownershipTransfer.count({
    where: {
      ...liveTransferWhere(),
      toUserId: userId,
      status: 'pending',
    },
  });
}

/**
 * Get count of live transfers awaiting owner confirmation (notification badge)
 */
export async function getAwaitingConfirmationCount(userId: string): Promise<number> {
  return prisma.ownershipTransfer.count({
    where: {
      ...liveTransferWhere(),
      fromUserId: userId,
      status: 'accepted',
    },
  });
}

/**
 * Atomic status update using updateMany with WHERE conditions
 * Returns the number of records updated (0 means conditions not met - race lost)
 */
export async function atomicStatusUpdate(
  transferId: string,
  conditions: AtomicUpdateConditions,
  data: Prisma.OwnershipTransferUpdateManyMutationInput
): Promise<number> {
  const result = await prisma.ownershipTransfer.updateMany({
    where: {
      id: transferId,
      ...conditions,
    },
    data,
  });
  return result.count;
}

/**
 * Create a new transfer record
 */
export async function create(
  data: Prisma.OwnershipTransferUncheckedCreateInput,
  tx?: PrismaTx
): Promise<TransferWithUsers> {
  const client = tx ?? prisma;
  return client.ownershipTransfer.create({
    data,
    include: withUsers,
  });
}

/**
 * Update a transfer by ID (within a transaction)
 */
export async function update(
  transferId: string,
  data: Prisma.OwnershipTransferUpdateInput,
  tx?: PrismaTx
): Promise<OwnershipTransfer> {
  const client = tx ?? prisma;
  return client.ownershipTransfer.update({
    where: { id: transferId },
    data,
  });
}

/**
 * Expire overdue transfers (maintenance cleanup)
 * Updates all pending/accepted transfers past their expiry date
 * Returns count of expired transfers
 */
export async function expireOverdue(now: Date = new Date()): Promise<number> {
  const result = await prisma.ownershipTransfer.updateMany({
    where: expiredTransferWhere(now),
    data: {
      status: 'expired',
    },
  });

  if (result.count > 0) {
    log.info('Expired overdue transfers', { count: result.count });
  }

  return result.count;
}

/**
 * Execute a callback inside a serializable-isolation transaction.
 * Used by transfer operations that need race-condition protection.
 */
export async function withSerializableTransaction<T>(
  fn: (tx: PrismaTx) => Promise<T>
): Promise<T> {
  return prisma.$transaction(fn, { isolationLevel: 'Serializable' });
}

// Export as namespace
export const transferRepository = {
  findById,
  findByIdWithUsers,
  findByUser,
  countByUser,
  hasActiveTransfer,
  expireOverdueForResource,
  liveTransferWhere,
  expiredTransferWhere,
  isTransferExpired,
  isDirectResourceOwner,
  isEffectiveResourceOwner,
  lockResourceOwnership,
  getPendingIncomingCount,
  getAwaitingConfirmationCount,
  atomicStatusUpdate,
  create,
  update,
  expireOverdue,
  withSerializableTransaction,
};

export default transferRepository;
