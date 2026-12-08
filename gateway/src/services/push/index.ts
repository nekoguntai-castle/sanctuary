/**
 * Push Notification Service
 *
 * Unified interface for sending push notifications to both iOS and Android.
 * This module abstracts away the differences between FCM and APNs.
 *
 * ## Architecture
 *
 * ```
 * [Gateway] --> [Push Service] --> [FCM] --> [Android Device]
 *                    |
 *                    +-----------> [APNs] --> [iOS Device]
 * ```
 *
 * ## Initialization
 *
 * Call `initializePushServices()` at startup to initialize FCM/APNs.
 * Services will only be enabled if proper credentials are configured.
 *
 * ## Sending Notifications
 *
 * Use `sendToDevices()` for batch sending to multiple devices.
 * The function automatically routes to the correct service based on platform.
 *
 * ## Invalid Tokens
 *
 * Both FCM and APNs report invalid tokens (uninstalled apps, etc.).
 * The return value includes these so they can be removed from the database.
 *
 * ## Notification Format
 *
 * Use `formatTransactionNotification()` to create consistent notifications
 * for transaction events. This ensures Android/iOS show the same message.
 */

import * as fcm from './fcm';
import * as apns from './apns';
import { reportInvalidPushCredentialFiles } from './readiness';
import { createLogger } from '../../utils/logger';

const log = createLogger('PUSH');

export interface PushNotification {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface Device {
  id: string;
  platform: 'ios' | 'android';
  pushToken: string;
}

/**
 * Initialize all push notification services
 */
export function initializePushServices(): void {
  reportInvalidPushCredentialFiles();
  fcm.initializeFCM();
  apns.initializeAPNs();

  const available: string[] = [];
  if (fcm.isFCMAvailable()) available.push('FCM (Android)');
  if (apns.isAPNsAvailable()) available.push('APNs (iOS)');

  if (available.length > 0) {
    log.info(`Push notifications enabled: ${available.join(', ')}`);
  } else {
    log.warn('No push notification services configured');
  }
}

/**
 * Shutdown push services (call on process exit)
 */
export async function shutdownPushServices(): Promise<void> {
  apns.shutdownAPNs();
  await fcm.shutdownFCM();
  log.info('Push services shutdown');
}

/**
 * Send push notification to a single device
 */
export async function sendToDevice(
  device: Device,
  notification: PushNotification
): Promise<{ success: boolean; error?: string; invalidToken?: boolean }> {
  if (device.platform === 'android') {
    if (!fcm.isFCMAvailable()) {
      return { success: false, error: 'FCM not configured' };
    }
    const result = await fcm.sendToDevice(device.pushToken, notification);
    return {
      success: result.success,
      error: result.error,
      invalidToken: result.error === 'invalid_token',
    };
  } else if (device.platform === 'ios') {
    if (!apns.isAPNsAvailable()) {
      return { success: false, error: 'APNs not configured' };
    }
    const result = await apns.sendToDevice(device.pushToken, notification);
    return {
      success: result.success,
      error: result.error,
      invalidToken: result.error === 'invalid_token',
    };
  }

  return { success: false, error: 'Unknown platform' };
}

/**
 * Send push notification to multiple devices
 */
export async function sendToDevices(
  devices: Device[],
  notification: PushNotification
): Promise<{
  success: number;
  failed: number;
  invalidTokens: Array<{ id: string; token: string }>;
}> {
  const androidDevices = devices.filter((d) => d.platform === 'android');
  const iosDevices = devices.filter((d) => d.platform === 'ios');

  let totalSuccess = 0;
  let totalFailed = 0;
  const invalidTokens: Array<{ id: string; token: string }> = [];

  // Send to Android devices
  if (androidDevices.length > 0 && fcm.isFCMAvailable()) {
    const tokens = androidDevices.map((d) => d.pushToken);
    const devicesByToken = new Map(androidDevices.map((device) => [device.pushToken, device]));
    const result = await fcm.sendToDevices(tokens, notification);
    totalSuccess += result.success;
    totalFailed += result.failed;

    // Map invalid tokens back to device IDs
    result.invalidTokens.forEach((token) => {
      const device = devicesByToken.get(token);
      if (device) {
        invalidTokens.push({ id: device.id, token });
      }
    });
  } else if (androidDevices.length > 0) {
    totalFailed += androidDevices.length;
  }

  // Send to iOS devices
  if (iosDevices.length > 0 && apns.isAPNsAvailable()) {
    const tokens = iosDevices.map((d) => d.pushToken);
    const devicesByToken = new Map(iosDevices.map((device) => [device.pushToken, device]));
    const result = await apns.sendToDevices(tokens, notification);
    totalSuccess += result.success;
    totalFailed += result.failed;

    // Map invalid tokens back to device IDs
    result.invalidTokens.forEach((token) => {
      const device = devicesByToken.get(token);
      if (device) {
        invalidTokens.push({ id: device.id, token });
      }
    });
  } else if (iosDevices.length > 0) {
    totalFailed += iosDevices.length;
  }

  return { success: totalSuccess, failed: totalFailed, invalidTokens };
}

/**
 * Format satoshis to BTC string
 */
function formatSats(sats: number): string {
  return `${(sats / 100_000_000).toFixed(8)} BTC`;
}

/**
 * Format a transaction notification
 */
export function formatTransactionNotification(
  type: 'received' | 'sent' | 'consolidation' | 'confirmed',
  walletName: string,
  amount: number,
  txid: string
): PushNotification {
  // Producers send signed wallet deltas; the message template owns the sign.
  const amountBtc = formatSats(Math.abs(amount));

  switch (type) {
    case 'received':
      return {
        title: `Bitcoin Received`,
        body: `${walletName}: +${amountBtc}`,
        data: { type: 'transaction', txid, walletName },
      };
    case 'sent':
      return {
        title: `Bitcoin Sent`,
        body: `${walletName}: -${amountBtc}`,
        data: { type: 'transaction', txid, walletName },
      };
    case 'consolidation':
      // The amount of a consolidation is its fee: the funds stay in the wallet.
      return {
        title: `Consolidation Sent`,
        body: `${walletName}: fee ${amountBtc}`,
        data: { type: 'transaction', txid, walletName },
      };
    case 'confirmed':
      return {
        title: `Transaction Confirmed`,
        body: `${walletName}: ${amountBtc} confirmed`,
        data: { type: 'confirmation', txid, walletName },
      };
    default:
      return {
        title: 'Sanctuary',
        body: 'New wallet activity',
        data: { type: 'unknown' },
      };
  }
}
