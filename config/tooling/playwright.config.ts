import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromiumConnectionOptions, chromiumLaunchOptions, resolvePlaywrightBrowser } from './playwright-browser';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const PLAYWRIGHT_PORT = Number(process.env.PLAYWRIGHT_PORT ?? 5173);
const DEFAULT_BASE_URL = `http://localhost:${PLAYWRIGHT_PORT}`;
const BASE_URL = process.env.BASE_URL || DEFAULT_BASE_URL;
const chromiumExecutablePath = resolvePlaywrightBrowser(repoRoot);
const resolveConfigPath = (override: string | undefined, defaultRelative: string) => {
  const trimmed = override?.trim();
  return trimmed ? path.resolve(repoRoot, trimmed) : path.join(repoRoot, defaultRelative);
};
const PLAYWRIGHT_OUTPUT_DIR = resolveConfigPath(process.env.PLAYWRIGHT_OUTPUT_DIR, 'test-results');
if (PLAYWRIGHT_OUTPUT_DIR === repoRoot) {
  throw new Error('PLAYWRIGHT_OUTPUT_DIR must not resolve to the repository root');
}
const PLAYWRIGHT_HTML_REPORT = resolveConfigPath(process.env.PLAYWRIGHT_HTML_REPORT, 'playwright-report');
if (PLAYWRIGHT_HTML_REPORT === repoRoot) {
  throw new Error('PLAYWRIGHT_HTML_REPORT must not resolve to the repository root');
}
const PLAYWRIGHT_JUNIT_OUTPUT_FILE = resolveConfigPath(
  process.env.PLAYWRIGHT_JUNIT_OUTPUT_FILE,
  'playwright-results.xml',
);

/**
 * Playwright E2E Test Configuration
 *
 * Run with: npm run test:e2e
 * Run in UI mode: npm run test:e2e:ui
 * Run headed: npm run test:e2e:headed
 */
export default defineConfig({
  testDir: path.join(repoRoot, 'tests/e2e'),
  outputDir: PLAYWRIGHT_OUTPUT_DIR,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [
    ['line'],
    ['html', { outputFolder: PLAYWRIGHT_HTML_REPORT }],
    ['junit', { outputFile: PLAYWRIGHT_JUNIT_OUTPUT_FILE }],
    [path.join(repoRoot, 'scripts/ci/playwright-timing-reporter.cjs')],
  ],

  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'on-first-retry',
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: chromiumLaunchOptions(chromiumExecutablePath),
        ...chromiumConnectionOptions(),
      },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },
    // Mobile viewports
    {
      name: 'mobile-chrome',
      use: {
        ...devices['Pixel 5'],
        launchOptions: chromiumLaunchOptions(chromiumExecutablePath),
        ...chromiumConnectionOptions(),
      },
    },
    {
      name: 'mobile-safari',
      use: { ...devices['iPhone 12'] },
    },
  ],

  // Run local dev server before starting tests unless a caller already manages
  // a shared preview server (e.g. scripts/ci/run-browser-e2e-subject.sh).
  // In CI, use preview mode (serves built assets) for reliability.
  // Locally, use dev mode for faster iteration.
  webServer:
    process.env.SANCTUARY_PLAYWRIGHT_EXTERNAL_WEBSERVER === '1'
      ? undefined
      : {
          command: process.env.CI
            ? `npm run preview -- --port ${PLAYWRIGHT_PORT}`
            : `npm run dev -- --port ${PLAYWRIGHT_PORT}`,
          url: BASE_URL,
          reuseExistingServer: !process.env.CI,
          timeout: 120 * 1000,
          cwd: repoRoot,
        },
});
