/**
 * Policy Repository
 *
 * Data access layer for vault policies, approval requests, votes, and events.
 */

import prisma from '../models/prisma';
import type { PrismaTxClient } from '../models/prisma';
import type { VaultPolicy, ApprovalRequest, ApprovalVote, PolicyEvent, PolicyAddress } from '../generated/prisma/client';
import { Prisma } from '../generated/prisma/client';
import { ACTIONABLE_DRAFT_STATUS_VALUES } from '@sanctuary/shared/constants/drafts';
import { RESOLVED_APPROVAL_STATUSES } from './approvalStatuses';
import { liveDraftWhere } from './draftRepository';
import type {
  PolicyType,
  PolicySourceType,
  ApprovalRequestStatus,
  VoteDecision,
  AddressListType,
  WindowType,
} from '../services/vaultPolicy/types';

// Reserved non-user UUID for wallet-scoped usage windows. Keeping userId non-null
// lets the composite unique index prevent duplicate concurrent wallet windows.
export const WALLET_SCOPED_USAGE_WINDOW_USER_ID = '00000000-0000-0000-0000-000000000000';

export type PolicyDbClient = Pick<typeof prisma, 'vaultPolicy' | 'approvalRequest'>;
export type PolicyVoteDbClient = Pick<typeof prisma, 'vaultPolicy' | 'approvalRequest' | 'approvalVote'>;

/**
 * Run a policy/approval workflow atomically inside a single Prisma transaction.
 */
export async function withPolicyTransaction<T>(
  operation: (client: PrismaTxClient) => Promise<T>
): Promise<T> {
  return prisma.$transaction(operation);
}

/**
 * Lock an ApprovalRequest row `FOR UPDATE` inside an active transaction to
 * serialize votes, expiry resolution, and policy deletion.
 */
export async function lockApprovalRequestForUpdate(
  requestId: string,
  client: PrismaTxClient
): Promise<boolean> {
  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id"
    FROM "approval_requests"
    WHERE "id" = ${requestId}
    FOR UPDATE
  `);
  return rows.length > 0;
}

/**
 * Lock all ApprovalRequest rows for a draft in deterministic ID order `FOR UPDATE`
 * inside an active transaction to serialize owner override with concurrent votes.
 */
export async function lockApprovalRequestsForDraftForUpdate(
  draftTransactionId: string,
  client: PrismaTxClient
): Promise<string[]> {
  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id"
    FROM "approval_requests"
    WHERE "draftTransactionId" = ${draftTransactionId}
    ORDER BY "id" ASC
    FOR UPDATE
  `);
  return rows.map(row => row.id);
}

// ========================================
// VAULT POLICY CRUD
// ========================================

type CreatePolicyInput = {
  walletId?: string;
  groupId?: string;
  name: string;
  description?: string | null;
  type: PolicyType;
  config: Prisma.InputJsonValue;
  priority?: number;
  enforcement?: string;
  enabled?: boolean;
  createdBy: string;
  sourceType?: PolicySourceType;
  sourceId?: string;
};

const defaultPolicyCreateValues = {
  walletId: null,
  groupId: null,
  description: null,
  priority: 0,
  enforcement: 'enforce',
  enabled: true,
  sourceType: 'wallet',
  sourceId: null,
};

export async function findPoliciesByWalletId(walletId: string): Promise<VaultPolicy[]> {
  return prisma.vaultPolicy.findMany({
    where: { walletId, enabled: true },
    orderBy: { priority: 'asc' },
  });
}

export async function findAllPoliciesForWallet(walletId: string): Promise<VaultPolicy[]> {
  return prisma.vaultPolicy.findMany({
    where: { walletId },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });
}

export async function findSystemPolicies(): Promise<VaultPolicy[]> {
  return prisma.vaultPolicy.findMany({
    where: { walletId: null, groupId: null, sourceType: 'system' },
    orderBy: { priority: 'asc' },
  });
}

export async function findGroupPolicies(groupId: string): Promise<VaultPolicy[]> {
  return prisma.vaultPolicy.findMany({
    where: { groupId },
    orderBy: { priority: 'asc' },
  });
}

export async function findPolicyById(policyId: string, client?: PolicyDbClient): Promise<VaultPolicy | null> {
  const db = client ?? prisma;
  return db.vaultPolicy.findUnique({
    where: { id: policyId },
  });
}

export async function findPolicyByIdInWallet(
  policyId: string,
  walletId: string
): Promise<VaultPolicy | null> {
  return prisma.vaultPolicy.findFirst({
    where: { id: policyId, walletId },
  });
}

export async function createPolicy(data: CreatePolicyInput): Promise<VaultPolicy> {
  return prisma.vaultPolicy.create({
    data: buildPolicyCreateData(data),
  });
}

function buildPolicyCreateData(data: CreatePolicyInput) {
  return {
    ...defaultPolicyCreateValues,
    ...compactNullish({
      walletId: data.walletId,
      groupId: data.groupId,
      description: data.description,
      priority: data.priority,
      enforcement: data.enforcement,
      enabled: data.enabled,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
    }),
    name: data.name,
    type: data.type,
    config: data.config,
    createdBy: data.createdBy,
  };
}

function compactNullish<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
  ) as Partial<T>;
}

export async function updatePolicy(
  policyId: string,
  data: {
    name?: string;
    description?: string | null;
    config?: Prisma.InputJsonValue;
    priority?: number;
    enforcement?: string;
    enabled?: boolean;
    updatedBy?: string;
  }
): Promise<VaultPolicy> {
  return prisma.vaultPolicy.update({
    where: { id: policyId },
    data: {
      ...(data.name !== undefined && { name: data.name }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.config !== undefined && { config: data.config }),
      ...(data.priority !== undefined && { priority: data.priority }),
      ...(data.enforcement !== undefined && { enforcement: data.enforcement }),
      ...(data.enabled !== undefined && { enabled: data.enabled }),
      ...(data.updatedBy !== undefined && { updatedBy: data.updatedBy }),
    },
  });
}

export async function removePolicy(policyId: string, client?: PolicyDbClient): Promise<void> {
  const db = client ?? prisma;
  await db.vaultPolicy.delete({
    where: { id: policyId },
  });
}

// ========================================
// APPROVAL REQUESTS
// ========================================

/**
 * Drafts still pending approval that hold a request under a policy (each listed
 * once). Resolved drafts are excluded so a policy delete can't overturn them.
 */
export async function findPendingDraftIdsWithApprovalRequestsForPolicy(
  policyId: string,
  client?: PolicyDbClient
): Promise<string[]> {
  const db = client ?? prisma;
  const rows = await db.approvalRequest.findMany({
    where: { policyId, draftTransaction: { approvalStatus: 'pending' } },
    select: { draftTransactionId: true },
    distinct: ['draftTransactionId'],
  });
  return rows.map(row => row.draftTransactionId);
}

export async function findApprovalRequestsByDraftId(
  draftTransactionId: string,
  client?: PolicyDbClient
): Promise<(ApprovalRequest & { votes: ApprovalVote[] })[]> {
  const db = client ?? prisma;
  return db.approvalRequest.findMany({
    where: { draftTransactionId },
    include: { votes: true },
    orderBy: { createdAt: 'asc' },
  });
}

export async function findApprovalRequestById(
  requestId: string,
  client?: PolicyDbClient
): Promise<(ApprovalRequest & { votes: ApprovalVote[] }) | null> {
  const db = client ?? prisma;
  return db.approvalRequest.findUnique({
    where: { id: requestId },
    include: { votes: true },
  });
}

export async function findPendingApprovalsForUser(
  walletIds: string[],
  now: Date = new Date()
): Promise<(ApprovalRequest & { votes: ApprovalVote[]; draftTransaction: { walletId: string; recipient: string; amount: bigint } })[]> {
  if (walletIds.length === 0) return [];

  return prisma.approvalRequest.findMany({
    where: {
      status: 'pending',
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } },
      ],
      draftTransaction: {
        walletId: { in: walletIds },
        status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
        // A sibling request on a draft already settled by another request can
        // no longer be voted on, so it is not pending for anyone.
        approvalStatus: { notIn: [...RESOLVED_APPROVAL_STATUSES] },
        ...liveDraftWhere(now),
      },
    },
    include: {
      votes: true,
      draftTransaction: {
        select: { walletId: true, recipient: true, amount: true },
      },
    },
    orderBy: { createdAt: 'asc' },
  });
}

export async function createApprovalRequest(data: {
  draftTransactionId: string;
  policyId: string;
  requiredApprovals: number;
  quorumType?: string;
  allowSelfApproval?: boolean;
  vetoDeadline?: Date;
  expiresAt?: Date;
}, client?: PolicyDbClient): Promise<ApprovalRequest> {
  const db = client ?? prisma;
  return db.approvalRequest.create({
    data: {
      draftTransactionId: data.draftTransactionId,
      policyId: data.policyId,
      requiredApprovals: data.requiredApprovals,
      quorumType: data.quorumType ?? 'any_n',
      allowSelfApproval: data.allowSelfApproval ?? false,
      vetoDeadline: data.vetoDeadline ?? null,
      expiresAt: data.expiresAt ?? null,
    },
  });
}

/** Bound for one expiry sweep; the hourly job picks up any remainder. */
const EXPIRY_SWEEP_LIMIT = 500;

/** Pending approval requests whose expiry has passed, oldest expiry first. */
export async function findOverduePendingApprovalRequests(
  now: Date
): Promise<Array<Pick<ApprovalRequest, 'id' | 'draftTransactionId'>>> {
  return prisma.approvalRequest.findMany({
    where: { status: 'pending', expiresAt: { lte: now } },
    select: { id: true, draftTransactionId: true },
    orderBy: { expiresAt: 'asc' },
    take: EXPIRY_SWEEP_LIMIT,
  });
}

/**
 * Actionable drafts still marked pending although no approval request row is
 * left (a policy or group delete cascaded them away).
 */
export async function findPendingDraftIdsWithoutApprovalRequests(): Promise<string[]> {
  const rows = await prisma.draftTransaction.findMany({
    where: {
      approvalStatus: 'pending',
      status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
      approvalRequests: { none: {} },
    },
    select: { id: true },
    take: EXPIRY_SWEEP_LIMIT,
  });
  return rows.map(row => row.id);
}

/** Drafts still awaiting approval although one of their requests already expired. */
export async function findPendingDraftIdsWithExpiredRequests(): Promise<string[]> {
  const rows = await prisma.approvalRequest.findMany({
    where: { status: 'expired', draftTransaction: { approvalStatus: 'pending' } },
    select: { draftTransactionId: true },
    distinct: ['draftTransactionId'],
    take: EXPIRY_SWEEP_LIMIT,
  });
  return rows.map(row => row.draftTransactionId);
}

/**
 * Resolve an approval request, but only while it is still pending.
 *
 * Two voters can reach resolution concurrently from disjoint vote snapshots —
 * each re-reads the request after its own vote commits, and neither is
 * guaranteed to see the other. An unconditional `update()` by id let whichever
 * transaction committed last win, so an approval could overwrite a recorded
 * rejection and leave the draft approved for broadcast.
 *
 * The `status: 'pending'` predicate makes the write the serialization point:
 * exactly one resolver observes a non-zero count. Callers must treat a `null`
 * return as "another resolver settled this" and must not derive draft state
 * from a resolution they did not perform.
 */
export async function resolveApprovalRequestIfPending(
  requestId: string,
  status: Exclude<ApprovalRequestStatus, 'pending'>,
  resolvedAt?: Date,
  client?: PolicyDbClient
): Promise<ApprovalRequest | null> {
  const db = client ?? prisma;
  const { count } = await db.approvalRequest.updateMany({
    where: { id: requestId, status: 'pending' },
    data: {
      status,
      resolvedAt: resolvedAt ?? new Date(),
    },
  });

  if (count === 0) {
    return null;
  }

  return db.approvalRequest.findUnique({ where: { id: requestId } });
}

// ========================================
// APPROVAL VOTES
// ========================================

export async function createVote(
  data: {
    approvalRequestId: string;
    userId: string;
    decision: VoteDecision;
    reason?: string;
  },
  client?: PolicyVoteDbClient
): Promise<ApprovalVote> {
  const db = client ?? prisma;
  return db.approvalVote.create({
    data: {
      approvalRequestId: data.approvalRequestId,
      userId: data.userId,
      decision: data.decision,
      reason: data.reason ?? null,
    },
  });
}

export async function findVoteByUserAndRequest(
  approvalRequestId: string,
  userId: string,
  client?: PolicyVoteDbClient
): Promise<ApprovalVote | null> {
  const db = client ?? prisma;
  return db.approvalVote.findUnique({
    where: {
      approvalRequestId_userId: {
        approvalRequestId,
        userId,
      },
    },
  });
}

// ========================================
// POLICY EVENTS
// ========================================

export async function createPolicyEvent(data: {
  policyId?: string;
  walletId: string;
  draftTransactionId?: string;
  userId?: string;
  eventType: string;
  details: Prisma.InputJsonValue;
}): Promise<PolicyEvent> {
  return prisma.policyEvent.create({
    data: {
      policyId: data.policyId ?? null,
      walletId: data.walletId,
      draftTransactionId: data.draftTransactionId ?? null,
      userId: data.userId ?? null,
      eventType: data.eventType,
      details: data.details,
    },
  });
}

export async function findPolicyEvents(
  walletId: string,
  options?: {
    policyId?: string;
    eventType?: string;
    from?: Date;
    to?: Date;
    limit?: number;
    offset?: number;
  }
): Promise<{ events: PolicyEvent[]; total: number }> {
  const where: Prisma.PolicyEventWhereInput = {
    walletId,
    ...(options?.policyId && { policyId: options.policyId }),
    ...(options?.eventType && { eventType: options.eventType }),
    ...(options?.from || options?.to
      ? {
          createdAt: {
            ...(options.from && { gte: options.from }),
            ...(options.to && { lte: options.to }),
          },
        }
      : {}),
  };

  const [events, total] = await Promise.all([
    prisma.policyEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: options?.limit ?? 50,
      skip: options?.offset ?? 0,
    }),
    prisma.policyEvent.count({ where }),
  ]);

  return { events, total };
}

// ========================================
// POLICY ADDRESSES
// ========================================

export async function findPolicyAddresses(
  policyId: string,
  listType?: AddressListType
): Promise<PolicyAddress[]> {
  return prisma.policyAddress.findMany({
    where: {
      policyId,
      ...(listType && { listType }),
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function createPolicyAddress(data: {
  policyId: string;
  address: string;
  label?: string;
  listType: AddressListType;
  addedBy: string;
}): Promise<PolicyAddress> {
  return prisma.policyAddress.create({
    data: {
      policyId: data.policyId,
      address: data.address,
      label: data.label ?? null,
      listType: data.listType,
      addedBy: data.addedBy,
    },
  });
}

export async function removePolicyAddress(addressId: string): Promise<void> {
  await prisma.policyAddress.delete({
    where: { id: addressId },
  });
}

export async function findPolicyAddressByAddress(
  policyId: string,
  address: string
): Promise<PolicyAddress | null> {
  return prisma.policyAddress.findUnique({
    where: {
      policyId_address: {
        policyId,
        address,
      },
    },
  });
}

export async function findPolicyAddressById(
  addressId: string
): Promise<PolicyAddress | null> {
  return prisma.policyAddress.findUnique({
    where: { id: addressId },
  });
}

// ========================================
// POLICY USAGE WINDOWS
// ========================================

export async function findUsageWindow(data: {
  policyId: string;
  walletId: string;
  userId?: string;
  windowType: WindowType;
  windowStart: Date;
}): Promise<{ id: string; totalSpent: bigint; txCount: number } | null> {
  const resolvedUserId = data.userId ?? WALLET_SCOPED_USAGE_WINDOW_USER_ID;

  const existing = await prisma.policyUsageWindow.findFirst({
    where: {
      policyId: data.policyId,
      walletId: data.walletId,
      userId: resolvedUserId,
      windowType: data.windowType,
      windowStart: data.windowStart,
    },
  });

  if (!existing) {
    return null;
  }

  return { id: existing.id, totalSpent: existing.totalSpent, txCount: existing.txCount };
}

export async function findOrCreateUsageWindow(data: {
  policyId: string;
  walletId: string;
  userId?: string;
  windowType: WindowType;
  windowStart: Date;
  windowEnd: Date;
}): Promise<{ id: string; totalSpent: bigint; txCount: number }> {
  // Use find-then-create to handle concurrent access safely.
  // The unique constraint on (policyId, walletId, userId, windowType, windowStart)
  // ensures no duplicates even under concurrent requests.
  const resolvedUserId = data.userId ?? WALLET_SCOPED_USAGE_WINDOW_USER_ID;

  // Try fast path first
  const existing = await findUsageWindow(data);
  if (existing) {
    return existing;
  }

  // Create with conflict handling — if another request created it concurrently, retry the find
  try {
    const created = await prisma.policyUsageWindow.create({
      data: {
        policyId: data.policyId,
        walletId: data.walletId,
        userId: resolvedUserId,
        windowType: data.windowType,
        windowStart: data.windowStart,
        windowEnd: data.windowEnd,
        totalSpent: BigInt(0),
        txCount: 0,
      },
    });
    return { id: created.id, totalSpent: created.totalSpent, txCount: created.txCount };
  } catch (error) {
    // Unique constraint violation — another request created it first, fetch it
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const retried = await prisma.policyUsageWindow.findFirst({
        where: {
          policyId: data.policyId,
          walletId: data.walletId,
          userId: resolvedUserId,
          windowType: data.windowType,
          windowStart: data.windowStart,
        },
      });
      if (retried) {
        return { id: retried.id, totalSpent: retried.totalSpent, txCount: retried.txCount };
      }
    }
    throw error;
  }
}

export async function incrementUsageWindow(
  windowId: string,
  amount: bigint
): Promise<void> {
  await prisma.policyUsageWindow.update({
    where: { id: windowId },
    data: {
      totalSpent: { increment: amount },
      txCount: { increment: 1 },
    },
  });
}

/**
 * Reserve usage against a window by conditionally incrementing it only if
 * the relevant limit is not yet exceeded. Guards on exactly one clause —
 * `totalSpent` for a spend-limit reservation, `txCount` for a velocity
 * reservation — mirroring the evaluator that owns that limit type. A
 * `count` of 0 means the reservation was lost to a concurrent reservation
 * (or another process) that already consumed the remaining headroom; the
 * caller must not treat the window as incremented.
 */
export async function reserveUsageWindow(data: {
  windowId: string;
  amount: bigint;
  spendLimit?: bigint;
  txLimit?: number;
}): Promise<{ count: number }> {
  const where: Prisma.PolicyUsageWindowWhereInput = { id: data.windowId };
  if (data.spendLimit !== undefined) {
    where.totalSpent = { lte: data.spendLimit - data.amount };
  } else if (data.txLimit !== undefined) {
    where.txCount = { lt: data.txLimit };
  }
  return prisma.policyUsageWindow.updateMany({
    where,
    data: {
      totalSpent: { increment: data.amount },
      txCount: { increment: 1 },
    },
  });
}

/**
 * Release a previously reserved usage window. Floored at 0 via the where
 * guard — a window already at or below the release amount is left alone
 * rather than driven negative, so a duplicate or out-of-order release
 * cannot corrupt the window.
 */
export async function releaseUsageWindow(data: {
  windowId: string;
  amount: bigint;
}): Promise<void> {
  await prisma.policyUsageWindow.updateMany({
    where: {
      id: data.windowId,
      totalSpent: { gte: data.amount },
      txCount: { gt: 0 },
    },
    data: {
      totalSpent: { decrement: data.amount },
      txCount: { decrement: 1 },
    },
  });
}

// ========================================
// COUNTS
// ========================================

export async function countPoliciesByWalletId(walletId: string): Promise<number> {
  return prisma.vaultPolicy.count({ where: { walletId } });
}

export async function countPendingApprovalsByDraftId(draftTransactionId: string): Promise<number> {
  return prisma.approvalRequest.count({
    where: { draftTransactionId, status: 'pending' },
  });
}

// ========================================
// SUPPORT PACKAGE STATS
// ========================================

export interface PolicySupportStats {
  totalPolicies: number;
  enabledPolicies: number;
  policiesByType: Record<string, number>;
  policiesBySourceType: Record<string, number>;
  approvalsByStatus: Record<string, number>;
  eventsByTypeLast7d: Record<string, number>;
  activeUsageWindows: number;
}

export async function getSupportStats(now: Date = new Date()): Promise<PolicySupportStats> {
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  const [total, enabled, byType, bySource, approvals, events, activeWindows] = await Promise.all([
    prisma.vaultPolicy.count(),
    prisma.vaultPolicy.count({ where: { enabled: true } }),
    prisma.vaultPolicy.groupBy({ by: ['type'], _count: { _all: true } }),
    prisma.vaultPolicy.groupBy({ by: ['sourceType'], _count: { _all: true } }),
    prisma.approvalRequest.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.policyEvent.groupBy({
      by: ['eventType'],
      where: { createdAt: { gte: sevenDaysAgo } },
      _count: { _all: true },
    }),
    prisma.policyUsageWindow.count({ where: { windowEnd: { gt: now } } }),
  ]);

  return {
    totalPolicies: total,
    enabledPolicies: enabled,
    policiesByType: Object.fromEntries(byType.map(r => [r.type, r._count._all])),
    policiesBySourceType: Object.fromEntries(bySource.map(r => [r.sourceType, r._count._all])),
    approvalsByStatus: Object.fromEntries(approvals.map(r => [r.status, r._count._all])),
    eventsByTypeLast7d: Object.fromEntries(events.map(r => [r.eventType, r._count._all])),
    activeUsageWindows: activeWindows,
  };
}

// ========================================
// Export
// ========================================

export const policyRepository = {
  withTransaction: withPolicyTransaction,
  lockApprovalRequestForUpdate,
  lockApprovalRequestsForDraftForUpdate,
  findPendingDraftIdsWithoutApprovalRequests,
  findPendingDraftIdsWithApprovalRequestsForPolicy,
  // Policies
  findPoliciesByWalletId,
  findAllPoliciesForWallet,
  findSystemPolicies,
  findGroupPolicies,
  findPolicyById,
  findPolicyByIdInWallet,
  createPolicy,
  updatePolicy,
  removePolicy,
  countPoliciesByWalletId,
  // Approval requests
  findApprovalRequestsByDraftId,
  findApprovalRequestById,
  findPendingApprovalsForUser,
  createApprovalRequest,
  resolveApprovalRequestIfPending,
  findOverduePendingApprovalRequests,
  findPendingDraftIdsWithExpiredRequests,
  countPendingApprovalsByDraftId,
  // Votes
  createVote,
  findVoteByUserAndRequest,
  // Events
  createPolicyEvent,
  findPolicyEvents,
  // Addresses
  findPolicyAddresses,
  createPolicyAddress,
  removePolicyAddress,
  findPolicyAddressByAddress,
  findPolicyAddressById,
  // Usage windows
  findUsageWindow,
  findOrCreateUsageWindow,
  incrementUsageWindow,
  reserveUsageWindow,
  releaseUsageWindow,
  // Support package
  getSupportStats,
};

export default policyRepository;
