import { describe, expect, it } from 'vitest';
import { Prisma } from '../../../../src/generated/prisma/client';
import {
  PENDING_TRANSACTION_WHERE,
  UNCONFIRMED_TRANSACTION_WHERE,
  isUnconfirmedTransaction,
  unconfirmedTransactionSql,
} from '../../../../src/repositories/transactions/confirmationState';
import { LIVE_TRANSACTION_WHERE } from '../../../../src/repositories/transactions/visibility';
import { PENDING_TRANSACTION_WHERE as exportedPendingWhere } from '../../../../src/repositories';

type Row = { confirmations: number; blockHeight: number | null; rbfStatus: string };

/** Every state a writer can store, plus the legacy zero height. */
const STORABLE_ROWS: Array<Row & { unconfirmed: boolean; pending: boolean }> = [
  { confirmations: 0, blockHeight: null, rbfStatus: 'active', unconfirmed: true, pending: true },
  { confirmations: 0, blockHeight: null, rbfStatus: 'replaced', unconfirmed: true, pending: false },
  { confirmations: 0, blockHeight: 0, rbfStatus: 'active', unconfirmed: true, pending: true },
  { confirmations: 3, blockHeight: 850_000, rbfStatus: 'confirmed', unconfirmed: false, pending: false },
  { confirmations: 3, blockHeight: 850_000, rbfStatus: 'active', unconfirmed: false, pending: false },
  // Block above the authoritative tip (lower-tip reconciliation or tip lag).
  { confirmations: 0, blockHeight: 850_000, rbfStatus: 'active', unconfirmed: false, pending: false },
];

type ScalarCondition = number | string | null | { not: string };
type Where = { OR?: Where[] } & { [field: string]: ScalarCondition | Where[] | undefined };

/** Minimal evaluator for the Prisma operators the fragments use. */
function matchesWhere(row: Row, where: Where): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (field === 'OR') return (condition as Where[]).some(branch => matchesWhere(row, branch));
    const value = row[field as keyof Row];
    if (condition !== null && typeof condition === 'object' && 'not' in condition) {
      return value !== condition.not;
    }
    return value === condition;
  });
}

/**
 * Minimal evaluator for `(<col> IS NULL OR <col> = <int>)` with SQL
 * three-valued logic: a comparison against NULL is not true.
 */
function matchesSql(row: Row, sql: Prisma.Sql): boolean {
  const body = sql.sql.trim().replace(/^\((.*)\)$/s, '$1');
  return body.split(' OR ').some(term => {
    const isNull = /^t\."blockHeight" IS NULL$/.exec(term);
    if (isNull) return row.blockHeight === null;
    const equals = /^t\."blockHeight" = (\d+)$/.exec(term);
    if (!equals) throw new Error(`Unsupported SQL term: ${term}`);
    return row.blockHeight !== null && row.blockHeight === Number(equals[1]);
  });
}

describe('unconfirmed transaction contract', () => {
  const sql = unconfirmedTransactionSql(Prisma.sql`t."blockHeight"`);

  it('gives the same answer through the Prisma, SQL and row forms', () => {
    for (const row of STORABLE_ROWS) {
      expect(matchesWhere(row, UNCONFIRMED_TRANSACTION_WHERE), JSON.stringify(row)).toBe(row.unconfirmed);
      expect(matchesSql(row, sql), JSON.stringify(row)).toBe(row.unconfirmed);
      expect(isUnconfirmedTransaction(row), JSON.stringify(row)).toBe(row.unconfirmed);
    }
  });

  it('renders a parenthesised, parameter-free SQL predicate', () => {
    expect(sql.sql).toBe('(t."blockHeight" IS NULL OR t."blockHeight" = 0)');
    expect(sql.values).toEqual([]);
  });

  it('defines pending as live and unconfirmed', () => {
    expect(PENDING_TRANSACTION_WHERE).toEqual({
      rbfStatus: { not: 'replaced' },
      OR: [{ blockHeight: 0 }, { blockHeight: null }],
    });
    expect(exportedPendingWhere).toBe(PENDING_TRANSACTION_WHERE);
    for (const row of STORABLE_ROWS) {
      expect(matchesWhere(row, PENDING_TRANSACTION_WHERE), JSON.stringify(row)).toBe(row.pending);
      expect(matchesWhere(row, LIVE_TRANSACTION_WHERE) && isUnconfirmedTransaction(row)).toBe(row.pending);
    }
  });
});
