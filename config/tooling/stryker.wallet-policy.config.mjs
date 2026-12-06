import baseConfig from './stryker.config.mjs';

/** Mutation proof for the canonical account/branch/index contract. */
export default {
  ...baseConfig,
  vitest: {
    configFile: 'config/tooling/vitest.stryker-node.config.ts',
  },
  mutate: ['shared/constants/walletPolicy.ts'],
  testFiles: ['tests/shared/walletPolicy.test.ts'],
  reporters: ['clear-text', 'progress', 'json'],
  jsonReporter: {
    fileName: 'reports/mutation/wallet-policy.json',
  },
  thresholds: {
    high: 90,
    low: 85,
    break: 85,
  },
  incremental: false,
  tempDirName: '.stryker-tmp-wallet-policy',
  timeoutMS: 30000,
  concurrency: 6,
  ignorePatterns: [
    ...baseConfig.ignorePatterns,
    '.tmp',
    'server',
    'gateway',
    'llm-egress-proxy',
    'docs',
    'tasks',
    'docker',
    'tests/e2e',
  ],
};
