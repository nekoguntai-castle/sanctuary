import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const COMPOSE_PATH = path.join(ROOT, 'docker-compose.yml');

/**
 * Env vars intentionally NOT forwarded in docker-compose.yml, each with an
 * explicit rationale so new operator config cannot silently disappear.
 */
const INTERNAL_OR_DEV_ONLY_ALLOWLIST = new Map([
  // Monitoring-overlay-only credential (must not reach backend/worker/gateway)
  ['GRAFANA_PASSWORD', 'monitoring overlay only; must not be exposed to backend'],
  // Legacy bootstrap price keys (empty value would trigger legacy bootstrap mode)
  ['PRICE_PROVIDERS_ENABLED', 'legacy bootstrap-only key; omitted unless explicitly set'],
  ['PRICE_PROVIDERS_DISABLED', 'legacy bootstrap-only key; omitted unless explicitly set'],
  // External Bitcoin Core RPC credentials (configured in-app or dev-only)
  ['BITCOIN_RPC_HOST', 'dev/external Bitcoin Core RPC setting (configured in-app)'],
  ['BITCOIN_RPC_PORT', 'dev/external Bitcoin Core RPC setting (configured in-app)'],
  ['BITCOIN_RPC_USER', 'dev/external Bitcoin Core RPC setting (configured in-app)'],
  ['BITCOIN_RPC_PASSWORD', 'dev/external Bitcoin Core RPC setting (configured in-app)'],
  // Container-internal mount paths & backward-compatibility aliases
  ['BACKUP_DIR', 'container-internal fixed volume mount (/data/backups)'],
  ['APNS_KEY_PATH', 'server-side legacy alias; gateway owns APNS_PRIVATE_KEY_PATH'],
  ['RATE_LIMIT_MAX_REQUESTS', 'gateway backward-compat alias for RATE_LIMIT_MAX'],
  ['MCP_RATE_LIMIT', 'server backward-compat alias for MCP_RATE_LIMIT_PER_MINUTE'],
  // Optional observability/internal-tuning vars (monitoring overlay or internal defaults)
  ['OTEL_TRACING_ENABLED', 'optional monitoring/tracing overlay toggle'],
  ['CONSOLE_GATEWAY_TIMEOUT_MS', 'internal console proxy timeout tuning'],
  ['WORKER_HEALTH_MONITOR_ENABLED', 'internal dev/test toggle'],
  ['WORKER_DIAGNOSTICS_AUTH_WINDOW_MS', 'internal diagnostics HMAC window tuning'],
  ['WORKER_DIAGNOSTICS_MAX_BODY_BYTES', 'internal diagnostics payload bound'],
  ['WORKER_DIAGNOSTICS_MAX_CONCURRENT', 'internal diagnostics concurrency bound'],
  ['MAINTENANCE_DAILY_INTERVAL_MS', 'internal maintenance schedule interval'],
  ['MAINTENANCE_HOURLY_INTERVAL_MS', 'internal maintenance schedule interval'],
  ['MAINTENANCE_INITIAL_DELAY_MS', 'internal maintenance startup delay'],
  ['MAINTENANCE_MONTHLY_INTERVAL_MS', 'internal maintenance schedule interval'],
  ['MAINTENANCE_WEEKLY_INTERVAL_MS', 'internal maintenance schedule interval'],
  ['ELECTRUM_SUBSCRIPTION_LOCK_TTL_MS', 'internal distributed lock lease tuning'],
  ['ELECTRUM_SUBSCRIPTION_LOCK_REFRESH_MS', 'internal distributed lock lease tuning'],
  ['ELECTRUM_SUBSCRIPTION_LOCK_RETRY_MS', 'internal distributed lock retry tuning'],
]);

function walkTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTsFiles(full));
    else if (entry.name.endsWith('.ts')) results.push(full);
  }
  return results;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

function scanEnvKeys(files) {
  const keys = new Set();
  for (const file of files) {
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
      keys.add(match[1]);
    }
    for (const match of text.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]*)['"]\]/g)) {
      keys.add(match[1]);
    }
    for (const match of text.matchAll(
      /(?:parse|get|read)[A-Za-z]*Env[A-Za-z]*\([^)]*['"]([A-Z][A-Z0-9_]*)['"]/g,
    )) {
      keys.add(match[1]);
    }
    // Feature flag bindings table in server/src/config/features.ts
    for (const match of text.matchAll(/env:\s*['"](FEATURE_[A-Z0-9_]+)['"]/g)) {
      keys.add(match[1]);
    }
  }
  return [...keys].sort();
}

function extractServiceEnvMap(composeText) {
  const services = new Map();
  let currentService = null;
  let inEnv = false;
  for (const line of composeText.split('\n')) {
    const svcMatch = line.match(/^  ([a-z][a-z0-9-]*):\s*$/);
    if (svcMatch) {
      currentService = svcMatch[1];
      inEnv = false;
      if (!services.has(currentService)) services.set(currentService, new Map());
      continue;
    }
    if (/^    environment:\s*$/.test(line)) {
      inEnv = true;
      continue;
    }
    if (/^    [A-Za-z_]+:/.test(line)) {
      inEnv = false;
      continue;
    }
    if (inEnv && currentService) {
      const kv = line.match(/^      ([A-Z][A-Z0-9_]*):\s*(.*)$/);
      if (kv) services.get(currentService).set(kv[1], kv[2].trim());
    }
  }
  return services;
}

test('every config process.env read is forwarded in docker-compose.yml or explicitly allowlisted', () => {
  const compose = readFileSync(COMPOSE_PATH, 'utf8');
  const isReferencedInCompose = (key) =>
    new RegExp(`(^|\\s)${key}:|\\$\\{${key}[:}-]`, 'm').test(compose);

  const files = [
    ...walkTsFiles(path.join(ROOT, 'server/src/config')),
    path.join(ROOT, 'gateway/src/config.ts'),
    path.join(ROOT, 'gateway/src/config/env.ts'),
    path.join(ROOT, 'llm-egress-proxy/src/config.ts'),
  ];
  const discovered = scanEnvKeys(files);
  const unforwarded = discovered.filter(
    (key) => !isReferencedInCompose(key) && !INTERNAL_OR_DEV_ONLY_ALLOWLIST.has(key),
  );

  assert.deepEqual(
    unforwarded,
    [],
    `Unforwarded config env vars missing from docker-compose.yml and allowlist:\n  ${unforwarded.join('\n  ')}`,
  );
});

test('gateway forwards TRUST_PROXY and backend forwards operator-tunable groups', () => {
  const compose = readFileSync(COMPOSE_PATH, 'utf8');
  const services = extractServiceEnvMap(compose);

  const gatewayEnv = services.get('gateway');
  assert.ok(gatewayEnv, 'gateway service must exist in docker-compose.yml');
  assert.equal(
    gatewayEnv.get('TRUST_PROXY'),
    '${GATEWAY_TRUST_PROXY:-${TRUST_PROXY:-false}}',
  );

  const backendEnv = services.get('backend');
  assert.ok(backendEnv, 'backend service must exist in docker-compose.yml');
  for (const key of [
    'FEATURE_PAYJOIN',
    'FEATURE_AI_ASSISTANT',
    'FEATURE_SANCTUARY_CONSOLE',
    'ELECTRUM_POOL_ENABLED',
    'ELECTRUM_POOL_MAX_CONNECTIONS',
    'RATE_LIMIT_TX_BROADCAST',
    'SYNC_INTERVAL_MS',
    'WS_MAX_QUEUE_SIZE',
  ]) {
    assert.ok(backendEnv.has(key), `backend service must forward ${key}`);
  }
});
