import { isTransactionInBlock } from '@sanctuary/shared/constants/transactions';
import { Prisma } from '../../generated/prisma/client';
import { LIVE_TRANSACTION_WHERE } from './visibility';

/**
 * Canonical "unconfirmed" (mempool-only) transaction contract.
 *
 * Stored (`confirmations`, `blockHeight`, `rbfStatus`) states, from the writers
 * (`persistTransaction`, sync classification and `historyTransactions`,
 * `populateBlockHeight`, `updateConfirmations`, RBF linking):
 *
 * | confirmations | blockHeight | rbfStatus          | meaning                              |
 * |---------------|-------------|--------------------|--------------------------------------|
 * | 0             | null        | active             | broadcast or seen in the mempool     |
 * | 0             | null        | replaced           | replaced; audit record, not live     |
 * | > 0           | > 0         | confirmed          | confirmed                            |
 * | > 0           | > 0         | active             | height backfilled by populateFields, |
 * |               |             |                    | which does not write rbfStatus       |
 * | 0             | > 0         | active             | block above the authoritative tip    |
 *
 * - Writers map Electrum's mempool heights (0 and -1) to null, so 0 is only
 *   tolerated for legacy rows and negative heights are never stored.
 * - Nothing stores `confirmations > 0` with a null `blockHeight`: every writer
 *   derives the count from a height.
 * - The last row is written when the tip used for the count is below the
 *   recorded block: a lower-tip (reorg) reconciliation in
 *   `updateConfirmations` resets the count to 0 and `rbfStatus` to `active`
 *   but keeps `blockHeight`, and inserts made while the local tip lags store
 *   the same shape. No later pass nulls the height; the count is recomputed
 *   from it once the tip passes that height again.
 *
 * "Unconfirmed" here means "not in any block": `blockHeight` null or 0. It is
 * the pending-list definition. The block-above-tip row is therefore NOT
 * unconfirmed even though its count is 0. Sites that need a different fact
 * keep their own predicate on purpose and say so in a comment:
 * replacement linking (`core.ts`) requires both facts, RBF reconciliation
 * (`syncRbf.ts`) keys on the count alone, and the CPFP parent check
 * (`parentConfirmation.ts`) accepts either.
 */
export const UNCONFIRMED_TRANSACTION_WHERE = {
  OR: [
    { blockHeight: 0 },
    { blockHeight: null },
  ],
} satisfies Prisma.TransactionWhereInput;

/** Live, unconfirmed rows: what a pending-transaction list shows. */
export const PENDING_TRANSACTION_WHERE = {
  ...LIVE_TRANSACTION_WHERE,
  ...UNCONFIRMED_TRANSACTION_WHERE,
} satisfies Prisma.TransactionWhereInput;

/**
 * Raw SQL form of the unconfirmed contract. Callers must supply only a trusted
 * literal column fragment constructed in source code, never request data.
 */
export function unconfirmedTransactionSql(blockHeightColumn: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${blockHeightColumn} IS NULL OR ${blockHeightColumn} = 0)`;
}

/** Row form of the unconfirmed contract, for already-loaded transactions. */
export function isUnconfirmedTransaction(row: { blockHeight: number | null }): boolean {
  return !isTransactionInBlock(row);
}
