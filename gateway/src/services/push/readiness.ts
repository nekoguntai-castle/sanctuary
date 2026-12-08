/**
 * Push provider readiness
 *
 * Reports, per provider, whether push is not configured, working, or
 * configured wrongly. "Not configured" stays quiet; "configured wrongly" is an
 * operator error that otherwise looks identical from the outside.
 */

import { config } from '../../config';
import {
  getPushCredentialFileStatus,
  type CredentialFileInvalidReason,
  type CredentialFileStatus,
  type PushProviderName,
} from '../../config/env';
import { createLogger } from '../../utils/logger';
import * as fcm from './fcm';
import * as apns from './apns';

const log = createLogger('PUSH');

export type PushProviderState = 'absent' | 'valid' | 'invalid';
/**
 * - `not_a_file`, `unreadable`, `malformed`: the credential file (see config/env).
 * - `incomplete`: some but not all required settings are present.
 * - `init_failed`: every setting is present but the provider SDK rejected them.
 */
export type PushProviderInvalidReason = CredentialFileInvalidReason | 'incomplete' | 'init_failed';
export interface PushProviderStatus {
  state: PushProviderState;
  reason?: PushProviderInvalidReason;
}

const CREDENTIAL_FILE_HINTS: Record<CredentialFileInvalidReason, string> = {
  not_a_file: 'the path is a directory; Docker creates one when a bind-mount source path does not exist',
  unreadable: 'the file exists but the gateway user cannot read it',
  malformed: 'the file is not a JSON object',
};

function providerStatus(
  available: boolean,
  file: CredentialFileStatus,
  requiredSettings: string[],
): PushProviderStatus {
  if (available) {
    return { state: 'valid' };
  }
  if (file.state === 'invalid') {
    return { state: 'invalid', reason: file.reason };
  }
  const present = requiredSettings.filter((value) => value !== '').length;
  if (present === 0) {
    return { state: 'absent' };
  }
  return { state: 'invalid', reason: present < requiredSettings.length ? 'incomplete' : 'init_failed' };
}

/** Effective state of each push provider. Contains no paths and no secrets. */
export function getPushProviderStatus(): Record<PushProviderName, PushProviderStatus> {
  const files = getPushCredentialFileStatus();
  return {
    fcm: providerStatus(fcm.isFCMAvailable(), files.fcm, [
      config.fcm.projectId,
      config.fcm.privateKey,
      config.fcm.clientEmail,
    ]),
    apns: providerStatus(apns.isAPNsAvailable(), files.apns, [
      config.apns.keyId,
      config.apns.teamId,
      config.apns.privateKey,
    ]),
  };
}

/**
 * Log at error for every credential file that is present but invalid. A path
 * that holds nothing is "not configured" and is left to the existing warning.
 */
export function reportInvalidPushCredentialFiles(): void {
  const files = getPushCredentialFileStatus();
  for (const provider of ['fcm', 'apns'] as const) {
    const { state, reason } = files[provider];
    if (state === 'invalid' && reason) {
      log.error('Push credential file is present but invalid', {
        provider,
        reason,
        hint: CREDENTIAL_FILE_HINTS[reason],
      });
    }
  }
}
