#!/usr/bin/env node
/**
 * Fail-closed per-shard classifier for the Critical Mutation Gate.
 *
 * Imports the canonical shard definitions and critical test entries from
 * `server/scripts/mutation/shards.mjs` (single source of truth) and maps a
 * pull-request diff to the minimal sorted JSON array of shard IDs that could
 * be affected by the change.
 *
 * Fails closed to all shards (e.g. `[1,2,3,4]`) whenever:
 * - the event is not `pull_request` (push / forgejo-mq/**, merge_group,
 *   schedule, workflow_dispatch, or unknown always run every shard),
 * - `full_scan`, `test_suite_changed`, or `shared_changed` is true,
 * - any changed file is a mutation-global trigger (manifests, lockfiles,
 *   tsconfig/vitest/stryker configs, mutation scripts/baseline, shared test
 *   setup/helpers/mocks/fixtures, Prisma schema/client, workflow definitions),
 * - any changed server file is missing on disk (deleted/renamed) or has an
 *   unresolvable relative/`@/`/`@fixtures/` import outside `server/src/generated/`,
 * - any changed critical-lane file is not mapped to specific shards, or
 * - the resolved shard set would be empty (matrix dimensions must be non-empty).
 */

import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { dirname, matchesGlob, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as defaultShardsModule from '../../server/scripts/mutation/shards.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';
import { extractImportSpecifiers } from './lib/js-import-scanner.mjs';

export { extractImportSpecifiers, resolveMutateFiles };

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_ALIAS = '@/';
const SRC_DIR = 'server/src/';
const TESTS_DIR = 'server/tests/';
const FIXTURES_ALIAS = '@fixtures/';
const FIXTURES_DIR = 'server/tests/fixtures/';
const GENERATED_PREFIX = 'server/src/generated/';
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'];

const MUTATION_GLOBAL_TRIGGER_PATTERNS = [
  'package.json',
  'package-lock.json',
  'server/package.json',
  'server/package-lock.json',
  'gateway/package.json',
  'gateway/package-lock.json',
  'shared/**',
  'config/tooling/**',
  'server/tsconfig*.json',
  'server/vitest*.ts',
  'server/vitest*.mts',
  'server/vitest*.js',
  'server/vitest*.mjs',
  'server/stryker*.mjs',
  'server/stryker*.js',
  'server/stryker*.json',
  'server/scripts/mutation/**',
  '.github/mutation-baseline.json',
  '.github/workflows/test.yml',
  '.github/actions/**/action.yml',
  '.github/ci-performance-budget.json',
  'server/tests/setup.ts',
  'server/tests/helpers/**',
  'server/tests/mocks/**',
  'server/tests/fixtures/**',
  'server/src/models/prisma*',
  'server/prisma/**',
  'scripts/ci/classify-critical-mutation-shards.mjs',
  'scripts/ci/lib/js-import-scanner.mjs',
  'scripts/ci/check-critical-mutation-config.mjs',
  'scripts/ci/classify-files-lib.sh',
  'scripts/ci/classify-test-changes.sh',
];

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function isDocsOnlyFile(filePath) {
  return filePath.endsWith('.md') || filePath.endsWith('.mdx');
}

export function isMutationGlobalTrigger(filePath) {
  const normalized = normalizePath(filePath);
  return MUTATION_GLOBAL_TRIGGER_PATTERNS.some((pattern) => matchesGlob(normalized, pattern));
}

function isTrackedSpecifier(specifier) {
  return (
    specifier.startsWith('./')
    || specifier.startsWith('../')
    || specifier.startsWith(SRC_ALIAS)
    || specifier.startsWith(FIXTURES_ALIAS)
  );
}

function resolveMutateFiles(serverRoot, patterns) {
  const positive = patterns.filter((pattern) => !pattern.startsWith('!'));
  const candidates = new Set(
    positive.flatMap((pattern) =>
      globSync(pattern, { cwd: serverRoot }).map((file) => file.replace(/\\/g, '/')),
    ),
  );
  return [...candidates]
    .filter((file) =>
      patterns.reduce(
        (mutated, pattern) =>
          pattern.startsWith('!')
            ? mutated && !matchesGlob(file, pattern.slice(1))
            : mutated || matchesGlob(file, pattern),
        false,
      ),
    )
    .sort();
}

function isFile(repoRoot, relativePath) {
  const absolute = resolve(repoRoot, relativePath);
  return existsSync(absolute) && statSync(absolute).isFile();
}

function specifierTarget(fromFile, specifier) {
  if (specifier.startsWith(FIXTURES_ALIAS)) {
    return `${FIXTURES_DIR}${specifier.slice(FIXTURES_ALIAS.length)}`;
  }
  if (specifier.startsWith(SRC_ALIAS)) {
    return `${SRC_DIR}${specifier.slice(SRC_ALIAS.length)}`;
  }
  return posix.join(posix.dirname(fromFile), specifier);
}

function resolveTargetFile(repoRoot, rawTarget) {
  const candidates = RESOLVE_SUFFIXES.map((suffix) => `${rawTarget}${suffix}`);
  if (rawTarget.endsWith('.js')) {
    const stem = rawTarget.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (rawTarget.endsWith('.mjs')) {
    candidates.push(`${rawTarget.slice(0, -4)}.mts`);
  } else if (rawTarget.endsWith('.cjs')) {
    candidates.push(`${rawTarget.slice(0, -4)}.cts`);
  }
  return candidates.find((candidate) => isFile(repoRoot, candidate));
}

function extractRuntimeImports(repoRoot, relativeFile, cache) {
  if (cache.has(relativeFile)) {
    return cache.get(relativeFile);
  }
  if (!isFile(repoRoot, relativeFile)) {
    const missing = { targets: [], unresolved: [relativeFile] };
    cache.set(relativeFile, missing);
    return missing;
  }

  const source = readFileSync(resolve(repoRoot, relativeFile), 'utf8');
  const targets = new Set();
  const unresolved = [];

  for (const specifier of extractImportSpecifiers(source)) {
    if (!isTrackedSpecifier(specifier)) continue;
    const rawTarget = specifierTarget(relativeFile, specifier);
    if (rawTarget.startsWith(GENERATED_PREFIX) || rawTarget === 'server/src/generated') {
      continue;
    }
    const resolved = resolveTargetFile(repoRoot, rawTarget);
    if (resolved === undefined) {
      if (rawTarget.startsWith(SRC_DIR) || rawTarget.startsWith(TESTS_DIR)) {
        unresolved.push(`${relativeFile} -> ${specifier}`);
      }
      continue;
    }
    targets.add(resolved);
  }

  const result = { targets: [...targets], unresolved };
  cache.set(relativeFile, result);
  return result;
}

function collectClosure(repoRoot, startFile, prefix, importCache, closureCache) {
  const key = `${prefix}\0${startFile}`;
  if (closureCache.has(key)) {
    return closureCache.get(key);
  }
  const seen = new Set();
  const unresolved = [];
  const queue = [startFile];
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    const { targets, unresolved: localUnresolved } = extractRuntimeImports(
      repoRoot,
      current,
      importCache,
    );
    unresolved.push(...localUnresolved);
    for (const target of targets) {
      if (target.startsWith(prefix) && !seen.has(target)) {
        queue.push(target);
      }
    }
  }
  const result = { files: seen, unresolved };
  closureCache.set(key, result);
  return result;
}

function addAll(targetSet, values) {
  for (const value of values) {
    targetSet.add(value);
  }
}

function addToSetMap(map, key, values) {
  if (!map.has(key)) {
    map.set(key, new Set());
  }
  addAll(map.get(key), values);
}

function shouldForceAllShards({ eventName, fullScan, testSuiteChanged, sharedChanged }) {
  return eventName !== 'pull_request' || fullScan || testSuiteChanged || sharedChanged;
}

function buildMutatedFileToShard(allShards, shardsModule, serverRoot) {
  const mutatedFileToShard = new Map();
  for (const shardId of allShards) {
    const shard = shardsModule.resolveShard(String(shardId));
    const files = resolveMutateFiles(serverRoot, shard.mutate);
    if (files.length === 0) return null;
    for (const file of files) {
      const repoRelative = `server/${file}`;
      if (mutatedFileToShard.has(repoRelative)) return null;
      mutatedFileToShard.set(repoRelative, shardId);
    }
  }
  return mutatedFileToShard;
}

function buildSrcFileToImpactedShards(repoRoot, mutatedFileToShard, caches) {
  const srcFileToImpactedShards = new Map();
  for (const [mutatedFile, shardId] of mutatedFileToShard.entries()) {
    const { files: closure, unresolved } = collectClosure(
      repoRoot,
      mutatedFile,
      SRC_DIR,
      caches.importCache,
      caches.closureCache,
    );
    if (unresolved.length > 0) return null;
    for (const dep of closure) {
      addToSetMap(srcFileToImpactedShards, dep, [shardId]);
    }
  }
  return srcFileToImpactedShards;
}

function collectSourceClosureForTargets(repoRoot, targets, caches) {
  const srcFiles = new Set();
  for (const target of targets) {
    if (!target.startsWith(SRC_DIR)) continue;
    const { files, unresolved } = collectClosure(
      repoRoot,
      target,
      SRC_DIR,
      caches.importCache,
      caches.closureCache,
    );
    if (unresolved.length > 0) return null;
    addAll(srcFiles, files);
  }
  return srcFiles;
}

function collectTestTreeSourceReach(repoRoot, testFiles, mutatedFileToShard, caches) {
  const reachedSrcFiles = new Set();
  const reachedShards = new Set();
  for (const testFile of testFiles) {
    const { targets, unresolved } = extractRuntimeImports(
      repoRoot,
      testFile,
      caches.importCache,
    );
    if (unresolved.length > 0) return null;
    const srcFiles = collectSourceClosureForTargets(repoRoot, targets, caches);
    if (srcFiles === null) return null;
    for (const srcFile of srcFiles) {
      reachedSrcFiles.add(srcFile);
      if (mutatedFileToShard.has(srcFile)) {
        reachedShards.add(mutatedFileToShard.get(srcFile));
      }
    }
  }
  return { reachedSrcFiles, reachedShards };
}

function indexCriticalTestEntries(
  repoRoot,
  allShards,
  shardsModule,
  mutatedFileToShard,
  srcFileToImpactedShards,
  caches,
) {
  const criticalTestInputToShards = new Map();
  for (const entry of shardsModule.CRITICAL_TEST_FILES ?? []) {
    const repoEntry = `server/${normalizePath(entry)}`;
    const { files: testTreeFiles, unresolved } = collectClosure(
      repoRoot,
      repoEntry,
      TESTS_DIR,
      caches.importCache,
      caches.closureCache,
    );
    if (unresolved.length > 0) return null;

    const reach = collectTestTreeSourceReach(
      repoRoot,
      testTreeFiles,
      mutatedFileToShard,
      caches,
    );
    if (reach === null) return null;

    // Fail closed: a critical test entry with zero statically imported mutated
    // files (e.g. filesystem-reading contract tests) must map to all shards.
    const mappedShards =
      reach.reachedShards.size > 0 ? reach.reachedShards : new Set(allShards);
    for (const testFile of testTreeFiles) {
      addToSetMap(criticalTestInputToShards, testFile, mappedShards);
    }

    // Any non-mutated server/src module loaded by a critical test (e.g.
    // transactionService.ts or middleware/validate.ts) can change which mutants
    // that test kills, so union the test entry's shards into its impacted set.
    for (const srcFile of reach.reachedSrcFiles) {
      if (!mutatedFileToShard.has(srcFile)) {
        addToSetMap(srcFileToImpactedShards, srcFile, mappedShards);
      }
    }
  }
  return criticalTestInputToShards;
}

function buildShardDependencyGraph(repoRoot, allShards, shardsModule) {
  const serverRoot = resolve(repoRoot, 'server');
  const mutatedFileToShard = buildMutatedFileToShard(allShards, shardsModule, serverRoot);
  if (!mutatedFileToShard) return null;

  const caches = { importCache: new Map(), closureCache: new Map() };
  const srcFileToImpactedShards = buildSrcFileToImpactedShards(
    repoRoot,
    mutatedFileToShard,
    caches,
  );
  if (!srcFileToImpactedShards) return null;

  const criticalTestInputToShards = indexCriticalTestEntries(
    repoRoot,
    allShards,
    shardsModule,
    mutatedFileToShard,
    srcFileToImpactedShards,
    caches,
  );
  if (!criticalTestInputToShards) return null;

  return { mutatedFileToShard, srcFileToImpactedShards, criticalTestInputToShards, caches };
}

function mapServerSrcFile(file, ctx) {
  if (!isFile(ctx.repoRoot, file) || ctx.criticalFilesSet.has(file)) {
    return false;
  }
  const impacted = ctx.srcFileToImpactedShards.get(file);
  if (impacted) {
    addAll(ctx.selectedShards, impacted);
  }
  return true;
}

function mapNonCriticalTestFile(file, ctx) {
  if (!isFile(ctx.repoRoot, file) || ctx.criticalFilesSet.has(file)) {
    return false;
  }
  const { files: testFiles, unresolved } = collectClosure(
    ctx.repoRoot,
    file,
    TESTS_DIR,
    ctx.caches.importCache,
    ctx.caches.closureCache,
  );
  if (unresolved.length > 0) return false;
  const reach = collectTestTreeSourceReach(
    ctx.repoRoot,
    testFiles,
    ctx.mutatedFileToShard,
    ctx.caches,
  );
  if (reach === null) return false;
  addAll(ctx.selectedShards, reach.reachedShards);
  return true;
}

function mapChangedFileToShards(file, ctx) {
  if (isDocsOnlyFile(file) || file.startsWith('server/.husky/')) {
    return true;
  }
  if (ctx.mutatedFileToShard.has(file)) {
    if (!isFile(ctx.repoRoot, file)) return false;
    addAll(ctx.selectedShards, ctx.srcFileToImpactedShards.get(file) ?? ctx.allShards);
    return true;
  }
  if (ctx.criticalTestInputToShards.has(file)) {
    if (!isFile(ctx.repoRoot, file)) return false;
    addAll(ctx.selectedShards, ctx.criticalTestInputToShards.get(file));
    return true;
  }
  if (file.startsWith(SRC_DIR)) {
    return mapServerSrcFile(file, ctx);
  }
  if (file.startsWith(TESTS_DIR)) {
    return mapNonCriticalTestFile(file, ctx);
  }
  return !ctx.criticalFilesSet.has(file);
}

export function classifyCriticalMutationShards({
  eventName = '',
  fullScan = false,
  testSuiteChanged = false,
  sharedChanged = false,
  changedFiles = [],
  criticalFiles = [],
  repoRoot = DEFAULT_REPO_ROOT,
  shardsModule = defaultShardsModule,
} = {}) {
  const allShards = [...(shardsModule.SHARD_IDS ?? [])].map(Number).sort((a, b) => a - b);
  if (allShards.length === 0) {
    throw new Error('critical mutation shards: SHARD_IDS must not be empty');
  }

  // Only pull_request events may narrow the shard matrix; push / forgejo-mq/**,
  // merge_group, schedule, workflow_dispatch, and unknown events run all shards.
  if (shouldForceAllShards({ eventName, fullScan, testSuiteChanged, sharedChanged })) {
    return allShards;
  }

  const normalizedChanged = changedFiles.map(normalizePath).filter(Boolean);
  if (normalizedChanged.length === 0 || normalizedChanged.some(isMutationGlobalTrigger)) {
    return allShards;
  }

  const graph = buildShardDependencyGraph(repoRoot, allShards, shardsModule);
  if (!graph) {
    return allShards;
  }

  const ctx = {
    ...graph,
    repoRoot,
    allShards,
    criticalFilesSet: new Set(criticalFiles.map(normalizePath).filter(Boolean)),
    selectedShards: new Set(),
  };

  for (const file of normalizedChanged) {
    if (!mapChangedFileToShards(file, ctx)) {
      return allShards;
    }
  }

  // Fail closed: never emit an empty matrix.
  if (ctx.selectedShards.size === 0) {
    return allShards;
  }

  return [...ctx.selectedShards].sort((a, b) => a - b);
}

function parseBoolFlag(value, flagName) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${flagName} must be 'true' or 'false' (got: ${value})`);
}

const CLI_FLAG_HANDLERS = new Map([
  [
    '--event-name',
    (options, value) => {
      options.eventName = value;
    },
  ],
  [
    '--full-scan',
    (options, value) => {
      options.fullScan = parseBoolFlag(value, '--full-scan');
    },
  ],
  [
    '--test-suite-changed',
    (options, value) => {
      options.testSuiteChanged = parseBoolFlag(value, '--test-suite-changed');
    },
  ],
  [
    '--shared-changed',
    (options, value) => {
      options.sharedChanged = parseBoolFlag(value, '--shared-changed');
    },
  ],
  [
    '--critical-files',
    (options, value) => {
      options.criticalFiles = value.split(/\s+/).filter(Boolean);
    },
  ],
  [
    '--repo-root',
    (options, value) => {
      options.repoRoot = resolve(value);
    },
  ],
]);

function parseCliArgs(argv) {
  const options = {
    eventName: '',
    fullScan: false,
    testSuiteChanged: false,
    sharedChanged: false,
    criticalFiles: [],
    repoRoot: DEFAULT_REPO_ROOT,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const handler = CLI_FLAG_HANDLERS.get(arg);
    if (!handler) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const next = argv[index + 1];
    if (next === undefined) {
      throw new Error(`${arg} requires a value`);
    }
    handler(options, next);
    index += 1;
  }

  return options;
}

async function resolveShardsModuleForRepo(repoRoot) {
  if (resolve(repoRoot) === DEFAULT_REPO_ROOT) {
    return defaultShardsModule;
  }
  const repoShardsPath = resolve(repoRoot, 'server/scripts/mutation/shards.mjs');
  if (!existsSync(repoShardsPath)) {
    return null;
  }
  return import(pathToFileURL(repoShardsPath).href);
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const stdin = readFileSync(0, 'utf8');
  const changedFiles = stdin.split(/\r?\n/).filter(Boolean);
  const shardsModule = await resolveShardsModuleForRepo(options.repoRoot);
  const shards = shardsModule
    ? classifyCriticalMutationShards({ ...options, changedFiles, shardsModule })
    : [...(defaultShardsModule.SHARD_IDS ?? [])].map(Number).sort((a, b) => a - b);
  process.stdout.write(`${JSON.stringify(shards)}\n`);
}

if (isMainModule(import.meta.url)) {
  await main();
}
