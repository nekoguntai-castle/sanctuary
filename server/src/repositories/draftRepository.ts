/**
 * Draft Repository
 *
 * Abstracts database operations for draft transactions.
 * Provides centralized access patterns for draft management.
 */

import prisma from '../models/prisma';
import type { PrismaTxClient } from '../models/prisma';
import { Prisma } from '../generated/prisma/client';
import type { DraftTransaction } from '../generated/prisma/client';
import {
  ACTIONABLE_DRAFT_STATUS_VALUES,
  BROADCASTED_DRAFT_STATUS,
  type DraftLifecycleStatus,
  type DraftStatus,
  type ApprovalStatus,
} from '@sanctuary/shared/constants/drafts';
import { buildWalletAccessWhere } from './accessControl';
import { RESOLVED_APPROVAL_STATUSES } from './approvalStatuses';

/**
 * Draft status types. Broadcasted is a retained terminal state: default
 * repository list/update/cleanup paths treat it as archived, not actionable.
 */
export const ACTIONABLE_DRAFT_STATUSES = ACTIONABLE_DRAFT_STATUS_VALUES;
export const ACTIONABLE_DRAFT_WHERE: Prisma.DraftTransactionWhereInput = {
  status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
};
export { BROADCASTED_DRAFT_STATUS };
export type { DraftLifecycleStatus, DraftStatus };

/**
 * Create draft input
 */
export interface CreateDraftInput {
  walletId: string;
  userId: string;
  recipient: string;
  amount: bigint;
  feeRate: number;
  selectedUtxoIds: string[];
  enableRBF: boolean;
  subtractFees: boolean;
  sendMax: boolean;
  outputs?: Prisma.InputJsonValue | null;
  inputs?: Prisma.InputJsonValue | null;
  decoyOutputs?: Prisma.InputJsonValue | null;
  payjoinUrl?: string | null;
  isRBF: boolean;
  label?: string | null;
  memo?: string | null;
  psbtBase64: string;
  signedPsbtBase64?: string | null;
  signedDeviceIds?: string[];
  status?: DraftStatus;
  approvalStatus?: ApprovalStatus;
  fee: bigint;
  totalInput: bigint;
  totalOutput: bigint;
  changeAmount: bigint;
  changeAddress?: string | null;
  effectiveAmount: bigint;
  inputPaths: string[];
  signingIntentId: string;
  signingIntentDigest: string;
  signingContext?: Prisma.InputJsonValue;
  agentId?: string | null;
  agentOperationalWalletId?: string | null;
  expiresAt: Date;
}

/**
 * Update draft input
 */
export interface UpdateDraftInput {
  signedPsbtBase64?: string;
  signedDeviceIds?: string[];
  status?: DraftStatus;
  label?: string | null;
  memo?: string | null;
  expectedUpdatedAt?: Date;
}

export type DraftDbClient = Pick<typeof prisma, 'draftTransaction'>;

export interface UpdateApprovalStatusOptions {
  /** Allowed current approvalStatus values for atomic compare-and-swap. */
  allowedFrom?: readonly ApprovalStatus[];
  /** Optional approver user ID recorded when transitioning to `'approved'`. */
  approvedBy?: string | null;
  /** Optional transaction client. */
  client?: DraftDbClient;
}

/**
 * Runs an atomic draft workflow behind the repository-owned Prisma boundary.
 * Callers must perform every database operation through the provided client.
 */
export async function withDraftTransaction<T>(
  operation: (client: PrismaTxClient) => Promise<T>
): Promise<T> {
  return prisma.$transaction(operation);
}

/**
 * Lock draft rows in deterministic ID order inside an active transaction to
 * serialize concurrent approval-status transitions (e.g. policy delete vs vote).
 */
export async function lockDraftsForUpdate(
  draftIds: readonly string[],
  client: PrismaTxClient
): Promise<string[]> {
  const uniqueSortedIds = [...new Set(draftIds)].sort();
  if (uniqueSortedIds.length === 0) {
    return [];
  }

  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id"
    FROM "draft_transactions"
    WHERE "id" IN (${Prisma.join(uniqueSortedIds)})
    ORDER BY "id" ASC
    FOR UPDATE
  `);
  return rows.map(row => row.id);
}

const mobileAgentDraftInclude = {
  wallet: {
    select: {
      id: true,
      name: true,
      type: true,
      network: true,
    },
  },
} satisfies Prisma.DraftTransactionInclude;

export type MobileAgentDraftRecord = Prisma.DraftTransactionGetPayload<{
  include: typeof mobileAgentDraftInclude;
}>;

type DraftCreateDefaults = Pick<
  Prisma.DraftTransactionUncheckedCreateInput,
  | 'outputs'
  | 'inputs'
  | 'decoyOutputs'
  | 'payjoinUrl'
  | 'label'
  | 'memo'
  | 'signedPsbtBase64'
  | 'changeAddress'
  | 'status'
  | 'signedDeviceIds'
>;

function getDefaultDraftCreateValues(): DraftCreateDefaults {
  return {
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
  };
}

/**
 * Find all drafts for a wallet
 */
export async function findByWalletId(walletId: string): Promise<DraftTransaction[]> {
  return prisma.draftTransaction.findMany({
    where: buildActionableDraftWhere({ walletId }),
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Find a draft by ID
 */
export async function findById(
  draftId: string,
  client?: DraftDbClient
): Promise<DraftTransaction | null> {
  const db = client ?? prisma;
  return db.draftTransaction.findUnique({
    where: { id: draftId },
  });
}

/**
 * Find a draft by ID within a specific wallet
 */
export async function findByIdInWallet(
  draftId: string,
  walletId: string
): Promise<DraftTransaction | null> {
  return prisma.draftTransaction.findFirst({
    where: { id: draftId, walletId },
  });
}

/**
 * Find drafts by user ID
 */
export async function findByUserId(userId: string): Promise<DraftTransaction[]> {
  return prisma.draftTransaction.findMany({
    where: buildActionableDraftWhere({ userId }),
    orderBy: { createdAt: 'desc' },
  });
}

function buildAgentDraftWhereForUser(
  userId: string,
  draftId?: string
): Prisma.DraftTransactionWhereInput {
  return {
    ...(draftId !== undefined && { id: draftId }),
    agentId: { not: null },
    wallet: {
      is: buildWalletAccessWhere(userId),
    },
  };
}

/**
 * Draft expiry, written once. A draft is live while it has no expiry or its
 * `expiresAt` is strictly in the future, and expired from the exact instant of
 * `expiresAt` (`isDraftExpired` in shared/constants/drafts is the row form).
 * The two builders are exact complements, so the sweeps delete precisely the
 * drafts the update and broadcast gates already refuse.
 */
export function liveDraftWhere(now: Date = new Date()) {
  return {
    OR: [
      { expiresAt: null },
      { expiresAt: { gt: now } },
    ],
  } satisfies Prisma.DraftTransactionWhereInput;
}

export function expiredDraftWhere(now: Date = new Date()) {
  return { expiresAt: { lte: now } } satisfies Prisma.DraftTransactionWhereInput;
}

function buildPendingAgentDraftWhereForUser(
  userId: string,
  draftId?: string
): Prisma.DraftTransactionWhereInput {
  return {
    ...buildAgentDraftWhereForUser(userId, draftId),
    status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
    approvalStatus: { notIn: [...RESOLVED_APPROVAL_STATUSES] },
    ...liveDraftWhere(),
  };
}

/**
 * Find pending agent funding drafts visible to a user across accessible wallets.
 */
export async function findPendingAgentDraftsForUser(
  userId: string,
  limit: number
): Promise<MobileAgentDraftRecord[]> {
  return prisma.draftTransaction.findMany({
    where: buildPendingAgentDraftWhereForUser(userId),
    include: mobileAgentDraftInclude,
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

/**
 * Find a pending agent funding draft visible to a user.
 */
export async function findPendingAgentDraftByIdForUser(
  userId: string,
  draftId: string
): Promise<MobileAgentDraftRecord | null> {
  return prisma.draftTransaction.findFirst({
    where: buildPendingAgentDraftWhereForUser(userId, draftId),
    include: mobileAgentDraftInclude,
  });
}

/**
 * Find an agent funding draft visible to a user, regardless of review status.
 */
export async function findAgentDraftByIdForUser(
  userId: string,
  draftId: string
): Promise<MobileAgentDraftRecord | null> {
  return prisma.draftTransaction.findFirst({
    where: buildAgentDraftWhereForUser(userId, draftId),
    include: mobileAgentDraftInclude,
  });
}

/**
 * Find expired drafts
 */
export async function findExpired(): Promise<DraftTransaction[]> {
  return prisma.draftTransaction.findMany({
    where: {
      status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
      ...expiredDraftWhere(),
    },
  });
}

/**
 * Create a new draft
 */
export async function create(data: CreateDraftInput, client?: DraftDbClient): Promise<DraftTransaction> {
  const db = client ?? prisma;
  return db.draftTransaction.create({
    data: buildDraftCreateData(data),
  });
}

function buildDraftCreateData(data: CreateDraftInput): Prisma.DraftTransactionUncheckedCreateInput {
  return {
    ...getDefaultDraftCreateValues(),
    ...compactNullish({
      payjoinUrl: data.payjoinUrl,
      label: data.label,
      memo: data.memo,
      signedPsbtBase64: data.signedPsbtBase64,
      changeAddress: data.changeAddress,
    }),
    ...(data.signedDeviceIds !== undefined && { signedDeviceIds: data.signedDeviceIds }),
    ...(data.status !== undefined && { status: data.status }),
    ...(data.approvalStatus !== undefined && { approvalStatus: data.approvalStatus }),
    outputs: toDraftJsonCreateValue(data.outputs),
    inputs: toDraftJsonCreateValue(data.inputs),
    decoyOutputs: toDraftJsonCreateValue(data.decoyOutputs),
    walletId: data.walletId,
    userId: data.userId,
    recipient: data.recipient,
    amount: data.amount,
    feeRate: data.feeRate,
    selectedUtxoIds: data.selectedUtxoIds,
    enableRBF: data.enableRBF,
    subtractFees: data.subtractFees,
    sendMax: data.sendMax,
    isRBF: data.isRBF,
    psbtBase64: data.psbtBase64,
    fee: data.fee,
    totalInput: data.totalInput,
    totalOutput: data.totalOutput,
    changeAmount: data.changeAmount,
    effectiveAmount: data.effectiveAmount,
    inputPaths: data.inputPaths,
    signingIntentId: data.signingIntentId,
    signingIntentDigest: data.signingIntentDigest,
    signingContext: data.signingContext ?? Prisma.DbNull,
    agentId: data.agentId ?? null,
    agentOperationalWalletId: data.agentOperationalWalletId ?? null,
    expiresAt: data.expiresAt,
  };
}

function toDraftJsonCreateValue(
  value: Prisma.InputJsonValue | null | undefined
): Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue {
  return value === undefined || value === null ? Prisma.DbNull : value;
}

function compactNullish<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
  ) as Partial<T>;
}

export function buildActionableDraftWhere(
  where: Prisma.DraftTransactionWhereInput = {}
): Prisma.DraftTransactionWhereInput {
  return {
    ...where,
    status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
  };
}

function buildDraftUpdateWhere(
  draftId: string,
  expectedUpdatedAt: Date | undefined,
  now: Date = new Date()
): Prisma.DraftTransactionWhereInput {
  return {
    id: draftId,
    status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
    approvalStatus: { notIn: [...RESOLVED_APPROVAL_STATUSES] },
    ...liveDraftWhere(now),
    ...(expectedUpdatedAt !== undefined && { updatedAt: expectedUpdatedAt }),
  };
}

/**
 * Update a draft
 */
export async function update(
  draftId: string,
  data: UpdateDraftInput
): Promise<DraftTransaction> {
  const updateData = {
    ...(data.signedPsbtBase64 !== undefined && { signedPsbtBase64: data.signedPsbtBase64 }),
    ...(data.signedDeviceIds !== undefined && { signedDeviceIds: data.signedDeviceIds }),
    ...(data.status !== undefined && { status: data.status }),
    ...(data.label !== undefined && { label: data.label }),
    ...(data.memo !== undefined && { memo: data.memo }),
    updatedAt: new Date(),
  };

  const result = await prisma.draftTransaction.updateMany({
    where: buildDraftUpdateWhere(draftId, data.expectedUpdatedAt),
    data: updateData,
  });

  if (result.count === 0) {
    throw new Error('DRAFT_UPDATE_CONFLICT');
  }

  const updated = await prisma.draftTransaction.findUnique({
    where: { id: draftId },
  });

  if (!updated) {
    throw new Error('Draft not found after update');
  }

  return updated;
}

/**
 * Delete an actionable draft in a wallet. Broadcasted drafts are retained
 * (their approval history and signing-intent replay read them), so the status
 * guard is part of the DELETE itself: a draft archived as broadcasted after
 * the caller read it is not removed. Returns whether a row was deleted.
 */
export async function removeActionable(draftId: string, walletId: string): Promise<boolean> {
  const result = await prisma.draftTransaction.deleteMany({
    where: { id: draftId, walletId, status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] } },
  });
  return result.count > 0;
}

/**
 * Delete expired drafts
 */
export async function deleteExpired(): Promise<number> {
  const result = await prisma.draftTransaction.deleteMany({
    where: {
      status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
      ...expiredDraftWhere(),
    },
  });
  return result.count;
}

function isDraftDbClient(
  value: DraftDbClient | UpdateApprovalStatusOptions | undefined
): value is DraftDbClient {
  return value !== undefined && 'draftTransaction' in value;
}

/**
 * Atomically compare-and-swap the approval status of an actionable draft.
 *
 * Requires the draft to remain actionable (`unsigned`/`partial`/`signed`), so
 * archived `broadcasted` drafts can never be mutated. When `allowedFrom` is
 * specified, requires `approvalStatus` to be in that exact set; otherwise
 * prevents overwriting terminal refusal states (`rejected`/`vetoed`/`expired`).
 * Returns whether the row transitioned.
 */
export async function updateApprovalStatus(
  draftId: string,
  approvalStatus: ApprovalStatus,
  optionsOrClient?: DraftDbClient | UpdateApprovalStatusOptions
): Promise<boolean> {
  const options: UpdateApprovalStatusOptions = isDraftDbClient(optionsOrClient)
    ? { client: optionsOrClient }
    : (optionsOrClient ?? {});
  const db = options.client ?? prisma;
  const approvalStatusGuard: Prisma.StringFilter = options.allowedFrom !== undefined
    ? { in: [...options.allowedFrom] }
    : { notIn: [...RESOLVED_APPROVAL_STATUSES] };

  const result = await db.draftTransaction.updateMany({
    where: {
      id: draftId,
      status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
      approvalStatus: approvalStatusGuard,
    },
    data: {
      approvalStatus,
      ...(approvalStatus === 'approved'
        ? {
            approvedAt: new Date(),
            ...(options.approvedBy !== undefined ? { approvedBy: options.approvedBy } : {}),
          }
        : {}),
    },
  });
  return result.count > 0;
}

/**
 * Count actionable drafts for a wallet
 */
export async function countByWalletId(walletId: string): Promise<number> {
  return prisma.draftTransaction.count({
    where: buildActionableDraftWhere({ walletId }),
  });
}

/**
 * Count drafts by status for a wallet
 */
export async function countByStatus(
  walletId: string,
  status: DraftStatus
): Promise<number> {
  return prisma.draftTransaction.count({
    where: { walletId, status },
  });
}

/**
 * Aggregate draft stats for support package
 */
export interface DraftSupportStats {
  total: number;
  byStatus: Record<string, number>;
  byApprovalStatus: Record<string, number>;
  expired: number;
  agentLinked: number;
  rbf: number;
}

export async function getSupportStats(now: Date = new Date()): Promise<DraftSupportStats> {
  const actionableWhere = buildActionableDraftWhere();
  const [total, statusGroups, approvalGroups, expired, agentLinked, rbf] = await Promise.all([
    prisma.draftTransaction.count({ where: actionableWhere }),
    prisma.draftTransaction.groupBy({ by: ['status'], where: actionableWhere, _count: { _all: true } }),
    prisma.draftTransaction.groupBy({ by: ['approvalStatus'], where: actionableWhere, _count: { _all: true } }),
    prisma.draftTransaction.count({ where: buildActionableDraftWhere(expiredDraftWhere(now)) }),
    prisma.draftTransaction.count({ where: buildActionableDraftWhere({ agentId: { not: null } }) }),
    prisma.draftTransaction.count({ where: buildActionableDraftWhere({ isRBF: true }) }),
  ]);

  return {
    total,
    byStatus: Object.fromEntries(statusGroups.map(r => [r.status, r._count._all])),
    byApprovalStatus: Object.fromEntries(approvalGroups.map(r => [r.approvalStatus, r._count._all])),
    expired,
    agentLinked,
    rbf,
  };
}

/**
 * Delete multiple drafts by IDs (for sync reconciliation when UTXOs are spent)
 */
export async function deleteManyByIds(
  draftIds: string[],
  client: PrismaTxClient = prisma
): Promise<number> {
  /* v8 ignore next -- sync reconciliation avoids empty draft batches */
  if (draftIds.length === 0) return 0;
  const result = await client.draftTransaction.deleteMany({
    where: {
      id: { in: draftIds },
      status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
    },
  });
  return result.count;
}

// Export all functions as namespace
export const draftRepository = {
  withTransaction: withDraftTransaction,
  lockDraftsForUpdate,
  findByWalletId,
  findById,
  findByIdInWallet,
  findByUserId,
  findPendingAgentDraftsForUser,
  findPendingAgentDraftByIdForUser,
  findAgentDraftByIdForUser,
  findExpired,
  create,
  update,
  updateApprovalStatus,
  removeActionable,
  deleteExpired,
  countByWalletId,
  countByStatus,
  deleteManyByIds,
  getSupportStats,
};

export default draftRepository;
