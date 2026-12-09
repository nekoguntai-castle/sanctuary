import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { isDraftExpired } from '@sanctuary/shared/constants/drafts';

vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    draftTransaction: { deleteMany: vi.fn(), findMany: vi.fn() },
  },
}));

import prisma from '../../../src/models/prisma';
import {
  deleteExpired,
  expiredDraftWhere,
  findExpired,
  liveDraftWhere,
} from '../../../src/repositories/draftRepository';
import { maintenanceRepository } from '../../../src/repositories/maintenanceRepository';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

type Row = { expiresAt: Date | null };
type DateFilter = { gt?: Date; lte?: Date };
type ExpiryWhere = { expiresAt?: DateFilter | null; OR?: ExpiryWhere[] };

/** Minimal evaluator for the Prisma date operators the builders use (NULL never compares true). */
function matches(row: Row, where: ExpiryWhere): boolean {
  if (where.OR) return where.OR.some(branch => matches(row, branch));
  const filter = where.expiresAt;
  if (filter === null) return row.expiresAt === null;
  if (filter === undefined) throw new Error('Unsupported where');
  if (row.expiresAt === null) return false;
  if (filter.gt !== undefined) return row.expiresAt.getTime() > filter.gt.getTime();
  if (filter.lte !== undefined) return row.expiresAt.getTime() <= filter.lte.getTime();
  throw new Error('Unsupported date filter');
}

describe('draft expiry contract', () => {
  const rows: Array<Row & { expired: boolean }> = [
    { expiresAt: null, expired: false },
    { expiresAt: at(1), expired: false },
    // Fail closed: a draft is expired from the exact instant of expiresAt.
    { expiresAt: at(0), expired: true },
    { expiresAt: at(-1), expired: true },
    { expiresAt: at(-86_400_000), expired: true },
  ];

  it('gives the same answer through the row predicate and both where builders', () => {
    for (const row of rows) {
      const label = String(row.expiresAt?.toISOString());
      expect(isDraftExpired(row, NOW), label).toBe(row.expired);
      expect(matches(row, expiredDraftWhere(NOW)), label).toBe(row.expired);
      expect(matches(row, liveDraftWhere(NOW)), label).toBe(!row.expired);
    }
  });

  it('defaults to the current time and tolerates a missing expiry', () => {
    expect(isDraftExpired({ expiresAt: new Date(Date.now() - 1_000) })).toBe(true);
    expect(isDraftExpired({ expiresAt: new Date(Date.now() + 60_000) })).toBe(false);
    expect(isDraftExpired({})).toBe(false);
    expect(liveDraftWhere()).toEqual({ OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] });
    expect(expiredDraftWhere()).toEqual({ expiresAt: { lte: expect.any(Date) } });
  });

  describe('sweeps', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.useFakeTimers({ now: NOW });
    });
    afterEach(() => vi.useRealTimers());

    it('select exactly the drafts the gates already refuse, including the boundary instant', async () => {
      (prisma.draftTransaction.deleteMany as Mock).mockResolvedValue({ count: 0 });
      (prisma.draftTransaction.findMany as Mock).mockResolvedValue([]);

      await deleteExpired();
      await maintenanceRepository.deleteExpiredDrafts();
      await findExpired();

      const wheres = [
        ...(prisma.draftTransaction.deleteMany as Mock).mock.calls,
        ...(prisma.draftTransaction.findMany as Mock).mock.calls,
      ].map(([args]) => args.where);
      expect(wheres).toHaveLength(3);
      for (const where of wheres) {
        expect(where.expiresAt).toEqual({ lte: NOW });
        expect(where.status).toEqual({ in: ['unsigned', 'partial', 'signed'] });
        for (const row of rows) {
          expect(matches(row, { expiresAt: where.expiresAt })).toBe(isDraftExpired(row, NOW));
        }
      }
    });
  });
});
