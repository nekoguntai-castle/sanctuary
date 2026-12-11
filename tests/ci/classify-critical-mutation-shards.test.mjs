import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  classifyCriticalMutationShards,
  extractImportSpecifiers,
  isMutationGlobalTrigger,
} from '../../scripts/ci/classify-critical-mutation-shards.mjs';
import { evaluateCriticalMutationGate } from '../../server/scripts/mutation/check-critical-mutation-gate.mjs';
import {
  mergeReports,
  parseExpectedShards,
  resolveMergeInputs,
} from '../../server/scripts/mutation/merge-shard-reports.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLASSIFY_SCRIPT = resolve(REPO_ROOT, 'scripts/ci/classify-critical-mutation-shards.mjs');
const MERGE_SCRIPT = resolve(REPO_ROOT, 'server/scripts/mutation/merge-shard-reports.mjs');

test('extractImportSpecifiers handles side-effect imports, comments inside strings/regexes/templates, type-only imports, and @/ aliases', () => {
  // Finding #1: side-effect import must not be swallowed by an adjacent import/export.
  assert.deepEqual(
    extractImportSpecifiers(
      "import { describe } from 'vitest'; import './side-effect-helper'; import { real } from './real';",
    ),
    ['vitest', './side-effect-helper', './real'],
  );

  // Finding #7: comment markers inside strings, templates, and regexes must not strip subsequent imports.
  assert.deepEqual(
    extractImportSpecifiers(
      "export const x = '/* not a comment */'; import { real } from './real';",
    ),
    ['./real'],
  );
  assert.deepEqual(
    extractImportSpecifiers(
      "const tpl = `/* also not a comment ${1 + 2} */`; const re = /\\/\\* nope \\*\\//g; import { real } from './real';",
    ),
    ['./real'],
  );

  // `export const` must not swallow the following `import type` (and `import type` stays skipped).
  assert.deepEqual(
    extractImportSpecifiers("export const x = 1; import type { T } from './types';"),
    [],
  );

  // Re-exports, dynamic imports, require, importActual, and `@/` alias are captured.
  assert.deepEqual(
    extractImportSpecifiers(`
      // line comment import './ignored-comment';
      /* block comment import './ignored-block'; */
      export { a } from './reexport';
      export * as ns from '@/services/ns';
      export type { OnlyType } from './type-reexport';
      const mod = await import('@/services/dynamic');
      const actual = await vi.importActual<typeof import('./actual')>('./actual');
      const req = require('./cjs');
    `),
    ['./reexport', '@/services/ns', '@/services/dynamic', './actual', './cjs'],
  );
});

test('scopes single-shard mutated files on pull_request', () => {
  const cases = [
    ['server/src/services/bitcoin/psbtValidation.ts', [1]],
    ['server/src/services/bitcoin/psbtInfo.ts', [1]],
    ['server/src/middleware/auth.ts', [1, 3]],
    ['server/src/services/accessControl.ts', [1, 3, 4]],
    ['server/src/api/transactions/broadcasting.ts', [3]],
    // Reconciliation in shard 4 shares the post-commit publisher with direct sends.
    ['server/src/services/bitcoin/transactions/broadcasting.ts', [3, 4]],
    ['server/src/services/bitcoin/transactions/broadcastContracts.ts', [3]],
    ['server/src/services/bitcoin/signingIntent/broadcastReconciliation.ts', [4]],
  ];

  for (const [file, expected] of cases) {
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: [file],
        criticalFiles: [file],
      }),
      expected,
      `${file} should map to ${JSON.stringify(expected)}`,
    );
  }
});

test('includes cross-shard importers when a mutated file is imported by other shards', () => {
  // validationEvidenceContracts.ts (shard 1) is imported by broadcastContracts.ts (shard 3).
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: ['server/src/services/bitcoin/validationEvidenceContracts.ts'],
      criticalFiles: ['server/src/services/bitcoin/validationEvidenceContracts.ts'],
    }),
    [1, 3],
  );

  // broadcastLifecycle.ts (shard 4) is imported by transactions/broadcasting.ts (shard 3).
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: ['server/src/services/bitcoin/signingIntent/broadcastLifecycle.ts'],
      criticalFiles: ['server/src/services/bitcoin/signingIntent/broadcastLifecycle.ts'],
    }),
    [3, 4],
  );

  // descriptorDerivation.ts (shard 1) is imported across addressDerivation / hardware capabilities.
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: ['server/src/services/bitcoin/addressDerivation/descriptorDerivation.ts'],
      criticalFiles: ['server/src/services/bitcoin/addressDerivation/descriptorDerivation.ts'],
    }),
    [1, 2, 3, 4],
  );
});

test('includes shards of critical test entries that import changed non-mutated server/src modules (Finding #3)', () => {
  const withTxService = classifyCriticalMutationShards({
    eventName: 'pull_request',
    changedFiles: [
      'server/src/services/bitcoin/psbtValidation.ts',
      'server/src/services/bitcoin/transactionService.ts',
    ],
    criticalFiles: ['server/src/services/bitcoin/psbtValidation.ts'],
  });
  assert.ok(withTxService.includes(1), 'must include shard 1 for psbtValidation.ts');
  assert.ok(withTxService.includes(3), 'must include shard 3 for transactionService.ts');

  const withValidate = classifyCriticalMutationShards({
    eventName: 'pull_request',
    changedFiles: [
      'server/src/services/bitcoin/psbtValidation.ts',
      'server/src/middleware/validate.ts',
    ],
    criticalFiles: ['server/src/services/bitcoin/psbtValidation.ts'],
  });
  assert.ok(withValidate.includes(1), 'must include shard 1 for psbtValidation.ts');
  assert.ok(withValidate.includes(3), 'must include shard 3 for middleware/validate.ts');
});

test('unions impacted shards across multi-file pull_request diffs', () => {
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: [
        'src/components/Dashboard/Dashboard.tsx',
        'docs/README.md',
        'server/src/services/bitcoin/psbtValidation.ts',
        'server/src/api/transactions/broadcasting.ts',
      ],
      criticalFiles: [
        'server/src/services/bitcoin/psbtValidation.ts',
        'server/src/api/transactions/broadcasting.ts',
      ],
    }),
    [1, 3],
  );
});

test('scopes critical test entries and contracts files, failing closed when a test has no direct mutated imports', () => {
  const cases = [
    ['server/tests/unit/services/bitcoin/psbtValidation.test.ts', [1]],
    ['server/tests/unit/services/bitcoin/psbtValidation/psbtValidation.payjoin.contracts.ts', [1]],
    ['server/tests/unit/services/bitcoin/psbtInfo.test.ts', [1]],
    ['server/tests/unit/services/bitcoin/validationEvidenceContracts.test.ts', [1]],
    ['server/tests/unit/services/bitcoin/blockchain/broadcastPreflight.test.ts', [3]],
    ['server/tests/unit/repositories/transactionSigningIntentRepository.test.ts', [3]],
    ['server/tests/unit/services/bitcoin/signingIntent/canonical.test.ts', [4]],
    ['server/tests/unit/services/bitcoin/signingIntent/intentSpend.test.ts', [4]],
    ['server/tests/unit/services/bitcoin/addressDerivation.verified.test.ts', [1, 2]],
    // Tests that inspect source via fs or fixtures without direct mutated imports fail closed.
    ['server/tests/unit/services/bitcoin/signingIntent/ingressRegistry.test.ts', [1, 2, 3, 4]],
    ['server/tests/unit/services/bitcoin/psbt.verified.test.ts', [1, 2, 3, 4]],
  ];

  for (const [file, expected] of cases) {
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: [file],
        criticalFiles: [file],
      }),
      expected,
      `${file} should map to ${JSON.stringify(expected)}`,
    );
  }
});

test('fails closed to all shards for non-pull_request events and global flags', () => {
  const singleShardFile = 'server/src/middleware/auth.ts';

  for (const eventName of ['push', 'merge_group', 'schedule', 'workflow_dispatch', '']) {
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName,
        changedFiles: [singleShardFile],
        criticalFiles: [singleShardFile],
      }),
      [1, 2, 3, 4],
      `event=${eventName || '(empty)'} must run all shards`,
    );
  }

  for (const flags of [
    { fullScan: true },
    { testSuiteChanged: true },
    { sharedChanged: true },
  ]) {
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: [singleShardFile],
        criticalFiles: [singleShardFile],
        ...flags,
      }),
      [1, 2, 3, 4],
      `flags=${JSON.stringify(flags)} must run all shards`,
    );
  }
});

test('fails closed to all shards for mutation-global triggers, unmapped critical files, and deleted files', () => {
  const globalTriggers = [
    'package.json',
    'package-lock.json',
    'server/package.json',
    'server/package-lock.json',
    'server/tsconfig.json',
    'server/vitest.config.ts',
    'server/stryker.critical.config.mjs',
    'server/scripts/mutation/shards.mjs',
    '.github/mutation-baseline.json',
    'server/tests/setup.ts',
    'server/tests/helpers/testUtils.ts',
    'server/tests/mocks/prisma.ts',
    'server/tests/fixtures/bitcoin.ts',
    'server/src/models/prisma.ts',
    'server/prisma/schema.prisma',
    'scripts/ci/classify-critical-mutation-shards.mjs',
  ];

  for (const trigger of globalTriggers) {
    assert.equal(isMutationGlobalTrigger(trigger), true, `${trigger} is a global trigger`);
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: ['server/src/middleware/auth.ts', trigger],
        criticalFiles: ['server/src/middleware/auth.ts'],
      }),
      [1, 2, 3, 4],
      `${trigger} must fail closed to all shards`,
    );
  }

  // Unmapped critical file (satisfies is_critical_mutation_file, not in shards.mjs mutate)
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: ['server/src/middleware/auth.ts', 'server/src/api/drafts.ts'],
      criticalFiles: ['server/src/middleware/auth.ts', 'server/src/api/drafts.ts'],
    }),
    [1, 2, 3, 4],
  );

  // Deleted/nonexistent server file fails closed.
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: ['server/src/middleware/auth.ts', 'server/src/services/bitcoin/deleted.ts'],
      criticalFiles: ['server/src/middleware/auth.ts'],
    }),
    [1, 2, 3, 4],
  );

  // Empty diff or non-critical diff never emits an empty matrix.
  assert.deepEqual(
    classifyCriticalMutationShards({ eventName: 'pull_request', changedFiles: [] }),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    classifyCriticalMutationShards({
      eventName: 'pull_request',
      changedFiles: ['docs/guide.md'],
    }),
    [1, 2, 3, 4],
  );
});

test('synthetic fixture: tracks side-effect imports, @/ aliases, non-mutated helpers, .js->.ts ESM imports, and fails closed on unresolved imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-shards-fixture-'));
  try {
    mkdirSync(join(root, 'server/src/helpers'), { recursive: true });
    mkdirSync(join(root, 'server/tests'), { recursive: true });

    writeFileSync(join(root, 'server/src/helpers/sharedUtil.ts'), 'export const x = 1;\n');
    writeFileSync(join(root, 'server/src/helpers/sideEffect.ts'), 'export const booted = true;\n');
    writeFileSync(
      join(root, 'server/src/shard1.ts'),
      "export const banner = '/* not a comment */';\nimport './helpers/sideEffect';\nexport const s1 = () => 'only shard 1';\n",
    );
    writeFileSync(
      join(root, 'server/src/shard2.ts'),
      "import { x } from './helpers/sharedUtil.js';\nexport const s2 = () => x;\n",
    );
    writeFileSync(
      join(root, 'server/tests/shard1.test.ts'),
      "import { s1 } from '@/shard1';\nexport const run = s1;\n",
    );
    writeFileSync(
      join(root, 'server/tests/shard2.test.ts'),
      "import { s2 } from '../src/shard2';\nexport const run = s2;\n",
    );

    const syntheticShards = {
      SHARD_IDS: [1, 2],
      CRITICAL_TEST_FILES: ['tests/shard1.test.ts', 'tests/shard2.test.ts'],
      resolveShard(id) {
        if (id === '1') return { id: 1, label: 'one', mutate: ['src/shard1.ts'] };
        if (id === '2') return { id: 2, label: 'two', mutate: ['src/shard2.ts'] };
        throw new Error(`unknown ${id}`);
      },
    };

    // `@/shard1` alias resolves cleanly in shard1.test.ts -> [1].
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: ['server/tests/shard1.test.ts'],
        repoRoot: root,
        shardsModule: syntheticShards,
      }),
      [1],
    );

    // Side-effect import (`import './helpers/sideEffect'`) inside shard1.ts maps helper -> [1].
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: ['server/src/helpers/sideEffect.ts'],
        repoRoot: root,
        shardsModule: syntheticShards,
      }),
      [1],
    );

    // Editing a non-mutated helper imported via `.js` extension by shard 2 triggers shard 2.
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: ['server/src/helpers/sharedUtil.ts'],
        repoRoot: root,
        shardsModule: syntheticShards,
      }),
      [2],
    );

    // Unresolvable `@/` alias fails closed to all shards.
    writeFileSync(
      join(root, 'server/tests/shard1.test.ts'),
      "import { missing } from '@/doesNotExist';\nexport const run = missing;\n",
    );
    assert.deepEqual(
      classifyCriticalMutationShards({
        eventName: 'pull_request',
        changedFiles: ['server/tests/shard1.test.ts'],
        repoRoot: root,
        shardsModule: syntheticShards,
      }),
      [1, 2],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI --repo-root loads the target repository shards.mjs and fails closed when absent (Finding #6)', () => {
  const emptyRepo = mkdtempSync(join(tmpdir(), 'mutation-shards-empty-repo-'));
  try {
    const out = execFileSync(
      process.execPath,
      [CLASSIFY_SCRIPT, '--repo-root', emptyRepo, '--event-name', 'pull_request'],
      { input: 'server/src/middleware/auth.ts\n', encoding: 'utf8' },
    ).trim();
    assert.equal(out, '[1,2,3,4]');
  } finally {
    rmSync(emptyRepo, { recursive: true, force: true });
  }
});

test('merge-shard-reports enforces expected shards and fails closed on empty/non-PR event or missing reports (Finding #5)', () => {
  assert.deepEqual(parseExpectedShards('[3]', 'pull_request'), [3]);
  assert.deepEqual(parseExpectedShards('[3, 1]', 'pull_request'), [1, 3]);
  assert.deepEqual(parseExpectedShards('[1,2,3,4]', 'push'), [1, 2, 3, 4]);
  assert.deepEqual(parseExpectedShards('[1,2,3,4]', 'schedule'), [1, 2, 3, 4]);
  assert.deepEqual(parseExpectedShards('[1,2,3,4]', ''), [1, 2, 3, 4]);

  assert.throws(() => parseExpectedShards('[]', 'pull_request'), /non-empty JSON array/);
  assert.throws(() => parseExpectedShards('not-json', 'pull_request'), /Invalid expected shards JSON/);
  assert.throws(() => parseExpectedShards('[1, 1]', 'pull_request'), /Duplicate shard id/);
  assert.throws(() => parseExpectedShards('[99]', 'pull_request'), /Invalid shard id/);
  assert.throws(() => parseExpectedShards('[1]', ''), /only permitted on pull_request/);
  assert.throws(() => parseExpectedShards('[2]', 'push'), /only permitted on pull_request/);
  assert.throws(() => parseExpectedShards('[1,3]', 'merge_group'), /only permitted on pull_request/);
  assert.throws(() => parseExpectedShards('[1,3]', 'schedule'), /only permitted on pull_request/);

  const allCliInputs = [1, 2, 3, 4].map(
    (id) => `reports/mutation/critical-mutation-report.shard-${id}.json`,
  );
  assert.deepEqual(
    resolveMergeInputs({
      cliInputs: allCliInputs,
      expectedShardsRaw: '[2,4]',
      eventName: 'pull_request',
    }),
    [
      'reports/mutation/critical-mutation-report.shard-2.json',
      'reports/mutation/critical-mutation-report.shard-4.json',
    ],
  );
  assert.deepEqual(
    resolveMergeInputs({ cliInputs: allCliInputs, expectedShardsRaw: '' }),
    allCliInputs,
  );

  // mergeReports rejects empty shard reports and overlapping source files.
  assert.throws(
    () => mergeReports([{ files: {}, testFiles: {} }]),
    /contains zero mutated source files/,
  );
  assert.throws(
    () =>
      mergeReports([
        { files: { 'src/a.ts': { mutants: [] } }, testFiles: {} },
        { files: { 'src/a.ts': { mutants: [] } }, testFiles: {} },
      ]),
    /collision on source file src\/a\.ts/,
  );

  // End-to-end CLI check in a temp directory.
  const workDir = mkdtempSync(join(tmpdir(), 'merge-shards-cli-'));
  try {
    mkdirSync(join(workDir, 'reports/mutation'), { recursive: true });
    writeFileSync(
      join(workDir, 'reports/mutation/critical-mutation-report.shard-3.json'),
      JSON.stringify({
        schemaVersion: '1',
        files: { 'src/middleware/auth.ts': { mutants: [{ status: 'Killed' }] } },
        testFiles: { 'tests/auth.test.ts': { tests: [{ id: '1', name: 'works' }] } },
      }),
    );

    execFileSync(process.execPath, [MERGE_SCRIPT, ...allCliInputs], {
      cwd: workDir,
      env: {
        ...process.env,
        EVENT_NAME: 'pull_request',
        EXPECTED_MUTATION_SHARDS: '[3]',
      },
      encoding: 'utf8',
    });

    const merged = JSON.parse(
      readFileSync(join(workDir, 'reports/mutation/critical-mutation-report.json'), 'utf8'),
    );
    assert.deepEqual(Object.keys(merged.files), ['src/middleware/auth.ts']);

    // Missing expected shard report fails closed.
    assert.throws(
      () =>
        execFileSync(process.execPath, [MERGE_SCRIPT, ...allCliInputs], {
          cwd: workDir,
          env: {
            ...process.env,
            EVENT_NAME: 'pull_request',
            EXPECTED_MUTATION_SHARDS: '[1,3]',
          },
          stdio: 'pipe',
        }),
      /Report not found/,
    );

    // Non-PR or empty EVENT_NAME with subset fails closed.
    for (const eventName of ['push', '']) {
      assert.throws(
        () =>
          execFileSync(process.execPath, [MERGE_SCRIPT, ...allCliInputs], {
            cwd: workDir,
            env: {
              ...process.env,
              EVENT_NAME: eventName,
              EXPECTED_MUTATION_SHARDS: '[3]',
            },
            stdio: 'pipe',
          }),
        /only permitted on pull_request/,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('check-critical-mutation-gate reports scoped vs full mode and enforces per-shard floors (Finding #4)', () => {
  const baselineRoot = { serverCritical: { rawScoreMin: 52, weightedScoreMin: 48 } };

  // Scoped pull_request run with shard 3 above floor passes and logs scoped banner.
  const scopedPass = evaluateCriticalMutationGate({
    report: {
      files: {
        'src/api/transactions/broadcasting.ts': {
          mutants: [{ status: 'Killed' }, { status: 'Killed' }, { status: 'Survived' }],
        },
      },
    },
    baselineRoot,
    expectedShardsRaw: '[3]',
    eventName: 'pull_request',
  });
  assert.equal(scopedPass.isScoped, true);
  assert.deepEqual(scopedPass.failures, []);
  assert.ok(
    scopedPass.summaryLines.some((line) => line.includes('pull_request scoped (shards [3]')),
    'scoped summary must declare scoped mode',
  );

  // Scoped pull_request run fails closed if an expected shard is missing from report.files.
  const missingShard = evaluateCriticalMutationGate({
    report: {
      files: {
        'src/api/transactions/broadcasting.ts': { mutants: [{ status: 'Killed' }] },
      },
    },
    baselineRoot,
    expectedShardsRaw: '[1,3]',
    eventName: 'pull_request',
  });
  assert.ok(
    missingShard.failures.some((msg) => /expected shard 1 has no counted mutants/.test(msg)),
    'missing expected shard must fail closed',
  );

  // Per-shard floor catches a low-scoring shard even when aggregate exceeds floor.
  const perShardFail = evaluateCriticalMutationGate({
    report: {
      files: {
        'src/services/bitcoin/psbtValidation.ts': {
          mutants: Array.from({ length: 10 }, () => ({ status: 'Killed' })),
        },
        'src/api/transactions/broadcasting.ts': {
          mutants: [{ status: 'Killed' }, { status: 'Survived' }, { status: 'Survived' }],
        },
      },
    },
    baselineRoot,
    expectedShardsRaw: '[1,3]',
    eventName: 'pull_request',
  });
  assert.ok(perShardFail.aggregate.rawScore >= 52);
  assert.ok(
    perShardFail.failures.some((msg) => /shard 3 raw score 33\.33% < 52%/.test(msg)),
    'per-shard floor must reject a failing shard hidden by aggregate',
  );

  // Non-PR event with scoped subset throws.
  assert.throws(
    () =>
      evaluateCriticalMutationGate({
        report: { files: { 'src/api/transactions/broadcasting.ts': { mutants: [{ status: 'Killed' }] } } },
        baselineRoot,
        expectedShardsRaw: '[3]',
        eventName: 'push',
      }),
    /only permitted on pull_request/,
  );
});
