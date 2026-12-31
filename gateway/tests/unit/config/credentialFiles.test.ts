/**
 * Push credential file tri-state.
 *
 * Non-regression: a missing file, a directory in place of the file (Docker
 * creates one when a bind-mount source path does not exist), an unreadable
 * file and malformed JSON all collapsed into "not configured". An operator
 * with a typo in the credential path saw the same quiet warning as one who
 * never configured push.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), statSync: vi.fn(actual.statSync) };
});

describe('push credential file status', () => {
  const originalEnv = process.env;
  let dir: string;

  async function loadEnv() {
    return import('../../../src/config/env');
  }

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(fs.readFileSync).mockImplementation(actual.readFileSync as never);
    vi.mocked(fs.statSync).mockImplementation(actual.statSync as never);
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.FCM_PROJECT_ID;
    delete process.env.FCM_PRIVATE_KEY;
    delete process.env.FCM_CLIENT_EMAIL;
    delete process.env.APNS_PRIVATE_KEY;
    dir = mkdtempSync(join(tmpdir(), 'sanctuary-gateway-credentials-'));
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  function file(name: string, contents: string): string {
    const filePath = join(dir, name);
    writeFileSync(filePath, contents);
    return filePath;
  }

  it('reports both providers absent before anything is read', async () => {
    const env = await loadEnv();
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'absent' },
      apns: { state: 'absent' },
    });
  });

  it('classifies a missing path as absent', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = join(dir, 'missing.json');
    process.env.APNS_PRIVATE_KEY_PATH = join(dir, 'missing.p8');
    const env = await loadEnv();
    env.getFcmConfig();
    expect(env.getApnsPrivateKey()).toBe('');
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'absent' },
      apns: { state: 'absent' },
    });
  });

  it('classifies an empty path as absent', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = '';
    process.env.APNS_PRIVATE_KEY_PATH = '';
    const env = await loadEnv();
    env.getFcmConfig();
    env.getApnsPrivateKey();
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'absent' },
      apns: { state: 'absent' },
    });
  });

  it('classifies the compose default /dev/null bind as absent', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = '/dev/null';
    process.env.APNS_PRIVATE_KEY_PATH = '/dev/null';
    const env = await loadEnv();
    env.getFcmConfig();
    env.getApnsPrivateKey();
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'absent' },
      apns: { state: 'absent' },
    });
  });

  it('classifies a directory in place of the file as invalid', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = dir;
    process.env.APNS_PRIVATE_KEY_PATH = dir;
    const env = await loadEnv();
    expect(env.getFcmConfig()).toEqual({ projectId: '', privateKey: '', clientEmail: '' });
    expect(env.getApnsPrivateKey()).toBe('');
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'invalid', reason: 'not_a_file' },
      apns: { state: 'invalid', reason: 'not_a_file' },
    });
  });

  it('classifies a file that cannot be read as invalid', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = file('fcm.json', '{}');
    process.env.APNS_PRIVATE_KEY_PATH = file('apns.p8', 'key');
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    const env = await loadEnv();
    expect(env.getFcmConfig()).toEqual({ projectId: '', privateKey: '', clientEmail: '' });
    expect(env.getApnsPrivateKey()).toBe('');
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'invalid', reason: 'unreadable' },
      apns: { state: 'invalid', reason: 'unreadable' },
    });
  });

  it('classifies a path that cannot be inspected as invalid', async () => {
    process.env.APNS_PRIVATE_KEY_PATH = file('apns.p8', 'key');
    vi.mocked(fs.statSync).mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    const env = await loadEnv();
    expect(env.getApnsPrivateKey()).toBe('');
    expect(env.getPushCredentialFileStatus().apns).toEqual({ state: 'invalid', reason: 'unreadable' });
  });

  it.each([
    ['unparsable JSON', '{not-json'],
    ['a JSON array', '[]'],
    ['a JSON scalar', '"service-account"'],
    ['JSON null', 'null'],
    ['an empty JSON object', '{}'],
    ['a JSON object missing required fields', JSON.stringify({ project_id: 'only-project' })],
  ])('classifies a service account holding %s as malformed', async (_label, contents) => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = file('fcm.json', contents);
    const env = await loadEnv();
    expect(env.getFcmConfig()).toEqual({ projectId: '', privateKey: '', clientEmail: '' });
    expect(env.getPushCredentialFileStatus().fcm).toEqual({ state: 'invalid', reason: 'malformed' });
  });

  it('classifies readable credentials as valid', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = file(
      'fcm.json',
      JSON.stringify({ project_id: 'p', private_key: 'k', client_email: 'e@example.test' }),
    );
    process.env.APNS_PRIVATE_KEY_PATH = file('apns.p8', 'file-key');
    const env = await loadEnv();
    env.getFcmConfig();
    expect(env.getApnsPrivateKey()).toBe('file-key');
    expect(env.getPushCredentialFileStatus()).toEqual({
      fcm: { state: 'valid' },
      apns: { state: 'valid' },
    });
  });

  it('classifies an empty regular file as absent', async () => {
    process.env.FCM_SERVICE_ACCOUNT_PATH = file('fcm.json', '  \n');
    const env = await loadEnv();
    env.getFcmConfig();
    expect(env.getPushCredentialFileStatus().fcm).toEqual({ state: 'absent' });
  });

  it('does not consult the FCM service account file when all FCM credentials come from the environment', async () => {
    process.env.FCM_PROJECT_ID = 'env-project';
    process.env.FCM_PRIVATE_KEY = 'env-key\\nline2';
    process.env.FCM_CLIENT_EMAIL = 'env@example.test';
    process.env.FCM_SERVICE_ACCOUNT_PATH = dir;
    const env = await loadEnv();
    expect(env.getFcmConfig()).toEqual({
      projectId: 'env-project',
      privateKey: 'env-key\nline2',
      clientEmail: 'env@example.test',
    });
    expect(env.getPushCredentialFileStatus().fcm).toEqual({ state: 'absent' });
  });

  it('falls back to the FCM service account file when only partial FCM env vars are provided', async () => {
    process.env.FCM_PROJECT_ID = 'env-project';
    process.env.FCM_SERVICE_ACCOUNT_PATH = file(
      'fcm.json',
      JSON.stringify({ project_id: 'file-p', private_key: 'file-k', client_email: 'file@example.test' }),
    );
    const env = await loadEnv();
    expect(env.getFcmConfig()).toEqual({
      projectId: 'env-project',
      privateKey: 'file-k',
      clientEmail: 'file@example.test',
    });
    expect(env.getPushCredentialFileStatus().fcm).toEqual({ state: 'valid' });
  });

  it('does not consult the APNs key file when the key comes from the environment', async () => {
    process.env.APNS_PRIVATE_KEY = 'env-key';
    process.env.APNS_PRIVATE_KEY_PATH = dir;
    const env = await loadEnv();
    expect(env.getApnsPrivateKey()).toBe('env-key');
    expect(env.getPushCredentialFileStatus().apns).toEqual({ state: 'absent' });
  });

  it('returns a copy so callers cannot rewrite the recorded status', async () => {
    const env = await loadEnv();
    env.getPushCredentialFileStatus().fcm.state = 'invalid';
    expect(env.getPushCredentialFileStatus().fcm).toEqual({ state: 'absent' });
  });
});
