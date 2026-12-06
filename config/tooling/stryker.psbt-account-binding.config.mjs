import baseConfig from './stryker.config.mjs';

/**
 * Isolated browser-side PSBT account-binding mutation proof.
 *
 * Keep this scope independent from the broad frontend mutation baseline so a
 * regression in funds-safety validation cannot be hidden by unrelated files.
 */
export default {
  ...baseConfig,
  vitest: {
    configFile: 'config/tooling/vitest.stryker-node.config.ts',
  },
  mutate: ['src/services/hardwareWallet/psbtAccountBinding.ts'],
  testFiles: ['tests/services/hardwareWallet.psbtAccountBinding.test.ts'],
  reporters: ['clear-text', 'progress', 'json'],
  jsonReporter: {
    fileName: 'reports/mutation/psbt-account-binding-browser.json',
  },
  thresholds: {
    high: 90,
    low: 85,
    break: 85,
  },
  // The wallet-safety mutation map asserts that a *named* test kills each
  // canary. Stryker bails on the first failing test by default and credits only
  // that one, so with several tests covering a canary the attribution is decided
  // by execution order — the gate then fails at random on an unchanged tree
  // (#844). Running every covering test makes `killedBy` the complete set, which
  // is deterministic. Costs roughly a third more wall clock on these profiles.
  disableBail: true,
  incremental: false,
  tempDirName: '.stryker-tmp-psbt-account-binding-browser',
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
