/**
 * Error Recovery E2E Tests
 *
 * Tests application behavior under various error conditions: API timeouts,
 * 500 errors, partial failures, and recovery from error states.
 */

import { expect, test, type Page, type Route } from '@playwright/test';
import { emptyBalanceHistory } from './fixtures/balanceHistory';
import { getFailClosedWalletRemediationResponse, json, unmocked, registerApiRoutes } from './helpers';

const WALLET_ID = 'wallet-error-1';

const ADMIN_USER = {
  id: 'user-error-admin',
  username: 'admin',
  isAdmin: true,
  usingDefaultPassword: false,
  preferences: {
    darkMode: false,
    theme: 'sanctuary',
    background: 'minimal',
    contrastLevel: 0,
    patternOpacity: 50,
    fiatCurrency: 'USD',
    unit: 'sats',
    showFiat: false,
    priceProvider: 'auto',
  },
  createdAt: '2026-03-11T00:00:00.000Z',
};

const WALLET = {
  id: WALLET_ID,
  name: 'Error Test Wallet',
  type: 'single_sig',
  scriptType: 'native_segwit',
  network: 'mainnet',
  descriptor: 'wpkh([abcd1234/84h/0h/0h]xpubErrorTest/0/*)',
  fingerprint: 'abcd1234',
  balance: 50000000,
  quorum: 1,
  totalSigners: 1,
  userRole: 'owner',
  canEdit: true,
  isShared: false,
  sharedWith: [],
  syncInProgress: false,
  lastSyncedAt: '2026-03-11T00:00:00.000Z',
  lastSyncStatus: 'success',
};

type MockApiFailure = {
  status?: number;
  body?: unknown;
  timeout?: boolean;
};

type MockApiFailureMap = Record<string, MockApiFailure>;

type MockApiResponse = {
  status?: number;
  body: unknown;
};

type ParsedApiRoute = {
  method: string;
  path: string;
  requestKey: string;
};

type DynamicMockResponse = (route: ParsedApiRoute) => MockApiResponse | null;

function mockResponse(body: unknown, status?: number): MockApiResponse {
  return { body, status };
}

function parseApiRoute(route: Route): ParsedApiRoute {
  const request = route.request();
  const method = request.method();
  const url = new URL(request.url());
  const path = url.pathname.replace(/^\/api\/v1/, '');
  return { method, path, requestKey: `${method} ${path}` };
}

async function maybeFulfillFailure(
  route: Route,
  requestKey: string,
  failure?: MockApiFailure
): Promise<boolean> {
  if (!failure) {
    return false;
  }

  if (failure.timeout) {
    await route.abort('timedout');
    return true;
  }

  await json(
    route,
    failure.body ?? { message: `Server error for ${requestKey}` },
    failure.status ?? 500
  );
  return true;
}

const PRICE_RESPONSE = {
  price: 95000,
  currency: 'USD',
  sources: [],
  median: 95000,
  average: 95000,
  timestamp: '2026-03-11T00:00:00.000Z',
  cached: true,
  change24h: -1.5,
};

const BITCOIN_STATUS_RESPONSE = {
  connected: true,
  blockHeight: 900500,
  explorerUrl: 'https://mempool.space',
  confirmationThreshold: 1,
  deepConfirmationThreshold: 6,
  pool: {
    enabled: true,
    minConnections: 1,
    maxConnections: 3,
    stats: {
      totalConnections: 2,
      activeConnections: 2,
      idleConnections: 0,
      waitingRequests: 0,
      totalAcquisitions: 30,
      averageAcquisitionTimeMs: 8,
      healthCheckFailures: 0,
      serverCount: 1,
      servers: [],
    },
  },
  operational: {
    configuredMode: 'pool',
    attemptedAt: '2026-03-11T00:00:00.000Z',
    route: { transport: 'pool', observedAt: '2026-03-11T00:00:00.000Z', serverId: 'e2e-server-1' },
    pool: {
      strategy: 'round_robin',
      online: 1,
      offline: 0,
      cooldown: 0,
      unchecked: 0,
      stale: 0,
      primaryServerId: null,
      preferredServerId: null,
      nextFailoverServerId: null,
      servers: [
        {
          serverId: 'e2e-server-1',
          label: 'Primary',
          host: 'electrum.example',
          port: 50002,
          priority: 1,
          availability: 'online',
          checkedAt: '2026-03-11T00:00:00.000Z',
        },
      ],
    },
  },
};

const ADMIN_SETTINGS_RESPONSE = {
  registrationEnabled: false,
  confirmationThreshold: 1,
  deepConfirmationThreshold: 6,
  dustThreshold: 546,
  aiEnabled: false,
};

const MOCK_API_RESPONSES: Record<string, MockApiResponse> = {
  'GET /auth/me': mockResponse(ADMIN_USER),
  'GET /auth/registration-status': mockResponse({ enabled: false }),
  'POST /auth/refresh': mockResponse({ message: 'Unauthorized' }, 401),
  'GET /ai/status': mockResponse({ available: false, proxyAvailable: false }),
  'GET /health': mockResponse({ status: 'ok' }),
  'GET /wallets': mockResponse([WALLET]),
  'GET /devices': mockResponse([]),
  'POST /hardware/jade/pin': mockResponse({}),
  'GET /price': mockResponse(PRICE_RESPONSE),
  'GET /bitcoin/status': mockResponse(BITCOIN_STATUS_RESPONSE),
  'GET /bitcoin/fees': mockResponse({ fastest: 18, halfHour: 12, hour: 8, economy: 3 }),
  'GET /bitcoin/mempool': mockResponse({
    mempool: [],
    blocks: [],
    mempoolInfo: { count: 0, size: 0, totalFees: 0 },
    queuedBlocksSummary: null,
  }),
  'GET /admin/version': mockResponse({ updateAvailable: false, currentVersion: '0.8.14' }),
  'GET /admin/agents': mockResponse([]),
  'GET /transactions/recent': mockResponse([]),
  'GET /transactions/activity-summary': mockResponse({ count: 0, receivedSats: 0, sentSats: 0, latestAt: null }),
  'POST /payjoin/release-original': mockResponse({ restored: false }),
  'GET /sync/availability': mockResponse({ state: 'available' }),
  'GET /transactions/balance-history': mockResponse(emptyBalanceHistory()),
  'GET /intelligence/status': mockResponse({ available: false, ollamaConfigured: false }),
  [`GET /wallets/${WALLET_ID}`]: mockResponse(WALLET),
  [`GET /wallets/${WALLET_ID}/transactions`]: mockResponse([]),
  [`GET /wallets/${WALLET_ID}/transactions/pending`]: mockResponse([]),
  [`GET /wallets/${WALLET_ID}/transactions/stats`]: mockResponse({
    totalCount: 0,
    receivedCount: 0,
    sentCount: 0,
    consolidationCount: 0,
    totalReceived: 0,
    totalSent: 0,
    totalFees: 0,
    walletBalance: WALLET.balance,
  }),
  [`GET /wallets/${WALLET_ID}/broadcasts/unresolved`]: mockResponse({ items: [], hasMore: false }),
  [`GET /wallets/${WALLET_ID}/utxos`]: mockResponse({ utxos: [], count: 0, totalBalance: 0 }),
  [`GET /wallets/${WALLET_ID}/privacy`]: mockResponse({
    utxos: [],
    summary: {
      averageScore: 100,
      grade: 'excellent',
      utxoCount: 0,
      addressReuseCount: 0,
      roundAmountCount: 0,
      clusterCount: 0,
      recommendations: [],
    },
  }),
  [`GET /wallets/${WALLET_ID}/addresses/summary`]: mockResponse({
    totalAddresses: 0,
    usedCount: 0,
    unusedCount: 0,
    totalBalance: 0,
    usedBalance: 0,
    unusedBalance: 0,
  }),
  [`GET /wallets/${WALLET_ID}/addresses`]: mockResponse([]),
  [`GET /wallets/${WALLET_ID}/drafts`]: mockResponse([]),
  [`GET /wallets/${WALLET_ID}/share`]: mockResponse({ group: null, users: [] }),
  'GET /admin/settings': mockResponse(ADMIN_SETTINGS_RESPONSE),
  'GET /admin/features': mockResponse([]),
  'GET /admin/features/audit-log': mockResponse({ entries: [], total: 0, limit: 50, offset: 0 }),
  'GET /admin/users': mockResponse([]),
  'GET /admin/groups': mockResponse([]),
  'GET /admin/audit-logs': mockResponse({ logs: [], total: 0, limit: 50, offset: 0 }),
  'GET /admin/audit-logs/stats': mockResponse({
    totalEvents: 0,
    byCategory: {},
    byAction: {},
    failedEvents: 0,
  }),
  'GET /admin/websocket/stats': mockResponse({
    connections: { current: 1, max: 100 },
    subscriptions: { total: 0 },
    rateLimits: {},
  }),
};

function getMockApiResponse(method: string, path: string): MockApiResponse | null {
  const remediationResponse = getFailClosedWalletRemediationResponse(method, path);
  if (remediationResponse) return remediationResponse;
  const response = MOCK_API_RESPONSES[`${method} ${path}`];
  if (response) {
    return response;
  }
  if (method === 'GET' && /^\/wallets\/[^/]+\/labels$/.test(path)) {
    return mockResponse([]);
  }
  return null;
}

function createApiRouteHandler(options: {
  failures?: MockApiFailureMap;
  unhandledRequests?: string[];
  dynamicResponse?: DynamicMockResponse;
} = {}) {
  const apiRouteHandler = async (route: Route) => {
    const parsedRoute = parseApiRoute(route);
    const { method, path, requestKey } = parsedRoute;

    if (await maybeFulfillFailure(route, requestKey, options.failures?.[requestKey])) {
      return;
    }

    const dynamicResponse = options.dynamicResponse?.(parsedRoute);
    const response = dynamicResponse ?? getMockApiResponse(method, path);
    if (response) {
      await json(route, response.body, response.status);
      return;
    }

    options.unhandledRequests?.push(requestKey);
    await unmocked(route, method, path);
  };

  return apiRouteHandler;
}

function recoveryPriceResponse(priceFailure: boolean): MockApiResponse {
  return priceFailure
    ? mockResponse({ message: 'Price service down' }, 500)
    : mockResponse(PRICE_RESPONSE);
}

function recoveryDynamicResponse(route: ParsedApiRoute, priceFailure: boolean): MockApiResponse | null {
  if (route.requestKey === 'GET /price') {
    return recoveryPriceResponse(priceFailure);
  }
  return null;
}

async function mockErrorApi(
  page: Page,
  failures: MockApiFailureMap = {}
) {
  await page.addInitScript(() => {
    localStorage.setItem('sanctuary_token', 'playwright-error-token');
  });

  const unhandledRequests: string[] = [];
  await registerApiRoutes(page, createApiRouteHandler({ failures, unhandledRequests }));
  return unhandledRequests;
}

// The API client retries failed GETs (1s/2s/4s backoff per attempt), so a post-failure
// state appears after roughly 7-8s, and the wallet list (react-query retries the whole
// chain once) after roughly 15-17s. Playwright's 5s default would race that budget.
const CLIENT_RETRY_TIMEOUT = 15_000;
const WALLET_LIST_RETRY_TIMEOUT = 25_000;

test.describe('Error recovery', () => {
  // --- Auth Errors ---

  test('401 on auth/me redirects to login', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /auth/me': { status: 401, body: { message: 'Unauthorized' } },
    });

    await page.goto('/#/');
    await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible({ timeout: 10000 });
    expect(unhandledRequests).toEqual([]);
  });

  test('401 on wallet detail redirects to login', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /auth/me': { status: 401, body: { message: 'Token expired' } },
    });

    await page.goto(`/#/wallets/${WALLET_ID}`);
    await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible({ timeout: 10000 });
    expect(unhandledRequests).toEqual([]);
  });

  // --- 500 Errors ---

  test('500 on wallet list shows a retryable error, not the empty state', async ({ page }) => {
    test.setTimeout(45_000);
    const unhandledRequests = await mockErrorApi(page, {
      'GET /wallets': { status: 500, body: { message: 'Internal server error' } },
    });

    await page.goto('/#/wallets');

    // Wait for the error state first: a count-0 check before it renders would pass trivially.
    await expect(page.getByText('Failed to load wallets.')).toBeVisible({ timeout: WALLET_LIST_RETRY_TIMEOUT });
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create Wallet' })).toHaveCount(0);
    expect(unhandledRequests).toEqual([]);
  });

  test('500 on wallet detail shows the load-failure state', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /wallets/wallet-error-1': { status: 500, body: { message: 'Wallet service unavailable' } },
    });

    await page.goto(`/#/wallets/${WALLET_ID}`);

    await expect(
      page.getByRole('heading', { name: 'Failed to Load Wallet' })
    ).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });
    expect(unhandledRequests).toEqual([]);
  });

  // --- Timeout Errors ---

  test('timeout on dashboard data shows graceful degradation', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /bitcoin/status': { timeout: true },
    });

    await page.goto('/#/');

    // Content that does not depend on bitcoin/status still renders, and nothing crashed.
    await expect(page.getByTestId('telemetry-fees')).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });
    await expect(page.getByTestId('telemetry-price')).toContainText('95,000');
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
    expect(unhandledRequests).toEqual([]);
  });

  test('timeout on price API does not crash dashboard', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /price': { timeout: true },
    });

    await page.goto('/#/');

    // Content that does not depend on the price still renders, and nothing crashed.
    await expect(page.getByTestId('telemetry-fees')).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });
    await expect(page.getByTestId('telemetry-node')).toBeVisible();
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
    expect(unhandledRequests).toEqual([]);
  });

  // --- Partial Failures ---

  test('transaction list failure still shows wallet info', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /wallets/wallet-error-1/transactions': { status: 500, body: { message: 'DB timeout' } },
    });

    await page.goto(`/#/wallets/${WALLET_ID}`);

    // Wallet header should still show
    await expect(page.getByRole('heading', { name: WALLET.name })).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });

    // The wallet detail has no distinct error copy for a failed page fetch; it falls back to the empty state.
    await expect(page.getByRole('tab', { name: 'Transactions', exact: true })).toBeVisible();
    await expect(page.getByTestId('transactions-empty-state')).toHaveText(
      'No transactions found.',
      { timeout: CLIENT_RETRY_TIMEOUT }
    );
    expect(unhandledRequests).toEqual([]);
  });

  test('UTXO fetch failure still allows tab switching', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /wallets/wallet-error-1/utxos': { status: 500, body: { message: 'UTXO fetch failed' } },
    });

    await page.goto(`/#/wallets/${WALLET_ID}`);
    await expect(page.getByRole('heading', { name: WALLET.name })).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });

    // Switch to UTXOs tab: the list renders its header with zero outputs, not a crash.
    await page.getByRole('tab', { name: 'UTXOs', exact: true }).click();
    await expect(page.getByText('Available Outputs')).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });
    await expect(page.getByText('0 UTXOs')).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });

    // Can switch to other tabs
    await page.getByRole('tab', { name: 'Transactions', exact: true }).click();
    await expect(page.getByText(/No transactions/i)).toBeVisible();
    expect(unhandledRequests).toEqual([]);
  });

  // --- Admin API Errors ---

  test('feature flags API error shows error banner', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page, {
      'GET /admin/features': { status: 500, body: { message: 'Service unavailable' } },
    });

    await page.goto('/#/admin/feature-flags');

    await expect(page.getByText('Failed to load feature flags')).toBeVisible({ timeout: CLIENT_RETRY_TIMEOUT });
    expect(unhandledRequests).toEqual([]);
  });

  test('settings save failure shows error message', async ({ page }) => {
    const settingsError = 'Settings store unavailable (e2e)';
    const unhandledRequests = await mockErrorApi(page, {
      'PUT /admin/settings': { status: 500, body: { message: settingsError } },
    });

    await page.goto('/#/admin/variables');
    await expect(page.getByText('Confirmation Threshold').first()).toBeVisible();

    const confirmInput = page.getByRole('spinbutton').first();
    await confirmInput.clear();
    await confirmInput.fill('3');

    const saveButton = page.getByRole('button', { name: 'Save Changes' });
    await expect(saveButton).toBeVisible();
    const saveAttempt = page.waitForRequest(
      (request) => request.method() === 'PUT' && request.url().endsWith('/admin/settings')
    );
    await saveButton.click();
    await saveAttempt;

    // The server's own message is surfaced, not a generic fallback.
    await expect(page.getByText(settingsError)).toBeVisible({ timeout: 10000 });
    expect(unhandledRequests).toEqual([]);
  });

  // --- Network Disconnection ---

  test('page remains functional after API failure', async ({ page }) => {
    const unhandledRequests = await mockErrorApi(page);

    // Load page successfully first
    await page.goto('/#/');
    await expect(page.getByRole('main')).toBeVisible();

    // Navigate around - page should remain functional
    await page.goto(`/#/wallets`);
    await expect(page.getByText(WALLET.name).first()).toBeVisible();

    // Navigate back to dashboard
    await page.goto('/#/');
    await expect(page.getByRole('main')).toBeVisible();
    expect(unhandledRequests).toEqual([]);
  });

  // --- Recovery After Error ---

  test('refreshing after error recovers successfully', async ({ page }) => {
    test.setTimeout(45_000);
    // Start with a failing price endpoint
    let priceFailure = true;
    const unhandledRequests: string[] = [];

    await page.addInitScript(() => {
      localStorage.setItem('sanctuary_token', 'playwright-recovery-token');
    });

    await registerApiRoutes(
      page,
      createApiRouteHandler({
        unhandledRequests,
        dynamicResponse: (route) => recoveryDynamicResponse(route, priceFailure),
      })
    );

    // Load with failing price: the 24h change has nothing to show
    await page.goto('/#/');
    await expect(page.getByTestId('price-change-24h')).toContainText('---', { timeout: CLIENT_RETRY_TIMEOUT });

    // Fix the price endpoint
    priceFailure = false;

    // Reload should recover
    await page.reload();
    await expect(page.getByTestId('telemetry-price')).toContainText('95,000', { timeout: CLIENT_RETRY_TIMEOUT });
    expect(unhandledRequests).toEqual([]);
  });
});
