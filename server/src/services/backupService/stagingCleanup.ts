import { readdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';

export const ADMIN_BACKUP_STAGING_PREFIX = '.sanctuary-admin-backup-';
const ADMIN_BACKUP_STAGING_SUFFIX = '.json';
const STALE_ADMIN_BACKUP_AGE_MS = 24 * 60 * 60 * 1000;
const log = createLogger('ADMIN_BACKUP:CLEANUP');

export interface AdminBackupCleanupOptions {
  directory?: string;
  maxAgeMs?: number;
  now?: number;
}

async function tryRemoveStaleAdminBackup(
  filepath: string,
  now: number,
  maxAgeMs: number,
  uid: number | undefined,
): Promise<boolean> {
  try {
    const details = await stat(filepath);
    if (
      !details.isFile() ||
      (uid !== undefined && details.uid !== uid) ||
      now - details.mtimeMs < maxAgeMs
    ) {
      return false;
    }
    await unlink(filepath);
    return true;
  } catch (error) {
    /* v8 ignore next -- a file disappearing between readdir/stat is an OS race */
    log.warn('Could not inspect stale admin backup staging file', { filepath, error: getErrorMessage(error) });
    /* v8 ignore next */
    return false;
  }
}

/**
 * Remove orphaned admin backup staging files left behind by an unclean exit.
 */
export async function cleanupOrphanedAdminBackups(
  options: AdminBackupCleanupOptions = {},
): Promise<number> {
  const directory = options.directory ?? tmpdir();
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? STALE_ADMIN_BACKUP_AGE_MS;
  const uid = process.getuid?.();
  let removed = 0;

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.startsWith(ADMIN_BACKUP_STAGING_PREFIX) ||
      !entry.name.endsWith(ADMIN_BACKUP_STAGING_SUFFIX)
    ) {
      continue;
    }
    if (await tryRemoveStaleAdminBackup(join(directory, entry.name), now, maxAgeMs, uid)) {
      removed += 1;
    }
  }

  if (removed > 0) log.info('Removed stale admin backup staging files', { removed });
  return removed;
}
