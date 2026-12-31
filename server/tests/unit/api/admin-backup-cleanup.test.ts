import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  ADMIN_BACKUP_STAGING_PREFIX,
  cleanupOrphanedAdminBackups,
} from '../../../src/services/backupService/stagingCleanup';

describe('cleanupOrphanedAdminBackups', () => {
  it('removes stale admin backup staging files while preserving fresh and unrelated files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sanctuary-backup-cleanup-test-'));
    try {
      const now = Date.now();
      const stalePath = join(dir, `${ADMIN_BACKUP_STAGING_PREFIX}stale.json`);
      const freshPath = join(dir, `${ADMIN_BACKUP_STAGING_PREFIX}fresh.json`);
      const otherPath = join(dir, 'unrelated.json');

      await writeFile(stalePath, '{}', 'utf8');
      await writeFile(freshPath, '{}', 'utf8');
      await writeFile(otherPath, '{}', 'utf8');

      const oldTime = new Date(now - 48 * 60 * 60 * 1000);
      await utimes(stalePath, oldTime, oldTime);

      const removed = await cleanupOrphanedAdminBackups({
        directory: dir,
        now,
        maxAgeMs: 24 * 60 * 60 * 1000,
      });

      expect(removed).toBe(1);

      // Re-running when none are stale returns 0 cleanly.
      const secondRun = await cleanupOrphanedAdminBackups({
        directory: dir,
        now,
        maxAgeMs: 24 * 60 * 60 * 1000,
      });
      expect(secondRun).toBe(0);

      // Default arguments run cleanly against os.tmpdir().
      await expect(cleanupOrphanedAdminBackups()).resolves.toBeGreaterThanOrEqual(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
