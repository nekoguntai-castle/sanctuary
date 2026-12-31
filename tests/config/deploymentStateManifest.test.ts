import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * Keeps config/deployment-state-manifest.json honest:
 * - the file has the declared shape and its classes agree with each other;
 * - every named volume in a Compose file is listed (a new volume cannot ship
 *   without a backup class and an uninstall class);
 * - docs/reference/deployment-state.md has one table row per artifact, with the
 *   manifest's locations and classes;
 * - the files uninstall.sh removes, and the runtime-directory entries it reports
 *   as left in place, are the ones the manifest classifies that way.
 */

const BACKUP_CLASSES = [
  'operator-backup-required',
  'covered-by-upgrade-backup',
  'covered-by-db-backup',
  'ephemeral',
  'rebuildable',
] as const;
const DELETE_CLASSES = ['delete-with-data', 'keep', 'ephemeral'] as const;
const KINDS = ['host-path', 'volume', 'docker-artifact'] as const;
const STACKS = ['core', 'monitoring', 'tor', 'host-backup'] as const;
const ARTIFACT_KEYS = [
  'id', 'kind', 'stack', 'locations', 'contains', 'writers', 'readers',
  'backupClass', 'coveredBy', 'deleteClass', 'docRef',
];
const OPTIONAL_ARTIFACT_KEYS = ['notes', 'volume', 'composeFile'];

interface BackupPath {
  id: string;
  title: string;
  script: string;
  trigger: string;
  output: string;
}

interface Artifact {
  id: string;
  kind: (typeof KINDS)[number];
  stack: (typeof STACKS)[number];
  locations: string[];
  contains: string;
  writers: string[];
  readers: string[];
  backupClass: (typeof BACKUP_CLASSES)[number];
  coveredBy: string[];
  deleteClass: (typeof DELETE_CLASSES)[number];
  docRef: string;
  notes?: string;
  volume?: string;
  composeFile?: string;
}

interface Manifest {
  schemaVersion: number;
  description: string;
  placeholders: Record<string, string>;
  backupPaths: BackupPath[];
  artifacts: Artifact[];
}

const MANIFEST_PATH = 'config/deployment-state-manifest.json';
const DOC_PATH = 'docs/reference/deployment-state.md';
const COMPOSE_OVERLAY_DIR = 'docker/compose';

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;
const doc = readFileSync(DOC_PATH, 'utf8');
const composeFiles = [
  'docker-compose.yml',
  ...readdirSync(COMPOSE_OVERLAY_DIR)
    .filter((name) => name.endsWith('.yml'))
    .sort()
    .map((name) => `${COMPOSE_OVERLAY_DIR}/${name}`),
];

function composeVolumes(file: string): string[] {
  const parsed = parse(readFileSync(file, 'utf8')) as { volumes?: Record<string, unknown> } | null;
  return Object.keys(parsed?.volumes ?? {});
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmptyString);
}

/** Rows of the two inventory tables, keyed by the artifact id in the first cell. */
function docRows(): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of doc.split('\n')) {
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length !== 5) continue;
    const id = /^`([a-z0-9-]+)`$/.exec(cells[0])?.[1];
    if (!id) continue;
    expect(rows.has(id), `duplicate row for ${id} in ${DOC_PATH}`).toBe(false);
    rows.set(id, cells);
  }
  return rows;
}

describe('deployment state manifest', () => {
  it('registers host recovery backups and per-user Grafana quiescence locks', () => {
    const byId = new Map(manifest.artifacts.map((artifact) => [artifact.id, artifact]));
    const recovery = byId.get('recovery-2fa-backups');
    expect(recovery).toBeDefined();
    expect(recovery?.locations).toContain('<runtime-dir>/recovery/');
    expect(recovery?.writers).toContain('scripts/reset-user-2fa.sh');

    const grafanaLocks = byId.get('grafana-quiescence-locks');
    expect(grafanaLocks).toBeDefined();
    expect(grafanaLocks?.locations).toContain('/tmp/sanctuary-grafana-quiescence-locks-<uid>/');
    expect(grafanaLocks?.writers).toContain('scripts/ops/run-grafana-password-migration.sh');
  });

  it('has the declared top-level shape', () => {
    expect(manifest.schemaVersion).toBe(1);
    expect(nonEmptyString(manifest.description)).toBe(true);
    expect(Object.keys(manifest).sort()).toEqual(
      ['artifacts', 'backupPaths', 'description', 'placeholders', 'schemaVersion'],
    );
    expect(manifest.artifacts.length).toBeGreaterThan(0);
    for (const [placeholder, meaning] of Object.entries(manifest.placeholders)) {
      expect(placeholder).toMatch(/^<[a-z-]+>$/);
      expect(nonEmptyString(meaning), placeholder).toBe(true);
    }
  });

  it('describes each backup path by a script that exists', () => {
    const ids = manifest.backupPaths.map((entry) => entry.id);
    expect(ids).toEqual(['upgrade-backup', 'host-db-backup', 'in-app-backup']);
    for (const entry of manifest.backupPaths) {
      expect(Object.keys(entry).sort(), entry.id).toEqual(['id', 'output', 'script', 'title', 'trigger']);
      expect(existsSync(entry.script), `${entry.id}: ${entry.script}`).toBe(true);
    }
  });

  it('gives every artifact a valid, self-consistent record', () => {
    const backupPathIds = new Set(manifest.backupPaths.map((entry) => entry.id));
    const placeholders = new Set(Object.keys(manifest.placeholders));
    const ids = new Set<string>();
    for (const artifact of manifest.artifacts) {
      const label = String(artifact.id);
      expect(artifact.id, label).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(ids.has(artifact.id), `duplicate id ${label}`).toBe(false);
      ids.add(artifact.id);

      const keys = Object.keys(artifact);
      expect(ARTIFACT_KEYS.filter((key) => !keys.includes(key)), `${label}: missing keys`).toEqual([]);
      expect(
        keys.filter((key) => !ARTIFACT_KEYS.includes(key) && !OPTIONAL_ARTIFACT_KEYS.includes(key)),
        `${label}: unknown keys`,
      ).toEqual([]);

      expect(KINDS, label).toContain(artifact.kind);
      expect(STACKS, label).toContain(artifact.stack);
      expect(BACKUP_CLASSES, label).toContain(artifact.backupClass);
      expect(DELETE_CLASSES, label).toContain(artifact.deleteClass);
      expect(stringList(artifact.locations) && artifact.locations.length > 0, `${label}: locations`).toBe(true);
      expect(nonEmptyString(artifact.contains), `${label}: contains`).toBe(true);
      expect(stringList(artifact.writers), `${label}: writers`).toBe(true);
      expect(stringList(artifact.readers), `${label}: readers`).toBe(true);
      expect(stringList(artifact.coveredBy), `${label}: coveredBy`).toBe(true);
      if (artifact.notes !== undefined) expect(nonEmptyString(artifact.notes), `${label}: notes`).toBe(true);

      for (const location of artifact.locations) {
        for (const used of location.match(/<[a-z-]+>/g) ?? []) {
          expect(placeholders.has(used), `${label}: undeclared placeholder ${used}`).toBe(true);
        }
      }
      for (const file of [...artifact.writers, ...artifact.readers, artifact.docRef]) {
        expect(existsSync(file), `${label}: ${file} does not exist`).toBe(true);
      }
      for (const path of artifact.coveredBy) {
        expect(backupPathIds.has(path), `${label}: unknown backup path ${path}`).toBe(true);
      }

      // The class is a summary of coveredBy; the two must not disagree.
      if (artifact.backupClass === 'covered-by-upgrade-backup') {
        expect(artifact.coveredBy, label).toEqual(['upgrade-backup']);
      } else if (artifact.backupClass === 'covered-by-db-backup') {
        expect(artifact.coveredBy, label).toEqual(['upgrade-backup', 'host-db-backup', 'in-app-backup']);
      } else {
        expect(artifact.coveredBy, label).toEqual([]);
      }
      // Something transient cannot also need a backup, and the reverse.
      if (artifact.deleteClass === 'ephemeral') expect(artifact.backupClass, label).toBe('ephemeral');
    }
  });

  it('lists every named volume of every Compose file, and no volume that is gone', () => {
    const declared = composeFiles.flatMap((file) => composeVolumes(file).map((volume) => `${file}#${volume}`));
    expect(declared.length).toBeGreaterThan(0);
    const listed = manifest.artifacts
      .filter((artifact) => artifact.kind === 'volume')
      .map((artifact) => `${artifact.composeFile}#${artifact.volume}`);
    expect([...listed].sort()).toEqual([...declared].sort());
  });

  it('records each volume under its Compose name and as deleted with the data', () => {
    for (const artifact of manifest.artifacts) {
      if (artifact.kind !== 'volume') {
        expect(artifact.volume, artifact.id).toBeUndefined();
        expect(artifact.composeFile, artifact.id).toBeUndefined();
        continue;
      }
      expect(artifact.id).toBe(`volume-${String(artifact.volume).replaceAll('_', '-')}`);
      expect(artifact.locations).toEqual([`<project>_${artifact.volume}`]);
      // `down --volumes` removes every non-external named volume of the project.
      expect(artifact.deleteClass, artifact.id).toBe('delete-with-data');
    }
  });
});

describe('deployment state reference page', () => {
  const rows = docRows();

  it('has exactly one row per manifest artifact', () => {
    expect([...rows.keys()].sort()).toEqual(manifest.artifacts.map((artifact) => artifact.id).sort());
  });

  it('shows the manifest locations and classes in each row', () => {
    for (const artifact of manifest.artifacts) {
      const cells = rows.get(artifact.id);
      expect(cells, artifact.id).toBeDefined();
      if (!cells) continue;
      const shown = cells[1].split('<br />').map((cell) => cell.trim());
      expect(shown, `${artifact.id}: locations`).toEqual(artifact.locations.map((location) => `\`${location}\``));
      expect(cells[3], `${artifact.id}: backup class`).toBe(`\`${artifact.backupClass}\``);
      expect(cells[4], `${artifact.id}: uninstall class`).toBe(`\`${artifact.deleteClass}\``);
    }
  });

  it('explains every class it uses', () => {
    for (const name of [...BACKUP_CLASSES, ...DELETE_CLASSES]) {
      expect(doc, name).toContain(`| \`${name}\` |`);
    }
  });
});

describe('uninstall.sh host-file lists', () => {
  const uninstall = readFileSync('uninstall.sh', 'utf8');
  const hostPaths = manifest.artifacts.filter((artifact) => artifact.kind === 'host-path');

  it('removes exactly the host files the manifest marks delete-with-data', () => {
    const block = /LEGACY_CHECKOUT_FILES=\(([\s\S]*?)\n\)/.exec(uninstall)?.[1] ?? '';
    const removed = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const expected = hostPaths
      .filter((artifact) => artifact.deleteClass === 'delete-with-data')
      .flatMap((artifact) => artifact.locations);
    expect(expected.every((location) => location.startsWith('<checkout>/'))).toBe(true);
    expect(removed.sort()).toEqual(expected.map((location) => location.replace('<checkout>/', '')).sort());
  });

  it('names every runtime-directory entry the manifest marks keep, and no other', () => {
    const listed = [...uninstall.matchAll(/"\$runtime_dir\/([^|"/]+)\/?\|/g)].map((match) => match[1]);
    const expected = new Set(
      hostPaths
        .filter((artifact) => artifact.deleteClass === 'keep')
        .flatMap((artifact) => artifact.locations)
        .filter((location) => location.startsWith('<runtime-dir>/'))
        .map((location) => location.split('/')[1].replace('<project>', '$SANCTUARY_PROJECT')),
    );
    expect(listed.sort()).toEqual([...expected].sort());
  });
});

describe('backup coverage table on the reference page', () => {
  // Rows of the coverage table: an artifact id followed by one yes/no per backup path.
  const coverage = new Map<string, string[]>();
  for (const line of doc.split('\n')) {
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    const id = /^`([a-z0-9-]+)`$/.exec(cells[0] ?? '')?.[1];
    if (cells.length === 4 && id) coverage.set(id, cells.slice(1));
  }

  it('has a row for every artifact that is neither rebuildable nor ephemeral', () => {
    const expected = manifest.artifacts
      .filter((artifact) => !['rebuildable', 'ephemeral'].includes(artifact.backupClass))
      .map((artifact) => artifact.id);
    expect([...coverage.keys()].sort()).toEqual(expected.sort());
  });

  it('agrees with coveredBy for every backup path', () => {
    const order = manifest.backupPaths.map((entry) => entry.id);
    for (const [id, cells] of coverage) {
      const artifact = manifest.artifacts.find((entry) => entry.id === id);
      expect(cells, id).toEqual(order.map((path) => (artifact?.coveredBy.includes(path) ? 'yes' : 'no')));
    }
  });
});
