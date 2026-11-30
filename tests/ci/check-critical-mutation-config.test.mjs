import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import test from 'node:test';

import * as checker from '../../scripts/ci/check-critical-mutation-config.mjs';
import {
  assertShardFilePartition,
  checkCriticalMutationConfig,
} from '../../scripts/ci/check-critical-mutation-config.mjs';
import { resolveShard, SHARD_IDS } from '../../server/scripts/mutation/shards.mjs';
import criticalConfig, { criticalMutationReporters } from '../../server/stryker.critical.config.mjs';

function fixtureRoot(baseline) {
  const root = mkdtempSync(join(tmpdir(), 'critical-mutation-config-'));
  mkdirSync(join(root, '.github'));
  writeFileSync(join(root, '.github/mutation-baseline.json'), JSON.stringify(baseline));
  return root;
}

function owns(path, patterns) {
  return patterns.reduce((mutated, pattern) => (
    pattern.startsWith('!')
      ? mutated && !matchesGlob(path, pattern.slice(1))
      : mutated || matchesGlob(path, pattern)
  ), false);
}

test('accepts the repository mutation baseline and shard contract', () => {
  const root = fixtureRoot({
    serverCritical: { rawScoreMin: 80, weightedScoreMin: 85 },
  });

  assert.doesNotThrow(() => checkCriticalMutationConfig(root));
});

test('assigns real mutation targets to their exclusive shards', () => {
  const serverRoot = join(import.meta.dirname, '../../server');
  const targets = [
    ['src/services/bitcoin/addressDerivation/descriptorDerivation.ts', 1],
    ['src/services/bitcoin/psbtValidation.ts', 1],
    ['src/services/bitcoin/psbtInfo.ts', 1],
    ['src/services/bitcoin/validationEvidenceContracts.ts', 1],
    ['src/services/bitcoin/addressDerivation/xpubConversion.ts', 2],
    ['src/services/bitcoin/addressDerivation/descriptorParser.ts', 2],
    ['src/services/bitcoin/addressDerivation.ts', 2],
    ['src/services/bitcoin/signingIntent/artifactValidation.ts', 2],
    ['src/services/bitcoin/transactions/broadcasting.ts', 3],
    ['src/services/accessControl.ts', 3],
    ['src/services/bitcoin/signingIntent/schema.ts', 4],
  ];

  for (const [path, expectedShard] of targets) {
    assert.ok(existsSync(join(serverRoot, path)), `${path} exists in server/src`);
    assert.deepEqual(
      SHARD_IDS.filter(id => owns(path, resolveShard(String(id)).mutate)),
      [expectedShard],
      `${path} belongs only to shard ${expectedShard}`,
    );
  }
});

test('retains HTML for local full runs but not numbered shards', () => {
  assert.deepEqual(criticalMutationReporters('all'), ['clear-text', 'progress', 'json', 'html']);
  for (const shard of ['1', '2', '3', '4']) {
    assert.deepEqual(criticalMutationReporters(shard), ['clear-text', 'progress', 'json']);
  }
});

test('gives the initial dry run headroom above Stryker default under CI load', () => {
  assert.ok(
    Number.isFinite(criticalConfig.dryRunTimeoutMinutes) && criticalConfig.dryRunTimeoutMinutes >= 10,
    `expected dryRunTimeoutMinutes >= 10, got ${criticalConfig.dryRunTimeoutMinutes}`,
  );
});

test('wires the resolved shard into the reporter policy', () => {
  const script = [
    "import config from './server/stryker.critical.config.mjs';",
    'process.stdout.write(JSON.stringify(config.reporters));',
  ].join(' ');

  for (const [shard, expected] of [
    ['all', ['clear-text', 'progress', 'json', 'html']],
    ['1', ['clear-text', 'progress', 'json']],
    ['2', ['clear-text', 'progress', 'json']],
    ['3', ['clear-text', 'progress', 'json']],
    ['4', ['clear-text', 'progress', 'json']],
  ]) {
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: join(import.meta.dirname, '../..'),
      encoding: 'utf8',
      env: { ...process.env, MUTATION_SHARD: shard },
    });
    assert.deepEqual(JSON.parse(output), expected);
  }
});

test('rejects a missing server critical baseline', () => {
  const root = fixtureRoot({});

  assert.throws(
    () => checkCriticalMutationConfig(root),
    /serverCritical baseline thresholds are missing or invalid/,
  );
});

test('rejects a null mutation baseline document', () => {
  const root = fixtureRoot(null);

  assert.throws(
    () => checkCriticalMutationConfig(root),
    /serverCritical baseline thresholds are missing or invalid/,
  );
});

test('rejects non-numeric server critical thresholds', () => {
  const root = fixtureRoot({
    serverCritical: { rawScoreMin: '80', weightedScoreMin: 85 },
  });

  assert.throws(
    () => checkCriticalMutationConfig(root),
    /serverCritical baseline thresholds are missing or invalid/,
  );
});

test('rejects server critical thresholds outside the score domain', () => {
  const root = fixtureRoot({
    serverCritical: { rawScoreMin: -1, weightedScoreMin: 101 },
  });

  assert.throws(
    () => checkCriticalMutationConfig(root),
    /serverCritical baseline thresholds are missing or invalid/,
  );
});

test('the critical gate never reuses incremental results', () => {
  assert.equal(criticalConfig.incremental, false);
  assert.ok(!('incrementalFile' in criticalConfig));
});

test('rejects an incremental critical configuration', () => {
  assert.throws(
    () => checker.assertNonIncrementalCriticalConfig({ incremental: true }),
    /must not reuse incremental results/,
  );
  assert.throws(
    () => checker.assertNonIncrementalCriticalConfig({ incremental: false, incrementalFile: 'x' }),
    /must not reuse incremental results/,
  );
});

test('the configuration check runs the incremental and classification checks', () => {
  const root = fixtureRoot({
    serverCritical: { rawScoreMin: 80, weightedScoreMin: 85 },
  });

  assert.throws(
    () => checkCriticalMutationConfig(root, { incremental: true }, () => []),
    /must not reuse incremental results/,
  );
  assert.throws(
    () => checkCriticalMutationConfig(root, { incremental: false }, () => ['server/tests/x.ts']),
    /server\/tests\/x\.ts/,
  );
});

test('every test input of the critical entries selects the critical lane', () => {
  assert.deepEqual(checker.unclassifiedCriticalTestInputs(), []);
  const inputs = checker.criticalTestInputs();
  for (const input of [
    'server/tests/unit/services/bitcoin/psbtValidation/psbtValidation.payjoin.contracts.ts',
    'server/tests/unit/middleware/auth/auth.authenticate.contracts.ts',
    // Reached only through the @fixtures/ alias of psbt.verified.test.ts.
    'server/tests/fixtures/generated-psbt-vectors.ts',
  ]) {
    assert.ok(inputs.includes(input), `${input} is a critical test input`);
  }
});

function sourceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'critical-mutation-sources-'));
  for (const file of ['src/a.ts', 'src/b.ts', 'src/dir/x.ts', 'src/dir/y.ts', 'src/dir/z.d.ts']) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), '');
  }
  return root;
}

const ALL = ['src/a.ts', 'src/b.ts', 'src/dir/**/*.ts', 'src/dir/x.ts', '!src/**/*.d.ts'];

test('accepts shards that split a glob with a negation', () => {
  assert.doesNotThrow(() => assertShardFilePartition(sourceFixture(), {
    1: ['src/dir/x.ts', 'src/a.ts'],
    2: ['src/dir/**/*.ts', '!src/dir/x.ts', 'src/b.ts', '!src/**/*.d.ts'],
  }, ALL));
});

test('rejects a file mutated by two shards', () => {
  assert.throws(() => assertShardFilePartition(sourceFixture(), {
    1: ['src/dir/x.ts', 'src/a.ts'],
    2: ['src/dir/**/*.ts', 'src/b.ts', '!src/**/*.d.ts'],
  }, ALL), /src\/dir\/x\.ts is mutated by shards 1 and 2/);
});

test('rejects a file the full run mutates but no shard does', () => {
  assert.throws(() => assertShardFilePartition(sourceFixture(), {
    1: ['src/dir/x.ts', 'src/a.ts'],
    2: ['src/dir/**/*.ts', '!src/dir/x.ts', '!src/**/*.d.ts'],
  }, ALL), /src\/b\.ts is in the full mutate set but in no shard/);
});

test('rejects a shard file outside the full run and an empty shard', () => {
  assert.throws(() => assertShardFilePartition(sourceFixture(), {
    1: ['src/dir/x.ts', 'src/a.ts', 'src/dir/z.d.ts'],
    2: ['src/dir/**/*.ts', '!src/dir/x.ts', 'src/b.ts', '!src/**/*.d.ts'],
  }, ALL), /src\/dir\/z\.d\.ts is mutated by a shard but not by the full run/);
  assert.throws(() => assertShardFilePartition(sourceFixture(), {
    1: ['src/missing/*.ts'],
  }, ALL), /shard 1 resolves to no files/);
});

test('applies mutate patterns in order, as Stryker does', () => {
  // A positive after a negation re-adds the file, so shard 2 overlaps shard 1.
  assert.throws(() => assertShardFilePartition(sourceFixture(), {
    1: ['src/dir/x.ts', 'src/a.ts'],
    2: ['src/dir/**/*.ts', '!src/dir/x.ts', 'src/dir/*.ts', 'src/b.ts', '!src/**/*.d.ts'],
  }, ALL), /src\/dir\/x\.ts is mutated by shards 1 and 2/);
});
