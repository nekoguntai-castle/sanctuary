import path from 'path';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { coverageReporters } from './coverageReporters';
import { nodePolyfillsWithoutDeprecatedEsbuild } from './vite.nodePolyfills';
import { classifyFrontendTestProjects } from './vitestProjects';

const repoRoot = path.resolve(__dirname, '../..');
const isStrykerSandbox = __dirname.includes('.stryker-tmp');
// Isolate Vite's cache directory inside each Stryker sandbox so concurrent
// Stryker processes never race on shared node_modules/.vite writes.
const strykerSandboxCacheDir = isStrykerSandbox
  ? path.join(repoRoot, '.vite-cache')
  : undefined;

const frontendProjects = isStrykerSandbox ? null : classifyFrontendTestProjects(repoRoot);
const projectConfigs = frontendProjects
  ? [
      ...(frontendProjects.nodeShared.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: 'node-shared',
                environment: 'node' as const,
                isolate: false,
                setupFiles: [],
                include: frontendProjects.nodeShared,
              },
            },
          ]
        : []),
      ...(frontendProjects.nodeIsolated.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: 'node-isolated',
                environment: 'node' as const,
                isolate: true,
                setupFiles: [],
                include: frontendProjects.nodeIsolated,
              },
            },
          ]
        : []),
      ...(frontendProjects.domShared.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: 'dom-shared',
                environment: 'jsdom' as const,
                isolate: false,
                setupFiles: ['./tests/setup.ts'],
                include: frontendProjects.domShared,
              },
            },
          ]
        : []),
      ...(frontendProjects.domIsolated.length > 0
        ? [
            {
              extends: true as const,
              test: {
                name: 'dom-isolated',
                environment: 'jsdom' as const,
                isolate: true,
                setupFiles: ['./tests/setup.ts'],
                include: frontendProjects.domIsolated,
              },
            },
          ]
        : []),
    ]
  : undefined;

export default defineConfig({
  root: repoRoot,
  ...(strykerSandboxCacheDir ? { cacheDir: strykerSandboxCacheDir } : {}),
  plugins: [
    react(),
    nodePolyfillsWithoutDeprecatedEsbuild({
      include: ['buffer', 'process', 'stream', 'util'],
      globals: {
        // Vitest executes in Node: preserve its globals for filesystem and
        // crypto helpers instead of injecting browser shims into test modules.
        Buffer: false,
        process: false,
        global: false,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.join(repoRoot, 'src'),
      // Frontend: alias the workspace package at SOURCE (not dist) so vitest
      // instruments shared/**/*.ts files for coverage. Server/gateway aliases
      // point at dist for runtime parity; frontend prioritizes coverage.
      '@sanctuary/shared': path.join(repoRoot, 'shared'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    // This executable runs in Node in the browser sibling; preserve its native
    // imports and dynamic contract-module resolution when testing readiness.
    server: { deps: { external: [/scripts\/ci\/browser-server\.mjs$/] } },
    ...(projectConfigs && projectConfigs.length > 0
      ? { projects: projectConfigs }
      : {
          setupFiles: ['./tests/setup.ts'],
          include: ['tests/**/*.test.{ts,tsx}', 'tests/ci/verify-jade-junit.test.mjs'],
        }),
    coverage: {
      provider: 'v8',
      reporter: coverageReporters(Boolean(process.env.CI)),
      include: ['src/**/*.{ts,tsx}', 'shared/**/*.ts'],
      exclude: [
        '**/*.test.{ts,tsx}',
        '**/tests/**',
        '**/__tests__/**',
        '**/*.d.ts',
        '**/coverage/**',
        '**/dist/**',
        '**/node_modules/**',
        // LLM egress proxy internals are package-owned and covered by the LLM egress proxy
        // build/test gates; root tests import them only for integration contracts.
        'llm-egress-proxy/src/**',
        // Canvas animation internals are covered indirectly through AnimatedBackground
        // registry/dispatch tests and guarded by tests/config/coveragePolicy.test.ts.
        'src/components/animations/**',
        'src/types/ui.ts',
        'src/types/user.ts',
        'shared/types/**/*.ts',
        // Server/gateway contract helpers are covered by their package-level tests,
        // not by the frontend coverage gate.
        'server/**',
        'shared/schemas/mobileApiRequests.ts',
        'shared/utils/gatewayAuth.ts',
        // Type-only and barrel-export files with no executable logic
        'src/components/**/types.ts',
        'src/components/**/index.ts',
        'src/components/**/index.tsx',
        'src/contexts/**/index.ts',
        'src/hooks/**/types.ts',
        'src/hooks/**/index.ts',
        // React Query hook definitions are factory-generated closures with no custom logic
        'src/hooks/queries/useWalletLabels.ts',
        'src/services/**/types.ts',
        'src/services/**/index.ts',
        'src/themes/types.ts',
        'src/api/**/types.ts',
        'src/api/**/index.ts',
      ],
      reportsDirectory: './coverage',
      thresholds: {
        // Coverage baseline locked to current observed total coverage (2026-03-02).
        // Keep this aligned with CI to prevent silent regressions.
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
    exclude: [
      ...configDefaults.exclude,
      'tests/integration/ledgerEmulator.integration.test.ts',
      'tests/integration/trezorEmulator.integration.test.ts',
      'tests/integration/jadeEmulator.integration.test.ts',
    ],
    reporters: isStrykerSandbox ? ['default'] : ['default', 'junit'],
    ...(isStrykerSandbox
      ? {}
      : {
          outputFile: {
            junit: './junit.xml',
          },
        }),
  },
});
