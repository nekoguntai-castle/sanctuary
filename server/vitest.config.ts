import { defineConfig } from 'vitest/config';
import path from 'path';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
// Isolate Vite's cache directory inside each Stryker sandbox so concurrent
// Stryker processes never race on shared node_modules/.vite writes.
const strykerSandboxCacheDir = __dirname.includes('.stryker-tmp')
  ? path.resolve(__dirname, '.vite-cache')
  : undefined;
const sharedDistPath =
  process.env.SANCTUARY_SHARED_DIST ?? path.resolve(__dirname, '../shared/dist');
// Keep this policy self-contained: Stryker copies the server package into an
// isolated sandbox where repository-level config modules do not exist.
const coverageReporters: Array<'text' | 'html' | 'json-summary' | 'lcov'> = process.env.CI
  ? ['text', 'json-summary']
  : ['text', 'html', 'json-summary', 'lcov'];

export default defineConfig({
  ...(strykerSandboxCacheDir ? { cacheDir: strykerSandboxCacheDir } : {}),
  test: {
    globals: true,
    environment: 'node',
    root: __dirname,
    include: ['tests/**/*.test.ts'],
    setupFiles: [path.resolve(__dirname, 'tests/setup.ts')],
    testTimeout: 10000,
    clearMocks: true,
    restoreMocks: true,
    // JUnit reporter for CI
    reporters: ['default', 'junit'],
    outputFile: {
      junit: './junit.xml',
    },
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
