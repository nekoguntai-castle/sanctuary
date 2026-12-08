import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { logger, store } = vi.hoisted(() => {
  const state = { value: null as string | null, secrets: [] as string[] };
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    store: {
      state,
      // In-memory stand-in for the unique system_settings row.
      readStoredValue: vi.fn(async () => state.value),
      insertIfAbsent: vi.fn(async (value: string) => {
        if (state.value !== null) return false;
        state.value = value;
        return true;
      }),
      replaceIfUnchanged: vi.fn(async (expected: string, next: string) => {
        if (state.value !== expected) return false;
        state.value = next;
        return true;
      }),
      sampleStoredSecrets: vi.fn(async () => state.secrets),
    },
  };
});

vi.mock('../../../src/utils/logger', () => ({ createLogger: () => logger }));
vi.mock('../../../src/repositories/encryptionKeyCheckRepository', () => ({
  encryptionKeyCheckRepository: store,
}));

import {
  __testOnlyResetEncryptionKeyBinding,
  ENCRYPTION_KEY_RECOVERY_DOC,
  EncryptionKeyMismatchError,
  getEncryptionKeyBindingStatus,
  verifyEncryptionKeyBinding,
} from '../../../src/services/encryptionKeyBinding';
import {
  encrypt,
  encryptionKeyCheckFingerprint,
  getEncryptionKeyCheckValue,
} from '../../../src/utils/encryption';

const ACCEPT_ENV = 'SANCTUARY_ACCEPT_ENCRYPTION_KEY_CHANGE';
const OTHER_KEY_VALUE = `v1:${'5'.repeat(64)}`;

/** A value with exactly the shape encrypt() writes, under an unknown key. */
function foreignCiphertext(): string {
  return [16, 16, 24].map(size => crypto.randomBytes(size).toString('base64')).join(':');
}

function loggedText(): string {
  return JSON.stringify(
    [logger.info, logger.warn, logger.error].flatMap(method => method.mock.calls),
  );
}

async function expectRefusal(): Promise<EncryptionKeyMismatchError> {
  const error = await verifyEncryptionKeyBinding().then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(EncryptionKeyMismatchError);
  return error as EncryptionKeyMismatchError;
}

describe('encryptionKeyBinding', () => {
  let current: string;
  let fingerprint: string;

  beforeEach(() => {
    vi.clearAllMocks();
    store.state.value = null;
    store.state.secrets = [];
    delete process.env[ACCEPT_ENV];
    __testOnlyResetEncryptionKeyBinding();
    current = getEncryptionKeyCheckValue();
    fingerprint = encryptionKeyCheckFingerprint(current);
  });

  afterEach(() => {
    delete process.env[ACCEPT_ENV];
  });

  it('reports unchecked before startup has verified the key', () => {
    expect(getEncryptionKeyBindingStatus()).toEqual({ ok: false, state: 'unchecked' });
  });

  describe('first boot', () => {
    it('stores the check value when the database has none', async () => {
      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(current);
      expect(store.insertIfAbsent).toHaveBeenCalledExactlyOnceWith(current);
      expect(getEncryptionKeyBindingStatus()).toEqual({ ok: true, state: 'verified' });
      expect(logger.info).toHaveBeenCalledWith(
        'Bound this database to the configured encryption key',
        { configuredKeyFingerprint: fingerprint },
      );
    });

    it('converges when backend, worker and MCP boot together', async () => {
      await Promise.all([
        verifyEncryptionKeyBinding(),
        verifyEncryptionKeyBinding(),
        verifyEncryptionKeyBinding(),
      ]);

      expect(store.state.value).toBe(current);
      const wrote = await Promise.all(store.insertIfAbsent.mock.results.map(result => result.value));
      expect(wrote.filter(Boolean)).toHaveLength(1);
      expect(store.replaceIfUnchanged).not.toHaveBeenCalled();
      expect(getEncryptionKeyBindingStatus().ok).toBe(true);
    });

    it('verifies against the value another process stored first', async () => {
      store.insertIfAbsent.mockImplementationOnce(async () => {
        store.state.value = current;
        return false;
      });

      await verifyEncryptionKeyBinding();

      expect(getEncryptionKeyBindingStatus().ok).toBe(true);
      expect(logger.info).not.toHaveBeenCalledWith(
        'Bound this database to the configured encryption key',
        expect.anything(),
      );
    });

    it('fails closed when a process with a different key stored its value first', async () => {
      store.insertIfAbsent.mockImplementationOnce(async () => {
        store.state.value = OTHER_KEY_VALUE;
        return false;
      });

      const error = await expectRefusal();

      expect(error.reason).toBe('stored-check-value');
      expect(store.state.value).toBe(OTHER_KEY_VALUE);
    });

    it('fails when the value cannot be stored at all', async () => {
      store.insertIfAbsent.mockResolvedValueOnce(false);

      await expect(verifyEncryptionKeyBinding()).rejects.toThrow(
        'Encryption key check value could not be stored',
      );
      expect(getEncryptionKeyBindingStatus().ok).toBe(false);
    });
  });

  describe('adoption guard', () => {
    it('adopts when the database holds no encrypted secrets', async () => {
      await verifyEncryptionKeyBinding();
      expect(store.sampleStoredSecrets).toHaveBeenCalledOnce();
      expect(store.state.value).toBe(current);
    });

    it('adopts when existing ciphertext decrypts', async () => {
      store.state.secrets = [encrypt('JBSWY3DPEHPK3PXP')];
      await verifyEncryptionKeyBinding();
      expect(store.state.value).toBe(current);
    });

    it('refuses to adopt when existing ciphertext cannot be decrypted', async () => {
      store.state.secrets = [foreignCiphertext(), foreignCiphertext()];

      const error = await expectRefusal();

      expect(error.reason).toBe('existing-ciphertext');
      expect(error.message).toContain('ENCRYPTION_KEY');
      expect(error.message).toContain('ENCRYPTION_SALT');
      expect(store.insertIfAbsent).not.toHaveBeenCalled();
      expect(store.state.value).toBeNull();
      expect(getEncryptionKeyBindingStatus().ok).toBe(false);
    });

    it.each([
      ['a legacy plaintext TOTP secret', 'JBSWY3DPEHPK3PXP'],
      ['an empty value', ''],
      ['a plaintext value with two colons', 'abc:def:ghi'],
      ['base64-looking parts of the wrong length', 'YWJj:ZGVm:Z2hp'],
    ])('ignores %s', async (_label, value) => {
      store.state.secrets = [value];
      await verifyEncryptionKeyBinding();
      expect(store.state.value).toBe(current);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('adopts with a warning when only some ciphertext is undecryptable', async () => {
      store.state.secrets = [foreignCiphertext(), encrypt('JBSWY3DPEHPK3PXP')];

      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(current);
      expect(logger.warn).toHaveBeenCalledWith(
        'Some stored secrets do not decrypt under the configured encryption key',
        { undecryptable: 1, decryptable: 1 },
      );
    });

    it('adopts an undecryptable database only on explicit operator acceptance', async () => {
      store.state.secrets = [foreignCiphertext()];
      process.env[ACCEPT_ENV] = fingerprint;

      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(current);
      expect(logger.warn).toHaveBeenCalledWith(
        'Operator accepted the configured encryption key for a database whose stored secrets it cannot decrypt',
        { configuredKeyFingerprint: fingerprint, undecryptable: 1 },
      );
    });

    it('does not run once a value is stored', async () => {
      store.state.value = current;
      store.state.secrets = [foreignCiphertext()];

      await verifyEncryptionKeyBinding();

      expect(store.sampleStoredSecrets).not.toHaveBeenCalled();
    });
  });

  describe('later boots', () => {
    it('passes without writing when the stored value matches', async () => {
      store.state.value = current;

      await verifyEncryptionKeyBinding();

      expect(store.insertIfAbsent).not.toHaveBeenCalled();
      expect(store.replaceIfUnchanged).not.toHaveBeenCalled();
      expect(getEncryptionKeyBindingStatus()).toEqual({ ok: true, state: 'verified' });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('refuses to start with an actionable error when the stored value differs', async () => {
      store.state.value = OTHER_KEY_VALUE;

      const error = await expectRefusal();

      expect(error.reason).toBe('stored-check-value');
      expect(error.name).toBe('EncryptionKeyMismatchError');
      for (const expected of [
        'ENCRYPTION_KEY',
        'ENCRYPTION_SALT',
        'SANCTUARY_ENV_FILE',
        '~/.config/sanctuary/sanctuary.env',
        `${ACCEPT_ENV}=${fingerprint}`,
        ENCRYPTION_KEY_RECOVERY_DOC,
      ]) {
        expect(error.message).toContain(expected);
      }
      expect(ENCRYPTION_KEY_RECOVERY_DOC).toContain('runtime-secrets');
      expect(error.message).not.toContain('was ignored');
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        'FATAL: ENCRYPTION_KEY/ENCRYPTION_SALT do not match this database',
        {
          reason: 'stored-check-value',
          configuredKeyFingerprint: fingerprint,
          databaseKeyFingerprint: '55555555',
          hint: error.message,
        },
      );
      expect(store.state.value).toBe(OTHER_KEY_VALUE);
      expect(getEncryptionKeyBindingStatus().ok).toBe(false);
    });

    it('never logs or throws the key, the salt, or a full check value', async () => {
      store.state.value = OTHER_KEY_VALUE;

      const error = await expectRefusal();

      const exposed = `${error.message} ${loggedText()}`;
      expect(exposed).not.toContain(process.env.ENCRYPTION_KEY as string);
      expect(exposed).not.toContain(process.env.ENCRYPTION_SALT as string);
      expect(exposed).not.toContain(current);
      expect(exposed).not.toContain(current.slice(3));
      expect(exposed).not.toContain(OTHER_KEY_VALUE);
      expect(exposed).not.toContain('5'.repeat(9));
    });

    it('does not leak on the passing path either', async () => {
      await verifyEncryptionKeyBinding();

      expect(loggedText()).not.toContain(current);
      expect(loggedText()).not.toContain(process.env.ENCRYPTION_KEY as string);
    });

    it.each([
      ['a later version', `v2:${'a'.repeat(64)}`],
      ['a damaged value', 'not-a-check-value'],
    ])('does not refuse on %s it cannot compare, and reports the key as unverified', async (_label, value) => {
      store.state.value = value;

      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(value);
      expect(getEncryptionKeyBindingStatus()).toEqual({ ok: false, state: 'unsupported-stored-value' });
      expect(logger.warn).toHaveBeenCalledWith(
        'Stored encryption key check value is not in a format this version understands; key not verified',
      );
      expect(loggedText()).not.toContain(value);
    });
  });

  describe('operator acceptance', () => {
    it('re-binds exactly once and logs loudly when the fingerprint is confirmed', async () => {
      store.state.value = OTHER_KEY_VALUE;
      process.env[ACCEPT_ENV] = fingerprint;

      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(current);
      expect(store.replaceIfUnchanged).toHaveBeenCalledExactlyOnceWith(OTHER_KEY_VALUE, current);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('ENCRYPTION KEY CHANGE ACCEPTED'),
        { previousKeyFingerprint: '55555555', configuredKeyFingerprint: fingerprint },
      );
      expect(getEncryptionKeyBindingStatus().ok).toBe(true);

      // The flag is still set on the next boot: nothing is rewritten again.
      vi.clearAllMocks();
      await verifyEncryptionKeyBinding();
      expect(store.replaceIfUnchanged).not.toHaveBeenCalled();
      expect(store.insertIfAbsent).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('remove it from the runtime env file'),
      );
    });

    it('accepts surrounding whitespace and uppercase in the flag', async () => {
      store.state.value = OTHER_KEY_VALUE;
      process.env[ACCEPT_ENV] = `  ${fingerprint.toUpperCase()} `;

      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(current);
    });

    it('re-binds once when several processes boot with the flag', async () => {
      store.state.value = OTHER_KEY_VALUE;
      process.env[ACCEPT_ENV] = fingerprint;

      await Promise.all([
        verifyEncryptionKeyBinding(),
        verifyEncryptionKeyBinding(),
        verifyEncryptionKeyBinding(),
      ]);

      expect(store.state.value).toBe(current);
      const replaced = await Promise.all(
        store.replaceIfUnchanged.mock.results.map(result => result.value),
      );
      expect(replaced.filter(Boolean)).toHaveLength(1);
      expect(logger.warn.mock.calls.filter(
        ([message]) => String(message).includes('ENCRYPTION KEY CHANGE ACCEPTED'),
      )).toHaveLength(1);
    });

    it('refuses when another process re-bound the database to a different key first', async () => {
      store.state.value = OTHER_KEY_VALUE;
      process.env[ACCEPT_ENV] = fingerprint;
      store.replaceIfUnchanged.mockImplementationOnce(async () => {
        store.state.value = `v1:${'7'.repeat(64)}`;
        return false;
      });

      await expectRefusal();
    });

    it.each(['true', '1', 'yes', '55555555', 'deadbeef'])(
      'ignores %s because it does not name the configured key',
      async (value) => {
        store.state.value = OTHER_KEY_VALUE;
        process.env[ACCEPT_ENV] = value;

        const error = await expectRefusal();

        expect(error.message).toContain('was ignored');
        expect(store.replaceIfUnchanged).not.toHaveBeenCalled();
        expect(store.state.value).toBe(OTHER_KEY_VALUE);
      },
    );

    it('stops working once the key changes again', async () => {
      // Flag left behind from an earlier acceptance of a different key.
      store.state.value = OTHER_KEY_VALUE;
      process.env[ACCEPT_ENV] = '99999999';

      await expectRefusal();
      expect(store.state.value).toBe(OTHER_KEY_VALUE);
    });

    it('replaces a damaged stored value on acceptance without logging it', async () => {
      store.state.value = 'not-a-check-value';
      process.env[ACCEPT_ENV] = fingerprint;

      await verifyEncryptionKeyBinding();

      expect(store.state.value).toBe(current);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('ENCRYPTION KEY CHANGE ACCEPTED'),
        { configuredKeyFingerprint: fingerprint },
      );
      expect(loggedText()).not.toContain('not-a-check-value');
    });
  });
});
