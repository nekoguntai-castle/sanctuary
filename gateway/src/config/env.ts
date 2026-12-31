import { existsSync, readFileSync, statSync } from 'node:fs';

const DEFAULT_FCM_SERVICE_ACCOUNT_PATH = '/app/config/fcm-service-account.json';
const DEFAULT_APNS_PRIVATE_KEY_PATH = '/app/config/apns-key.p8';

interface FcmServiceAccount {
  projectId?: string;
  privateKey?: string;
  clientEmail?: string;
}

/**
 * What a push credential file path holds.
 *
 * - `absent`: no path, nothing at the path, or nothing in it (the compose
 *   default binds `/dev/null`). Push for that provider is simply not configured.
 * - `invalid`: something is at the path but it cannot supply a credential.
 *   This is an operator error and is reported loudly by the push services.
 */
export type CredentialFileState = 'absent' | 'valid' | 'invalid';
export type CredentialFileInvalidReason = 'not_a_file' | 'unreadable' | 'malformed';
export interface CredentialFileStatus {
  state: CredentialFileState;
  reason?: CredentialFileInvalidReason;
}
export type PushProviderName = 'fcm' | 'apns';

// Recorded when the credential readers below run (once, at config load), so
// status reporting does not re-read credential files on a request path.
const pushCredentialFiles: Record<PushProviderName, CredentialFileStatus> = {
  fcm: { state: 'absent' },
  apns: { state: 'absent' },
};

/** The outcome of the last credential file read per provider. Never includes the path. */
export function getPushCredentialFileStatus(): Record<PushProviderName, CredentialFileStatus> {
  return { fcm: { ...pushCredentialFiles.fcm }, apns: { ...pushCredentialFiles.apns } };
}

export function getCorsAllowedOrigins() {
  const origins = process.env.CORS_ALLOWED_ORIGINS;
  if (!origins) {
    return [];
  }

  const parsedOrigins: string[] = [];
  for (const origin of origins.split(',')) {
    const trimmedOrigin = origin.trim();
    if (trimmedOrigin.length > 0) {
      parsedOrigins.push(trimmedOrigin);
    }
  }
  return parsedOrigins;
}

export function getNonEmptyEnv(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getTrimmedEnv(value: string | undefined, fallback: string): string {
  return getNonEmptyEnv(value) ?? fallback;
}

export function parsePositiveIntEnv(value: string | undefined, fallback: number): number {
  const trimmed = getNonEmptyEnv(value);
  if (trimmed === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

export function parseTrustProxyEnv(value: string | undefined): boolean | number | string {
  const trimmed = getNonEmptyEnv(value);
  if (trimmed === undefined) {
    return false;
  }

  const normalized = trimmed.toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

export function getGatewayRateLimitMax() {
  return (
    getNonEmptyEnv(process.env.RATE_LIMIT_MAX) ??
    getNonEmptyEnv(process.env.RATE_LIMIT_MAX_REQUESTS) ??
    '60'
  );
}

export function getGatewayPort() {
  return (
    getNonEmptyEnv(process.env.PORT) ??
    getNonEmptyEnv(process.env.GATEWAY_PORT) ??
    '4000'
  );
}

function readCredentialFile(filePath: string): { content: string; status: CredentialFileStatus } {
  if (
    !filePath ||
    // nosemgrep -- Startup-only credential mount path from operator env/default, not request input.
    !existsSync(filePath)
  ) {
    return { content: '', status: { state: 'absent' } };
  }

  try {
    // Docker creates a directory when a bind-mount source path does not exist.
    // nosemgrep -- Startup-only credential mount path from operator env/default, not request input.
    if (statSync(filePath).isDirectory()) {
      return { content: '', status: { state: 'invalid', reason: 'not_a_file' } };
    }
    // nosemgrep -- Startup-only credential mount path from operator env/default, not request input.
    const content = readFileSync(filePath, 'utf8');
    if (content.trim() === '') {
      return { content: '', status: { state: 'absent' } };
    }
    return { content, status: { state: 'valid' } };
  } catch {
    return { content: '', status: { state: 'invalid', reason: 'unreadable' } };
  }
}

function normalizePrivateKey(value: string | undefined) {
  if (value === undefined) {
    return '';
  }
  return value.replace(/\\n/g, '\n');
}

export function parseBooleanEnv(
  value: string | undefined,
  fallback = false,
  name = 'boolean environment variable',
): boolean {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(`Invalid ${name} "${value}": expected true, false, 1, or 0`);
}

function readNonEmptyStringField(fields: Record<string, unknown>, key: string): string | undefined {
  const value = fields[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readFcmServiceAccount(): FcmServiceAccount {
  const filePath = process.env.FCM_SERVICE_ACCOUNT_PATH === undefined
    ? DEFAULT_FCM_SERVICE_ACCOUNT_PATH
    : process.env.FCM_SERVICE_ACCOUNT_PATH;
  const { content, status } = readCredentialFile(filePath);
  pushCredentialFiles.fcm = status;
  if (!content) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('service account JSON is not an object');
    }
    const fields = parsed as Record<string, unknown>;
    const projectId = readNonEmptyStringField(fields, 'project_id');
    const privateKey = readNonEmptyStringField(fields, 'private_key');
    const clientEmail = readNonEmptyStringField(fields, 'client_email');
    if (!projectId || !privateKey || !clientEmail) {
      throw new Error('service account JSON is missing required fields');
    }
    return { projectId, privateKey, clientEmail };
  } catch {
    pushCredentialFiles.fcm = { state: 'invalid', reason: 'malformed' };
    return {};
  }
}

export function getFcmConfig() {
  const envProjectId = process.env.FCM_PROJECT_ID || '';
  const envPrivateKey = normalizePrivateKey(process.env.FCM_PRIVATE_KEY);
  const envClientEmail = process.env.FCM_CLIENT_EMAIL || '';
  if (envProjectId && envPrivateKey && envClientEmail) {
    return {
      projectId: envProjectId,
      privateKey: envPrivateKey,
      clientEmail: envClientEmail,
    };
  }

  const serviceAccount = readFcmServiceAccount();
  return {
    projectId: envProjectId || serviceAccount.projectId || '',
    privateKey: envPrivateKey || normalizePrivateKey(serviceAccount.privateKey),
    clientEmail: envClientEmail || serviceAccount.clientEmail || '',
  };
}

export function getApnsPrivateKey() {
  const envPrivateKey = normalizePrivateKey(process.env.APNS_PRIVATE_KEY);
  if (envPrivateKey) {
    return envPrivateKey;
  }

  const filePath = process.env.APNS_PRIVATE_KEY_PATH === undefined
    ? DEFAULT_APNS_PRIVATE_KEY_PATH
    : process.env.APNS_PRIVATE_KEY_PATH;
  const { content, status } = readCredentialFile(filePath);
  pushCredentialFiles.apns = status;
  return normalizePrivateKey(content);
}
