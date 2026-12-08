import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Non-regression: the Node services used `NODE_ENV: ${NODE_ENV:-production}`,
 * so a NODE_ENV exported in the operator's shell (a dev checkout's
 * `development`, a CI `test`) silently switched a production deployment out of
 * production mode. The deployed stack is always production.
 */
describe('compose NODE_ENV contract', () => {
  const compose = readFileSync('docker-compose.yml', 'utf8');

  it('pins NODE_ENV to production for every Node service', () => {
    const assignments = compose.split('\n').filter(line => /^\s+NODE_ENV:/.test(line));

    // backend, worker, mcp, gateway, llm-egress-proxy
    expect(assignments).toHaveLength(5);
    for (const line of assignments) {
      expect(line.trim()).toBe('NODE_ENV: production');
    }
  });

  it('never interpolates NODE_ENV from the host environment', () => {
    expect(compose).not.toMatch(/\$\{?NODE_ENV\b/);
  });
});
