import prisma, { type PrismaTxClient } from '../../models/prisma';
import { Prisma, type Transaction } from '../../generated/prisma/client';
import type { NetworkType } from '@sanctuary/shared/constants/bitcoin';
import type {
  TransactionPaginationOptions,
  TransactionPaginatedResult,
  TransactionCursor,
} from '../types';
import {
  LIVE_TRANSACTION_WHERE,
  liveTransactionSql,
  withLiveTransactionWhere,
} from './visibility';
import { queueWalletBalanceRepair } from './balanceRepair';

/**
 * Spent outpoints recorded for a transaction's own inputs, keyed by the
 * transaction's internal id. Used to verify a claimed RBF replacement
 * actually shares an input with the transaction it claims to replace.
 */
export async function findInputOutpointsByTransactionId(
  transactionId: string,
  client: PrismaTxClient = prisma,
): Promise<Array<{ txid: string; vout: number }>> {
  return client.transactionInput.findMany({
    where: { transactionId },
    select: { txid: true, vout: true },
  });
}

/**
 * Outpoint keys (`txid:vout`) among `keys` that this wallet has a locally
 * recorded spender for — a `TransactionInput` row whose parent transaction is
 * still live (not `replaced`; a replacement spends the same outpoint, so any
 * recorded spender counts). Used to distinguish "the remote server hasn't
 * seen our broadcast yet" from "the spend is actually gone" when reconciling
 * a locally spent UTXO the server still lists.
 */
export async function findLocallySpentOutpointKeys(
  walletId: string,
  keys: readonly string[],
  client: PrismaTxClient = prisma,
  chunkSize: number = 500,
): Promise<Set<string>> {
  const locallySpent = new Set<string>();
  const outpoints = keys.map(key => {
    const separatorIndex = key.lastIndexOf(':');
    return { txid: key.slice(0, separatorIndex), vout: Number(key.slice(separatorIndex + 1)) };
  });
  for (let index = 0; index < outpoints.length; index += chunkSize) {
    const chunk = outpoints.slice(index, index + chunkSize);
    const rows = await client.transactionInput.findMany({
      where: {
        OR: chunk.map(({ txid, vout }) => ({ txid, vout })),
        transaction: { walletId, rbfStatus: { not: 'replaced' } },
      },
      select: { txid: true, vout: true },
    });
    for (const row of rows) locallySpent.add(`${row.txid}:${row.vout}`);
  }
  return locallySpent;
}

/**
 * The unconfirmed transaction on this wallet that a claimed RBF
 * `replacesTxid` names, if one currently exists. Confirmed or unknown
 * `txid`s resolve to `null` — a caller must not link against them. A
 * transaction already marked `replaced` (or carrying a `replacedByTxid`)
 * also resolves to `null`: it has already been superseded by a different
 * replacement and must not be linked again. Accepts either the
 * module-level client (pre-broadcast, read-only) or a transaction client
 * (post-broadcast, inside the persistence transaction).
 *
 * `amount`, `fee`, and `type` are selected so a verified replacement's
 * policy reservation can be reduced by the original's external send
 * amount: `Transaction.amount` is the SIGNED wallet-ledger delta
 * (persistTransaction.ts stores `-(external + fee)` for a `sent` row, or
 * `-fee` for a `consolidation`), not the positive, fee-excluded amount
 * policy evaluation reserves — callers must derive that amount from all
 * three fields rather than using `amount` directly
 * (rbf-fee-bump-double-reserves-policy-usage-window).
 *
 * Deliberately stricter than the canonical `UNCONFIRMED_TRANSACTION_WHERE`
 * (confirmationState.ts): a replaceable original must have BOTH no block
 * height and a zero count, so a row whose block sits above the
 * authoritative tip (count 0, height set) is never linked as replaced.
 */
export async function findUnconfirmedTransactionForReplacement(
  txid: string,
  walletId: string,
  client: PrismaTxClient = prisma,
): Promise<{ id: string; label: string | null; amount: bigint; fee: bigint | null; type: string } | null> {
  return client.transaction.findFirst({
    where: {
      txid,
      walletId,
      confirmations: 0,
      blockHeight: null,
      rbfStatus: { not: 'replaced' },
      replacedByTxid: null,
    },
    select: { id: true, label: true, amount: true, fee: true, type: true },
  });
}

/**
 * Compare-and-swap link of a broadcast transaction to the original it
 * replaces. Only succeeds (returns `true`) when the original still has no
 * replacement recorded at write time (`rbfStatus` not `replaced` and
 * `replacedByTxid` unset) — this closes the race between the read that
 * verified the replacement pre-write and this write, where a concurrent
 * broadcast could have linked a different replacement to the same
 * original in between. A `false` result means the caller must not treat
 * the new transaction as linked; it must persist unlinked instead.
 * The wallet fence prevents a cross-wallet id mix-up, and a successful
 * live-to-replaced transition queues balance repair in the same transaction.
 * Without an injected client, the helper opens the same bounded 60-second
 * transaction used by wallet reconciliation so those writes remain atomic.
 * The unconfirmed guard repeats `findUnconfirmedTransactionForReplacement`'s
 * strict form (zero count AND no block height) rather than the canonical
 * pending-list predicate; see confirmationState.ts.
 * @param originalTransactionId Internal id of the row being replaced.
 * @param walletId Wallet fence applied to the compare-and-swap update.
 * @param newTxid Transaction id recorded as the replacement pointer.
 * @param client Optional caller-owned transaction client.
 */
export async function linkReplacementIfUnreplaced(
  originalTransactionId: string,
  walletId: string,
  newTxid: string,
  client?: PrismaTxClient,
): Promise<boolean> {
  const link = async (tx: PrismaTxClient): Promise<boolean> => {
    const result = await tx.transaction.updateMany({
      where: {
        id: originalTransactionId,
        walletId,
        confirmations: 0,
        blockHeight: null,
        rbfStatus: 'active',
        replacedByTxid: null,
      },
      data: {
        rbfStatus: 'replaced',
        replacedByTxid: newTxid,
      },
    });
    if (result.count > 0) await queueWalletBalanceRepair(walletId, tx);
    return result.count > 0;
  };
  if (client) return link(client);
  return prisma.$transaction(link, { timeout: 60_000 });
}

export async function deleteByWalletId(walletId: string): Promise<number> {
  const result = await prisma.transaction.deleteMany({
    where: { walletId },
  });
  return result.count;
}

export async function deleteByWalletIds(walletIds: string[]): Promise<number> {
  const result = await prisma.transaction.deleteMany({
    where: { walletId: { in: walletIds } },
  });
  return result.count;
}

export async function findByWalletId(
  walletId: string,
  options?: {
    skip?: number;
    take?: number;
    orderBy?: Prisma.TransactionOrderByWithRelationInput;
  }
): Promise<Transaction[]> {
  return prisma.transaction.findMany({
    where: { walletId, ...LIVE_TRANSACTION_WHERE },
    skip: options?.skip,
    take: options?.take,
    orderBy: options?.orderBy || { blockTime: 'desc' },
  });
}

export async function countByWalletId(walletId: string): Promise<number> {
  return prisma.transaction.count({
    where: { walletId, ...LIVE_TRANSACTION_WHERE },
  });
}

export async function findByWalletIdPaginated(
  walletId: string,
  options: TransactionPaginationOptions = {}
): Promise<TransactionPaginatedResult> {
  const { limit = 50, cursor, direction = 'forward', includeCount = false } = options;
  const take = Math.min(limit, 200) + 1;

  let cursorCondition: Prisma.TransactionWhereInput = {};
  if (cursor) {
    if (direction === 'forward') {
      cursorCondition = {
        OR: [
          { blockTime: { lt: cursor.blockTime } },
          {
            blockTime: cursor.blockTime,
            id: { lt: cursor.id },
          },
        ],
      };
    } else {
      cursorCondition = {
        OR: [
          { blockTime: { gt: cursor.blockTime } },
          {
            blockTime: cursor.blockTime,
            id: { gt: cursor.id },
          },
        ],
      };
    }
  }

  const [transactions, totalCount] = await Promise.all([
    prisma.transaction.findMany({
      where: {
        walletId,
        ...LIVE_TRANSACTION_WHERE,
        ...cursorCondition,
      },
      take,
      orderBy: direction === 'forward'
        ? [{ blockTime: 'desc' }, { id: 'desc' }]
        : [{ blockTime: 'asc' }, { id: 'asc' }],
    }),
    includeCount
      ? prisma.transaction.count({ where: { walletId, ...LIVE_TRANSACTION_WHERE } })
      : Promise.resolve(undefined),
  ]);

  const hasMore = transactions.length > limit;
  const items = transactions.slice(0, limit);

  if (direction === 'backward') {
    items.reverse();
  }

  let nextCursor: TransactionCursor | null = null;
  if (hasMore && items.length > 0) {
    const lastItem = items[items.length - 1];
    if (lastItem.blockTime) {
      nextCursor = {
        blockTime: lastItem.blockTime,
        id: lastItem.id,
      };
    }
  }

  return {
    items,
    nextCursor,
    hasMore,
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

type FindByTxidOptions = Pick<Prisma.TransactionFindUniqueArgs, 'select' | 'include'>;

export async function findByTxid(txid: string, walletId: string): Promise<Transaction | null>;
export async function findByTxid<T extends FindByTxidOptions>(
  txid: string,
  walletId: string,
  options: T
): Promise<Prisma.TransactionGetPayload<T> | null>;
export async function findByTxid(
  txid: string,
  walletId: string,
  options?: FindByTxidOptions
) {
  const query: Prisma.TransactionFindUniqueArgs = {
    where: {
      txid_walletId: { txid, walletId },
    },
  };
  if (options?.select) query.select = options.select;
  if (options?.include) query.include = options.include;
  return prisma.transaction.findUnique(query);
}

export async function findManyByTxids(txids: string[], walletId: string): Promise<Transaction[]> {
  const uniqueTxids = Array.from(new Set(txids.filter(txid => txid.length > 0)));
  if (uniqueTxids.length === 0) return [];

  return prisma.transaction.findMany({
    where: {
      walletId,
      txid: { in: uniqueTxids },
    },
  });
}

export async function findForBalanceHistory(
  walletId: string,
  startDate: Date
): Promise<{ blockTime: Date | null; balanceAfter: bigint | null }[]> {
  return prisma.transaction.findMany({
    where: {
      walletId,
      blockTime: { gte: startDate },
      type: { not: 'consolidation' },
      ...LIVE_TRANSACTION_WHERE,
    },
    select: {
      blockTime: true,
      balanceAfter: true,
    },
    orderBy: { blockTime: 'asc' },
  });
}

export async function findWithLabels(walletId: string) {
  return prisma.transaction.findMany({
    where: {
      walletId,
      OR: [
        { label: { not: null } },
        { memo: { not: null } },
        { transactionLabels: { some: {} } },
      ],
    },
    include: {
      transactionLabels: {
        include: {
          label: true,
        },
      },
    },
  });
}

export async function getBucketedBalanceDeltas(
  walletIds: string[],
  startDate: Date,
  bucketUnit: 'hour' | 'day' | 'week' | 'month'
): Promise<Array<{ bucket: Date; amount: bigint }>> {
  switch (bucketUnit) {
    case 'hour':
      return prisma.$queryRaw<Array<{ bucket: Date; amount: bigint }>>`
        SELECT date_trunc('hour', "blockTime") AS bucket,
               COALESCE(SUM("amount"), 0)::bigint AS amount
        FROM "transactions"
        WHERE "walletId" = ANY(${walletIds}::text[])
          AND "blockTime" IS NOT NULL
          AND "blockTime" >= ${startDate}
          AND ${liveTransactionSql(Prisma.raw('"rbfStatus"'))}
        GROUP BY bucket
        ORDER BY bucket ASC
      `;
    case 'day':
      return prisma.$queryRaw<Array<{ bucket: Date; amount: bigint }>>`
        SELECT date_trunc('day', "blockTime") AS bucket,
               COALESCE(SUM("amount"), 0)::bigint AS amount
        FROM "transactions"
        WHERE "walletId" = ANY(${walletIds}::text[])
          AND "blockTime" IS NOT NULL
          AND "blockTime" >= ${startDate}
          AND ${liveTransactionSql(Prisma.raw('"rbfStatus"'))}
        GROUP BY bucket
        ORDER BY bucket ASC
      `;
    case 'week':
      return prisma.$queryRaw<Array<{ bucket: Date; amount: bigint }>>`
        SELECT date_trunc('week', "blockTime") AS bucket,
               COALESCE(SUM("amount"), 0)::bigint AS amount
        FROM "transactions"
        WHERE "walletId" = ANY(${walletIds}::text[])
          AND "blockTime" IS NOT NULL
          AND "blockTime" >= ${startDate}
          AND ${liveTransactionSql(Prisma.raw('"rbfStatus"'))}
        GROUP BY bucket
        ORDER BY bucket ASC
      `;
    case 'month':
      return prisma.$queryRaw<Array<{ bucket: Date; amount: bigint }>>`
        SELECT date_trunc('month', "blockTime") AS bucket,
               COALESCE(SUM("amount"), 0)::bigint AS amount
        FROM "transactions"
        WHERE "walletId" = ANY(${walletIds}::text[])
          AND "blockTime" IS NOT NULL
          AND "blockTime" >= ${startDate}
          AND ${liveTransactionSql(Prisma.raw('"rbfStatus"'))}
        GROUP BY bucket
        ORDER BY bucket ASC
      `;
  }
}

export async function findLastByWalletId(
  walletId: string,
  options?: { select?: Prisma.TransactionSelect }
) {
  return prisma.transaction.findFirst({
    where: { walletId, ...LIVE_TRANSACTION_WHERE },
    orderBy: [
      { blockTime: { sort: 'desc', nulls: 'first' } },
      { createdAt: 'desc' },
      // Match recalculation's final chronological row when timestamps tie.
      { id: 'desc' },
    ],
    select: options?.select,
  });
}

export async function findByIdWithAccess(
  id: string,
  userId: string,
  options?: { select?: Prisma.TransactionSelect; include?: Prisma.TransactionInclude }
) {
  const query: Prisma.TransactionFindFirstArgs = {
    where: {
      id,
      wallet: {
        OR: [
          { users: { some: { userId } } },
          { group: { members: { some: { userId } } } },
        ],
      },
    },
  };
  /* v8 ignore start -- select/include are mutually tested through repository callers */
  if (options?.select) query.select = options.select;
  if (options?.include) query.include = options.include;
  /* v8 ignore stop */
  return prisma.transaction.findFirst(query);
}

type FindAccessibleByTxidMatchesOptions = Pick<
  Prisma.TransactionFindManyArgs,
  'select' | 'include'
>;

export async function findAccessibleByTxidMatches(
  txid: string,
  userId: string
): Promise<Transaction[]>;
export async function findAccessibleByTxidMatches<T extends FindAccessibleByTxidMatchesOptions>(
  txid: string,
  userId: string,
  options: T
): Promise<Array<Prisma.TransactionGetPayload<T>>>;
export async function findAccessibleByTxidMatches(
  txid: string,
  userId: string,
  options?: FindAccessibleByTxidMatchesOptions
) {
  const query: Prisma.TransactionFindManyArgs = {
    where: {
      txid,
      wallet: {
        OR: [
          { users: { some: { userId } } },
          { group: { members: { some: { userId } } } },
        ],
      },
    },
    orderBy: [{ walletId: 'asc' }, { id: 'asc' }],
    take: 2,
  };
  if (options?.select) query.select = options.select;
  if (options?.include) query.include = options.include;
  return prisma.transaction.findMany(query);
}

export async function groupByType(walletId: string) {
  return prisma.transaction.groupBy({
    by: ['type'],
    where: { walletId, ...LIVE_TRANSACTION_WHERE },
    _count: { id: true },
    _sum: { amount: true },
  });
}

/**
 * Confirmed activity across several wallets since `startDate`, grouped by type.
 *
 * `blockTime` non-null is the same filter `getBucketedBalanceDeltas` applies,
 * so an activity summary and the balance chart drawn beside it always describe
 * the same set of transactions. Unconfirmed rows are excluded deliberately:
 * they have no settled position in the period, and the dashboard already
 * reports mempool exposure separately as pending totals.
 */
export async function groupActivityByType(walletIds: string[], startDate: Date) {
  return prisma.transaction.groupBy({
    by: ['type'],
    where: {
      walletId: { in: walletIds },
      blockTime: { not: null, gte: startDate },
      ...LIVE_TRANSACTION_WHERE,
    },
    _count: { id: true },
    _sum: { amount: true },
    _max: { blockTime: true },
  });
}

export async function aggregateFees(walletId: string) {
  return prisma.transaction.aggregate({
    where: {
      walletId,
      type: { in: ['sent', 'consolidation'] },
      fee: { gt: 0 },
      ...LIVE_TRANSACTION_WHERE,
    },
    _sum: { fee: true },
  });
}

type FindByWalletIdWithDetailsOptions = Omit<Prisma.TransactionFindManyArgs, 'where'> & {
  where?: Prisma.TransactionWhereInput;
};

export async function findByWalletIdWithDetails(
  walletId: string
): Promise<Transaction[]>;
export async function findByWalletIdWithDetails<T extends FindByWalletIdWithDetailsOptions>(
  walletId: string,
  options: T
): Promise<Array<Prisma.TransactionGetPayload<T>>>;
export async function findByWalletIdWithDetails(
  walletId: string,
  options?: FindByWalletIdWithDetailsOptions
) {
  return prisma.transaction.findMany({
    where: withLiveTransactionWhere(options?.where ?? {}, { walletId }),
    include: options?.include,
    orderBy: options?.orderBy ?? { blockTime: 'desc' },
    take: options?.take,
    skip: options?.skip,
  });
}

export async function findByWalletIdsWithDetails(
  walletIds: string[],
  options?: {
    where?: Prisma.TransactionWhereInput;
    include?: Prisma.TransactionInclude;
    orderBy?: Prisma.TransactionOrderByWithRelationInput | Prisma.TransactionOrderByWithRelationInput[];
    select?: Prisma.TransactionSelect;
    take?: number;
    skip?: number;
  }
) {
  const query: Prisma.TransactionFindManyArgs = {
    where: withLiveTransactionWhere(options?.where ?? {}, { walletId: { in: walletIds } }),
    orderBy: options?.orderBy ?? { blockTime: 'desc' },
    take: options?.take,
    skip: options?.skip,
  };
  if (options?.select) query.select = options.select;
  else if (options?.include) query.include = options.include;
  return prisma.transaction.findMany(query);
}

export async function aggregateSpending(
  walletId: string,
  cutoff: Date
) {
  return prisma.transaction.aggregate({
    where: {
      walletId,
      type: 'sent',
      blockTime: { gte: cutoff },
      ...LIVE_TRANSACTION_WHERE,
    },
    _count: { _all: true },
    _sum: { amount: true },
  });
}

export async function findBlockTimesByTxids(
  walletId: string,
  txids: string[]
): Promise<Map<string, Date | null>> {
  const transactions = await prisma.transaction.findMany({
    where: {
      txid: { in: txids },
      walletId,
    },
    select: {
      txid: true,
      blockTime: true,
    },
  });
  return new Map(transactions.map(t => [t.txid, t.blockTime]));
}

export async function findWalletIdsWithPendingConfirmations(
  threshold: number = 6,
  network?: NetworkType,
): Promise<string[]> {
  const results = await prisma.transaction.findMany({
    where: {
      confirmations: { lt: threshold },
      ...LIVE_TRANSACTION_WHERE,
      ...(network === undefined
        ? {}
        : {
            wallet: {
              network: {
                in: network === 'testnet3' ? ['testnet3', 'testnet'] : [network],
              },
            },
          }),
    },
    select: { walletId: true },
    distinct: ['walletId'],
  });
  return results.map(r => r.walletId);
}

/**
 * Include wallets whose stored count was formerly deep enough but would fall
 * below the threshold at a reconciled lower tip.
 */
export async function findWalletIdsRequiringConfirmationUpdateAtHeight(
  threshold: number,
  network: NetworkType,
  authoritativeHeight: number,
  afterWalletId: string | null = null,
  limit = 100,
  queryTimeoutMs = 19_000,
): Promise<string[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Confirmation wallet page limit is invalid');
  }
  if (afterWalletId !== null && (afterWalletId.length < 1 || afterWalletId.length > 200)) {
    throw new Error('Confirmation wallet cursor is invalid');
  }
  if (!Number.isInteger(queryTimeoutMs) || queryTimeoutMs < 1 || queryTimeoutMs > 60_000) {
    throw new Error('Confirmation wallet query timeout is invalid');
  }
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT set_config('statement_timeout', ${String(queryTimeoutMs)}, true)`,
    );
    const cursorPredicate = afterWalletId === null
      ? Prisma.empty
      : Prisma.sql`AND transaction."walletId" > ${afterWalletId}`;
    const walletNetworkPredicate = network === 'testnet3'
      ? Prisma.sql`wallet."network" IN ('testnet3', 'testnet')`
      : Prisma.sql`wallet."network" = ${network}`;
    const results = await tx.$queryRaw<Array<{ walletId: string }>>(Prisma.sql`
      WITH candidates AS (
        SELECT transaction."walletId"
        FROM "transactions" AS transaction
        INNER JOIN "wallets" AS wallet ON wallet."id" = transaction."walletId"
        WHERE ${walletNetworkPredicate}
          AND transaction."confirmations" < ${threshold}
          AND ${liveTransactionSql(Prisma.sql`transaction."rbfStatus"`)}
          ${cursorPredicate}
        UNION
        SELECT transaction."walletId"
        FROM "transactions" AS transaction
        INNER JOIN "wallets" AS wallet ON wallet."id" = transaction."walletId"
        WHERE ${walletNetworkPredicate}
          AND transaction."blockHeight" > ${authoritativeHeight - threshold + 1}
          AND ${liveTransactionSql(Prisma.sql`transaction."rbfStatus"`)}
          ${cursorPredicate}
      )
      SELECT candidates."walletId"
      FROM candidates
      ORDER BY candidates."walletId" ASC
      LIMIT ${limit + 1}
    `);
    return results.map(result => result.walletId);
  }, { timeout: queryTimeoutMs + 1_000 });
}
