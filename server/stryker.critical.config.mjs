import fs from 'node:fs';
import path from 'node:path';

import {
  CRITICAL_TEST_FILES,
  resolveShard,
  shardReportFileName,
} from './scripts/mutation/shards.mjs';

/**
 * Critical-path mutation testing configuration.
 *
 * Defaults to Stryker's Vitest runner with per-test coverage so mutants run
 * against only the tests that covered them during the dry run. Set
 * STRYKER_TEST_RUNNER=command to use the older full-command fallback if the
 * Vitest runner regresses.
 *
 * Set MUTATION_SHARD=1|2|3|4 to mutate only one slice (used by CI to
 * parallelize). Default ('all') mutates the full list — preserves the
 * pre-shard behavior for local runs and the merge-script smoke test.
 */
const SHARD = resolveShard(process.env.MUTATION_SHARD);
const STRYKER_TEST_RUNNER =
  process.env.STRYKER_TEST_RUNNER ?? process.env.STRYKER_RUNNER ?? 'vitest';
const SHARED_DIST_PATH = path.resolve('../shared/dist');

function resolveMutatePatterns(defaultPatterns) {
  const rawOverride = process.env.SANCTUARY_STRYKER_MUTATE_OVERRIDE?.trim();
  if (!rawOverride) return defaultPatterns;
  const parsed = JSON.parse(rawOverride);
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === 'string' && /^src\/.+:\d+-\d+$/.test(item))
  ) {
    throw new Error(
      'SANCTUARY_STRYKER_MUTATE_OVERRIDE must be a non-empty JSON array of "src/...:start-end" patterns',
    );
  }
  return [...parsed, '!src/**/*.d.ts'];
}

if (!['vitest', 'command'].includes(STRYKER_TEST_RUNNER)) {
  throw new Error(
    `Unsupported STRYKER_TEST_RUNNER value: ${STRYKER_TEST_RUNNER}. Expected 'vitest' or 'command'.`,
  );
}

if (!process.env.SANCTUARY_SHARED_DIST) {
  process.env.SANCTUARY_SHARED_DIST = SHARED_DIST_PATH;
}

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

const symlinkSandboxPath = (sourcePath, sandboxPath) => [
  `test -e ${shellQuote(sandboxPath)}`,
  `ln -s ${shellQuote(sourcePath)} ${shellQuote(sandboxPath)}`,
  `test -e ${shellQuote(sandboxPath)}`,
].join(' || ');

function buildCriticalTestCommand() {
  const nodeModulesPath = fs.realpathSync(path.resolve('node_modules'));
  const generatedPrismaPath = fs.realpathSync(path.resolve('src/generated'));
  const sharedPath = fs.realpathSync(path.resolve('../shared'));

  // Sandbox runtime symlinks: Stryker copies the source tree to a sandbox dir
  // but doesn't pull node_modules / generated / shared. The command fallback
  // uses these links before invoking Vitest through npm.
  const ensureSandboxRuntimeLinks = [
    symlinkSandboxPath(nodeModulesPath, 'node_modules'),
    symlinkSandboxPath(generatedPrismaPath, 'src/generated'),
    symlinkSandboxPath(sharedPath, '../shared'),
  ].join(' && ');

  // The command fallback uses Vitest's threads pool because forks previously
  // hung during shutdown for broadcastContracts.test.ts.
  return [
    `${ensureSandboxRuntimeLinks} && npm run test:run -- --pool=threads --no-file-parallelism`,
    ...CRITICAL_TEST_FILES,
  ].join(' ');
}

const COMMON_IGNORE_PATTERNS = [
  'coverage',
  'coverage-*',
  'dist',
  'reports',
  'tests/integration',
  'prisma/migrations',
  '.stryker-tmp',
  '.stryker-tmp-*',
  '.vite-cache',
];

const RUNNER_CONFIG =
  STRYKER_TEST_RUNNER === 'vitest'
    ? {
        testRunner: 'vitest',
        vitest: {
          configFile: 'vitest.config.ts',
        },
        coverageAnalysis: 'perTest',
        // Do not ignore src/generated on the Vitest path. Source files import
        // generated Prisma modules, and the sandbox needs those files for
        // module resolution even though the mutate list excludes them.
        ignorePatterns: COMMON_IGNORE_PATTERNS,
      }
    : {
        testRunner: 'command',
        commandRunner: {
          command: buildCriticalTestCommand(),
        },
        coverageAnalysis: 'off',
        ignorePatterns: [
          'src/generated',
          'src/generated/**',
          ...COMMON_IGNORE_PATTERNS,
        ],
      };

export function criticalMutationReporters(shardId) {
  return [
    'clear-text',
    'progress',
    'json',
    ...(shardId === 'all' ? ['html'] : []),
  ];
}

/** @type {import('@stryker-mutator/api').PartialStrykerOptions} */
export default {
  packageManager: 'npm',
  ...RUNNER_CONFIG,
  checkers: [],

  mutate: resolveMutatePatterns(SHARD.mutate),
  testFiles: SHARD.testFiles,

  reporters: criticalMutationReporters(SHARD.id),
  jsonReporter: {
    fileName: shardReportFileName(SHARD.id),
  },
  htmlReporter: {
    fileName: shardReportFileName(SHARD.id).replace(/\.json$/, '.html'),
  },

  thresholds: {
    high: 85,
    low: 70,
    // Break threshold is enforced via custom weighted gate script.
    break: 0,
  },

  // Never reuse incremental results: Stryker's incremental diff only sees the
  // mutated files and the recorded test entries, so a changed contracts file
  // or helper would keep stale kills (D-12.C3). Every run executes all mutants.
  incremental: false,
  // Saturate the mutation runner CPUs; default `cpus/2` left capacity idle.
  concurrency: 6,
  // Give the Vitest dry run headroom above Stryker's 5-minute default when all
  // four shards and E2E lanes contend for runner CPU concurrently.
  dryRunTimeoutMinutes: 10,
  timeoutMS: 30000,
  timeoutFactor: 2,
};
