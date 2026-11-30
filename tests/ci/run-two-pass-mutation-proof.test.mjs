import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateMutationEvidence } from '../../scripts/ci/check-wallet-safety-mutation-map.mjs';
import {
  buildPassConfigSources,
  extractCanaryMutatePatterns,
  mergeTwoPassReports,
  parseArgs,
} from '../../scripts/ci/run-two-pass-mutation-proof.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function sampleProfile() {
  return {
    id: 'sampleProfile',
    reportPath: 'reports/sample.json',
    files: [{ path: 'src/a.ts', minScore: 80 }],
    invariants: [
      {
        id: 'inv-1',
        productionFile: 'src/a.ts',
        lineStart: 10,
        lineEnd: 20,
        requiredTests: [{ file: 'tests/a.test.ts', name: 'kills canary directly' }],
        canaries: [
          {
            id: 'canary-1',
            location: { start: { line: 12, column: 4 }, end: { line: 14, column: 8 } },
            mutatorName: 'ConditionalExpression',
            replacement: 'false',
            requiredKillingTest: { file: 'tests/a.test.ts', name: 'kills canary directly' },
          },
          {
            id: 'canary-2',
            location: { start: { line: 12, column: 10 }, end: { line: 14, column: 2 } },
            mutatorName: 'EqualityOperator',
            replacement: 'a !== b',
            requiredKillingTest: { file: 'tests/b.test.ts', name: 'kills second canary' },
          },
        ],
      },
      {
        id: 'inv-2',
        productionFile: 'src/a.ts',
        lineStart: 30,
        lineEnd: 35,
        requiredTests: [{ file: 'tests/a.test.ts', name: 'kills single line' }],
        canaries: [
          {
            id: 'canary-3',
            location: { start: { line: 31, column: 2 }, end: { line: 31, column: 15 } },
            mutatorName: 'BooleanLiteral',
            replacement: 'true',
            requiredKillingTest: { file: 'tests/a.test.ts', name: 'kills single line' },
          },
        ],
      },
    ],
  };
}

function samplePass1Report() {
  return {
    schemaVersion: '1',
    thresholds: { high: 90, low: 85 },
    files: {
      'src/a.ts': {
        mutants: [
          {
            id: 'm1',
            location: { start: { line: 12, column: 4 }, end: { line: 14, column: 8 } },
            mutatorName: 'ConditionalExpression',
            replacement: 'false',
            status: 'Killed',
            killedBy: ['p1-other'],
          },
          {
            id: 'm2',
            location: { start: { line: 12, column: 10 }, end: { line: 14, column: 2 } },
            mutatorName: 'EqualityOperator',
            replacement: 'a !== b',
            status: 'Killed',
            killedBy: ['p1-t2'],
          },
          {
            id: 'm3',
            location: { start: { line: 31, column: 2 }, end: { line: 31, column: 15 } },
            mutatorName: 'BooleanLiteral',
            replacement: 'true',
            status: 'Killed',
            killedBy: ['p1-t3'],
          },
          {
            id: 'm4-unrelated',
            location: { start: { line: 50, column: 1 }, end: { line: 50, column: 9 } },
            mutatorName: 'StringLiteral',
            replacement: '""',
            status: 'Survived',
          },
          {
            id: 'm5-unrelated-killed',
            location: { start: { line: 51, column: 1 }, end: { line: 51, column: 9 } },
            mutatorName: 'StringLiteral',
            replacement: '""',
            status: 'Killed',
            killedBy: ['p1-other'],
          },
        ],
      },
    },
    testFiles: {
      'tests/a.test.ts': {
        tests: [
          { id: 'p1-t1', name: 'kills canary directly' },
          { id: 'p1-t3', name: 'kills single line' },
          { id: 'p1-other', name: 'incidental test that ran first' },
        ],
      },
      'tests/b.test.ts': {
        tests: [{ id: 'p1-t2', name: 'kills second canary' }],
      },
    },
  };
}

function samplePass2Report() {
  return {
    schemaVersion: '1',
    files: {
      'src/a.ts': {
        mutants: [
          {
            id: 'p2-m1',
            location: { start: { line: 12, column: 4 }, end: { line: 14, column: 8 } },
            mutatorName: 'ConditionalExpression',
            replacement: 'false',
            status: 'Killed',
            killedBy: ['p2-t1', 'p2-other'],
          },
          {
            id: 'p2-m2',
            location: { start: { line: 12, column: 10 }, end: { line: 14, column: 2 } },
            mutatorName: 'EqualityOperator',
            replacement: 'a !== b',
            status: 'Killed',
            killedBy: ['p2-t2'],
          },
          {
            id: 'p2-m3',
            location: { start: { line: 31, column: 2 }, end: { line: 31, column: 15 } },
            mutatorName: 'BooleanLiteral',
            replacement: 'true',
            status: 'Killed',
            killedBy: ['p2-t3'],
          },
        ],
      },
    },
    testFiles: {
      'tests/a.test.ts': {
        tests: [
          { id: 'p2-other', name: 'incidental test that ran first' },
          { id: 'p2-t3', name: 'kills single line' },
          { id: 'p2-t1', name: 'kills canary directly' },
        ],
      },
      'tests/b.test.ts': {
        tests: [{ id: 'p2-t2', name: 'kills second canary' }],
      },
    },
  };
}

test('extractCanaryMutatePatterns sorts, deduplicates, and formats line ranges', () => {
  const profile = sampleProfile();
  profile.invariants.unshift({
    id: 'inv-0',
    productionFile: 'src/z.ts',
    lineStart: 1,
    lineEnd: 5,
    canaries: [
      {
        id: 'canary-z',
        location: { start: { line: 3, column: 1 }, end: { line: 3, column: 10 } },
      },
    ],
  });

  assert.deepEqual(extractCanaryMutatePatterns(profile), [
    'src/a.ts:12-14',
    'src/a.ts:31-31',
    'src/z.ts:3-3',
  ]);
});

test('extractCanaryMutatePatterns fails closed on empty invariants, empty canaries, or invalid line numbers', () => {
  assert.throws(() => extractCanaryMutatePatterns({ id: 'empty', invariants: [] }), /at least one invariant/);

  const noCanaries = sampleProfile();
  noCanaries.invariants[0].canaries = [];
  assert.throws(() => extractCanaryMutatePatterns(noCanaries), /zero canaries/);

  const zeroLine = sampleProfile();
  zeroLine.invariants[0].canaries[0].location.start.line = 0;
  assert.throws(() => extractCanaryMutatePatterns(zeroLine), /positive integer line number/);

  const invertedLines = sampleProfile();
  invertedLines.invariants[0].canaries[0].location.start.line = 20;
  invertedLines.invariants[0].canaries[0].location.end.line = 19;
  assert.throws(() => extractCanaryMutatePatterns(invertedLines), /precedes start\.line/);
});

test('extractCanaryMutatePatterns validates against real wallet-safety-mutation-map.json profiles', () => {
  const map = JSON.parse(readFileSync(resolve(REPO_ROOT, 'config/wallet-safety-mutation-map.json'), 'utf8'));

  for (const profileId of ['serverFeePolicy', 'serverPsbtAccountBinding', 'browserPsbtAccountBinding']) {
    const profile = map.profiles.find((entry) => entry.id === profileId);
    assert.ok(profile, `missing profile ${profileId}`);

    const patterns = extractCanaryMutatePatterns(profile);
    assert.ok(patterns.length > 0, `${profileId} should have canary mutate patterns`);
    assert.deepEqual(patterns, [...new Set(patterns)].sort(), `${profileId} patterns must be sorted and unique`);
    for (const pattern of patterns) {
      assert.match(pattern, /^[^:\s]+:\d+-\d+$/);
    }

    const expectedFromMap = [...new Set(
      profile.invariants.flatMap((inv) =>
        inv.canaries.map((c) => `${inv.productionFile}:${c.location.start.line}-${c.location.end.line}`),
      ),
    )].sort();
    assert.deepEqual(patterns, expectedFromMap, `${profileId} patterns must exactly match map canaries`);
  }
});

test('mergeTwoPassReports remaps Pass 2 killedBy via test identity and preserves Pass 1 report structure', () => {
  const profile = sampleProfile();
  const pass1 = samplePass1Report();
  const pass2 = samplePass2Report();

  const merged = mergeTwoPassReports(pass1, pass2, profile);

  // Original Pass 1 object is not mutated in place.
  assert.deepEqual(pass1.files['src/a.ts'].mutants[0].killedBy, ['p1-other']);

  // Canary 1 received full deterministic Pass 1 test IDs (sorted).
  assert.deepEqual(merged.files['src/a.ts'].mutants[0].killedBy, ['p1-other', 'p1-t1']);
  assert.deepEqual(merged.files['src/a.ts'].mutants[1].killedBy, ['p1-t2']);
  assert.deepEqual(merged.files['src/a.ts'].mutants[2].killedBy, ['p1-t3']);

  // Non-canary mutants, thresholds, and testFiles remain intact.
  assert.equal(merged.files['src/a.ts'].mutants[3].status, 'Survived');
  assert.deepEqual(merged.thresholds, pass1.thresholds);
  assert.deepEqual(merged.testFiles, pass1.testFiles);

  // Resulting merged report satisfies check-wallet-safety-mutation-map.
  const map = { schemaVersion: 1, profiles: [profile] };
  assert.doesNotThrow(() => validateMutationEvidence(map, new Map([[profile.id, merged]])));
});

test('mergeTwoPassReports fails closed on status disagreement', () => {
  const profile = sampleProfile();
  const pass1 = samplePass1Report();
  const pass2 = samplePass2Report();
  pass2.files['src/a.ts'].mutants[0].status = 'Survived';

  assert.throws(
    () => mergeTwoPassReports(pass1, pass2, profile),
    /status disagreed between passes/,
  );

  const pass1Survived = samplePass1Report();
  const pass2Killed = samplePass2Report();
  pass1Survived.files['src/a.ts'].mutants[0].status = 'Survived';
  assert.throws(
    () => mergeTwoPassReports(pass1Survived, pass2Killed, profile),
    /status disagreed between passes/,
  );
});

test('mergeTwoPassReports fails closed on missing or ambiguous canary in Pass 1 or Pass 2', () => {
  const profile = sampleProfile();

  const missingInPass1 = samplePass1Report();
  missingInPass1.files['src/a.ts'].mutants.shift();
  assert.throws(
    () => mergeTwoPassReports(missingInPass1, samplePass2Report(), profile),
    /resolved to 0 mutants in Pass 1/,
  );

  const missingInPass2 = samplePass2Report();
  missingInPass2.files['src/a.ts'].mutants.shift();
  assert.throws(
    () => mergeTwoPassReports(samplePass1Report(), missingInPass2, profile),
    /resolved to 0 mutants in Pass 2/,
  );

  const duplicateInPass2 = samplePass2Report();
  duplicateInPass2.files['src/a.ts'].mutants.push(structuredClone(duplicateInPass2.files['src/a.ts'].mutants[0]));
  assert.throws(
    () => mergeTwoPassReports(samplePass1Report(), duplicateInPass2, profile),
    /resolved to 2 mutants in Pass 2/,
  );
});

test('mergeTwoPassReports fails closed on unmapped Pass 2 test ID or test missing from Pass 1', () => {
  const profile = sampleProfile();

  const unknownPass2Id = samplePass2Report();
  unknownPass2Id.files['src/a.ts'].mutants[0].killedBy = ['nonexistent-p2-id'];
  assert.throws(
    () => mergeTwoPassReports(samplePass1Report(), unknownPass2Id, profile),
    /absent from Pass 2 testFiles/,
  );

  const missingInPass1Tests = samplePass2Report();
  missingInPass1Tests.testFiles['tests/c.test.ts'] = {
    tests: [{ id: 'p2-extra', name: 'new test absent from pass1' }],
  };
  missingInPass1Tests.files['src/a.ts'].mutants[0].killedBy = ['p2-t1', 'p2-extra'];
  assert.throws(
    () => mergeTwoPassReports(samplePass1Report(), missingInPass1Tests, profile),
    /absent from Pass 1 testFiles/,
  );
});

test('mergeTwoPassReports fails closed on missing killedBy for Killed canary or malformed reports', () => {
  const profile = sampleProfile();

  const emptyKilledBy = samplePass2Report();
  emptyKilledBy.files['src/a.ts'].mutants[0].killedBy = [];
  assert.throws(
    () => mergeTwoPassReports(samplePass1Report(), emptyKilledBy, profile),
    /without killedBy attribution/,
  );

  assert.throws(
    () => mergeTwoPassReports({}, samplePass2Report(), profile),
    /Pass 1 report is malformed/,
  );
});

test('parseArgs accepts optional --concurrency and --temp-dir-name overrides and rejects invalid inputs', () => {
  assert.deepEqual(
    parseArgs([
      '--profile',
      'serverFeePolicy',
      '--config',
      'stryker.fee-policy.config.mjs',
      '--concurrency',
      '4',
      '--temp-dir-name',
      '.stryker-tmp-custom',
    ]),
    {
      profileId: 'serverFeePolicy',
      configPath: 'stryker.fee-policy.config.mjs',
      concurrency: 4,
      tempDirName: '.stryker-tmp-custom',
    },
  );

  assert.deepEqual(
    parseArgs([
      '--profile',
      'serverFeePolicy',
      '--config',
      'stryker.fee-policy.config.mjs',
      '--tempDirName',
      '.stryker-tmp-alias',
    ]),
    {
      profileId: 'serverFeePolicy',
      configPath: 'stryker.fee-policy.config.mjs',
      concurrency: undefined,
      tempDirName: '.stryker-tmp-alias',
    },
  );

  assert.throws(
    () => parseArgs(['--profile', 'p', '--config', 'c', '--concurrency', '0']),
    /positive integer/,
  );
  assert.throws(
    () => parseArgs(['--profile', 'p', '--config', 'c', '--concurrency', 'abc']),
    /positive integer/,
  );
  assert.throws(
    () => parseArgs(['--profile', 'p', '--config', 'c', '--temp-dir-name', '../escape']),
    /safe relative directory name/,
  );
  assert.throws(
    () => parseArgs(['--profile', 'p', '--config', 'c', '--temp-dir-name', '/abs']),
    /safe relative directory name/,
  );
});

test('buildPassConfigSources forwards optional concurrency and tempDirName into both passes', () => {
  const { pass1Source, pass2Source } = buildPassConfigSources({
    baseConfigImport: 'file:///repo/stryker.config.mjs',
    canaryRanges: ['src/a.ts:10-12'],
    pass1ReportPath: '/tmp/p1.json',
    pass2ReportPath: '/tmp/p2.json',
    concurrency: 4,
    tempDirName: '.stryker-tmp-custom',
  });

  for (const source of [pass1Source, pass2Source]) {
    assert.match(source, /concurrency: 4,/);
    assert.match(source, /tempDirName: "\.stryker-tmp-custom",/);
  }
  assert.match(pass1Source, /disableBail: false,/);
  assert.match(pass2Source, /disableBail: true,/);

  const withoutOverrides = buildPassConfigSources({
    baseConfigImport: 'file:///repo/stryker.config.mjs',
    canaryRanges: ['src/a.ts:10-12'],
    pass1ReportPath: '/tmp/p1.json',
    pass2ReportPath: '/tmp/p2.json',
  });
  assert.doesNotMatch(withoutOverrides.pass1Source, /concurrency:/);
  assert.doesNotMatch(withoutOverrides.pass1Source, /tempDirName:/);
});

test('all seven wallet-safety Stryker configs isolate unique tempDirName and ignore sibling sandboxes', async () => {
  const rootConfigs = [
    'config/tooling/stryker.wallet-policy.config.mjs',
    'config/tooling/stryker.psbt-account-binding.config.mjs',
  ];
  const serverConfigs = [
    'server/stryker.psbt-account-binding.config.mjs',
    'server/stryker.taproot-construction.config.mjs',
    'server/stryker.taproot-artifact-finalization.config.mjs',
    'server/stryker.fee-policy.config.mjs',
    'server/stryker.receive-evidence.config.mjs',
  ];

  const tempDirs = new Set();
  for (const relPath of [...rootConfigs, ...serverConfigs]) {
    const mod = await import(new URL(`../../${relPath}`, import.meta.url));
    const cfg = mod.default;
    assert.equal(typeof cfg.tempDirName, 'string', `${relPath} must define tempDirName`);
    assert.match(
      cfg.tempDirName,
      /^\.stryker-tmp-[a-z0-9-]+$/,
      `${relPath} tempDirName must be isolated (.stryker-tmp-*)`,
    );
    assert.ok(!tempDirs.has(cfg.tempDirName), `${relPath} duplicates tempDirName ${cfg.tempDirName}`);
    tempDirs.add(cfg.tempDirName);

    const ignore = cfg.ignorePatterns ?? [];
    assert.ok(ignore.includes('.stryker-tmp-*'), `${relPath} must ignore .stryker-tmp-*`);
    assert.ok(ignore.includes('.vite-cache'), `${relPath} must ignore .vite-cache`);
    if (rootConfigs.includes(relPath)) {
      assert.ok(
        ignore.includes('server/.stryker-tmp-*'),
        `${relPath} must ignore server/.stryker-tmp-*`,
      );
      assert.ok(
        ignore.includes('server/.vite-cache'),
        `${relPath} must ignore server/.vite-cache`,
      );
    }
  }
  assert.equal(tempDirs.size, 7);

  // Both vitest configs isolate Vite's cacheDir inside Stryker sandboxes to avoid node_modules/.vite races.
  for (const vitestCfg of ['config/tooling/vitest.config.ts', 'server/vitest.config.ts']) {
    const source = readFileSync(resolve(REPO_ROOT, vitestCfg), 'utf8');
    assert.match(source, /\.stryker-tmp/, `${vitestCfg} must detect .stryker-tmp sandboxes`);
    assert.match(source, /cacheDir:/, `${vitestCfg} must configure sandbox-local cacheDir`);
    assert.match(source, /\.vite-cache/, `${vitestCfg} must use .vite-cache inside Stryker sandboxes`);
  }
});
