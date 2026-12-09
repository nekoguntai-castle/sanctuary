/**
 * Encryption Key Binding
 *
 * Binds this database to the `ENCRYPTION_KEY`/`ENCRYPTION_SALT` its secrets
 * were encrypted under. Without it a wrong key (a restored host, a lost
 * runtime env file, a copied checkout) boots healthy and fails later at the
 * first decrypt: a 2FA login, a node password, a webhook signature.
 *
 * Every server process (backend, worker, MCP) runs the same check after the
 * database is reachable and enforces it. Whichever starts first on a database
 * without a stored value writes it with an insert that cannot overwrite; the
 * others then find it and compare. Compose starts the worker before the
 * backend, so no single process can be the designated writer.
 */

import { encryptionKeyCheckRepository } from '../repositories/encryptionKeyCheckRepository';
import {
  ENCRYPTION_KEY_CHANGE_ACCEPTANCE_ENV,
  getEncryptionKeyChangeAcceptance,
} from '../config/operationalEnv';
import {
  encryptionKeyCheckFingerprint,
  getEncryptionKeyCheckValue,
  isSupportedEncryptionKeyCheckValue,
  probeCiphertext,
} from '../utils/encryption';
import { createLogger } from '../utils/logger';

const log = createLogger('ENCRYPTION:KEY_BINDING');

export const ENCRYPTION_KEY_RECOVERY_DOC =
  'docs/how-to/runtime-secrets.md ("Encryption Key Check")';

const ENV_FILE_HINT =
  'Check ENCRYPTION_KEY and ENCRYPTION_SALT in the runtime env file ' +
  '(SANCTUARY_ENV_FILE, default ~/.config/sanctuary/sanctuary.env; legacy installs: the repo-root .env) ' +
  'and restore the values this database was created with.';

export type EncryptionKeyMismatchReason = 'stored-check-value' | 'existing-ciphertext';

/** Startup refusal: the configured key is not the one this database was encrypted with. */
export class EncryptionKeyMismatchError extends Error {
  constructor(
    readonly reason: EncryptionKeyMismatchReason,
    message: string,
  ) {
    super(message);
    this.name = 'EncryptionKeyMismatchError';
  }
}

export type EncryptionKeyBindingState = 'unchecked' | 'verified' | 'unsupported-stored-value';

let bindingState: EncryptionKeyBindingState = 'unchecked';

/** Whether this process verified its key against the database at startup. */
export function getEncryptionKeyBindingStatus(): { ok: boolean; state: EncryptionKeyBindingState } {
  return { ok: bindingState === 'verified', state: bindingState };
}

function refuse(
  reason: EncryptionKeyMismatchReason,
  summary: string,
  currentFingerprint: string,
  storedFingerprint?: string,
): never {
  const acceptance = getEncryptionKeyChangeAcceptance();
  const message = [
    summary,
    ENV_FILE_HINT,
    'If the original values are lost, secrets stored under them (2FA secrets, node and proxy passwords, ' +
      'SMTP password, AI provider credentials, webhook secrets) cannot be recovered. ' +
      `To accept that and bind this database to the configured key, set ${ENCRYPTION_KEY_CHANGE_ACCEPTANCE_ENV}=${currentFingerprint} ` +
      'for one start, then remove it.',
    acceptance
      ? `${ENCRYPTION_KEY_CHANGE_ACCEPTANCE_ENV} is set but does not name the configured key's fingerprint, so it was ignored.`
      : '',
    `See ${ENCRYPTION_KEY_RECOVERY_DOC}.`,
  ].filter(Boolean).join(' ');

  log.error('FATAL: ENCRYPTION_KEY/ENCRYPTION_SALT do not match this database', {
    reason,
    configuredKeyFingerprint: currentFingerprint,
    ...(storedFingerprint ? { databaseKeyFingerprint: storedFingerprint } : {}),
    hint: message,
  });
  throw new EncryptionKeyMismatchError(reason, message);
}

/**
 * Before the first value is stored, an upgrade cannot tell a correct key from
 * one that was already lost. Probe secrets the database holds and uses (2FA
 * of enabled users, secrets of enabled webhook endpoints):
 * refuse only when some of it is well-formed and none of it decrypts. Values
 * that are not ciphertext (legacy plaintext) are ignored, and any value that
 * decrypts proves the key, so stray undecryptable rows cannot block adoption.
 */
async function assertExistingCiphertextReadable(currentFingerprint: string): Promise<void> {
  const samples = await encryptionKeyCheckRepository.sampleStoredSecrets();
  let decrypted = 0;
  let rejected = 0;
  for (const sample of samples) {
    const result = probeCiphertext(sample);
    if (result === 'decrypted') decrypted += 1;
    if (result === 'authentication-failed') rejected += 1;
  }
  if (rejected === 0) return;
  if (decrypted > 0) {
    log.warn('Some stored secrets do not decrypt under the configured encryption key', {
      undecryptable: rejected,
      decryptable: decrypted,
    });
    return;
  }
  if (getEncryptionKeyChangeAcceptance() === currentFingerprint) {
    log.warn('Operator accepted the configured encryption key for a database whose stored secrets it cannot decrypt', {
      configuredKeyFingerprint: currentFingerprint,
      undecryptable: rejected,
    });
    return;
  }
  refuse(
    'existing-ciphertext',
    'This database already holds encrypted secrets that the configured ENCRYPTION_KEY/ENCRYPTION_SALT cannot decrypt.',
    currentFingerprint,
  );
}

async function adopt(current: string, currentFingerprint: string): Promise<string> {
  await assertExistingCiphertextReadable(currentFingerprint);
  const wrote = await encryptionKeyCheckRepository.insertIfAbsent(current);
  const stored = await encryptionKeyCheckRepository.readStoredValue();
  if (stored === null) {
    throw new Error('Encryption key check value could not be stored');
  }
  if (wrote) {
    log.info('Bound this database to the configured encryption key', {
      configuredKeyFingerprint: currentFingerprint,
    });
  }
  return stored;
}

async function rebind(stored: string, current: string, currentFingerprint: string): Promise<boolean> {
  if (getEncryptionKeyChangeAcceptance() !== currentFingerprint) return false;
  const replaced = await encryptionKeyCheckRepository.replaceIfUnchanged(stored, current);
  if (replaced) {
    log.warn('ENCRYPTION KEY CHANGE ACCEPTED: this database is now bound to the configured key. ' +
      'Secrets encrypted under the previous key are unreadable and must be re-entered.', {
      ...(isSupportedEncryptionKeyCheckValue(stored)
        ? { previousKeyFingerprint: encryptionKeyCheckFingerprint(stored) }
        : {}),
      configuredKeyFingerprint: currentFingerprint,
    });
    return true;
  }
  // Another process changed the row first; accept only if it bound this key.
  return (await encryptionKeyCheckRepository.readStoredValue()) === current;
}

/**
 * Verify the configured encryption key against this database, storing the
 * check value on first boot. Throws `EncryptionKeyMismatchError` when the key
 * is not the one the database was encrypted with. Requires
 * `validateEncryptionKey()` and a reachable, migrated database.
 */
export async function verifyEncryptionKeyBinding(): Promise<void> {
  const current = getEncryptionKeyCheckValue();
  const currentFingerprint = encryptionKeyCheckFingerprint(current);

  const stored = await encryptionKeyCheckRepository.readStoredValue()
    ?? await adopt(current, currentFingerprint);

  if (stored !== current && !(await rebind(stored, current, currentFingerprint))) {
    if (!isSupportedEncryptionKeyCheckValue(stored)) {
      // Written by a later release or damaged: it cannot be compared, and
      // refusing to start on a value this binary cannot judge would turn a
      // rollback into an outage. Leave it untouched and report it.
      bindingState = 'unsupported-stored-value';
      log.warn('Stored encryption key check value is not in a format this version understands; key not verified');
      return;
    }
    refuse(
      'stored-check-value',
      'The configured ENCRYPTION_KEY/ENCRYPTION_SALT are not the ones this database was encrypted with.',
      currentFingerprint,
      encryptionKeyCheckFingerprint(stored),
    );
  }
  if (stored === current && getEncryptionKeyChangeAcceptance() !== null) {
    log.warn(`${ENCRYPTION_KEY_CHANGE_ACCEPTANCE_ENV} is set but the configured key already matches this database; remove it from the runtime env file`);
  }

  bindingState = 'verified';
  log.info('Encryption key check passed', { configuredKeyFingerprint: currentFingerprint });
}

/** Test-only: reset the per-process status. */
export function __testOnlyResetEncryptionKeyBinding(): void {
  bindingState = 'unchecked';
}
