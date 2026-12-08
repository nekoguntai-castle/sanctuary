import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  files: {
    fcm: { state: 'absent' } as { state: string; reason?: string },
    apns: { state: 'absent' } as { state: string; reason?: string },
  },
  config: {
    fcm: { projectId: '', privateKey: '', clientEmail: '' },
    apns: { keyId: '', teamId: '', privateKey: '' },
  },
  fcmAvailable: vi.fn(() => false),
  apnsAvailable: vi.fn(() => false),
}));

vi.mock('../../../../src/config', () => ({ config: mocks.config }));
vi.mock('../../../../src/config/env', () => ({
  getPushCredentialFileStatus: () => mocks.files,
}));
vi.mock('../../../../src/utils/logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../../src/services/push/fcm', () => ({ isFCMAvailable: mocks.fcmAvailable }));
vi.mock('../../../../src/services/push/apns', () => ({ isAPNsAvailable: mocks.apnsAvailable }));

import {
  getPushProviderStatus,
  reportInvalidPushCredentialFiles,
} from '../../../../src/services/push/readiness';

describe('push provider readiness', () => {
  beforeEach(() => {
    mocks.files.fcm = { state: 'absent' };
    mocks.files.apns = { state: 'absent' };
    mocks.config.fcm = { projectId: '', privateKey: '', clientEmail: '' };
    mocks.config.apns = { keyId: '', teamId: '', privateKey: '' };
    mocks.fcmAvailable.mockReturnValue(false);
    mocks.apnsAvailable.mockReturnValue(false);
  });

  it('reports unconfigured providers as absent', () => {
    expect(getPushProviderStatus()).toEqual({ fcm: { state: 'absent' }, apns: { state: 'absent' } });
  });

  it('reports initialised providers as valid', () => {
    mocks.fcmAvailable.mockReturnValue(true);
    mocks.apnsAvailable.mockReturnValue(true);
    expect(getPushProviderStatus()).toEqual({ fcm: { state: 'valid' }, apns: { state: 'valid' } });
  });

  it('reports an initialised provider as valid even when its unused file is invalid', () => {
    mocks.fcmAvailable.mockReturnValue(true);
    mocks.files.fcm = { state: 'invalid', reason: 'not_a_file' };
    expect(getPushProviderStatus().fcm).toEqual({ state: 'valid' });
  });

  it('carries the credential file reason for a provider that is not running', () => {
    mocks.files.fcm = { state: 'invalid', reason: 'not_a_file' };
    mocks.files.apns = { state: 'invalid', reason: 'unreadable' };
    expect(getPushProviderStatus()).toEqual({
      fcm: { state: 'invalid', reason: 'not_a_file' },
      apns: { state: 'invalid', reason: 'unreadable' },
    });
  });

  it('reports partial settings as incomplete', () => {
    mocks.config.fcm = { projectId: 'p', privateKey: '', clientEmail: '' };
    mocks.config.apns = { keyId: '', teamId: '', privateKey: 'key' };
    expect(getPushProviderStatus()).toEqual({
      fcm: { state: 'invalid', reason: 'incomplete' },
      apns: { state: 'invalid', reason: 'incomplete' },
    });
  });

  it('reports complete settings the SDK rejected as init_failed', () => {
    mocks.config.fcm = { projectId: 'p', privateKey: 'k', clientEmail: 'e' };
    mocks.config.apns = { keyId: 'k', teamId: 't', privateKey: 'key' };
    expect(getPushProviderStatus()).toEqual({
      fcm: { state: 'invalid', reason: 'init_failed' },
      apns: { state: 'invalid', reason: 'init_failed' },
    });
  });

  it('logs at error for each invalid credential file, without the path', () => {
    mocks.files.fcm = { state: 'invalid', reason: 'not_a_file' };
    mocks.files.apns = { state: 'invalid', reason: 'malformed' };

    reportInvalidPushCredentialFiles();

    expect(mocks.logger.error).toHaveBeenCalledTimes(2);
    expect(mocks.logger.error).toHaveBeenCalledWith('Push credential file is present but invalid', {
      provider: 'fcm',
      reason: 'not_a_file',
      hint: expect.stringContaining('directory'),
    });
    expect(mocks.logger.error).toHaveBeenCalledWith('Push credential file is present but invalid', {
      provider: 'apns',
      reason: 'malformed',
      hint: expect.any(String),
    });
  });

  it('stays quiet for absent and valid credential files', () => {
    mocks.files.apns = { state: 'valid' };
    reportInvalidPushCredentialFiles();
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('stays quiet for an invalid status that carries no reason', () => {
    mocks.files.fcm = { state: 'invalid' };
    reportInvalidPushCredentialFiles();
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });
});
