/**
 * Gateway Configuration Tests
 *
 * Tests the gateway configuration module including environment variable
 * parsing, validation, and default values.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('Gateway Config', () => {
  const originalEnv = process.env;
  const tempDirs: string[] = [];

  function writeTempConfigFile(fileName: string, contents: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'sanctuary-gateway-config-'));
    tempDirs.push(dir);
    const filePath = join(dir, fileName);
    writeFileSync(filePath, contents);
    return filePath;
  }

  beforeEach(() => {
    // Reset module cache
    vi.resetModules();
    // Clone the environment
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    vi.restoreAllMocks();
  });

  describe('config object', () => {
    describe('server config', () => {
      it('should use default port 4000', async () => {
        delete process.env.PORT;
        delete process.env.GATEWAY_PORT;
        const { config } = await import('../../src/config');
        expect(config.port).toBe(4000);
      });

      it('should parse PORT from environment', async () => {
        process.env.PORT = '4500';
        const { config } = await import('../../src/config');
        expect(config.port).toBe(4500);
      });

      it('should parse GATEWAY_PORT from environment', async () => {
        delete process.env.PORT;
        process.env.GATEWAY_PORT = '5000';
        const { config } = await import('../../src/config');
        expect(config.port).toBe(5000);
      });

      it('should prefer PORT over GATEWAY_PORT', async () => {
        process.env.PORT = '4500';
        process.env.GATEWAY_PORT = '5000';
        const { config } = await import('../../src/config');
        expect(config.port).toBe(4500);
      });

      it('should use default NODE_ENV as development', async () => {
        delete process.env.NODE_ENV;
        const { config } = await import('../../src/config');
        expect(config.nodeEnv).toBe('development');
      });

      it('should read NODE_ENV from environment', async () => {
        process.env.NODE_ENV = 'production';
        const { config } = await import('../../src/config');
        expect(config.nodeEnv).toBe('production');
      });
    });

    describe('TLS config', () => {
      it('should disable TLS by default', async () => {
        delete process.env.TLS_ENABLED;
        const { config } = await import('../../src/config');
        expect(config.tls.enabled).toBe(false);
      });

      it('should enable TLS when TLS_ENABLED is true', async () => {
        process.env.TLS_ENABLED = 'true';
        const { config } = await import('../../src/config');
        expect(config.tls.enabled).toBe(true);
      });

      it('should reject unrecognized boolean TLS_ENABLED values at startup', async () => {
        process.env.TLS_ENABLED = 'yes';
        await expect(import('../../src/config')).rejects.toThrow(/TLS_ENABLED/);
      });

      it('should reject unrecognized boolean GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP values at startup', async () => {
        process.env.GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP = 'yes';
        await expect(import('../../src/config')).rejects.toThrow(/GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP/);
      });

      it('should use default certificate path', async () => {
        delete process.env.TLS_CERT_PATH;
        const { config } = await import('../../src/config');
        expect(config.tls.certPath).toBe('/app/config/ssl/fullchain.pem');
      });

      it('should read TLS_CERT_PATH from environment', async () => {
        process.env.TLS_CERT_PATH = '/custom/cert.pem';
        const { config } = await import('../../src/config');
        expect(config.tls.certPath).toBe('/custom/cert.pem');
      });

      it('should use default key path', async () => {
        delete process.env.TLS_KEY_PATH;
        const { config } = await import('../../src/config');
        expect(config.tls.keyPath).toBe('/app/config/ssl/privkey.pem');
      });

      it('should read TLS_KEY_PATH from environment', async () => {
        process.env.TLS_KEY_PATH = '/custom/key.pem';
        const { config } = await import('../../src/config');
        expect(config.tls.keyPath).toBe('/custom/key.pem');
      });

      it('should have empty CA path by default', async () => {
        delete process.env.TLS_CA_PATH;
        const { config } = await import('../../src/config');
        expect(config.tls.caPath).toBe('');
      });

      it('should read TLS_CA_PATH from environment', async () => {
        process.env.TLS_CA_PATH = '/custom/ca.pem';
        const { config } = await import('../../src/config');
        expect(config.tls.caPath).toBe('/custom/ca.pem');
      });

      it('should use TLSv1.2 as default min version', async () => {
        delete process.env.TLS_MIN_VERSION;
        const { config } = await import('../../src/config');
        expect(config.tls.minVersion).toBe('TLSv1.2');
      });

      it('should read TLS_MIN_VERSION from environment', async () => {
        process.env.TLS_MIN_VERSION = 'TLSv1.3';
        const { config } = await import('../../src/config');
        expect(config.tls.minVersion).toBe('TLSv1.3');
      });
    });

    describe('backend config', () => {
      it('should use default backend URL', async () => {
        delete process.env.BACKEND_URL;
        const { config } = await import('../../src/config');
        expect(config.backendUrl).toBe('http://backend:3001');
      });

      it('should read BACKEND_URL from environment', async () => {
        process.env.BACKEND_URL = 'http://localhost:3001';
        const { config } = await import('../../src/config');
        expect(config.backendUrl).toBe('http://localhost:3001');
      });

      it('should use default backend WebSocket URL', async () => {
        delete process.env.BACKEND_WS_URL;
        const { config } = await import('../../src/config');
        expect(config.backendWsUrl).toBe('ws://backend:3001');
      });

      it('should read BACKEND_WS_URL from environment', async () => {
        process.env.BACKEND_WS_URL = 'ws://localhost:3001';
        const { config } = await import('../../src/config');
        expect(config.backendWsUrl).toBe('ws://localhost:3001');
      });
    });

    describe('JWT config', () => {
      it('should have empty JWT secret by default', async () => {
        delete process.env.JWT_SECRET;
        const { config } = await import('../../src/config');
        expect(config.jwtSecret).toBe('');
      });

      it('should read JWT_SECRET from environment', async () => {
        process.env.JWT_SECRET = 'my-super-secret-jwt-key';
        const { config } = await import('../../src/config');
        expect(config.jwtSecret).toBe('my-super-secret-jwt-key');
      });
    });

    describe('gateway secret', () => {
      it('should have empty gateway secret by default', async () => {
        delete process.env.GATEWAY_SECRET;
        const { config } = await import('../../src/config');
        expect(config.gatewaySecret).toBe('');
      });

      it('should read GATEWAY_SECRET from environment', async () => {
        process.env.GATEWAY_SECRET = 'my-gateway-secret-32-characters-long';
        const { config } = await import('../../src/config');
        expect(config.gatewaySecret).toBe('my-gateway-secret-32-characters-long');
      });
    });

    describe('CORS config', () => {
      it('should return empty array when CORS_ALLOWED_ORIGINS is not set', async () => {
        delete process.env.CORS_ALLOWED_ORIGINS;
        const { config } = await import('../../src/config');
        expect(config.corsAllowedOrigins).toEqual([]);
      });

      it('should parse comma-separated origins', async () => {
        process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000,https://app.example.com';
        const { config } = await import('../../src/config');
        expect(config.corsAllowedOrigins).toEqual(['http://localhost:3000', 'https://app.example.com']);
      });

      it('should trim whitespace from origins', async () => {
        process.env.CORS_ALLOWED_ORIGINS = ' http://a.com , http://b.com ';
        const { config } = await import('../../src/config');
        expect(config.corsAllowedOrigins).toEqual(['http://a.com', 'http://b.com']);
      });

      it('should filter empty origins', async () => {
        process.env.CORS_ALLOWED_ORIGINS = 'http://a.com,,http://b.com,';
        const { config } = await import('../../src/config');
        expect(config.corsAllowedOrigins).toEqual(['http://a.com', 'http://b.com']);
      });
    });

    describe('rate limit config', () => {
      it('should use default window of 60000ms (1 minute)', async () => {
        delete process.env.RATE_LIMIT_WINDOW_MS;
        const { config } = await import('../../src/config');
        expect(config.rateLimit.windowMs).toBe(60000);
      });

      it('should parse RATE_LIMIT_WINDOW_MS from environment', async () => {
        process.env.RATE_LIMIT_WINDOW_MS = '120000';
        const { config } = await import('../../src/config');
        expect(config.rateLimit.windowMs).toBe(120000);
      });

      it('should use default max requests of 60', async () => {
        delete process.env.RATE_LIMIT_MAX;
        delete process.env.RATE_LIMIT_MAX_REQUESTS;
        const { config } = await import('../../src/config');
        expect(config.rateLimit.maxRequests).toBe(60);
      });

      it('should parse RATE_LIMIT_MAX from environment', async () => {
        process.env.RATE_LIMIT_MAX = '100';
        const { config } = await import('../../src/config');
        expect(config.rateLimit.maxRequests).toBe(100);
      });

      it('should parse RATE_LIMIT_MAX_REQUESTS as a compatibility alias', async () => {
        delete process.env.RATE_LIMIT_MAX;
        process.env.RATE_LIMIT_MAX_REQUESTS = '75';
        const { config } = await import('../../src/config');
        expect(config.rateLimit.maxRequests).toBe(75);
      });

      it('should prefer RATE_LIMIT_MAX over RATE_LIMIT_MAX_REQUESTS when both are set', async () => {
        process.env.RATE_LIMIT_MAX = '100';
        process.env.RATE_LIMIT_MAX_REQUESTS = '75';
        const { config } = await import('../../src/config');
        expect(config.rateLimit.maxRequests).toBe(100);
      });

      it('does not configure an exponential backoff the limiter never enforced', async () => {
        const { config } = await import('../../src/config');
        expect(config.rateLimit).not.toHaveProperty('backoff');
      });
    });

    describe('FCM config', () => {
      it('should have empty FCM project ID by default', async () => {
        delete process.env.FCM_PROJECT_ID;
        delete process.env.FCM_SERVICE_ACCOUNT_PATH;
        const { config } = await import('../../src/config');
        expect(config.fcm.projectId).toBe('');
      });

      it('should read FCM_PROJECT_ID from environment', async () => {
        process.env.FCM_PROJECT_ID = 'my-firebase-project';
        const { config } = await import('../../src/config');
        expect(config.fcm.projectId).toBe('my-firebase-project');
      });

      it('should convert escaped newlines in FCM_PRIVATE_KEY', async () => {
        process.env.FCM_PRIVATE_KEY = 'line1\\nline2\\nline3';
        const { config } = await import('../../src/config');
        expect(config.fcm.privateKey).toBe('line1\nline2\nline3');
      });

      it('should read Firebase service account fields from a mounted JSON file', async () => {
        process.env.FCM_SERVICE_ACCOUNT_PATH = writeTempConfigFile(
          'fcm-service-account.json',
          JSON.stringify({
            project_id: 'file-project',
            private_key: 'file-line-1\nfile-line-2',
            client_email: 'fcm-file@example.test',
          })
        );
        const { config } = await import('../../src/config');
        expect(config.fcm).toEqual({
          projectId: 'file-project',
          privateKey: 'file-line-1\nfile-line-2',
          clientEmail: 'fcm-file@example.test',
        });
      });

      it('should prefer Firebase env fields over mounted service account fields', async () => {
        process.env.FCM_SERVICE_ACCOUNT_PATH = writeTempConfigFile(
          'fcm-service-account.json',
          JSON.stringify({
            project_id: 'file-project',
            private_key: 'file-private-key',
            client_email: 'fcm-file@example.test',
          })
        );
        process.env.FCM_PROJECT_ID = 'env-project';
        process.env.FCM_PRIVATE_KEY = 'env-line-1\\nenv-line-2';
        process.env.FCM_CLIENT_EMAIL = 'fcm-env@example.test';

        const { config } = await import('../../src/config');
        expect(config.fcm).toEqual({
          projectId: 'env-project',
          privateKey: 'env-line-1\nenv-line-2',
          clientEmail: 'fcm-env@example.test',
        });
      });

      it('should ignore malformed Firebase service account JSON', async () => {
        process.env.FCM_SERVICE_ACCOUNT_PATH = writeTempConfigFile('fcm-service-account.json', '{not-json');
        const { config } = await import('../../src/config');
        expect(config.fcm).toEqual({
          projectId: '',
          privateKey: '',
          clientEmail: '',
        });
      });

      it('should ignore non-string Firebase service account fields', async () => {
        process.env.FCM_SERVICE_ACCOUNT_PATH = writeTempConfigFile(
          'fcm-service-account.json',
          JSON.stringify({
            project_id: 123,
            private_key: null,
            client_email: false,
          })
        );
        const { config } = await import('../../src/config');
        expect(config.fcm).toEqual({
          projectId: '',
          privateKey: '',
          clientEmail: '',
        });
      });

      it('should ignore unreadable Firebase service account paths', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sanctuary-gateway-config-dir-'));
        tempDirs.push(dir);
        process.env.FCM_SERVICE_ACCOUNT_PATH = dir;
        const { config } = await import('../../src/config');
        expect(config.fcm).toEqual({
          projectId: '',
          privateKey: '',
          clientEmail: '',
        });
      });

      it('should have empty FCM client email by default', async () => {
        delete process.env.FCM_CLIENT_EMAIL;
        const { config } = await import('../../src/config');
        expect(config.fcm.clientEmail).toBe('');
      });
    });

    describe('APNs config', () => {
      it('should have empty APNs key ID by default', async () => {
        delete process.env.APNS_KEY_ID;
        const { config } = await import('../../src/config');
        expect(config.apns.keyId).toBe('');
      });

      it('should read APNS_KEY_ID from environment', async () => {
        process.env.APNS_KEY_ID = 'ABC123XYZ';
        const { config } = await import('../../src/config');
        expect(config.apns.keyId).toBe('ABC123XYZ');
      });

      it('should convert escaped newlines in APNS_PRIVATE_KEY', async () => {
        process.env.APNS_PRIVATE_KEY = 'line1\\nline2';
        const { config } = await import('../../src/config');
        expect(config.apns.privateKey).toBe('line1\nline2');
      });

      it('should read APNs private key from a mounted file', async () => {
        process.env.APNS_PRIVATE_KEY_PATH = writeTempConfigFile('apns-key.p8', 'file-line-1\nfile-line-2');
        const { config } = await import('../../src/config');
        expect(config.apns.privateKey).toBe('file-line-1\nfile-line-2');
      });

      it('should prefer APNs private key env over mounted file', async () => {
        process.env.APNS_PRIVATE_KEY_PATH = writeTempConfigFile('apns-key.p8', 'file-private-key');
        process.env.APNS_PRIVATE_KEY = 'env-line-1\\nenv-line-2';
        const { config } = await import('../../src/config');
        expect(config.apns.privateKey).toBe('env-line-1\nenv-line-2');
      });

      it('should use default bundle ID', async () => {
        delete process.env.APNS_BUNDLE_ID;
        const { config } = await import('../../src/config');
        expect(config.apns.bundleId).toBe('com.sanctuary.app');
      });

      it('should read APNS_BUNDLE_ID from environment', async () => {
        process.env.APNS_BUNDLE_ID = 'com.example.myapp';
        const { config } = await import('../../src/config');
        expect(config.apns.bundleId).toBe('com.example.myapp');
      });

      it('should default APNs production to false even when NODE_ENV is production', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.APNS_PRODUCTION;
        const { config } = await import('../../src/config');
        expect(config.apns.production).toBe(false);
      });

      it('should set APNs production from APNS_PRODUCTION=true', async () => {
        process.env.APNS_PRODUCTION = 'true';
        const { config } = await import('../../src/config');
        expect(config.apns.production).toBe(true);
      });

      it('should set APNs production from APNS_PRODUCTION=1', async () => {
        process.env.APNS_PRODUCTION = '1';
        const { config } = await import('../../src/config');
        expect(config.apns.production).toBe(true);
      });

      it('should trim and normalize APNS_PRODUCTION', async () => {
        process.env.APNS_PRODUCTION = ' TRUE ';
        const { config } = await import('../../src/config');
        expect(config.apns.production).toBe(true);
      });

      it('should set APNs production to false from APNS_PRODUCTION=false', async () => {
        process.env.APNS_PRODUCTION = 'false';
        const { config } = await import('../../src/config');
        expect(config.apns.production).toBe(false);
      });

      it.each(['yes', 'maybe', 'on'])('should reject unrecognized APNS_PRODUCTION=%s instead of silently defaulting to sandbox', async (value) => {
        process.env.APNS_PRODUCTION = value;
        await expect(import('../../src/config')).rejects.toThrow(/APNS_PRODUCTION/);
      });
    });

    describe('log level config', () => {
      it('should use default log level of info', async () => {
        delete process.env.LOG_LEVEL;
        const { config } = await import('../../src/config');
        expect(config.logLevel).toBe('info');
      });

      it('should read LOG_LEVEL from environment', async () => {
        process.env.LOG_LEVEL = 'debug';
        const { config } = await import('../../src/config');
        expect(config.logLevel).toBe('debug');
      });
    });

    describe('trust proxy config', () => {
      it('defaults TRUST_PROXY to false when unset or empty', async () => {
        delete process.env.TRUST_PROXY;
        let mod = await import('../../src/config');
        expect(mod.config.trustProxy).toBe(false);

        vi.resetModules();
        process.env.TRUST_PROXY = '   ';
        mod = await import('../../src/config');
        expect(mod.config.trustProxy).toBe(false);
      });

      it('parses boolean, numeric hop count, and CIDR/subnet TRUST_PROXY values', async () => {
        process.env.TRUST_PROXY = 'true';
        expect((await import('../../src/config')).config.trustProxy).toBe(true);

        vi.resetModules();
        process.env.TRUST_PROXY = 'false';
        expect((await import('../../src/config')).config.trustProxy).toBe(false);

        vi.resetModules();
        process.env.TRUST_PROXY = '1';
        expect((await import('../../src/config')).config.trustProxy).toBe(1);

        vi.resetModules();
        process.env.TRUST_PROXY = 'loopback, 10.0.0.0/8';
        expect((await import('../../src/config')).config.trustProxy).toBe('loopback, 10.0.0.0/8');
      });
    });

    describe('empty and whitespace numeric env handling', () => {
      it('treats empty/whitespace PORT and GATEWAY_PORT as unset and falls back to defaults', async () => {
        process.env.PORT = '   ';
        process.env.GATEWAY_PORT = '4600';
        expect((await import('../../src/config')).config.port).toBe(4600);

        vi.resetModules();
        process.env.PORT = '';
        process.env.GATEWAY_PORT = '  ';
        expect((await import('../../src/config')).config.port).toBe(4000);
      });

      it('treats empty/whitespace rate limit env vars as unset and falls back to defaults', async () => {
        process.env.RATE_LIMIT_WINDOW_MS = '  ';
        process.env.RATE_LIMIT_MAX = '';
        process.env.RATE_LIMIT_MAX_REQUESTS = '90';
        let mod = await import('../../src/config');
        expect(mod.config.rateLimit.windowMs).toBe(60000);
        expect(mod.config.rateLimit.maxRequests).toBe(90);

        vi.resetModules();
        process.env.RATE_LIMIT_MAX = ' ';
        process.env.RATE_LIMIT_MAX_REQUESTS = '';
        mod = await import('../../src/config');
        expect(mod.config.rateLimit.maxRequests).toBe(60);
      });
    });
  });

  describe('validateConfig', () => {
    let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
    let processExitSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    });

    it('should exit when JWT_SECRET is missing', async () => {
      delete process.env.JWT_SECRET;
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(consoleErrorSpy).toHaveBeenCalled();
    });

    it('should not exit when JWT_SECRET is provided', async () => {
      process.env.JWT_SECRET = 'my-secret';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).not.toHaveBeenCalled();
    });

    it('should warn when GATEWAY_SECRET is not set', async () => {
      process.env.JWT_SECRET = 'my-secret';
      delete process.env.GATEWAY_SECRET;
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(consoleWarnSpy).toHaveBeenCalled();
      const warnCall = consoleWarnSpy.mock.calls.flat().join(' ');
      expect(warnCall).toContain('GATEWAY_SECRET');
    });

    it('should warn when GATEWAY_SECRET is too short', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'short';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(consoleWarnSpy).toHaveBeenCalled();
      const warnCall = consoleWarnSpy.mock.calls.flat().join(' ');
      expect(warnCall).toContain('32 characters');
    });

    it('should not warn when GATEWAY_SECRET is long enough', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      const warnCalls = consoleWarnSpy.mock.calls.flat().join(' ');
      expect(warnCalls).not.toContain('GATEWAY_SECRET');
    });

    // Non-regression: NODE_ENV=prod used to pass as a non-production mode,
    // which skipped the production TLS requirement below.
    it.each([
      ['NODE_ENV', 'prod', 'development, production, test'],
      ['NODE_ENV', 'Production', 'development, production, test'],
      ['TLS_MIN_VERSION', 'TLSv1.1', 'TLSv1.2, TLSv1.3'],
    ])('should exit when %s=%s is not an accepted value', async (name, value, accepted) => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env[name] = value;
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).toContain(`Invalid ${name} "${value}": expected one of ${accepted}`);
    });

    it.each([
      ['NODE_ENV', 'test'],
      ['NODE_ENV', 'development'],
      ['TLS_MIN_VERSION', 'TLSv1.3'],
    ])('should accept %s=%s', async (name, value) => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env[name] = value;
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).not.toHaveBeenCalled();
    });

    it('should exit when TLS is disabled in production without the internal-only override', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.NODE_ENV = 'production';
      process.env.TLS_ENABLED = 'false';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).toContain('TLS is required in production');
    });

    it('should allow production HTTP only with the explicit internal-only override', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.NODE_ENV = 'production';
      process.env.TLS_ENABLED = 'false';
      process.env.GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP = 'true';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).not.toHaveBeenCalled();
      const warnCall = consoleWarnSpy.mock.calls.flat().join(' ');
      expect(warnCall).toContain('GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP=true');
    });

    it('should not warn about TLS in development', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.NODE_ENV = 'development';
      process.env.TLS_ENABLED = 'false';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      const warnCalls = consoleWarnSpy.mock.calls.flat().join(' ');
      expect(warnCalls).not.toContain('TLS');
    });

    it('should exit when TLS is enabled but cert/key paths are empty', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.TLS_ENABLED = 'true';
      const { config, validateConfig } = await import('../../src/config');

      // These are defaulted during parsing, so force the edge-case for validation branch coverage.
      config.tls.certPath = '';
      config.tls.keyPath = '';

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).toContain('TLS_CERT_PATH');
      expect(errorCall).toContain('TLS_KEY_PATH');
    });

    it('should exit when TLS is enabled but only certPath is missing', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.TLS_ENABLED = 'true';
      const { config, validateConfig } = await import('../../src/config');

      config.tls.certPath = '';
      config.tls.keyPath = '/valid/key.pem';

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).toContain('TLS_CERT_PATH');
      expect(errorCall).not.toContain('TLS_KEY_PATH');
    });

    it('should exit when TLS is enabled but only keyPath is missing', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.TLS_ENABLED = 'true';
      const { config, validateConfig } = await import('../../src/config');

      config.tls.certPath = '/valid/cert.pem';
      config.tls.keyPath = '';

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).not.toContain('TLS_CERT_PATH');
      expect(errorCall).toContain('TLS_KEY_PATH');
    });

    it('should pass validation when TLS is enabled with valid paths', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.TLS_ENABLED = 'true';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).not.toHaveBeenCalled();
    });

    it('should exit when PORT, RATE_LIMIT_WINDOW_MS, or RATE_LIMIT_MAX are not positive finite integers', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.PORT = 'not-a-port';
      process.env.RATE_LIMIT_WINDOW_MS = '0';
      process.env.RATE_LIMIT_MAX = '-5';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).toContain('PORT');
      expect(errorCall).toContain('RATE_LIMIT_WINDOW_MS');
      expect(errorCall).toContain('RATE_LIMIT_MAX');
    });

    it('should exit when PORT is outside valid TCP port range', async () => {
      process.env.JWT_SECRET = 'my-secret';
      process.env.GATEWAY_SECRET = 'this-is-a-32-character-secret!!!';
      process.env.PORT = '70000';
      const { validateConfig } = await import('../../src/config');

      validateConfig();

      expect(processExitSpy).toHaveBeenCalledWith(1);
      const errorCall = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(errorCall).toContain('PORT');
    });
  });
});
