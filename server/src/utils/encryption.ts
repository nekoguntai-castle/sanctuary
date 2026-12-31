import crypto from 'crypto';
import { promisify } from 'util';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const scryptAsync = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number
) => Promise<Buffer>;

// Salt for key derivation - configurable via environment variable
// IMPORTANT: Changing this will invalidate all existing encrypted data
function getEncryptionSalt(): string {
  const salt = process.env.ENCRYPTION_SALT;
  if (!salt) {
    // Fall back to default for backward compatibility with existing installations
    // New installations should set ENCRYPTION_SALT for better security
    console.warn('');
    console.warn('SECURITY WARNING: ENCRYPTION_SALT environment variable is not set.');
    console.warn('Using default salt for backward compatibility.');
    console.warn('For better security, set a unique ENCRYPTION_SALT in your environment.');
    console.warn('');
    console.warn('CAUTION: If you set ENCRYPTION_SALT after data has been encrypted,');
    console.warn('existing encrypted data (like node passwords) will become unreadable.');
    console.warn('You will need to re-enter those values after changing the salt.');
    console.warn('');
    return 'sanctuary-node-config'; // Default for backward compatibility
  }
  return salt;
}

let encryptionKeyCache: Buffer | null = null;
let encryptionRawKeyCache: string | null = null;
let encryptionSaltCache: string | null = null;
let encryptionKeyCheckValueCache: string | null = null;

/**
 * Key check value (KCV): a non-secret fingerprint of the derived key that the
 * startup check stores in the database so a later boot with a different
 * `ENCRYPTION_KEY`/`ENCRYPTION_SALT` is refused instead of failing at the
 * first decrypt (see `services/encryptionKeyBinding.ts`).
 *
 * The version is part of the domain-separation label, so changing the
 * construction means a new version rather than a silently different value.
 */
const KEY_CHECK_VERSION = 'v1';
const KEY_CHECK_DOMAIN = `sanctuary:encryption-key-check:${KEY_CHECK_VERSION}`;
const KEY_CHECK_VALUE_PATTERN = new RegExp(`^${KEY_CHECK_VERSION}:[0-9a-f]{64}$`);
const KEY_CHECK_FINGERPRINT_HEX_LENGTH = 8;

/**
 * Thrown by `getEncryptionKey()` when `validateEncryptionKey()` has not run.
 * Exported so callers that need to distinguish this specific startup-ordering
 * failure (e.g. to log it distinctly rather than duplicate the string) can do
 * so with `isEncryptionKeyNotInitializedError()` instead of string-matching.
 */
export const ENCRYPTION_KEY_NOT_INITIALIZED_MESSAGE =
  'Encryption key not initialized. Call validateEncryptionKey() at startup before using encrypt/decrypt.';

/**
 * True when `error` is the "encryption key not initialized" failure thrown by
 * `getEncryptionKey()`. Every process that encrypts/decrypts (directly or via
 * a dependent module such as webhook signing) must call
 * `validateEncryptionKey()` during startup; this guard lets a caller detect
 * the specific case where that startup step was skipped.
 */
export function isEncryptionKeyNotInitializedError(error: unknown): boolean {
  return error instanceof Error && error.message === ENCRYPTION_KEY_NOT_INITIALIZED_MESSAGE;
}

/**
 * Get the cached encryption key. Throws if not initialized via validateEncryptionKey().
 * The key is derived once at startup using async scrypt to avoid blocking the event loop,
 * then cached for all subsequent synchronous encrypt/decrypt operations.
 */
function getEncryptionKey(): Buffer {
  if (!encryptionKeyCache) {
    throw new Error(ENCRYPTION_KEY_NOT_INITIALIZED_MESSAGE);
  }
  return encryptionKeyCache;
}

/**
 * Encrypt a plaintext string using AES-256-GCM
 * @returns Encrypted string in format: iv:authTag:ciphertext (all base64)
 */
export function encrypt(plaintext: string): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getEncryptionKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt an encrypted string
 * @param encrypted String in format: iv:authTag:ciphertext (all base64)
 */
export function decrypt(encrypted: string): string {
  const parts = encrypted.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted string format');
  }

  const [ivB64, authTagB64, ciphertextB64] = parts;
  const authTag = Buffer.from(authTagB64, 'base64');
  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error('Invalid encrypted string authentication tag length');
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    getEncryptionKey(),
    Buffer.from(ivB64, 'base64'),
    { authTagLength: AUTH_TAG_LENGTH }
  );
  decipher.setAuthTag(authTag);

  return (
    decipher.update(ciphertextB64, 'base64', 'utf8') + decipher.final('utf8')
  );
}

/**
 * The key check value for the key derived by `validateEncryptionKey()`, as
 * `v1:<64 hex>`. Throws if the key is not initialized.
 *
 * It is HMAC-SHA-256 over a fixed label under a subkey that HKDF derives from
 * the encryption key for this purpose alone. The encryption key is therefore
 * never used outside AES-GCM, the value reveals nothing about it, and testing
 * a guessed `ENCRYPTION_KEY` against it costs the same scrypt derivation that
 * testing the guess against any stored ciphertext already costs.
 */
export function getEncryptionKeyCheckValue(): string {
  if (encryptionKeyCheckValueCache) return encryptionKeyCheckValueCache;
  const checkKey = Buffer.from(
    crypto.hkdfSync('sha256', getEncryptionKey(), Buffer.alloc(0), KEY_CHECK_DOMAIN, 32)
  );
  const digest = crypto.createHmac('sha256', checkKey).update(KEY_CHECK_DOMAIN).digest('hex');
  encryptionKeyCheckValueCache = `${KEY_CHECK_VERSION}:${digest}`;
  return encryptionKeyCheckValueCache;
}

/**
 * True when `value` is a key check value this binary can compare. A stored
 * value of any other shape (a later version, or a damaged row) cannot be
 * judged, so callers must not treat it as a mismatch.
 */
export function isSupportedEncryptionKeyCheckValue(value: string): boolean {
  return KEY_CHECK_VALUE_PATTERN.test(value);
}

/**
 * Short, non-secret prefix of a key check value for logs and operator
 * confirmation. The full value is never logged.
 */
export function encryptionKeyCheckFingerprint(checkValue: string): string {
  return checkValue.slice(
    KEY_CHECK_VERSION.length + 1,
    KEY_CHECK_VERSION.length + 1 + KEY_CHECK_FINGERPRINT_HEX_LENGTH
  );
}

export type CiphertextProbeResult = 'decrypted' | 'authentication-failed' | 'not-ciphertext';

const STRICT_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(value: string): Buffer | null {
  if (value.length === 0 || !STRICT_BASE64_PATTERN.test(value)) return null;
  return Buffer.from(value, 'base64');
}

/**
 * Test whether a stored value decrypts under the current key, without
 * returning the plaintext.
 *
 * Only a value with exactly the shape `encrypt()` writes (canonical base64, a
 * 16-byte IV, a 16-byte tag and a non-empty body) is tried. Anything else,
 * such as a legacy plaintext secret, is `not-ciphertext`. For a value of that
 * shape AES-GCM can fail only by rejecting the authentication tag, so
 * `authentication-failed` means the value was written under a different key
 * (or was altered), never that it was merely malformed.
 */
export function probeCiphertext(value: string): CiphertextProbeResult {
  const parts = value.split(':');
  if (parts.length !== 3) return 'not-ciphertext';
  const [iv, authTag, body] = parts.map(decodeStrictBase64);
  if (!iv || !authTag || !body) return 'not-ciphertext';
  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) return 'not-ciphertext';

  const decipher = crypto.createDecipheriv(ALGORITHM, getEncryptionKey(), iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);
  decipher.update(body);
  try {
    decipher.final();
    return 'decrypted';
  } catch {
    // The only failure AES-GCM reports here is a rejected authentication tag.
    return 'authentication-failed';
  }
}

function hasEncryptedFormat(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  const [iv, authTag, body] = parts.map(decodeStrictBase64);
  if (!iv || !authTag || !body) return false;
  return iv.length === IV_LENGTH && authTag.length === AUTH_TAG_LENGTH;
}

/**
 * Check if a string appears to be encrypted (matches our strict AES-256-GCM format:
 * canonical base64, 16-byte IV, 16-byte auth tag, non-empty ciphertext body).
 */
export function isEncrypted(value: string): boolean {
  if (!value) return false;
  return hasEncryptedFormat(value);
}

/**
 * Decrypt a value if it's encrypted, otherwise return as-is
 * Useful for backward compatibility with existing plaintext passwords
 */
export function decryptIfEncrypted(value: string): string {
  if (isEncrypted(value)) {
    return decrypt(value);
  }
  return value;
}

/**
 * Initialize and validate the encryption key.
 * Uses async scrypt to derive the key without blocking the event loop.
 * Must be called (and awaited) at startup before any encrypt/decrypt operations.
 */
export async function validateEncryptionKey(): Promise<void> {
  const currentSalt = getEncryptionSalt();
  const key = process.env.ENCRYPTION_KEY;

  if (!key || key.length < 32) {
    encryptionKeyCache = null;
    encryptionRawKeyCache = null;
    encryptionKeyCheckValueCache = null;
    throw new Error(
      'ENCRYPTION_KEY environment variable must be set and at least 32 characters long'
    );
  }

  // Invalidate derived key cache whenever either ENCRYPTION_KEY or ENCRYPTION_SALT changes
  if (
    (encryptionSaltCache !== null && encryptionSaltCache !== currentSalt) ||
    (encryptionRawKeyCache !== null && encryptionRawKeyCache !== key)
  ) {
    encryptionKeyCache = null;
    encryptionKeyCheckValueCache = null;
  }
  encryptionSaltCache = currentSalt;
  encryptionRawKeyCache = key;

  if (encryptionKeyCache) {
    return;
  }

  encryptionKeyCache = await scryptAsync(key, currentSalt, 32);
}
