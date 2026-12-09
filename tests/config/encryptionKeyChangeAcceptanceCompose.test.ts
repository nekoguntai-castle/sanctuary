import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Backend, worker and MCP each verify the encryption key against the database
 * at startup and each read the operator's acceptance of a changed key from
 * their own environment. A service that is not given the variable would keep
 * refusing to start after the operator accepted the change.
 */
const SERVER_PROCESS_SERVICES = ['backend', 'worker', 'mcp'] as const;
const ACCEPTANCE_ENV_LINE =
  'SANCTUARY_ACCEPT_ENCRYPTION_KEY_CHANGE: ${SANCTUARY_ACCEPT_ENCRYPTION_KEY_CHANGE:-}';

function serviceBlock(service: string): string {
  const compose = readFileSync('docker-compose.yml', 'utf8');
  const start = compose.indexOf(`\n  ${service}:\n`);
  if (start === -1) throw new Error(`docker-compose.yml has no ${service} service block`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n|\n[a-z]/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('encryption key change acceptance compose contract', () => {
  it.each(SERVER_PROCESS_SERVICES)('forwards the acceptance to the %s process', (service) => {
    expect(serviceBlock(service)).toContain(ACCEPTANCE_ENV_LINE);
  });

  it('is empty unless the operator sets it', () => {
    const compose = readFileSync('docker-compose.yml', 'utf8');
    expect(compose.split(ACCEPTANCE_ENV_LINE)).toHaveLength(SERVER_PROCESS_SERVICES.length + 1);
  });
});
