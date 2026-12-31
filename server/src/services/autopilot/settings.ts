/**
 * Treasury Autopilot Settings
 *
 * Per-wallet autopilot settings CRUD, stored in user.preferences.autopilot.
 * Follows the same pattern as telegram/settings.ts.
 */

import type { Prisma } from '../../generated/prisma/client';
import { userRepository } from '../../repositories';
import type { WalletAutopilotSettings, AutopilotConfig } from './types';
import { DEFAULT_AUTOPILOT_SETTINGS } from './types';

type AutopilotPreferenceRecord = Partial<AutopilotConfig> & Record<string, unknown>;

export type AutopilotSettingsPatch = Partial<WalletAutopilotSettings>;

function compactNullishPatch(patch: AutopilotSettingsPatch): AutopilotSettingsPatch {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined && value !== null)
  ) as AutopilotSettingsPatch;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function getOwnWalletSettings(
  wallets: AutopilotConfig['wallets'] | undefined,
  walletId: string,
): WalletAutopilotSettings | null {
  const descriptor = wallets
    ? Object.getOwnPropertyDescriptor(wallets, walletId)
    : undefined;
  return descriptor ? descriptor.value as WalletAutopilotSettings : null;
}

function setWalletSettings(
  autopilot: AutopilotPreferenceRecord,
  walletId: string,
  settings: WalletAutopilotSettings,
): AutopilotConfig['wallets'] {
  return Object.fromEntries([
    ...Object.entries(asRecord(autopilot.wallets)),
    [walletId, settings],
  ]) as AutopilotConfig['wallets'];
}

/**
 * Get a user's autopilot settings for a specific wallet
 */
export async function getWalletAutopilotSettings(
  userId: string,
  walletId: string
): Promise<WalletAutopilotSettings | null> {
  const user = await userRepository.findByIdWithSelect(userId, { preferences: true });

  if (!user) return null;

  return walletAutopilotSettingsFromPreferences(user.preferences, walletId);
}

/**
 * Read one wallet's autopilot settings out of a user's stored preferences.
 */
export function walletAutopilotSettingsFromPreferences(
  preferences: unknown,
  walletId: string
): WalletAutopilotSettings | null {
  const prefs = preferences as Record<string, unknown> | null;
  const autopilot = prefs?.autopilot as AutopilotConfig | undefined;

  return getOwnWalletSettings(autopilot?.wallets, walletId);
}

/**
 * Whether stored preferences have autopilot enabled for the wallet with the
 * given channel left on (an unset channel toggle counts as on).
 */
export function isAutopilotChannelEnabled(
  preferences: unknown,
  walletId: string,
  channel: 'notifyTelegram' | 'notifyPush'
): boolean {
  const settings = walletAutopilotSettingsFromPreferences(preferences, walletId);
  return settings?.enabled === true && settings[channel] !== false;
}

/**
 * Update a user's autopilot settings for a specific wallet.
 *
 * `patch` is applied as `DEFAULT -> stored -> patch` against the wallet
 * record re-read fresh inside `updatePreferencesAtomically`'s transaction on
 * every attempt (including serializable-conflict retries), so two concurrent
 * single-field PATCHes each land on top of the other's committed value
 * instead of one clobbering the other via a stale pre-read.
 */
export async function updateWalletAutopilotSettings(
  userId: string,
  walletId: string,
  patch: AutopilotSettingsPatch
): Promise<void> {
  await userRepository.updatePreferencesAtomically(userId, (currentPreferences) => {
    const prefs = asRecord(currentPreferences);
    const autopilot = asRecord(prefs.autopilot) as AutopilotPreferenceRecord;
    const stored = getOwnWalletSettings(autopilot.wallets as AutopilotConfig['wallets'] | undefined, walletId);
    const merged: WalletAutopilotSettings = {
      ...DEFAULT_AUTOPILOT_SETTINGS,
      ...(stored ?? {}),
      ...compactNullishPatch(patch),
    };

    return {
      preferences: {
        ...prefs,
        autopilot: {
          ...autopilot,
          wallets: setWalletSettings(autopilot, walletId, merged),
        },
      } as unknown as Prisma.InputJsonValue,
      result: undefined,
    };
  });
}

/**
 * Get all wallets with autopilot enabled across all users.
 * Returns wallet IDs and the associated user's settings.
 */
export async function getEnabledAutopilotWallets(): Promise<
  Array<{
    walletId: string;
    walletName: string;
    network: string;
    userId: string;
    settings: WalletAutopilotSettings;
  }>
> {
  // Find all users that have autopilot preferences set
  const users = await userRepository.findWithAutopilotPreferences();

  const results: Array<{
    walletId: string;
    walletName: string;
    network: string;
    userId: string;
    settings: WalletAutopilotSettings;
  }> = [];

  for (const user of users) {
    const prefs = user.preferences as Record<string, unknown> | null;
    const autopilot = prefs?.autopilot as AutopilotConfig | undefined;

    if (!autopilot?.wallets) continue;

    // Build map of wallet IDs this user has access to (for name & network lookup)
    const accessibleWallets = new Map<string, { name: string; network: string }>();
    for (const uw of user.wallets) {
      accessibleWallets.set(uw.wallet.id, {
        name: uw.wallet.name,
        network: (uw.wallet as { network?: string }).network ?? 'mainnet',
      });
    }
    for (const gm of user.groupMemberships) {
      for (const w of gm.group.wallets) {
        accessibleWallets.set(w.id, {
          name: w.name,
          network: (w as { network?: string }).network ?? 'mainnet',
        });
      }
    }

    for (const [walletId, settings] of Object.entries(autopilot.wallets)) {
      const walletInfo = accessibleWallets.get(walletId);
      if (settings.enabled && walletInfo) {
        results.push({
          walletId,
          walletName: walletInfo.name || 'Unknown',
          network: walletInfo.network,
          userId: user.id,
          settings: { ...DEFAULT_AUTOPILOT_SETTINGS, ...settings },
        });
      }
    }
  }

  return results;
}
