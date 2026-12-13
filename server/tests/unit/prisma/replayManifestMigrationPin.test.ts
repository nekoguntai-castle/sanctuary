import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The release-candidate wallet-sync replay seals the migration tree in
 * scripts/perf/wallet-sync-persistence-manifest.json. That lane runs nightly
 * and on RC tags, not on ordinary pull requests, so a migration merged without
 * re-sealing used to turn main red a day later. This test fails the migration
 * PR itself. The digest is reimplemented here on purpose: it is an independent
 * check of scripts/perf/wallet-sync-high-fanout-replay.mjs.
 */
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const MIGRATIONS = join(REPO_ROOT, 'server/prisma/migrations');
const RESEAL = 'Add the migration to postRc10Migrations and update migrationTreeSha256 in '
  + 'scripts/perf/wallet-sync-persistence-manifest.json (see docs/reference/release-gates.md).';

function migrationDigest(excluded: readonly string[] = []): string {
  const files: string[] = [];
  const walk = (directory: string, top: boolean): void => {
    for (const name of readdirSync(directory).sort()) {
      if (top && excluded.includes(name)) continue;
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path, false);
      else files.push(path);
    }
  };
  walk(MIGRATIONS, true);
  const hash = createHash('sha256');
  for (const path of files) {
    hash.update(relative(MIGRATIONS, path).split('\\').join('/'));
    hash.update('\0');
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  return hash.digest('hex');
}

describe('wallet-sync replay manifest migration pins', () => {
  const manifest = JSON.parse(
    readFileSync(join(REPO_ROOT, 'scripts/perf/wallet-sync-persistence-manifest.json'), 'utf8'),
  ) as { migrationTreeSha256: string; rc10MigrationTreeSha256: string; postRc10Migrations: string[] };

  it('seals the current migration tree', () => {
    expect(migrationDigest(), RESEAL).toBe(manifest.migrationTreeSha256);
  });

  it('keeps every RC10-era migration byte-identical', () => {
    expect(manifest.rc10MigrationTreeSha256)
      .toBe('6bb7b3e284e229778e0a0584b7f80be062c21d3237135b1e5daa79670ff62fd2');
    expect(migrationDigest(manifest.postRc10Migrations), RESEAL).toBe(manifest.rc10MigrationTreeSha256);
  });
});
