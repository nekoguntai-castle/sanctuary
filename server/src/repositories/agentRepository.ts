/**
 * Agent Repository
 *
 * Stores agent wallet links and scoped API keys for agent funding-draft
 * submission. Agent keys are write-capable, so they are intentionally separate
 * from read-only MCP API keys.
 */

import prisma from '../models/prisma';
import {
  AGENT_ALERT_STATUSES,
  type AgentAlertSeverity,
  type AgentAlertStatus,
  type AgentFundingOverrideStatus,
  type WalletAgentStatus,
} from '@sanctuary/shared/constants/adminAgents';
import { InvalidInputError, NotFoundError } from '../errors';
import {
  Prisma,
  type AgentAlert,
  type AgentApiKey,
  type AgentFundingAttempt,
  type AgentFundingOverride,
  type WalletAgent,
} from '../generated/prisma/client';
import { findDashboardRows } from './agentDashboardRepository';
import { getSupportStats } from './agentSupportStatsRepository';
export { findDashboardRows } from './agentDashboardRepository';
export { getSupportStats } from './agentSupportStatsRepository';
export type {
  AgentDashboardDraftSummary,
  AgentDashboardTransactionSummary,
  AgentWalletDashboardRow,
} from './agentDashboardRepository';
export type { AgentSupportStats } from './agentSupportStatsRepository';

export const AGENT_ACTION_CREATE_FUNDING_DRAFT = 'create_funding_draft' as const;

export interface CreateWalletAgentInput {
  userId: string;
  name: string;
  fundingWalletId: string;
  operationalWalletId: string;
  signerDeviceId?: string | null;
  status?: WalletAgentStatus;
  maxFundingAmountSats?: bigint | null;
  maxOperationalBalanceSats?: bigint | null;
  dailyFundingLimitSats?: bigint | null;
  weeklyFundingLimitSats?: bigint | null;
  cooldownMinutes?: number | null;
  minOperationalBalanceSats?: bigint | null;
  largeOperationalSpendSats?: bigint | null;
  largeOperationalFeeSats?: bigint | null;
  repeatedFailureThreshold?: number | null;
  repeatedFailureLookbackMinutes?: number | null;
  alertDedupeMinutes?: number | null;
  requireHumanApproval?: boolean;
  notifyOnOperationalSpend?: boolean;
  pauseOnUnexpectedSpend?: boolean;
}

export interface CreateAgentApiKeyInput {
  agentId: string;
  createdByUserId?: string | null;
  name: string;
  keyHash: string;
  keyPrefix: string;
  scope?: Prisma.InputJsonValue | null;
  expiresAt?: Date | null;
}

export interface CreateAgentFundingAttemptInput {
  agentId: string;
  keyId?: string | null;
  keyPrefix?: string | null;
  fundingWalletId: string;
  operationalWalletId?: string | null;
  draftId?: string | null;
  status: 'accepted' | 'rejected';
  reasonCode?: string | null;
  reasonMessage?: string | null;
  amount?: bigint | null;
  feeRate?: number | null;
  recipient?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Defaults to the insert time; an accepted attempt passes the instant its caps were checked. */
  createdAt?: Date;
}

export interface CreateAgentFundingOverrideInput {
  agentId: string;
  fundingWalletId: string;
  operationalWalletId: string;
  createdByUserId?: string | null;
  reason: string;
  maxAmountSats: bigint;
  expiresAt: Date;
}

export interface FindUsableAgentFundingOverrideInput {
  agentId: string;
  operationalWalletId: string;
  amount: bigint;
  now: Date;
}

export interface CreateAgentAlertInput {
  agentId: string;
  walletId?: string | null;
  type: string;
  severity: AgentAlertSeverity;
  status?: AgentAlertStatus;
  txid?: string | null;
  amountSats?: bigint | null;
  feeSats?: bigint | null;
  thresholdSats?: bigint | null;
  observedCount?: number | null;
  reasonCode?: string | null;
  message: string;
  dedupeKey?: string | null;
  metadata?: Prisma.InputJsonValue | null;
}

export type AgentFundingDbClient = Pick<
  typeof prisma,
  'agentFundingAttempt' | 'agentFundingOverride' | 'walletAgent'
>;

export type AgentFundingTransactionClient = Pick<
  typeof prisma,
  | '$queryRaw'
  | 'agentApiKey'
  | 'agentFundingAttempt'
  | 'agentFundingOverride'
  | 'approvalRequest'
  | 'draftTransaction'
  | 'draftUtxoLock'
  | 'transactionSigningIntent'
  | 'uTXO'
  | 'user'
  | 'vaultPolicy'
  | 'walletAgent'
>;

export type AgentApiKeyWithAgent = AgentApiKey & {
  agent: WalletAgent & {
    user: {
      id: string;
      username: string;
      isAdmin: boolean;
    };
  };
};

export type WalletAgentWithDetails = WalletAgent & {
  user: {
    id: string;
    username: string;
    isAdmin: boolean;
  };
  fundingWallet: {
    id: string;
    name: string;
    type: string;
    network: string;
  };
  operationalWallet: {
    id: string;
    name: string;
    type: string;
    network: string;
  };
  signerDevice: {
    id: string;
    label: string;
    fingerprint: string;
  } | null;
  apiKeys?: AgentApiKey[];
};

export interface FindWalletAgentsFilter {
  walletId?: string;
}

export interface FindAgentAlertsFilter {
  agentId: string;
  status?: AgentAlertStatus;
  type?: string;
  limit: number;
}

export interface FindAgentFundingOverridesFilter {
  agentId: string;
  status?: AgentFundingOverrideStatus | 'expired';
  limit: number;
}

export interface UpdateWalletAgentInput {
  name?: string;
  /** Revocation goes through revokeAgentWithApiKeys, never through an update. */
  status?: Exclude<WalletAgentStatus, 'revoked'>;
  maxFundingAmountSats?: bigint | null;
  maxOperationalBalanceSats?: bigint | null;
  dailyFundingLimitSats?: bigint | null;
  weeklyFundingLimitSats?: bigint | null;
  cooldownMinutes?: number | null;
  minOperationalBalanceSats?: bigint | null;
  largeOperationalSpendSats?: bigint | null;
  largeOperationalFeeSats?: bigint | null;
  repeatedFailureThreshold?: number | null;
  repeatedFailureLookbackMinutes?: number | null;
  alertDedupeMinutes?: number | null;
  requireHumanApproval?: boolean;
  notifyOnOperationalSpend?: boolean;
  pauseOnUnexpectedSpend?: boolean;
}

function nullableBigInt(value?: bigint | null): bigint | null {
  return value ?? null;
}

function nullableNumber(value?: number | null): number | null {
  return value ?? null;
}

function nullableString(value?: string | null): string | null {
  return value ?? null;
}

function toCreateAgentPolicyData(
  input: CreateWalletAgentInput
): Pick<
  Prisma.WalletAgentUncheckedCreateInput,
  | 'maxFundingAmountSats'
  | 'maxOperationalBalanceSats'
  | 'dailyFundingLimitSats'
  | 'weeklyFundingLimitSats'
  | 'cooldownMinutes'
  | 'minOperationalBalanceSats'
> {
  return {
    maxFundingAmountSats: nullableBigInt(input.maxFundingAmountSats),
    maxOperationalBalanceSats: nullableBigInt(input.maxOperationalBalanceSats),
    dailyFundingLimitSats: nullableBigInt(input.dailyFundingLimitSats),
    weeklyFundingLimitSats: nullableBigInt(input.weeklyFundingLimitSats),
    cooldownMinutes: nullableNumber(input.cooldownMinutes),
    minOperationalBalanceSats: nullableBigInt(input.minOperationalBalanceSats),
  };
}

function toCreateAgentAlertData(
  input: CreateWalletAgentInput
): Pick<
  Prisma.WalletAgentUncheckedCreateInput,
  | 'largeOperationalSpendSats'
  | 'largeOperationalFeeSats'
  | 'repeatedFailureThreshold'
  | 'repeatedFailureLookbackMinutes'
  | 'alertDedupeMinutes'
> {
  return {
    largeOperationalSpendSats: nullableBigInt(input.largeOperationalSpendSats),
    largeOperationalFeeSats: nullableBigInt(input.largeOperationalFeeSats),
    repeatedFailureThreshold: nullableNumber(input.repeatedFailureThreshold),
    repeatedFailureLookbackMinutes: nullableNumber(input.repeatedFailureLookbackMinutes),
    alertDedupeMinutes: nullableNumber(input.alertDedupeMinutes),
  };
}

function toCreateAgentBehaviorData(
  input: CreateWalletAgentInput
): Pick<
  Prisma.WalletAgentUncheckedCreateInput,
  'requireHumanApproval' | 'notifyOnOperationalSpend' | 'pauseOnUnexpectedSpend' | 'revokedAt'
> {
  return {
    requireHumanApproval: input.requireHumanApproval ?? true,
    notifyOnOperationalSpend: input.notifyOnOperationalSpend ?? true,
    pauseOnUnexpectedSpend: input.pauseOnUnexpectedSpend ?? false,
    revokedAt: input.status === 'revoked' ? new Date() : null,
  };
}

function toCreateAgentData(input: CreateWalletAgentInput): Prisma.WalletAgentUncheckedCreateInput {
  return {
    userId: input.userId,
    name: input.name,
    fundingWalletId: input.fundingWalletId,
    operationalWalletId: input.operationalWalletId,
    signerDeviceId: input.signerDeviceId ?? null,
    status: input.status ?? 'active',
    ...toCreateAgentPolicyData(input),
    ...toCreateAgentAlertData(input),
    ...toCreateAgentBehaviorData(input),
  };
}

export async function createAgent(input: CreateWalletAgentInput): Promise<WalletAgent> {
  return prisma.walletAgent.create({
    data: toCreateAgentData(input),
  });
}

export async function findAgents(filter: FindWalletAgentsFilter = {}): Promise<WalletAgentWithDetails[]> {
  const where: Prisma.WalletAgentWhereInput | undefined = filter.walletId
    ? {
        OR: [{ fundingWalletId: filter.walletId }, { operationalWalletId: filter.walletId }],
      }
    : undefined;

  return prisma.walletAgent.findMany({
    ...(where && { where }),
    orderBy: { createdAt: 'desc' },
    include: {
      user: {
        select: { id: true, username: true, isAdmin: true },
      },
      fundingWallet: {
        select: { id: true, name: true, type: true, network: true },
      },
      operationalWallet: {
        select: { id: true, name: true, type: true, network: true },
      },
      signerDevice: {
        select: { id: true, label: true, fingerprint: true },
      },
      apiKeys: true,
    },
  });
}

export async function findAgentById(
  agentId: string,
  client?: Pick<AgentFundingDbClient, 'walletAgent'>
): Promise<WalletAgent | null> {
  const db = client ?? prisma;
  return db.walletAgent.findUnique({
    where: { id: agentId },
  });
}

export async function findAgentByIdWithDetails(agentId: string): Promise<WalletAgentWithDetails | null> {
  return prisma.walletAgent.findUnique({
    where: { id: agentId },
    include: {
      user: {
        select: { id: true, username: true, isAdmin: true },
      },
      fundingWallet: {
        select: { id: true, name: true, type: true, network: true },
      },
      operationalWallet: {
        select: { id: true, name: true, type: true, network: true },
      },
      signerDevice: {
        select: { id: true, label: true, fingerprint: true },
      },
      apiKeys: true,
    },
  });
}

export async function findActiveAgentsByOperationalWalletId(operationalWalletId: string): Promise<WalletAgent[]> {
  return prisma.walletAgent.findMany({
    where: {
      operationalWalletId,
      status: 'active',
      revokedAt: null,
    },
  });
}

export async function updateAgent(agentId: string, input: UpdateWalletAgentInput): Promise<WalletAgent> {
  const data: Prisma.WalletAgentUpdateInput = {
    ...(input.name !== undefined && { name: input.name }),
    ...(input.status !== undefined && { status: input.status }),
    ...(input.maxFundingAmountSats !== undefined && {
      maxFundingAmountSats: input.maxFundingAmountSats,
    }),
    ...(input.maxOperationalBalanceSats !== undefined && {
      maxOperationalBalanceSats: input.maxOperationalBalanceSats,
    }),
    ...(input.dailyFundingLimitSats !== undefined && {
      dailyFundingLimitSats: input.dailyFundingLimitSats,
    }),
    ...(input.weeklyFundingLimitSats !== undefined && {
      weeklyFundingLimitSats: input.weeklyFundingLimitSats,
    }),
    ...(input.cooldownMinutes !== undefined && {
      cooldownMinutes: input.cooldownMinutes,
    }),
    ...(input.minOperationalBalanceSats !== undefined && {
      minOperationalBalanceSats: input.minOperationalBalanceSats,
    }),
    ...(input.largeOperationalSpendSats !== undefined && {
      largeOperationalSpendSats: input.largeOperationalSpendSats,
    }),
    ...(input.largeOperationalFeeSats !== undefined && {
      largeOperationalFeeSats: input.largeOperationalFeeSats,
    }),
    ...(input.repeatedFailureThreshold !== undefined && {
      repeatedFailureThreshold: input.repeatedFailureThreshold,
    }),
    ...(input.repeatedFailureLookbackMinutes !== undefined && {
      repeatedFailureLookbackMinutes: input.repeatedFailureLookbackMinutes,
    }),
    ...(input.alertDedupeMinutes !== undefined && {
      alertDedupeMinutes: input.alertDedupeMinutes,
    }),
    ...(input.requireHumanApproval !== undefined && {
      requireHumanApproval: input.requireHumanApproval,
    }),
    ...(input.notifyOnOperationalSpend !== undefined && {
      notifyOnOperationalSpend: input.notifyOnOperationalSpend,
    }),
    ...(input.pauseOnUnexpectedSpend !== undefined && {
      pauseOnUnexpectedSpend: input.pauseOnUnexpectedSpend,
    }),
  };

  // Revocation is terminal: a revoked agent matches no row, so Prisma throws
  // P2025 and a racing update can never resurrect or repause it.
  return prisma.walletAgent.update({
    where: { id: agentId, revokedAt: null, status: { not: 'revoked' } },
    data,
  });
}

/**
 * Revoke an agent and every API key it still holds, in one transaction. Keys are
 * revoked even when the agent already was, so agents revoked before keys were
 * revoked with them get cleaned up on a repeat revoke. Holding the funding lock
 * orders the revoke against in-flight funding requests, which re-check the agent
 * under the same lock.
 */
export async function revokeAgentWithApiKeys(
  agentId: string
): Promise<{ agent: WalletAgent | null; alreadyRevoked: boolean }> {
  return withAgentFundingTransaction(agentId, async (tx) => {
    const revokedAt = new Date();
    const { count } = await tx.walletAgent.updateMany({
      where: { id: agentId, revokedAt: null },
      data: { status: 'revoked', revokedAt },
    });
    await tx.agentApiKey.updateMany({
      where: { agentId, revokedAt: null },
      data: { revokedAt },
    });
    await tx.agentFundingOverride.updateMany({
      where: { agentId, status: 'active', revokedAt: null, usedAt: null },
      data: { status: 'revoked', revokedAt },
    });
    const agent = await tx.walletAgent.findUnique({ where: { id: agentId } });
    return { agent, alreadyRevoked: count === 0 };
  });
}

export async function markAgentFundingDraftCreated(
  agentId: string,
  at: Date = new Date(),
  client?: Pick<AgentFundingDbClient, 'walletAgent'>
): Promise<void> {
  const db = client ?? prisma;
  await db.walletAgent.update({
    where: { id: agentId },
    data: { lastFundingDraftAt: at },
  });
}

/**
 * The agent's accepted funding requests since `since`, for the daily/weekly
 * caps. An accepted attempt is written in the same transaction as its draft
 * and outlives it, so deleting, expiring or invalidating the draft, or
 * broadcasting its intent without the draft, never lowers the total.
 */
export async function sumAcceptedFundingAmountsSince(agentId: string, since: Date): Promise<bigint> {
  const result = await prisma.agentFundingAttempt.aggregate({
    where: { agentId, status: 'accepted', createdAt: { gte: since } },
    _sum: { amount: true },
  });

  return result._sum.amount ?? 0n;
}

export async function countRejectedFundingAttemptsSince(agentId: string, since: Date): Promise<number> {
  return prisma.agentFundingAttempt.count({
    where: {
      agentId,
      status: 'rejected',
      createdAt: { gte: since },
    },
  });
}

function toAgentAlertOptionalData(
  input: CreateAgentAlertInput
): Pick<Prisma.AgentAlertUncheckedCreateInput, 'walletId' | 'status' | 'reasonCode' | 'dedupeKey' | 'metadata'> {
  return {
    walletId: nullableString(input.walletId),
    status: input.status ?? 'open',
    reasonCode: nullableString(input.reasonCode),
    dedupeKey: nullableString(input.dedupeKey),
    metadata: input.metadata ?? Prisma.DbNull,
  };
}

function toAgentAlertMetricData(
  input: CreateAgentAlertInput
): Pick<Prisma.AgentAlertUncheckedCreateInput, 'txid' | 'amountSats' | 'feeSats' | 'thresholdSats' | 'observedCount'> {
  return {
    txid: nullableString(input.txid),
    amountSats: nullableBigInt(input.amountSats),
    feeSats: nullableBigInt(input.feeSats),
    thresholdSats: nullableBigInt(input.thresholdSats),
    observedCount: nullableNumber(input.observedCount),
  };
}

function buildAgentAlertCreateData(input: CreateAgentAlertInput): Prisma.AgentAlertUncheckedCreateInput {
  return {
    agentId: input.agentId,
    type: input.type,
    severity: input.severity,
    message: input.message,
    ...toAgentAlertOptionalData(input),
    ...toAgentAlertMetricData(input),
  };
}

export async function createAlert(input: CreateAgentAlertInput): Promise<AgentAlert> {
  return prisma.agentAlert.create({
    data: buildAgentAlertCreateData(input),
  });
}

/**
 * Create an alert unless the same dedupe key already exists since `since`.
 * Returns `null` when the alert is suppressed as a duplicate.
 */
export async function createAlertIfNotDuplicate(input: CreateAgentAlertInput, since: Date): Promise<AgentAlert | null> {
  if (!input.dedupeKey) {
    return createAlert(input);
  }

  const lockKey = `agent-alert:${input.dedupeKey}`;
  return prisma.$transaction(
    async tx => {
      // Serialize same-key dedupe checks so concurrent monitor runs cannot both insert.
      // $executeRaw: the pg adapter cannot deserialize the lock function's `void` result via $queryRaw.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      const duplicate = await tx.agentAlert.findFirst({
        where: {
          dedupeKey: input.dedupeKey,
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (duplicate) return null;

      return tx.agentAlert.create({
        data: buildAgentAlertCreateData(input),
      });
    },
    {
      maxWait: 5_000,
      timeout: 5_000,
    }
  );
}

export async function findAlerts(filter: FindAgentAlertsFilter): Promise<AgentAlert[]> {
  return prisma.agentAlert.findMany({
    where: {
      agentId: filter.agentId,
      ...(filter.status && { status: filter.status }),
      ...(filter.type && { type: filter.type }),
    },
    orderBy: { createdAt: 'desc' },
    take: filter.limit,
  });
}

const [ALERT_OPEN, ALERT_ACKNOWLEDGED, ALERT_RESOLVED] = AGENT_ALERT_STATUSES;

export type AgentAlertTransition = 'acknowledge' | 'resolve';

export interface AgentAlertTransitionResult {
  /** The row as stored after the attempt; null when no such alert belongs to the agent. */
  alert: AgentAlert | null;
  /** True only when this call moved the alert into the target status. */
  changed: boolean;
}

const AGENT_ALERT_TRANSITIONS: Record<
  AgentAlertTransition,
  { from: AgentAlertStatus[]; to: AgentAlertStatus; stampField: 'acknowledgedAt' | 'resolvedAt' }
> = {
  acknowledge: { from: [ALERT_OPEN], to: ALERT_ACKNOWLEDGED, stampField: 'acknowledgedAt' },
  resolve: { from: [ALERT_OPEN, ALERT_ACKNOWLEDGED], to: ALERT_RESOLVED, stampField: 'resolvedAt' },
};

export const AGENT_ALERT_TRANSITION_TARGETS: Readonly<Record<AgentAlertTransition, AgentAlertStatus>> = {
  acknowledge: AGENT_ALERT_TRANSITIONS.acknowledge.to,
  resolve: AGENT_ALERT_TRANSITIONS.resolve.to,
};

/**
 * Compare-and-set an alert's status: the update only matches the agent's alert
 * while it is still in an allowed source status, so concurrent admins cannot
 * move a resolved alert back or stamp it twice. The row is re-read afterwards so
 * callers can tell "already in the target status" from "in a conflicting status".
 *
 * Resolving leaves acknowledgedAt as it was: it records an explicit human
 * acknowledgement, so an alert resolved straight from open keeps it null.
 */
export async function transitionAlertStatus(
  agentId: string,
  alertId: string,
  transition: AgentAlertTransition
): Promise<AgentAlertTransitionResult> {
  const { from, to, stampField } = AGENT_ALERT_TRANSITIONS[transition];
  const { count } = await prisma.agentAlert.updateMany({
    where: { id: alertId, agentId, status: { in: from } },
    data: { status: to, [stampField]: new Date() },
  });
  const alert = await prisma.agentAlert.findFirst({ where: { id: alertId, agentId } });
  return { alert, changed: count > 0 };
}

export async function createFundingOverride(
  input: CreateAgentFundingOverrideInput,
  client?: Pick<AgentFundingDbClient, 'agentFundingOverride'>
): Promise<AgentFundingOverride> {
  const db = client ?? prisma;
  return db.agentFundingOverride.create({
    data: {
      agentId: input.agentId,
      fundingWalletId: input.fundingWalletId,
      operationalWalletId: input.operationalWalletId,
      createdByUserId: input.createdByUserId ?? null,
      reason: input.reason,
      maxAmountSats: input.maxAmountSats,
      expiresAt: input.expiresAt,
    },
  });
}

function normalizeFundingOverrideStatus(
  override: AgentFundingOverride,
  now: Date,
): AgentFundingOverride {
  if (override.status === 'active' && override.expiresAt.getTime() <= now.getTime()) {
    return { ...override, status: 'expired' };
  }
  return override;
}

export async function findFundingOverrides(filter: FindAgentFundingOverridesFilter): Promise<AgentFundingOverride[]> {
  const now = new Date();
  const statusFilter = filter.status === 'expired'
    ? { OR: [{ status: 'expired' }, { status: 'active', expiresAt: { lte: now } }] }
    : filter.status === 'active'
      ? { status: 'active', expiresAt: { gt: now } }
      : filter.status
        ? { status: filter.status }
        : {};
  const overrides = await prisma.agentFundingOverride.findMany({
    where: {
      agentId: filter.agentId,
      ...statusFilter,
    },
    orderBy: { createdAt: 'desc' },
    take: filter.limit,
  });
  return overrides.map(row => normalizeFundingOverrideStatus(row, now));
}

export async function findFundingOverrideById(id: string): Promise<AgentFundingOverride | null> {
  return prisma.agentFundingOverride.findUnique({ where: { id } });
}

export async function findUsableFundingOverride(
  input: FindUsableAgentFundingOverrideInput
): Promise<AgentFundingOverride | null> {
  return prisma.agentFundingOverride.findFirst({
    where: {
      agentId: input.agentId,
      operationalWalletId: input.operationalWalletId,
      status: 'active',
      revokedAt: null,
      usedAt: null,
      expiresAt: { gt: input.now },
      maxAmountSats: { gte: input.amount },
    },
    orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
  });
}

export async function markFundingOverrideUsed(
  id: string,
  draftId: string,
  client?: Pick<AgentFundingDbClient, 'agentFundingOverride'>
): Promise<AgentFundingOverride> {
  const db = client ?? prisma;
  const now = new Date();
  // Conditional update claims the override atomically so concurrent draft
  // creation, expiry, or admin revocation cannot consume the same owner override twice.
  const result = await db.agentFundingOverride.updateMany({
    where: {
      id,
      status: 'active',
      revokedAt: null,
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: {
      status: 'used',
      usedAt: now,
      usedDraftId: draftId,
    },
  });
  if (result.count !== 1) {
    throw new InvalidInputError('Agent funding override is no longer usable');
  }

  const override = await db.agentFundingOverride.findUnique({
    where: { id },
  });
  if (!override) {
    throw new NotFoundError('Agent funding override not found');
  }
  return override;
}

/**
 * Revoke an override only while it is still active and unused. A draft that
 * consumed it concurrently (markFundingOverrideUsed, the same CAS shape) keeps
 * it 'used'; `revoked` reports whether this call won.
 */
export async function revokeFundingOverride(
  id: string
): Promise<{ override: AgentFundingOverride | null; revoked: boolean }> {
  const now = new Date();
  const { count } = await prisma.agentFundingOverride.updateMany({
    where: { id, status: 'active', revokedAt: null, usedAt: null, expiresAt: { gt: now } },
    data: { status: 'revoked', revokedAt: now },
  });
  const raw = await prisma.agentFundingOverride.findUnique({ where: { id } });
  const override = raw ? normalizeFundingOverrideStatus(raw, now) : null;
  return { override, revoked: count === 1 };
}

export async function createApiKey(
  input: CreateAgentApiKeyInput,
  client?: Pick<AgentFundingTransactionClient, 'agentApiKey'>
): Promise<AgentApiKey> {
  const db = client ?? prisma;
  return db.agentApiKey.create({
    data: {
      agentId: input.agentId,
      createdByUserId: input.createdByUserId ?? null,
      name: input.name,
      keyHash: input.keyHash,
      keyPrefix: input.keyPrefix,
      scope: input.scope ?? Prisma.DbNull,
      expiresAt: input.expiresAt ?? null,
    },
  });
}

export async function findApiKeyByHash(keyHash: string): Promise<AgentApiKeyWithAgent | null> {
  return prisma.agentApiKey.findUnique({
    where: { keyHash },
    include: {
      agent: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              isAdmin: true,
            },
          },
        },
      },
    },
  });
}

export async function findApiKeyById(id: string): Promise<AgentApiKey | null> {
  return prisma.agentApiKey.findUnique({ where: { id } });
}

export async function findApiKeysByAgentId(agentId: string): Promise<AgentApiKey[]> {
  return prisma.agentApiKey.findMany({
    where: { agentId },
    orderBy: { createdAt: 'desc' },
  });
}

export async function revokeApiKey(id: string): Promise<AgentApiKey> {
  return prisma.agentApiKey.update({
    where: { id },
    data: { revokedAt: new Date() },
  });
}

export async function updateApiKeyLastUsedIfStale(
  id: string,
  staleBefore: Date,
  data: { lastUsedIp?: string | null; lastUsedAgent?: string | null }
): Promise<void> {
  await prisma.agentApiKey.updateMany({
    where: {
      id,
      OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: staleBefore } }],
    },
    data: {
      lastUsedAt: new Date(),
      lastUsedIp: data.lastUsedIp ?? null,
      lastUsedAgent: data.lastUsedAgent ?? null,
    },
  });
}

export async function withAgentFundingTransaction<T>(
  agentId: string,
  fn: (client: AgentFundingTransactionClient) => Promise<T>
): Promise<T> {
  const lockKey = `agent-funding:${agentId}`;

  return prisma.$transaction(
    async tx => {
      // $executeRaw: the pg adapter cannot deserialize the lock function's `void` result via $queryRaw.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      return fn(tx);
    },
    {
      maxWait: 5_000,
      timeout: 60_000,
    }
  );
}

export async function withAgentFundingLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  return withAgentFundingTransaction(agentId, () => fn());
}

function toFundingAttemptIdentityData(
  input: CreateAgentFundingAttemptInput
): Pick<
  Prisma.AgentFundingAttemptUncheckedCreateInput,
  'agentId' | 'keyId' | 'keyPrefix' | 'fundingWalletId' | 'operationalWalletId' | 'draftId'
> {
  return {
    agentId: input.agentId,
    keyId: nullableString(input.keyId),
    keyPrefix: nullableString(input.keyPrefix),
    fundingWalletId: input.fundingWalletId,
    operationalWalletId: nullableString(input.operationalWalletId),
    draftId: nullableString(input.draftId),
  };
}

function toFundingAttemptDetailData(
  input: CreateAgentFundingAttemptInput
): Pick<
  Prisma.AgentFundingAttemptUncheckedCreateInput,
  'status' | 'reasonCode' | 'reasonMessage' | 'amount' | 'feeRate' | 'recipient' | 'ipAddress' | 'userAgent'
> {
  return {
    status: input.status,
    reasonCode: nullableString(input.reasonCode),
    reasonMessage: nullableString(input.reasonMessage),
    amount: nullableBigInt(input.amount),
    feeRate: nullableNumber(input.feeRate),
    recipient: nullableString(input.recipient),
    ipAddress: nullableString(input.ipAddress),
    userAgent: nullableString(input.userAgent),
  };
}

export async function createFundingAttempt(
  input: CreateAgentFundingAttemptInput,
  client?: Pick<AgentFundingDbClient, 'agentFundingAttempt'>
): Promise<AgentFundingAttempt> {
  const db = client ?? prisma;
  return db.agentFundingAttempt.create({
    data: {
      ...toFundingAttemptIdentityData(input),
      ...toFundingAttemptDetailData(input),
      createdAt: input.createdAt,
    },
  });
}

export const agentRepository = {
  createAgent,
  findAgents,
  findAgentById,
  findAgentByIdWithDetails,
  findActiveAgentsByOperationalWalletId,
  updateAgent,
  revokeAgentWithApiKeys,
  markAgentFundingDraftCreated,
  sumAcceptedFundingAmountsSince,
  countRejectedFundingAttemptsSince,
  createFundingOverride,
  findFundingOverrides,
  findFundingOverrideById,
  findUsableFundingOverride,
  markFundingOverrideUsed,
  revokeFundingOverride,
  createAlert,
  createAlertIfNotDuplicate,
  findAlerts,
  transitionAlertStatus,
  findDashboardRows,
  createApiKey,
  findApiKeyByHash,
  findApiKeyById,
  findApiKeysByAgentId,
  revokeApiKey,
  updateApiKeyLastUsedIfStale,
  withAgentFundingTransaction,
  withAgentFundingLock,
  createFundingAttempt,
  getSupportStats,
};

export default agentRepository;
