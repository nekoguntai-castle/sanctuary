import path from 'path';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(__dirname, '../..');
// Isolate Vite's cache directory inside each Stryker sandbox so concurrent
// Stryker processes never race on shared node_modules/.vite writes.
const strykerSandboxCacheDir = __dirname.includes('.stryker-tmp')
  ? path.join(repoRoot, '.vite-cache')
  : undefined;

/**
 * Minimal Node-environment Vitest config for pure-TypeScript frontend/shared
 * Stryker mutation proofs (psbtAccountBinding, walletPolicy) that do not use
 * DOM, jsdom, React, or global UI test setup.
 */
export default defineConfig({
  root: repoRoot,
  ...(strykerSandboxCacheDir ? { cacheDir: strykerSandboxCacheDir } : {}),
  resolve: {
    alias: {
      '@': path.join(repoRoot, 'src'),
      '@sanctuary/shared': path.join(repoRoot, 'shared'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    reporters: ['default'],
  },
});
