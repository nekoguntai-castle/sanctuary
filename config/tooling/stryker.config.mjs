/**
 * Stryker Mutation Testing Configuration
 *
 * Run with: npm run test:mutation
 *
 * Mutation testing helps verify that your tests actually catch bugs
 * by introducing small changes (mutations) to your code and checking
 * if tests fail.
 */
export default {
  packageManager: 'npm',
  reporters: ['html', 'clear-text', 'progress'],
  testRunner: 'vitest',
  vitest: {
    configFile: 'config/tooling/vitest.config.ts',
  },
  coverageAnalysis: 'perTest',

  // Focus on critical files for mutation testing
  mutate: [
    'src/hooks/**/*.ts',
    'src/utils/**/*.ts',
    'shared/**/*.ts',
    '!**/*.test.ts',
    '!**/*.d.ts',
  ],

  // Thresholds for mutation score (tightened from 80/60/50)
  thresholds: {
    high: 85,
    low: 70,
    break: 60,
  },

  // Timeout for individual tests
  timeoutMS: 10000,

  // Exclude slow or problematic tests and sibling Stryker sandboxes/reports
  ignorePatterns: [
    'node_modules',
    'dist',
    'coverage',
    'reports',
    'server/reports',
    '.stryker-tmp',
    '.stryker-tmp-*',
    'server/.stryker-tmp',
    'server/.stryker-tmp-*',
    '.vite-cache',
    'server/.vite-cache',
    '.git',
  ],
};
