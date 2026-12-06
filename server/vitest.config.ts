import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import path from 'path';

const BACKEND_ISOLATION_TRIGGER_RE =
  /\bvi\.(mock|doMock|unmock|resetModules|stubGlobal|stubEnv)\b|process\.env\.|Object\.defineProperty\(\s*(global|globalThis|process)\b/;
const BACKEND_RELATIVE_IMPORT_RE = /(?:from|import)\s*['"](\.\.?\/[^'"]+)['"]/g;
const BACKEND_RESOLVE_SUFFIXES = ['', '.ts', '.js', '.mjs', '/index.ts'];

function resolveBackendRelativeImport(
  serverRoot: string,
  fromRelPath: string,
  specifier: string,
): string | null {
  const dir = path.posix.dirname(fromRelPath);
  const resolvedBase = path.posix.normalize(path.posix.join(dir, specifier));
  if (!resolvedBase.startsWith('tests/')) return null;
  for (const suffix of BACKEND_RESOLVE_SUFFIXES) {
    const candidate = `${resolvedBase}${suffix}`;
    const candidateAbs = path.join(serverRoot, candidate);
    if (existsSync(candidateAbs) && statSync(candidateAbs).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Self-contained static classifier for `server/tests/unit/**`.
 * Files that have zero direct or transitive mock/env/global-mutation triggers
 * run safely with `isolate: false` (`unit-shared`), cutting ~29% of the unit
 * suite's module-import overhead without risking cross-file mock collisions.
 */
function findSharedBackendUnitFiles(serverRoot: string): string[] {
  const unitRoot = path.join(serverRoot, 'tests/unit');
  if (!existsSync(unitRoot)) return [];

  const unitFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        unitFiles.push(path.relative(serverRoot, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(unitRoot);
  unitFiles.sort();

  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const requiresIsolation = (relPath: string): boolean => {
    const cached = memo.get(relPath);
    if (cached !== undefined) return cached;
    if (visiting.has(relPath)) return false;

    const absPath = path.join(serverRoot, relPath);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      memo.set(relPath, false);
      return false;
    }

    visiting.add(relPath);
    let isolated = false;
    try {
      const source = readFileSync(absPath, 'utf8');
      if (BACKEND_ISOLATION_TRIGGER_RE.test(source)) {
        isolated = true;
      } else {
        for (const match of source.matchAll(BACKEND_RELATIVE_IMPORT_RE)) {
          const candidate = resolveBackendRelativeImport(serverRoot, relPath, match[1]);
          if (candidate && requiresIsolation(candidate)) {
            isolated = true;
            break;
          }
        }
      }
    } finally {
      visiting.delete(relPath);
    }

    memo.set(relPath, isolated);
    return isolated;
  };

  return unitFiles.filter((file) => !requiresIsolation(file));
}

const BACKEND_PROJECT_OVERHEAD: Record<string, number> = {
  isolated: 4_000,
  'unit-shared': 500,
};

class WeightedShardSequencer extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard || shard.count <= 0) return files;
    const { index, count } = shard;
    const weighted = files.map((spec) => {
      let size = 1;
      try {
        size = Math.max(1, statSync(spec.moduleId).size);
      } catch {
        size = 1;
      }
      const overhead = BACKEND_PROJECT_OVERHEAD[spec.project?.name ?? ''] ?? 4_000;
      return { spec, size: size + overhead, key: spec.moduleId };
    });
    weighted.sort((a, b) => b.size - a.size || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const binWeights = new Array<number>(count).fill(0);
    const bins: TestSpecification[][] = Array.from({ length: count }, () => []);
    for (const item of weighted) {
      let minBin = 0;
      for (let i = 1; i < count; i += 1) {
        if (binWeights[i] < binWeights[minBin]) minBin = i;
      }
      binWeights[minBin] += item.size;
      bins[minBin].push(item.spec);
    }
    return bins[index - 1] ?? [];
  }
}

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const isStrykerSandbox = __dirname.includes('.stryker-tmp');
// Isolate Vite's cache directory inside each Stryker sandbox so concurrent
// Stryker processes never race on shared node_modules/.vite writes.
const strykerSandboxCacheDir = isStrykerSandbox
  ? path.resolve(__dirname, '.vite-cache')
  : undefined;
const sharedDistPath =
  process.env.SANCTUARY_SHARED_DIST ?? path.resolve(__dirname, '../shared/dist');
// Keep this policy self-contained: Stryker copies the server package into an
// isolated sandbox where repository-level config modules do not exist.
const coverageReporters: Array<'text' | 'html' | 'json-summary' | 'lcov'> = process.env.CI
  ? ['text', 'json-summary']
  : ['text', 'html', 'json-summary', 'lcov'];

const sharedBackendUnitFiles = isStrykerSandbox ? [] : findSharedBackendUnitFiles(__dirname);
const backendProjects =
  !isStrykerSandbox && sharedBackendUnitFiles.length > 0
    ? [
        {
          extends: true as const,
          test: {
            name: 'unit-shared',
            isolate: false,
            include: sharedBackendUnitFiles,
          },
        },
        {
          extends: true as const,
          test: {
            name: 'isolated',
            isolate: true,
            include: ['tests/**/*.test.ts'],
            exclude: [...sharedBackendUnitFiles, '**/node_modules/**'],
          },
        },
      ]
    : undefined;

export default defineConfig({
  ...(strykerSandboxCacheDir ? { cacheDir: strykerSandboxCacheDir } : {}),
  test: {
    globals: true,
    environment: 'node',
    root: __dirname,
    // Omit root `include` when `projects` is active so `extends: true` does not
    // array-concatenate `tests/**/*.test.ts` into both subprojects.
    ...(backendProjects
      ? { projects: backendProjects }
      : { include: ['tests/**/*.test.ts'] }),
    // Stryker mutation runs are strictly unit-level; excluding integration tests
    // prevents unscoped vitest.related dry runs from loading DB/Redis suites.
    ...(isStrykerSandbox
      ? { exclude: ['tests/integration/**', '**/node_modules/**'] }
      : { sequence: { sequencer: WeightedShardSequencer } }),
    setupFiles: [path.resolve(__dirname, 'tests/setup.ts')],
    testTimeout: 10000,
    clearMocks: true,
    restoreMocks: true,
    // JUnit reporter for CI (omitted inside Stryker sandboxes to avoid
    // writing junit.xml on every mutant run).
    reporters: isStrykerSandbox ? ['default'] : ['default', 'junit'],
    ...(isStrykerSandbox
      ? {}
      : {
          outputFile: {
            junit: './junit.xml',
          },
        }),
    coverage: {
      provider: 'v8',
      reporter: coverageReporters,
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      // Policy: backend unit coverage is held at literal 100%. Exclusions must be
      // generated code, type-only files, zero-logic compatibility shims, daemon
      // entrypoints, or dependencies that require live external services.
      exclude: [
        '**/*.d.ts',
        '**/index.ts',
        '**/types.ts',
        // Prisma client/model output is generated code; app behavior is covered through repositories/services.
        'src/generated/**',
        // Side-effect-only daemon entrypoint; behavior is covered through MCP transport/auth modules.
        'src/mcp-entry.ts',
        // Side-effect-only worker daemon entrypoint; behavior is covered through worker job modules.
        'src/worker.ts',
        // Side-effect-only worker-thread entrypoint; projection and transport are unit tested.
        'src/services/bitcoin/sync/transactionEvidenceWorker.ts',
        // Re-export shims preserving backward-compatible import paths (zero logic)
        'src/services/aiService.ts',
        'src/services/eventService.ts',
        'src/utils/fatalProcessHandlers.ts',
        'src/utils/processExit.ts',
        'src/services/maintenanceService.ts',
        'src/services/payjoinService.ts',
        'src/services/syncService.ts',
        'src/services/bitcoin/addressDerivation.ts',
        'src/services/bitcoin/sync/confirmations.ts',
        'src/services/bitcoin/sync/phases/processTransactions.ts',
        'src/services/telegram/telegramService.ts',
        // Route aggregator with no domain logic; subroutes are covered by route tests.
        'src/api/transactions.ts',
        // BullMQ queue producer — requires live Redis, covered by integration tests
        'src/services/workerSyncQueue.ts',
      ],
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './src') },
      {
        find: '@fixtures',
        replacement: path.resolve(__dirname, './tests/fixtures'),
      },
      {
        find: /^@sanctuary\/shared\/(.*)$/,
        replacement: path.resolve(sharedDistPath, '$1'),
      },
      { find: '@sanctuary/shared', replacement: sharedDistPath },
    ],
  },
});
