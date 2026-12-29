/**
 * UTXO Repository
 *
 * Abstracts database operations for UTXOs.
 */

import prisma, { type PrismaTxClient } from '../models/prisma';
import { Prisma, type UTXO } from '../generated/prisma/client';
import { liveTransactionSql } from './transactions/visibility';

/**
 * Get total unspent balance for a wallet
 */
export async function getUnspentBalance(walletId: string): Promise<bigint> {
  const result = await prisma.uTXO.aggregate({
    where: { walletId, spent: false },
    _sum: { amount: true },
  });
  return result._sum.amount || BigInt(0);
}

/**
 * Get total unspent balance for multiple wallets
 */
export async function getUnspentBalanceForWallets(walletIds: string[]): Promise<Map<string, bigint>> {
  const results = await prisma.uTXO.groupBy({
    by: ['walletId'],
    where: { walletId: { in: walletIds }, spent: false },
    _sum: { amount: true },
  });

  const balanceMap = new Map<string, bigint>();
  for (const result of results) {
    balanceMap.set(result.walletId, result._sum.amount || BigInt(0));
  }
  return balanceMap;
}

/**
 * Find all UTXOs for a wallet
 */
export async function findByWalletId(
  walletId: string,
  options?: {
    spent?: boolean;
    skip?: number;
    take?: number;
  }
): Promise<UTXO[]> {
  const where: Prisma.UTXOWhereInput = { walletId };

  if (options?.spent !== undefined) {
    where.spent = options.spent;
  }

  return prisma.uTXO.findMany({
    where,
    skip: options?.skip,
    take: options?.take,
    orderBy: { amount: 'desc' },
  });
}

/**
 * Find unspent UTXOs for a wallet
 */
export async function findUnspent(
  walletId: string,
  options?: { excludeFrozen?: boolean }
): Promise<UTXO[]> {
  const where: Prisma.UTXOWhereInput = { walletId, spent: false };
  if (options?.excludeFrozen) {
    where.frozen = false;
  }
  return prisma.uTXO.findMany({
    where,
    orderBy: { amount: 'desc' },
  });
}

/**
 * Mark UTXOs as spent
 */
export async function markAsSpent(
  walletId: string,
  txid: string,
  vout: number,
  client: PrismaTxClient = prisma
): Promise<UTXO | null> {
  try {
    return await client.uTXO.update({
      where: { walletId_txid_vout: { walletId, txid, vout } },
      data: { spent: true },
    });
  } catch {
    return null;
  }
}

/**
 * Delete all UTXOs for a wallet
 */
export async function deleteByWalletId(walletId: string): Promise<number> {
  const result = await prisma.uTXO.deleteMany({
    where: { walletId },
  });
  return result.count;
}

/**
 * Delete UTXOs for multiple wallets
 */
export async function deleteByWalletIds(walletIds: string[]): Promise<number> {
  const result = await prisma.uTXO.deleteMany({
    where: { walletId: { in: walletIds } },
  });
  return result.count;
}

/**
 * Count UTXOs for a wallet
 */
export async function countByWalletId(
  walletId: string,
  options?: { spent?: boolean }
): Promise<number> {
  const where: Prisma.UTXOWhereInput = { walletId };

  if (options?.spent !== undefined) {
    where.spent = options.spent;
  }

  return prisma.uTXO.count({ where });
}

/**
 * Count unspent, unfrozen UTXOs for a wallet
 */
export async function countUnspentUnfrozen(walletId: string): Promise<number> {
  return prisma.uTXO.count({
    where: {
      walletId,
      spent: false,
      frozen: false,
    },
  });
}

const CONFIRMED_UTXO_WHERE: Prisma.UTXOWhereInput = { confirmations: { gt: 0 } };
const UNCONFIRMED_UTXO_WHERE: Prisma.UTXOWhereInput = { confirmations: 0 };

/** Confirmation depth and draft-lock terms of the spendable-UTXO contract. */
export interface SpendableUtxoOptions {
  /**
   * Minimum confirmations. Wallet spending passes the operator's
   * `confirmationThreshold` setting. Omit it only where depth is deliberately
   * not part of the question (CPFP spends an unconfirmed parent output).
   */
  threshold?: number;
  /** Exclude coins reserved by a draft; false only for an explicit coin-control pick. */
  excludeLocked: boolean;
}

/**
 * Canonical "spendable UTXO" filter: unspent, unfrozen, at least `threshold`
 * confirmations deep, and (unless the caller pinned coins) not draft-locked.
 * Every Prisma read that answers "can the wallet spend this coin" builds its
 * where-clause here so the definition is written once.
 */
export function spendableUtxoWhere(
  walletId: string,
  options: SpendableUtxoOptions,
): Prisma.UTXOWhereInput {
  const where: Prisma.UTXOWhereInput = {
    walletId,
    spent: false,
    frozen: false,
  };
  if (options.threshold !== undefined) {
    where.confirmations = { gte: options.threshold };
  }
  if (options.excludeLocked) {
    where.draftLock = null;
  }
  return where;
}

/** Row form of {@link spendableUtxoWhere} for already-loaded UTXOs. */
export function isSpendableUtxo(
  utxo: { spent: boolean; frozen: boolean; confirmations: number; draftLock?: unknown },
  options: SpendableUtxoOptions,
): boolean {
  if (utxo.spent || utxo.frozen) return false;
  if (options.threshold !== undefined && !(utxo.confirmations >= options.threshold)) return false;
  return !(options.excludeLocked && utxo.draftLock != null);
}

/**
 * Find a UTXO by ID with wallet access check
 */
export async function findByIdWithAccess(
  utxoId: string,
  userId: string
): Promise<UTXO | null> {
  return prisma.uTXO.findFirst({
    where: {
      id: utxoId,
      wallet: {
        OR: [
          { users: { some: { userId } } },
          { group: { members: { some: { userId } } } },
        ],
      },
    },
  });
}

/**
 * Find a UTXO by ID with wallet and user details
 */
export async function findByIdWithWalletAccess(
  utxoId: string,
  userId: string
) {
  return prisma.uTXO.findFirst({
    where: {
      id: utxoId,
      wallet: {
        OR: [
          { users: { some: { userId } } },
          { group: { members: { some: { userId } } } },
        ],
      },
    },
    include: {
      wallet: {
        include: {
          users: {
            where: { userId },
          },
        },
      },
    },
  });
}

/**
 * Find a UTXO by ID (select walletId only)
 */
export async function findWalletIdByUtxoId(
  utxoId: string
): Promise<string | null> {
  const utxo = await prisma.uTXO.findUnique({
    where: { id: utxoId },
    select: { walletId: true },
  });
  return utxo?.walletId ?? null;
}

/**
 * Update a UTXO by ID
 */
export async function updateById(
  utxoId: string,
  data: Prisma.UTXOUpdateInput
): Promise<UTXO> {
  return prisma.uTXO.update({
    where: { id: utxoId },
    data,
  });
}

/**
 * Aggregate unspent UTXOs for a wallet (count + sum)
 */
export async function aggregateUnspent(walletId: string) {
  return prisma.uTXO.aggregate({
    where: { walletId, spent: false },
    _count: { _all: true },
    _sum: { amount: true },
  });
}

/**
 * Find unspent UTXOs with draft lock details (for UTXO list views)
 */
export async function findUnspentWithDraftLocks(
  walletId: string,
  options?: { take?: number; skip?: number }
) {
  return prisma.uTXO.findMany({
    where: {
      walletId,
      spent: false,
    },
    // id tiebreaker: equal-amount UTXOs would otherwise reorder between skip/take pages
    orderBy: [{ amount: 'desc' }, { id: 'desc' }],
    include: {
      draftLock: {
        include: {
          draft: {
            select: { id: true, label: true },
          },
        },
      },
    },
    take: options?.take,
    skip: options?.skip,
  });
}

/**
 * Find UTXOs by txids for a wallet (for frozen/locked state lookups)
 */
export async function findByTxidsUnspent(
  walletIds: string[],
  txids: string[]
) {
  return prisma.uTXO.findMany({
    where: {
      walletId: { in: walletIds },
      txid: { in: txids },
      spent: false,
    },
    select: {
      walletId: true,
      txid: true,
      frozen: true,
      draftLock: {
        include: {
          draft: {
            select: { label: true },
          },
        },
      },
    },
  });
}

export interface UnspentConfirmationAggregateOptions {
  /** Inclusive upper bound on confirming block time. */
  confirmedBefore?: Date;
  /** Exclusive lower bound on confirming block time. */
  confirmedAfter?: Date;
  /** Inclusive lower bound of a block-time window. */
  from?: Date;
  /** Exclusive upper bound of a block-time window. */
  to?: Date;
  /** Count UTXOs with no confirming block time (age 0) in addition to bounded ones. */
  includeUnconfirmed: boolean;
}

/**
 * Aggregate unspent UTXOs by the confirming transaction's block time.
 *
 * UTXO.createdAt is the DB insert time (a fresh sync stamps every coin "now"),
 * so age is derived from the live transaction row's blockTime. A UTXO with no
 * live transaction row or no blockTime has age 0: it is only matched when
 * includeUnconfirmed is set and never by a bounded predicate.
 */
export async function aggregateUnspentByConfirmationTime(
  walletId: string,
  options: UnspentConfirmationAggregateOptions
): Promise<{ count: number; sumSats: bigint }> {
  const bounds: Prisma.Sql[] = [];
  if (options.confirmedBefore) bounds.push(Prisma.sql`t."blockTime" <= ${options.confirmedBefore}`);
  if (options.confirmedAfter) bounds.push(Prisma.sql`t."blockTime" > ${options.confirmedAfter}`);
  if (options.from) bounds.push(Prisma.sql`t."blockTime" >= ${options.from}`);
  if (options.to) bounds.push(Prisma.sql`t."blockTime" < ${options.to}`);
  const bounded = bounds.length > 0
    ? Prisma.join(bounds, ' AND ')
    : Prisma.sql`t."blockTime" IS NOT NULL`;
  const timeFilter = options.includeUnconfirmed
    ? Prisma.sql`(t."blockTime" IS NULL OR (${bounded}))`
    : bounded;

  const rows = await prisma.$queryRaw<Array<{ count: number; sum: string | null }>>`
    SELECT COUNT(*)::int AS count, COALESCE(SUM(u."amount"), 0)::text AS sum
    FROM "utxos" u
    LEFT JOIN "transactions" t
      ON t."txid" = u."txid"
      AND t."walletId" = u."walletId"
      AND ${liveTransactionSql(Prisma.raw('t."rbfStatus"'))}
    WHERE u."walletId" = ${walletId}
      AND u."spent" = false
      AND ${timeFilter}
  `;
  const row = rows[0];
  return { count: row?.count ?? 0, sumSats: BigInt(row?.sum ?? 0) };
}

/**
 * Aggregate UTXOs by confirming block-time window (for age profile milestones)
 */
export async function aggregateByDateWindow(
  walletId: string,
  windowStart: Date,
  windowEnd: Date
) {
  const { count, sumSats } = await aggregateUnspentByConfirmationTime(walletId, {
    from: windowStart,
    to: windowEnd,
    includeUnconfirmed: false,
  });
  return { _count: { _all: count }, _sum: { amount: sumSats } };
}

/**
 * Count UTXOs by IDs that belong to a specific wallet
 */
export async function countByIdsInWallet(
  ids: string[],
  walletId: string
): Promise<number> {
  return prisma.uTXO.count({
    where: {
      id: { in: ids },
      walletId,
    },
  });
}

/**
 * Find available (unspent, unfrozen) UTXOs for transaction building.
 * Supports confirmation threshold filtering and draft lock exclusion.
 */
export async function findAvailableForSpending(
  walletId: string,
  options?: {
    minConfirmations?: number;
    excludeDraftLocked?: boolean;
  }
): Promise<UTXO[]> {
  return prisma.uTXO.findMany({
    where: spendableUtxoWhere(walletId, {
      threshold: options?.minConfirmations,
      excludeLocked: options?.excludeDraftLocked === true,
    }),
    orderBy: { amount: 'desc' },
  });
}

/**
 * Find UTXOs by wallet with custom select (for reconciliation)
 */
export async function findByWalletIdWithSelect<T extends Prisma.UTXOSelect>(
  walletId: string,
  select: T,
  client: PrismaTxClient = prisma
) {
  return client.uTXO.findMany<{ where: Prisma.UTXOWhereInput; select: T }>({
    where: { walletId },
    select,
  });
}

/**
 * Bulk mark UTXOs as spent by IDs
 */
export async function markManyAsSpent(
  ids: string[],
  client: PrismaTxClient = prisma
): Promise<number> {
  /* v8 ignore next -- sync callers avoid empty UTXO update batches */
  if (ids.length === 0) return 0;
  const result = await client.uTXO.updateMany({
    where: { id: { in: ids } },
    data: { spent: true },
  });
  return result.count;
}

const UTXO_BATCH_UPDATE_FIELDS = new Set([
  'confirmations',
  'blockHeight',
  'spent',
  'frozen',
]);

async function executeUtxoBatchUpdate(
  chunk: Array<{ id: string; data: Record<string, unknown> }>,
  client: PrismaTxClient
): Promise<void> {
  const values = chunk.map(item => {
    for (const field of Object.keys(item.data)) {
      if (!UTXO_BATCH_UPDATE_FIELDS.has(field)) {
        throw new Error(`Unsupported UTXO batch-update field: ${field}`);
      }
    }
    const hasConfirmations = Object.prototype.hasOwnProperty.call(item.data, 'confirmations');
    const hasBlockHeight = Object.prototype.hasOwnProperty.call(item.data, 'blockHeight');
    const hasSpent = Object.prototype.hasOwnProperty.call(item.data, 'spent');
    const hasFrozen = Object.prototype.hasOwnProperty.call(item.data, 'frozen');
    return Prisma.sql`(
      ${item.id}::text,
      ${hasConfirmations}::boolean,
      ${hasConfirmations ? (item.data.confirmations as number) : null}::integer,
      ${hasBlockHeight}::boolean,
      ${hasBlockHeight ? (item.data.blockHeight as number | null) : null}::integer,
      ${hasSpent}::boolean,
      ${hasSpent ? (item.data.spent as boolean) : null}::boolean,
      ${hasFrozen}::boolean,
      ${hasFrozen ? (item.data.frozen as boolean) : null}::boolean
    )`;
  });

  await client.$executeRaw(Prisma.sql`
    UPDATE "utxos" AS u
    SET "confirmations" = CASE WHEN v."hasConfirmations" THEN v."confirmations" ELSE u."confirmations" END,
        "blockHeight" = CASE WHEN v."hasBlockHeight" THEN v."blockHeight" ELSE u."blockHeight" END,
        "spent" = CASE WHEN v."hasSpent" THEN v."spent" ELSE u."spent" END,
        "frozen" = CASE WHEN v."hasFrozen" THEN v."frozen" ELSE u."frozen" END,
        "updatedAt" = CURRENT_TIMESTAMP
    FROM (VALUES ${Prisma.join(values)}) AS v(
      "id",
      "hasConfirmations", "confirmations",
      "hasBlockHeight", "blockHeight",
      "hasSpent", "spent",
      "hasFrozen", "frozen"
    )
    WHERE u."id" = v."id"
  `);
}

/**
 * Batch update UTXOs by ID in chunked batches.
 * Used by sync pipeline for performance-critical bulk updates (e.g., confirmations).
 */
export async function batchUpdateByIds(
  updates: Array<{ id: string; data: Record<string, unknown> }>,
  batchSize: number,
  client?: PrismaTxClient
): Promise<void> {
  for (let i = 0; i < updates.length; i += batchSize) {
    const chunk = updates.slice(i, i + batchSize);
    if (client) {
      await executeUtxoBatchUpdate(chunk, client);
      continue;
    }
    await prisma.$transaction(
      chunk.map(u =>
        prisma.uTXO.update({
          where: { id: u.id },
          data: u.data,
        })
      )
    );
  }
}

/**
 * Restore UTXOs to unspent by ID in chunked batches, guarded so a coin
 * already flipped back to unspent — or, critically, one a concurrent writer
 * just marked spent after this round's reconciliation snapshot was read — is
 * never clobbered. Each write is scoped to `spent: true` at write time, so it
 * only ever applies to rows still in the exact state the caller observed the
 * spend evidence for. Mirrors `batchUpdateByIds`'s chunking/transaction shape
 * (sync pipeline bulk writes), but with the mandatory `spent: true` guard
 * `batchUpdateByIds` intentionally does not carry.
 */
export async function restoreUnspentByIds(
  restores: Array<{ id: string; confirmations: number; blockHeight: number | null }>,
  batchSize: number,
  client?: PrismaTxClient
): Promise<number> {
  const guardedUpdate = (restore: { id: string; confirmations: number; blockHeight: number | null }) => ({
    where: { id: restore.id, spent: true },
    data: { confirmations: restore.confirmations, blockHeight: restore.blockHeight, spent: false },
  });
  let restoredCount = 0;
  for (let i = 0; i < restores.length; i += batchSize) {
    const chunk = restores.slice(i, i + batchSize);
    if (client) {
      const values = chunk.map(restore => Prisma.sql`(
        ${restore.id}::text,
        ${restore.confirmations}::integer,
        ${restore.blockHeight}::integer
      )`);
      const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        UPDATE "utxos" AS u
        SET "confirmations" = v."confirmations",
            "blockHeight" = v."blockHeight",
            "spent" = false,
            "updatedAt" = CURRENT_TIMESTAMP
        FROM (VALUES ${Prisma.join(values)}) AS v("id", "confirmations", "blockHeight")
        WHERE u."id" = v."id"
          AND u."spent" = true
        RETURNING u."id"
      `);
      restoredCount += rows.length;
      continue;
    }
    const results = await prisma.$transaction(
      chunk.map(restore => prisma.uTXO.updateMany(guardedUpdate(restore)))
    );
    restoredCount += results.reduce((sum, result) => sum + result.count, 0);
  }
  return restoredCount;
}

/**
 * Find existing UTXOs by outpoints (txid:vout) for a wallet, in chunks.
 * Returns a Set of "txid:vout" keys that already exist.
 */
export async function findExistingByOutpoints(
  walletId: string,
  outpoints: Array<{ txid: string; vout: number }>,
  chunkSize: number = 500
): Promise<Set<string>> {
  const existingSet = new Set<string>();
  for (let i = 0; i < outpoints.length; i += chunkSize) {
    const chunk = outpoints.slice(i, i + chunkSize);
    const existing = await prisma.uTXO.findMany({
      where: {
        walletId,
        OR: chunk.map(k => ({ txid: k.txid, vout: k.vout })),
      },
      select: { txid: true, vout: true },
    });
    for (const u of existing) {
      existingSet.add(`${u.txid}:${u.vout}`);
    }
  }
  return existingSet;
}

/**
 * Find exact wallet UTXOs by outpoint with state needed for spend validation.
 */
export async function findByOutpointsForWallet(
  walletId: string,
  outpoints: Array<{ txid: string; vout: number }>
) {
  if (outpoints.length === 0) {
    return [];
  }

  return prisma.uTXO.findMany({
    where: {
      walletId,
      OR: outpoints.map(outpoint => ({
        txid: outpoint.txid,
        vout: outpoint.vout,
      })),
    },
    select: {
      id: true,
      txid: true,
      vout: true,
      address: true,
      amount: true,
      scriptPubKey: true,
      spent: true,
      frozen: true,
      draftLock: {
        select: {
          draftId: true,
        },
      },
    },
  });
}

/**
 * Bulk create UTXOs
 */
export async function createMany(
  data: Array<{
    walletId: string;
    txid: string;
    vout: number;
    address: string;
    amount: bigint;
    scriptPubKey: string;
    confirmations: number;
    blockHeight: number | null;
    spent: boolean;
  }>,
  options?: { skipDuplicates?: boolean },
  client: PrismaTxClient = prisma
): Promise<{ count: number }> {
  return client.uTXO.createMany({
    data,
    skipDuplicates: options?.skipDuplicates,
  });
}

/**
 * Find a UTXO by ID with wallet info
 */
export async function findByIdWithWallet(utxoId: string) {
  return prisma.uTXO.findUnique({
    where: { id: utxoId },
    include: {
      wallet: { select: { id: true } },
    },
  });
}

/**
 * Count unspent UTXOs at a specific address in a wallet
 */
export async function countUnspentByAddress(
  walletId: string,
  address: string
): Promise<number> {
  return prisma.uTXO.count({
    where: { walletId, address, spent: false },
  });
}

/**
 * Count unspent UTXOs from the same transaction in a wallet (excluding a specific UTXO)
 */
export async function countUnspentByTxid(
  walletId: string,
  txid: string,
  excludeId?: string
): Promise<number> {
  return prisma.uTXO.count({
    where: {
      walletId,
      txid,
      spent: false,
      /* v8 ignore start -- excludeId is a defensive guard for idempotent duplicate checks */
      ...(excludeId ? { id: { not: excludeId } } : {}),
      /* v8 ignore stop */
    },
  });
}

/**
 * Count unspent UTXOs at a specific block height from different transactions
 */
export async function countUnspentByBlockHeight(
  walletId: string,
  blockHeight: number,
  excludeId: string,
  excludeTxid: string
): Promise<number> {
  return prisma.uTXO.count({
    where: {
      walletId,
      blockHeight,
      spent: false,
      id: { not: excludeId },
      txid: { not: excludeTxid },
    },
  });
}

/**
 * Find unspent UTXOs with only amount field (for aggregate calculations)
 */
export async function findUnspentAmounts(
  walletId: string
): Promise<Array<{ amount: bigint }>> {
  return prisma.uTXO.findMany({
    where: { walletId, spent: false },
    select: { amount: true },
  });
}

/**
 * Find all unspent UTXOs (frozen included) with the fields privacy scoring aggregates over,
 * largest first. Callers filter `frozen` themselves.
 */
export async function findUnspentForPrivacyAggregates(walletId: string) {
  return prisma.uTXO.findMany({
    where: { walletId, spent: false },
    select: {
      id: true,
      txid: true,
      vout: true,
      amount: true,
      address: true,
      blockHeight: true,
      frozen: true,
    },
    orderBy: { amount: 'desc' },
  });
}

/**
 * Find UTXOs by IDs with selected fields for spend privacy analysis
 */
export async function findByIdsForPrivacy(utxoIds: string[]) {
  return prisma.uTXO.findMany({
    where: { id: { in: utxoIds } },
    select: {
      address: true,
      txid: true,
      amount: true,
    },
  });
}

/**
 * Find a UTXO by outpoint (txid:vout compound key)
 */
export async function findByOutpoint(
  walletId: string,
  txid: string,
  vout: number
): Promise<UTXO | null> {
  return prisma.uTXO.findUnique({
    where: { walletId_txid_vout: { walletId, txid, vout } },
  });
}

/**
 * Find the wallet's largest spendable, unspent, unlocked, unfrozen output
 * of a given parent txid (for CPFP when the caller omits an explicit vout).
 * No confirmation threshold on purpose: CPFP exists to spend an output of a
 * parent that is still unconfirmed.
 */
export async function findLargestSpendableByTxid(
  walletId: string,
  txid: string
): Promise<UTXO | null> {
  return prisma.uTXO.findFirst({
    where: { ...spendableUtxoWhere(walletId, { excludeLocked: true }), txid },
    orderBy: { amount: 'desc' },
  });
}

/**
 * Atomically freeze a UTXO only while it is unspent and not locked by a draft.
 * Returns the updated UTXO, or null when the UTXO is spent, draft-locked, or missing.
 */
export async function freezeIfUnspentAndUnlocked(utxoId: string): Promise<UTXO | null> {
  const result = await prisma.uTXO.updateMany({
    where: { id: utxoId, spent: false, draftLock: null },
    data: { frozen: true },
  });
  if (result.count === 0) {
    return null;
  }
  return prisma.uTXO.findUnique({ where: { id: utxoId } });
}

/**
 * Get confirmed and unconfirmed balance separately for a wallet
 */
export async function getConfirmedUnconfirmedBalance(
  walletId: string
): Promise<{ confirmed: number; unconfirmed: number }> {
  const [confirmedResult, unconfirmedResult] = await Promise.all([
    prisma.uTXO.aggregate({
      where: { walletId, spent: false, ...CONFIRMED_UTXO_WHERE },
      _sum: { amount: true },
    }),
    prisma.uTXO.aggregate({
      where: { walletId, spent: false, ...UNCONFIRMED_UTXO_WHERE },
      _sum: { amount: true },
    }),
  ]);
  return {
    confirmed: Number(confirmedResult._sum.amount || 0),
    unconfirmed: Number(unconfirmedResult._sum.amount || 0),
  };
}

/**
 * Get available UTXOs for selection with dynamic where clause
 */
export async function findAvailableForSelection(
  walletId: string,
  options: {
    excludeFrozen?: boolean;
    excludeUnconfirmed?: boolean;
    excludeUtxoIds?: string[];
  }
): Promise<Array<{
  id: string;
  txid: string;
  vout: number;
  address: string;
  amount: bigint;
  confirmations: number;
  blockHeight: number | null;
}>> {
  const where: Prisma.UTXOWhereInput = {
    walletId,
    spent: false,
  };

  if (options.excludeFrozen !== false) {
    where.frozen = false;
  }
  if (options.excludeUnconfirmed) {
    where.confirmations = { gt: 0 };
  }
  if (options.excludeUtxoIds?.length) {
    where.id = { notIn: options.excludeUtxoIds };
  }
  where.draftLock = null;

  return prisma.uTXO.findMany({
    where,
    select: {
      id: true,
      txid: true,
      vout: true,
      address: true,
      amount: true,
      confirmations: true,
      blockHeight: true,
    },
    orderBy: { amount: 'desc' },
  });
}

// Export as namespace
export const utxoRepository = {
  getUnspentBalance,
  getUnspentBalanceForWallets,
  findByWalletId,
  findUnspent,
  markAsSpent,
  deleteByWalletId,
  deleteByWalletIds,
  countByWalletId,
  countUnspentUnfrozen,
  findByIdWithAccess,
  findByIdWithWalletAccess,
  findWalletIdByUtxoId,
  updateById,
  freezeIfUnspentAndUnlocked,
  aggregateUnspent,
  findUnspentWithDraftLocks,
  findByTxidsUnspent,
  aggregateUnspentByConfirmationTime,
  aggregateByDateWindow,
  countByIdsInWallet,
  findAvailableForSpending,
  // Sync pipeline methods
  findByWalletIdWithSelect,
  markManyAsSpent,
  batchUpdateByIds,
  restoreUnspentByIds,
  findExistingByOutpoints,
  findByOutpointsForWallet,
  createMany,
  // Privacy methods
  findByIdWithWallet,
  countUnspentByAddress,
  countUnspentByTxid,
  countUnspentByBlockHeight,
  findUnspentAmounts,
  findUnspentForPrivacyAggregates,
  findByIdsForPrivacy,
  findByOutpoint,
  findLargestSpendableByTxid,
  getConfirmedUnconfirmedBalance,
  findAvailableForSelection,
};

export default utxoRepository;
