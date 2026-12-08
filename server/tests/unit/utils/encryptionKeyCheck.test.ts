import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Key check value: the non-secret fingerprint of the derived encryption key
 * that startup stores in the database (services/encryptionKeyBinding.ts).
 */
describe('encryption key check value', () => {
  const originalKey = process.env.ENCRYPTION_KEY;
  const originalSalt = process.env.ENCRYPTION_SALT;
  const KEY_A = 'key-check-test-encryption-key-a-0123456789';
  const KEY_B = 'key-check-test-encryption-key-b-0123456789';

  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  const load = async (key: string, salt: string) => {
    process.env.ENCRYPTION_KEY = key;
    process.env.ENCRYPTION_SALT = salt;
    vi.resetModules();
    const mod = await import('../../../src/utils/encryption');
    await mod.validateEncryptionKey();
    return mod;
  };

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = KEY_A;
    process.env.ENCRYPTION_SALT = 'salt-a';
  });

  afterAll(() => {
    restore('ENCRYPTION_KEY', originalKey);
    restore('ENCRYPTION_SALT', originalSalt);
  });

  it('is a versioned string that is stable across restarts and within a process', async () => {
    const first = await load(KEY_A, 'salt-a');
    const value = first.getEncryptionKeyCheckValue();
    expect(value).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(first.getEncryptionKeyCheckValue()).toBe(value);
    expect(first.isSupportedEncryptionKeyCheckValue(value)).toBe(true);

    const restarted = await load(KEY_A, 'salt-a');
    expect(restarted.getEncryptionKeyCheckValue()).toBe(value);
  });

  it('is pinned for a known key and salt so the construction cannot drift within v1', async () => {
    const mod = await load(KEY_A, 'salt-a');
    const crypto = await import('crypto');
    const derived = crypto.scryptSync(KEY_A, 'salt-a', 32);
    const label = 'sanctuary:encryption-key-check:v1';
    const subkey = Buffer.from(crypto.hkdfSync('sha256', derived, Buffer.alloc(0), label, 32));
    const expected = crypto.createHmac('sha256', subkey).update(label).digest('hex');
    expect(mod.getEncryptionKeyCheckValue()).toBe(`v1:${expected}`);
  });

  it('changes when the key changes and when the salt changes', async () => {
    const base = (await load(KEY_A, 'salt-a')).getEncryptionKeyCheckValue();
    const otherKey = (await load(KEY_B, 'salt-a')).getEncryptionKeyCheckValue();
    const otherSalt = (await load(KEY_A, 'salt-b')).getEncryptionKeyCheckValue();
    expect(otherKey).not.toBe(base);
    expect(otherSalt).not.toBe(base);
    expect(otherSalt).not.toBe(otherKey);
  });

  it('follows the key when the salt changes within one process', async () => {
    const mod = await load(KEY_A, 'salt-a');
    const before = mod.getEncryptionKeyCheckValue();
    process.env.ENCRYPTION_SALT = 'salt-b';
    await mod.validateEncryptionKey();
    expect(mod.getEncryptionKeyCheckValue()).not.toBe(before);
  });

  it('does not contain the key, the salt, or the derived key', async () => {
    const mod = await load(KEY_A, 'salt-a');
    const crypto = await import('crypto');
    const derivedHex = crypto.scryptSync(KEY_A, 'salt-a', 32).toString('hex');
    const value = mod.getEncryptionKeyCheckValue();
    expect(value).not.toContain(KEY_A);
    expect(value).not.toContain('salt-a');
    expect(value).not.toContain(derivedHex);
  });

  it('throws before the key is initialized', async () => {
    vi.resetModules();
    const mod = await import('../../../src/utils/encryption');
    expect(() => mod.getEncryptionKeyCheckValue()).toThrow(mod.ENCRYPTION_KEY_NOT_INITIALIZED_MESSAGE);
  });

  it('exposes only a short fingerprint for logs', async () => {
    const mod = await load(KEY_A, 'salt-a');
    const value = mod.getEncryptionKeyCheckValue();
    const fingerprint = mod.encryptionKeyCheckFingerprint(value);
    expect(fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(value.startsWith(`v1:${fingerprint}`)).toBe(true);
  });

  it.each([
    ['a later version', `v2:${'a'.repeat(64)}`],
    ['a short digest', 'v1:abcd'],
    ['uppercase hex', `v1:${'A'.repeat(64)}`],
    ['an empty string', ''],
    ['JSON-encoded text', JSON.stringify(`v1:${'a'.repeat(64)}`)],
  ])('does not recognise %s as a comparable value', async (_label, value) => {
    const mod = await load(KEY_A, 'salt-a');
    expect(mod.isSupportedEncryptionKeyCheckValue(value)).toBe(false);
  });

  describe('probeCiphertext', () => {
    it('reports ciphertext written under the current key as decrypted', async () => {
      const mod = await load(KEY_A, 'salt-a');
      expect(mod.probeCiphertext(mod.encrypt('JBSWY3DPEHPK3PXP'))).toBe('decrypted');
    });

    it('reports ciphertext written under another key or salt as an authentication failure', async () => {
      const foreignKey = (await load(KEY_B, 'salt-a')).encrypt('JBSWY3DPEHPK3PXP');
      const foreignSalt = (await load(KEY_A, 'salt-b')).encrypt('JBSWY3DPEHPK3PXP');
      const mod = await load(KEY_A, 'salt-a');
      expect(mod.probeCiphertext(foreignKey)).toBe('authentication-failed');
      expect(mod.probeCiphertext(foreignSalt)).toBe('authentication-failed');
    });

    it.each([
      ['a legacy plaintext TOTP secret', 'JBSWY3DPEHPK3PXP'],
      ['an empty string', ''],
      ['a plaintext password with two colons', 'abc:def:ghi'],
      ['base64-looking parts of the wrong length', 'YWJj:ZGVm:Z2hp'],
      ['a 16-byte IV with a short tag', `${Buffer.alloc(16).toString('base64')}:YWJj:Z2hp`],
      ['a short IV with a 16-byte tag', `YWJj:${Buffer.alloc(16).toString('base64')}:Z2hp`],
      ['non-canonical base64', `${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(16).toString('base64')}:Z2h`],
      ['an empty body', `${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(16).toString('base64')}:`],
      ['four parts', 'a:b:c:d'],
      ['a URL', 'https://example.com:8443/path'],
    ])('treats %s as not ciphertext, whatever the key', async (_label, value) => {
      const mod = await load(KEY_A, 'salt-a');
      expect(mod.probeCiphertext(value)).toBe('not-ciphertext');
    });

    it('accepts both base64 padding forms in the body', async () => {
      const mod = await load(KEY_A, 'salt-a');
      // 1-, 2- and 3-byte plaintexts give "==", "=" and unpadded bodies.
      for (const plaintext of ['a', 'ab', 'abc']) {
        expect(mod.probeCiphertext(mod.encrypt(plaintext))).toBe('decrypted');
      }
    });
  });
});
