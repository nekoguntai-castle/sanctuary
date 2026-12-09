import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  snapshot: vi.fn(),
  updateAtomically: vi.fn(),
  set: vi.fn(),
  encrypt: vi.fn((value: string) => `enc:${value}`),
  isEncrypted: vi.fn((value: string) => value.startsWith('enc:')),
  clearTransporterCache: vi.fn(),
  forceSyncConfig: vi.fn(async () => true),
}));

vi.mock('../../../src/repositories', () => ({
  systemSettingRepository: {
    getAll: mocks.getAll,
    updateAtomically: mocks.updateAtomically,
    set: mocks.set,
  },
}));

vi.mock('../../../src/utils/encryption', () => ({
  encrypt: mocks.encrypt,
  isEncrypted: mocks.isEncrypted,
}));

vi.mock('../../../src/services/email', () => ({
  clearTransporterCache: mocks.clearTransporterCache,
}));

vi.mock('../../../src/services/ai/config', () => ({
  AI_CONFIG_SETTING_KEYS: ['aiEnabled', 'aiEndpoint', 'aiModel', 'aiProviderProfiles', 'aiActiveProviderProfileId', 'aiProviderCredentials'],
  forceSyncConfig: mocks.forceSyncConfig,
}));

const loadService = async () => {
  vi.resetModules();
  return import('../../../src/services/adminSettingsService');
};

describe('adminSettingsService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.encrypt.mockImplementation((value: string) => `enc:${value}`);
    mocks.isEncrypted.mockImplementation((value: string) => value.startsWith('enc:'));
    mocks.snapshot.mockResolvedValue([]);
    mocks.set.mockResolvedValue(undefined);
    mocks.updateAtomically.mockImplementation(async derive => {
      const rows = derive(await mocks.snapshot());
      for (const { key, value } of rows) await mocks.set(key, value);
      return await mocks.getAll() ?? rows;
    });
  });

  it('builds admin settings with defaults, stored values, and SMTP password redaction', async () => {
    const { buildAdminSettingsResponse } = await loadService();

    const response = buildAdminSettingsResponse([
      { key: 'registrationEnabled', value: 'true' },
      { key: 'smtp.host', value: '"smtp.example.com"' },
      { key: 'smtp.fromAddress', value: '"noreply@example.com"' },
      { key: 'smtp.password', value: '"secret"' },
    ]);

    expect(response.registrationEnabled).toBe(true);
    expect(response.confirmationThreshold).toBeDefined();
    expect(response['smtp.configured']).toBe(true);
    expect(response['smtp.password']).toBeUndefined();
  });

  it('builds typed AI provider profile settings from stored profile state', async () => {
    const { buildAdminSettingsResponse } = await loadService();

    const response = buildAdminSettingsResponse([
      { key: 'aiEndpoint', value: '"http://legacy-ollama:11434"' },
      { key: 'aiModel', value: '"legacy-model"' },
      { key: 'aiActiveProviderProfileId', value: '"lan-ollama"' },
      {
        key: 'aiProviderProfiles',
        value: JSON.stringify([
          {
            id: 'lan-ollama',
            name: 'LAN Ollama',
            providerType: 'ollama',
            endpoint: 'http://lan-llm:11434',
            model: 'llama3.2:3b',
            capabilities: { chat: true, toolCalls: false, strictJson: true },
          },
        ]),
      },
    ]);

    expect(response.aiActiveProviderProfileId).toBe('lan-ollama');
    expect(response.aiEndpoint).toBe('http://lan-llm:11434');
    expect(response.aiModel).toBe('llama3.2:3b');
    expect(response.aiActiveProviderProfile).toMatchObject({
      id: 'lan-ollama',
      providerType: 'ollama',
    });
  });

  it('redacts stored AI provider credentials from admin settings responses', async () => {
    const { buildAdminSettingsResponse } = await loadService();

    const response = buildAdminSettingsResponse([
      {
        key: 'aiProviderProfiles',
        value: JSON.stringify([
          {
            id: 'lan-ollama',
            name: 'LAN Ollama',
            providerType: 'ollama',
            endpoint: 'http://lan-llm:11434',
            model: 'llama3.2:3b',
            capabilities: { chat: true, toolCalls: false, strictJson: true },
          },
        ]),
      },
      {
        key: 'aiProviderCredentials',
        value: JSON.stringify({
          'lan-ollama': {
            type: 'api-key',
            encryptedApiKey: 'enc:provider-secret',
            configuredAt: '2026-04-26T00:00:00.000Z',
          },
        }),
      },
    ]);

    expect(response.aiProviderCredentials).toBeUndefined();
    expect(response.aiActiveProviderProfile).toMatchObject({
      id: 'lan-ollama',
      credentialState: {
        type: 'api-key',
        configured: true,
        needsReview: false,
      },
    });
    expect(JSON.stringify(response)).not.toContain('provider-secret');
  });


  it('encrypts plaintext SMTP passwords, clears email transport cache, and returns sanitized settings', async () => {
    mocks.getAll.mockResolvedValueOnce([
      { key: 'smtp.host', value: '"smtp.example.com"' },
      { key: 'smtp.fromAddress', value: '"noreply@example.com"' },
      { key: 'smtp.password', value: '"enc:new-secret"' },
    ]);
    const { updateAdminSettings } = await loadService();

    const response = await updateAdminSettings({
      'smtp.host': 'smtp.example.com',
      'smtp.fromAddress': 'noreply@example.com',
      'smtp.password': 'new-secret',
    });

    expect(mocks.isEncrypted).toHaveBeenCalledWith('new-secret');
    expect(mocks.encrypt).toHaveBeenCalledWith('new-secret');
    expect(mocks.set).toHaveBeenCalledWith('smtp.password', JSON.stringify('enc:new-secret'));
    expect(mocks.clearTransporterCache).toHaveBeenCalledTimes(1);
    expect(response['smtp.configured']).toBe(true);
    expect(response['smtp.password']).toBeUndefined();
  });

  it('does not persist derived active AI provider profile objects from update payloads', async () => {
    mocks.getAll.mockResolvedValueOnce([]);
    const { updateAdminSettings } = await loadService();

    await updateAdminSettings({
      registrationEnabled: true,
      aiActiveProviderProfile: {
        id: 'derived-profile',
        name: 'Derived Profile',
      },
    });

    expect(mocks.set).toHaveBeenCalledWith('registrationEnabled', JSON.stringify(true));
    expect(mocks.set).not.toHaveBeenCalledWith('aiActiveProviderProfile', expect.any(String));
  });

  it('persists encrypted AI provider credentials from write-only update payloads', async () => {
    mocks.snapshot.mockResolvedValueOnce([
      {
        key: 'aiProviderProfiles',
        value: JSON.stringify([
          {
            id: 'lan-ollama',
            name: 'LAN Ollama',
            providerType: 'ollama',
            endpoint: 'http://lan-llm:11434',
            model: 'llama3.2:3b',
            capabilities: { chat: true, toolCalls: false, strictJson: true },
          },
        ]),
      },
    ]);
    mocks.getAll.mockResolvedValueOnce([]);
    const { updateAdminSettings } = await loadService();

    await updateAdminSettings({
      aiProviderCredentialUpdates: [{ profileId: 'lan-ollama', apiKey: 'provider-secret' }],
    });

    expect(mocks.encrypt).toHaveBeenCalledWith('provider-secret');
    expect(mocks.set).toHaveBeenCalledWith(
      'aiProviderCredentials',
      expect.stringContaining('enc:provider-secret'),
    );
    expect(mocks.set).not.toHaveBeenCalledWith('aiProviderCredentialUpdates', expect.any(String));
  });

  it('preserves existing stored provider credentials when editing the active endpoint', async () => {
    mocks.snapshot.mockResolvedValueOnce([
      {
        key: 'aiProviderProfiles',
        value: JSON.stringify([
          {
            id: 'lan-ollama',
            name: 'LAN Ollama',
            providerType: 'ollama',
            endpoint: 'http://lan-llm:11434',
            model: 'llama3.2:3b',
            capabilities: { chat: true, toolCalls: false, strictJson: true },
          },
        ]),
      },
      {
        key: 'aiProviderCredentials',
        value: JSON.stringify({
          'lan-ollama': { type: 'api-key', encryptedApiKey: 'enc:existing-secret' },
        }),
      },
    ]);
    mocks.getAll.mockResolvedValueOnce([]);
    const { updateAdminSettings } = await loadService();

    await updateAdminSettings({ aiEndpoint: 'http://new-lan-llm:11434' });

    expect(mocks.set).toHaveBeenCalledWith(
      'aiProviderCredentials',
      JSON.stringify({
        'lan-ollama': { type: 'api-key', encryptedApiKey: 'enc:existing-secret' },
      }),
    );
  });

  it('rejects deep confirmation thresholds lower than confirmation thresholds', async () => {
    mocks.snapshot.mockResolvedValueOnce([
      { key: 'confirmationThreshold', value: '3' },
      { key: 'deepConfirmationThreshold', value: '6' },
    ]);
    const { updateAdminSettings } = await loadService();

    await expect(updateAdminSettings({
      confirmationThreshold: 6,
      deepConfirmationThreshold: 2,
    })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Deep confirmation threshold must be greater than or equal to confirmation threshold',
    });

    expect(mocks.set).not.toHaveBeenCalled();
  });

  it.each([0, 10_001, 1.5, 'not-a-number'])(
    'rejects an unsafe dust threshold: %s',
    async (dustThreshold) => {
      const { updateAdminSettings } = await loadService();
      await expect(updateAdminSettings({ dustThreshold })).rejects.toMatchObject({
        statusCode: 400,
        message: 'Dust threshold must be an integer between 1 and 10000',
      });
      expect(mocks.set).not.toHaveBeenCalled();
    },
  );

  it.each([1, 10_000])('accepts the inclusive dust threshold boundary: %s', async (dustThreshold) => {
    mocks.getAll.mockResolvedValueOnce([{ key: 'dustThreshold', value: String(dustThreshold) }]);
    const { updateAdminSettings } = await loadService();

    await expect(updateAdminSettings({ dustThreshold })).resolves.toMatchObject({ dustThreshold });
    expect(mocks.set).toHaveBeenCalledWith('dustThreshold', JSON.stringify(dustThreshold));
  });

  it('rejects attempts to overwrite operational runtime metadata', async () => {
    const { updateAdminSettings } = await loadService();

    await expect(updateAdminSettings({
      'operational.feature-runtime.generation': 0,
    })).rejects.toMatchObject({
      statusCode: 400,
      message: "System setting 'operational.feature-runtime.generation' is managed by the runtime",
    });
    expect(mocks.set).not.toHaveBeenCalled();
  });
  it('rejects an attempt to write the encryption key check value through the admin API', async () => {
    const { updateAdminSettings } = await loadService();

    await expect(updateAdminSettings({
      'operational.encryption.key-check.v1': `v1:${'0'.repeat(64)}`,
    })).rejects.toMatchObject({
      statusCode: 400,
      message: "System setting 'operational.encryption.key-check.v1' is managed by the runtime",
    });
    expect(mocks.set).not.toHaveBeenCalled();
  });

  // Regression: saving AI settings never pushed to the shared LLM egress
  // proxy, so a disable left the endpoint and credential live in the proxy and
  // other processes could keep a stale provider for minutes.
  it('pushes the saved AI config to the LLM egress proxy', async () => {
    const { updateAdminSettings } = await loadService();
    mocks.getAll.mockResolvedValue([]);

    await updateAdminSettings({ aiEnabled: false });

    expect(mocks.forceSyncConfig).toHaveBeenCalledTimes(1);
  });

  it('still saves when the post-save AI config push fails', async () => {
    const { updateAdminSettings } = await loadService();
    mocks.getAll.mockResolvedValue([]);
    mocks.forceSyncConfig.mockResolvedValueOnce(false);

    await expect(updateAdminSettings({ aiModel: 'llama3.2' })).resolves.toBeDefined();
  });

  it('does not push to the LLM egress proxy for unrelated settings', async () => {
    const { updateAdminSettings } = await loadService();
    mocks.getAll.mockResolvedValue([]);

    await updateAdminSettings({ registrationEnabled: true });

    expect(mocks.forceSyncConfig).not.toHaveBeenCalled();
  });
});
