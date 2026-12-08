/**
 * System Settings Registry
 *
 * The single declaration of every system setting an administrator can set
 * through `PUT /admin/settings`: its value schema and its default.
 *
 * - The admin update path validates against it BEFORE anything is stored, so
 *   an unknown key or a wrong-typed value is a 400, never a stored row that
 *   every reader silently replaces with its default.
 * - `getSetting(key)` reads a setting with the registry schema and default, so
 *   a read site does not carry its own. Not every read site uses it yet: the
 *   line-pinned spend paths (createBatchTransaction, utxoSelection,
 *   advancedTx/batch), the inventoried sync path (updateConfirmations) and the
 *   email/SMTP readers still call the repository directly.
 *
 * Out of scope, by design: keys written by internal code paths and never by
 * the admin update (`operational.*`, `aiProviderCredentials`, `monitoring.*`,
 * `price.*`, `initialPassword_<userId>`, feature-flag and wallet-sync runtime
 * rows). Those keep their own writers and readers.
 */

import { z } from 'zod';
import { systemSettingRepository } from '../repositories';
import { InvalidInputError } from '../errors/ApiError';
import { createLogger } from '../utils/logger';
import { getErrorMessage } from '../utils/errors';
import { decodeStoredString, safeJsonParseSensitive } from '../utils/safeJson';
import {
  DEFAULT_AI_ENABLED,
  DEFAULT_AI_ENDPOINT,
  DEFAULT_AI_MODEL,
  DEFAULT_CONFIRMATION_THRESHOLD,
  DEFAULT_DEEP_CONFIRMATION_THRESHOLD,
  DEFAULT_DRAFT_EXPIRATION_DAYS,
  DEFAULT_DUST_THRESHOLD,
  DEFAULT_EMAIL_TOKEN_EXPIRY_HOURS,
  DEFAULT_EMAIL_VERIFICATION_REQUIRED,
  DEFAULT_SMTP_FROM_NAME,
  DEFAULT_SMTP_PORT,
} from '../constants';
import {
  AI_ACTIVE_PROVIDER_PROFILE_ID_KEY,
  AI_PROVIDER_PROFILES_KEY,
  DEFAULT_AI_PROVIDER_PROFILE_ID,
  parseAIProviderProfiles,
  type StoredAIProviderProfile,
} from './ai/providerProfile';
import { AI_PROVIDER_CREDENTIAL_UPDATES_KEY } from './ai/providerCredentials';

const log = createLogger('SYSTEM_SETTINGS:REGISTRY');

// Bounds are exported so the OpenAPI schema documents the same limits.
export const MAX_CONFIRMATION_THRESHOLD = 1_000;
export const MAX_DUST_THRESHOLD = 10_000;
export const MAX_DRAFT_EXPIRATION_DAYS = 3_650;
export const MAX_EMAIL_TOKEN_EXPIRY_HOURS = 8_760;
export const MAX_PORT = 65_535;

interface SettingDefinition<T> {
  schema: z.ZodType<T>;
  default: T;
  /** Stored encrypted; the stored form is not the validated input form. */
  secret?: true;
}

const define = <T>(definition: SettingDefinition<T>): SettingDefinition<T> => definition;

// Strict types only: no coercion. `"3"` is not 3 and `"true"` is not true.
const boundedInteger = (label: string, min: number, max: number): z.ZodType<number> => z.custom<number>(
  value => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
  `${label} must be an integer between ${min} and ${max}`,
);

const booleanSetting = (key: string): z.ZodType<boolean> => z.custom<boolean>(
  value => typeof value === 'boolean',
  `${key} must be true or false`,
);

const stringSetting = (key: string, maxLength: number, minLength = 0): z.ZodType<string> => z.custom<string>(
  value => typeof value === 'string' && value.length >= minLength && value.length <= maxLength,
  minLength > 0
    ? `${key} must be a string of ${minLength} to ${maxLength} characters`
    : `${key} must be a string of at most ${maxLength} characters`,
);

export const SYSTEM_SETTINGS = {
  registrationEnabled: define({ schema: booleanSetting('registrationEnabled'), default: false }),
  confirmationThreshold: define({
    schema: boundedInteger('Confirmation threshold', 1, MAX_CONFIRMATION_THRESHOLD),
    default: DEFAULT_CONFIRMATION_THRESHOLD,
  }),
  deepConfirmationThreshold: define({
    schema: boundedInteger('Deep confirmation threshold', 1, MAX_CONFIRMATION_THRESHOLD),
    default: DEFAULT_DEEP_CONFIRMATION_THRESHOLD,
  }),
  dustThreshold: define({
    schema: boundedInteger('Dust threshold', 1, MAX_DUST_THRESHOLD),
    default: DEFAULT_DUST_THRESHOLD,
  }),
  draftExpirationDays: define({
    schema: boundedInteger('Draft expiration days', 1, MAX_DRAFT_EXPIRATION_DAYS),
    default: DEFAULT_DRAFT_EXPIRATION_DAYS,
  }),
  aiEnabled: define({ schema: booleanSetting('aiEnabled'), default: DEFAULT_AI_ENABLED }),
  aiEndpoint: define({ schema: stringSetting('aiEndpoint', 2048), default: DEFAULT_AI_ENDPOINT }),
  aiModel: define({ schema: stringSetting('aiModel', 200), default: DEFAULT_AI_MODEL }),
  [AI_PROVIDER_PROFILES_KEY]: define({
    schema: z.custom<StoredAIProviderProfile[]>(
      value => (parseAIProviderProfiles(value)?.length ?? 0) > 0,
      'AI provider profiles must be a non-empty array of valid profiles',
    ),
    default: [],
  }),
  [AI_ACTIVE_PROVIDER_PROFILE_ID_KEY]: define({
    schema: stringSetting(AI_ACTIVE_PROVIDER_PROFILE_ID_KEY, 100, 1),
    default: DEFAULT_AI_PROVIDER_PROFILE_ID,
  }),
  'email.verificationRequired': define({
    schema: booleanSetting('email.verificationRequired'),
    default: DEFAULT_EMAIL_VERIFICATION_REQUIRED,
  }),
  'email.tokenExpiryHours': define({
    schema: boundedInteger('Email token expiry hours', 1, MAX_EMAIL_TOKEN_EXPIRY_HOURS),
    default: DEFAULT_EMAIL_TOKEN_EXPIRY_HOURS,
  }),
  'server.name': define({ schema: stringSetting('server.name', 100), default: '' }),
  'smtp.host': define({ schema: stringSetting('smtp.host', 255), default: '' }),
  'smtp.port': define({ schema: boundedInteger('SMTP port', 1, MAX_PORT), default: DEFAULT_SMTP_PORT }),
  'smtp.secure': define({ schema: booleanSetting('smtp.secure'), default: false }),
  'smtp.user': define({ schema: stringSetting('smtp.user', 320), default: '' }),
  'smtp.password': define({ schema: stringSetting('smtp.password', 1024), default: '', secret: true }),
  'smtp.fromAddress': define({ schema: stringSetting('smtp.fromAddress', 320), default: '' }),
  'smtp.fromName': define({ schema: stringSetting('smtp.fromName', 100), default: DEFAULT_SMTP_FROM_NAME }),
};

export type RegisteredSettingKey = keyof typeof SYSTEM_SETTINGS;
export type RegisteredSettingValue<K extends RegisteredSettingKey> = (typeof SYSTEM_SETTINGS)[K]['default'];

/**
 * Settings stored as JSON scalars. String settings are excluded: legacy rows
 * hold them raw (unquoted), so they are read with
 * `systemSettingRepository.getString`, which accepts both encodings.
 */
export type JsonSettingKey = {
  [K in RegisteredSettingKey]: RegisteredSettingValue<K> extends number | boolean ? K : never;
}[RegisteredSettingKey];

export type AdminSettingsUpdate = Record<string, unknown>;

/**
 * Update-payload keys that are accepted but are not settings.
 * - `aiProviderCredentialUpdates`: write-only instruction, validated and
 *   consumed by the AI provider settings normalizer; never stored.
 * - `aiActiveProviderProfile`: derived response field; dropped by that same
 *   normalizer so a client may echo the GET response back.
 */
const PASS_THROUGH_UPDATE_KEYS: ReadonlySet<string> = new Set([
  AI_PROVIDER_CREDENTIAL_UPDATES_KEY,
  'aiActiveProviderProfile',
]);

function isRegisteredSettingKey(key: string): key is RegisteredSettingKey {
  return Object.prototype.hasOwnProperty.call(SYSTEM_SETTINGS, key);
}

function definitionFor(key: RegisteredSettingKey): SettingDefinition<unknown> {
  return SYSTEM_SETTINGS[key];
}

/**
 * Validate an admin settings update against the registry. Throws
 * InvalidInputError (400) naming every unknown key and wrong-typed value.
 */
export function assertValidAdminSettingsUpdate(updates: AdminSettingsUpdate): void {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (PASS_THROUGH_UPDATE_KEYS.has(key)) continue;
    if (!isRegisteredSettingKey(key)) {
      problems.push(`Unknown system setting '${key}'`);
      continue;
    }
    const result = definitionFor(key).schema.safeParse(value);
    if (!result.success) {
      problems.push(...result.error.issues.map(issue => issue.message));
    }
  }
  if (problems.length > 0) {
    throw new InvalidInputError(problems.join('; '));
  }
}

/**
 * Read a JSON-scalar setting with its registry schema and default. A stored
 * value that fails the schema reads as the default (and is logged); the admin
 * update path is what keeps such a value from being stored.
 */
export async function getSetting<K extends JsonSettingKey>(key: K): Promise<RegisteredSettingValue<K>> {
  const definition = SYSTEM_SETTINGS[key] as SettingDefinition<RegisteredSettingValue<K>>;
  return systemSettingRepository.getParsed(key, definition.schema, definition.default);
}

function isStoredValueValid(key: RegisteredSettingKey, stored: string): boolean {
  const definition = definitionFor(key);
  // The stored form of a secret is ciphertext; only its presence is checkable.
  if (definition.secret) return true;
  const decoded = typeof definition.default === 'string'
    ? decodeStoredString(stored)
    : safeJsonParseSensitive(stored, z.unknown());
  return definition.schema.safeParse(decoded).success;
}

/**
 * Keys of stored admin-settable rows whose value fails the registry schema.
 * Such rows predate update validation (or were written directly to the
 * database) and are not read as stored.
 */
export async function findInvalidStoredSettings(): Promise<string[]> {
  const rows = await systemSettingRepository.findByKeys(Object.keys(SYSTEM_SETTINGS));
  return rows
    .filter(row => isRegisteredSettingKey(row.key) && !isStoredValueValid(row.key, row.value))
    .map(row => row.key)
    .sort();
}

/**
 * One-time startup report of invalid stored settings. Never throws and never
 * logs a value (a setting may hold a secret).
 */
export async function warnInvalidStoredSettings(): Promise<void> {
  try {
    const keys = await findInvalidStoredSettings();
    if (keys.length > 0) {
      log.warn(
        'Stored system settings fail validation and are not read as stored (most read as their defaults); re-save them in Admin settings',
        { keys },
      );
    }
  } catch (error) {
    log.warn('Could not check stored system settings', { error: getErrorMessage(error) });
  }
}
