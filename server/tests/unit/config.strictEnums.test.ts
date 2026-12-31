import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Non-regression: an unrecognised identity-style environment value used to be
 * replaced by a default (`BITCOIN_NETWORK=Testnet4` ran as mainnet,
 * `NODE_ENV=staging` ran as development). Config load must reject it instead.
 */
describe('strict environment enums', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://sanctuary:test-password@localhost:5432/sanctuary',
      JWT_SECRET: 'test-jwt-secret-for-config-32-chars',
    };
    delete process.env.BITCOIN_NETWORK;
    delete process.env.ELECTRUM_PROTOCOL;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  const loadConfig = async () => (await import('../../src/config')).getConfig();

  it.each([
    ['NODE_ENV', 'staging', 'development, production, test'],
    ['NODE_ENV', 'Production', 'development, production, test'],
    ['BITCOIN_NETWORK', 'Testnet4', 'mainnet, testnet3, testnet4, signet, regtest, testnet'],
    ['BITCOIN_NETWORK', 'main', 'mainnet, testnet3, testnet4, signet, regtest, testnet'],
    ['ELECTRUM_PROTOCOL', 'tls', 'tcp, ssl'],
    ['LOG_LEVEL', 'warning', 'error, warn, info, debug, trace'],
  ])('rejects %s=%s and names the accepted values', async (name, value, accepted) => {
    process.env[name] = value;

    await expect(import('../../src/config')).rejects.toThrow(
      `Invalid ${name} "${value}": expected one of ${accepted}`,
    );
  });

  it('normalizes valid LOG_LEVEL values case-insensitively', async () => {
    process.env.LOG_LEVEL = 'DEBUG';
    expect((await loadConfig()).logging.level).toBe('debug');
  });

  it('keeps the defaults when the variables are unset or empty', async () => {
    delete process.env.NODE_ENV;
    process.env.BITCOIN_NETWORK = '';

    const config = await loadConfig();

    expect(config.nodeEnv).toBe('development');
    expect(config.bitcoin.network).toBe('mainnet');
    expect(config.bitcoin.electrum.protocol).toBe('ssl');
  });

  it('keeps the documented testnet alias for testnet3', async () => {
    process.env.BITCOIN_NETWORK = 'testnet';

    expect((await loadConfig()).bitcoin.network).toBe('testnet3');
  });

  it.each(['mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'] as const)(
    'accepts BITCOIN_NETWORK=%s',
    async (network) => {
      process.env.BITCOIN_NETWORK = network;

      expect((await loadConfig()).bitcoin.network).toBe(network);
    },
  );

  it.each(['tcp', 'ssl'] as const)('accepts ELECTRUM_PROTOCOL=%s', async (protocol) => {
    process.env.ELECTRUM_PROTOCOL = protocol;

    expect((await loadConfig()).bitcoin.electrum.protocol).toBe(protocol);
  });
});
