/**
 * Worker startup: derive and validate the encryption key.
 *
 * The worker signs authenticated webhook deliveries (see webhooks/signers.ts),
 * so it must have a validated key before it registers any job handlers. This
 * mirrors the same startup step in index.ts. Derivation uses async scrypt so
 * the event loop is not blocked.
 */

import { validateEncryptionKey } from '../utils/encryption';
import { getErrorMessage } from '../utils/errors';
import type { Logger } from '../utils/logger';

/** Returns false, after logging the fatal error, when the key is missing or invalid. */
export async function ensureWorkerEncryptionKey(log: Logger): Promise<boolean> {
  try {
    await validateEncryptionKey();
    return true;
  } catch (error) {
    log.error('FATAL: Missing required environment variable', {
      error: getErrorMessage(error),
      hint: 'Please set ENCRYPTION_KEY in your .env file (at least 32 characters)',
    });
    return false;
  }
}
