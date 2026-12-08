/**
 * Encryption Key Check Repository
 *
 * Persistence for the stored key check value that binds this database to the
 * `ENCRYPTION_KEY`/`ENCRYPTION_SALT` it was encrypted under. The row lives
 * under the operational prefix, so the admin settings API can neither read
 * nor write it, backups do not export the row (they record the value as
 * metadata instead), and a restore keeps the live one.
 */

import prisma from '../models/prisma';
import { ENCRYPTION_KEY_CHECK_KEY } from './operationalSystemSettings';

/** Rows sampled per source when probing existing ciphertext before adoption. */
const CIPHERTEXT_SAMPLE_LIMIT = 25;

/** The stored key check value, or null when this database has none yet. */
export async function readStoredValue(): Promise<string | null> {
  const row = await prisma.systemSetting.findUnique({
    where: { key: ENCRYPTION_KEY_CHECK_KEY },
    select: { value: true },
  });
  return row?.value ?? null;
}

/**
 * Store `value` only if no key check value exists. The unique key makes this
 * a single atomic `INSERT ... ON CONFLICT DO NOTHING`, so processes that boot
 * together cannot overwrite each other. Returns true when this call wrote it.
 */
export async function insertIfAbsent(value: string): Promise<boolean> {
  const result = await prisma.systemSetting.createMany({
    data: [{ key: ENCRYPTION_KEY_CHECK_KEY, value }],
    skipDuplicates: true,
  });
  return result.count === 1;
}

/**
 * Replace the stored value only while it still equals `expected`. Returns
 * true when this call replaced it, so concurrent processes re-bind once.
 */
export async function replaceIfUnchanged(expected: string, next: string): Promise<boolean> {
  const result = await prisma.systemSetting.updateMany({
    where: { key: ENCRYPTION_KEY_CHECK_KEY, value: expected },
    data: { value: next },
  });
  return result.count === 1;
}

/**
 * A bounded sample of stored values from columns that are only ever written
 * through `encrypt()`: 2FA secrets and webhook signing secrets. Older rows may
 * hold a legacy plaintext 2FA secret; the caller must classify each value.
 *
 * Only secrets in use are sampled (2FA enabled, endpoint enabled). A secret
 * left behind by an abandoned 2FA setup or a disabled endpoint may predate a
 * deliberate key change and says nothing about the key in use today.
 */
export async function sampleStoredSecrets(): Promise<string[]> {
  const [users, webhookEndpoints] = await Promise.all([
    prisma.user.findMany({
      where: { twoFactorEnabled: true, twoFactorSecret: { not: null } },
      select: { twoFactorSecret: true },
      orderBy: { id: 'asc' },
      take: CIPHERTEXT_SAMPLE_LIMIT,
    }),
    prisma.webhookEndpoint.findMany({
      where: { enabled: true, secretEncrypted: { not: null } },
      select: { secretEncrypted: true },
      orderBy: { id: 'asc' },
      take: CIPHERTEXT_SAMPLE_LIMIT,
    }),
  ]);
  return [
    ...users.map(user => user.twoFactorSecret),
    ...webhookEndpoints.map(endpoint => endpoint.secretEncrypted),
  ].filter((value): value is string => typeof value === 'string');
}

export const encryptionKeyCheckRepository = {
  readStoredValue,
  insertIfAbsent,
  replaceIfUnchanged,
  sampleStoredSecrets,
};

export default encryptionKeyCheckRepository;
