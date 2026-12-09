import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getParsed: vi.fn(),
  findByKeys: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/repositories', () => ({
  systemSettingRepository: {
    getParsed: mocks.getParsed,
    findByKeys: mocks.findByKeys,
  },
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() }),
}));

import {
  SYSTEM_SETTINGS,
  assertValidAdminSettingsUpdate,
  findInvalidStoredSettings,
  getSetting,
  warnInvalidStoredSettings,
} from '../../../src/services/systemSettingsRegistry';
import {
  DEFAULT_CONFIRMATION_THRESHOLD,
  DEFAULT_DEEP_CONFIRMATION_THRESHOLD,
  DEFAULT_DRAFT_EXPIRATION_DAYS,
  DEFAULT_DUST_THRESHOLD,
} from '../../../src/constants';

const validProfile = {
  id: 'lan-ollama',
  name: 'LAN Ollama',
  providerType: 'ollama',
  endpoint: 'http://lan-llm:11434',
  model: 'llama3.2:3b',
  capabilities: { chat: true, toolCalls: false, strictJson: true },
};

describe('systemSettingsRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('assertValidAdminSettingsUpdate', () => {
    it.each([
      [{ confirmationThreshold: '3' }, 'Confirmation threshold must be an integer between 1 and 1000'],
      [{ confirmationThreshold: 0 }, 'Confirmation threshold must be an integer between 1 and 1000'],
      [{ confirmationThreshold: 1001 }, 'Confirmation threshold must be an integer between 1 and 1000'],
      [{ confirmationThreshold: null }, 'Confirmation threshold must be an integer between 1 and 1000'],
      [{ deepConfirmationThreshold: 1.5 }, 'Deep confirmation threshold must be an integer between 1 and 1000'],
      [{ dustThreshold: 10_001 }, 'Dust threshold must be an integer between 1 and 10000'],
      [{ draftExpirationDays: 0 }, 'Draft expiration days must be an integer between 1 and 3650'],
      [{ 'email.tokenExpiryHours': '24' }, 'Email token expiry hours must be an integer between 1 and 8760'],
      [{ 'email.verificationRequired': 'true' }, 'email.verificationRequired must be true or false'],
      [{ 'smtp.secure': 'false' }, 'smtp.secure must be true or false'],
      [{ 'smtp.port': 70_000 }, 'SMTP port must be an integer between 1 and 65535'],
      [{ 'smtp.host': 'h'.repeat(256) }, 'smtp.host must be a string of at most 255 characters'],
      [{ aiModel: 7 }, 'aiModel must be a string of at most 200 characters'],
      [{ aiActiveProviderProfileId: '' }, 'aiActiveProviderProfileId must be a string of 1 to 100 characters'],
      [{ aiProviderProfiles: [] }, 'AI provider profiles must be a non-empty array of valid profiles'],
      [{ aiProviderProfiles: 'nope' }, 'AI provider profiles must be a non-empty array of valid profiles'],
      [{ toString: 'x' }, "Unknown system setting 'toString'"],
      [{ 'operational.anything': 1 }, "Unknown system setting 'operational.anything'"],
    ])('rejects %j', (updates, message) => {
      let thrown: unknown;
      try {
        assertValidAdminSettingsUpdate(updates);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({ statusCode: 400, message });
    });

    it('reports every problem in one error', () => {
      expect(() => assertValidAdminSettingsUpdate({ registrationEnabled: 'yes', bogus: 1 })).toThrow(
        "registrationEnabled must be true or false; Unknown system setting 'bogus'",
      );
    });

    it('accepts every registered key with a correctly typed value', () => {
      const updates: Record<keyof typeof SYSTEM_SETTINGS, unknown> = {
        registrationEnabled: true,
        confirmationThreshold: 1,
        deepConfirmationThreshold: 1000,
        dustThreshold: 546,
        draftExpirationDays: 7,
        aiEnabled: false,
        aiEndpoint: '',
        aiModel: 'llama3.2:3b',
        aiProviderProfiles: [validProfile],
        aiActiveProviderProfileId: 'lan-ollama',
        'email.verificationRequired': false,
        'email.tokenExpiryHours': 24,
        'server.name': 'My Sanctuary',
        'smtp.host': 'smtp.example.com',
        'smtp.port': 587,
        'smtp.secure': true,
        'smtp.user': '',
        'smtp.password': 'secret',
        'smtp.fromAddress': 'noreply@example.com',
        'smtp.fromName': 'Sanctuary',
      };

      expect(() => assertValidAdminSettingsUpdate(updates)).not.toThrow();
    });

    it('passes through the write-only credential updates and the echoed derived profile', () => {
      expect(() => assertValidAdminSettingsUpdate({
        aiProviderCredentialUpdates: [{ profileId: 'lan-ollama', apiKey: 'secret' }],
        aiActiveProviderProfile: validProfile,
      })).not.toThrow();
    });
  });

  describe('getSetting', () => {
    it.each([
      ['confirmationThreshold', DEFAULT_CONFIRMATION_THRESHOLD],
      ['deepConfirmationThreshold', DEFAULT_DEEP_CONFIRMATION_THRESHOLD],
      ['dustThreshold', DEFAULT_DUST_THRESHOLD],
      ['draftExpirationDays', DEFAULT_DRAFT_EXPIRATION_DAYS],
      ['registrationEnabled', false],
    ] as const)('reads %s with the registry schema and default', async (key, defaultValue) => {
      mocks.getParsed.mockResolvedValue(defaultValue);

      await expect(getSetting(key)).resolves.toBe(defaultValue);

      expect(mocks.getParsed).toHaveBeenCalledWith(key, SYSTEM_SETTINGS[key].schema, defaultValue);
    });
  });

  describe('stored settings check', () => {
    it('queries only the registered keys, once', async () => {
      mocks.findByKeys.mockResolvedValue([]);

      await expect(findInvalidStoredSettings()).resolves.toEqual([]);

      expect(mocks.findByKeys).toHaveBeenCalledTimes(1);
      expect(mocks.findByKeys).toHaveBeenCalledWith(Object.keys(SYSTEM_SETTINGS));
    });

    it('accepts rows as the admin writer and legacy writers store them', async () => {
      mocks.findByKeys.mockResolvedValue([
        { key: 'confirmationThreshold', value: '3' },
        { key: 'registrationEnabled', value: 'true' },
        { key: 'smtp.host', value: '"smtp.example.com"' },
        // Legacy rows hold strings raw (unquoted).
        { key: 'smtp.fromName', value: 'Sanctuary' },
        // Ciphertext is longer than the input limit and is not validated.
        { key: 'smtp.password', value: JSON.stringify('x'.repeat(4096)) },
        { key: 'aiProviderProfiles', value: JSON.stringify([validProfile]) },
      ]);

      await expect(findInvalidStoredSettings()).resolves.toEqual([]);
    });

    // Non-regression: a string threshold stored before update validation
    // existed read as the default with nothing telling the operator.
    it('reports stored rows that fail their schema, sorted, ignoring unregistered rows', async () => {
      mocks.findByKeys.mockResolvedValue([
        { key: 'email.verificationRequired', value: '"true"' },
        { key: 'confirmationThreshold', value: '"3"' },
        { key: 'deepConfirmationThreshold', value: '0' },
        { key: 'dustThreshold', value: 'not json' },
        { key: 'draftExpirationDays', value: '7' },
        { key: 'operational.unrelated', value: 'not json' },
      ]);

      await expect(findInvalidStoredSettings()).resolves.toEqual([
        'confirmationThreshold',
        'deepConfirmationThreshold',
        'dustThreshold',
        'email.verificationRequired',
      ]);
    });

    it('warns once with the invalid keys and never the values', async () => {
      mocks.findByKeys.mockResolvedValue([
        { key: 'confirmationThreshold', value: '"3"' },
        { key: 'smtp.port', value: '"secret-looking-value"' },
      ]);

      await warnInvalidStoredSettings();

      expect(mocks.warn).toHaveBeenCalledTimes(1);
      expect(mocks.warn).toHaveBeenCalledWith(
        expect.stringContaining('Stored system settings fail validation'),
        { keys: ['confirmationThreshold', 'smtp.port'] },
      );
      expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('secret-looking-value');
    });

    it('stays silent when every stored row is valid', async () => {
      mocks.findByKeys.mockResolvedValue([{ key: 'confirmationThreshold', value: '2' }]);

      await warnInvalidStoredSettings();

      expect(mocks.warn).not.toHaveBeenCalled();
    });

    it('is non-fatal when the query fails', async () => {
      mocks.findByKeys.mockRejectedValue(new Error('db down'));

      await expect(warnInvalidStoredSettings()).resolves.toBeUndefined();

      expect(mocks.warn).toHaveBeenCalledWith('Could not check stored system settings', { error: 'db down' });
    });
  });
});
