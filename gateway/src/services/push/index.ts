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

interface PlatformBatchResult {
  success: number;
  failed: number;
  invalidTokens: Array<{ id: string; token: string }>;
}

async function sendPlatformBatch(
  devices: Device[],
  isAvailable: () => boolean,
  sender: (
    tokens: string[],
    notification: PushNotification
  ) => Promise<{
    success: number;
    failed: number;
    invalidTokens: string[];
  }>,
  notification: PushNotification
): Promise<PlatformBatchResult> {
  if (devices.length === 0) {
    return { success: 0, failed: 0, invalidTokens: [] };
  }

  if (!isAvailable()) {
    return { success: 0, failed: devices.length, invalidTokens: [] };
  }

  const tokens = devices.map((d) => d.pushToken);
  const devicesByToken = new Map(devices.map((device) => [device.pushToken, device]));
  const result = await sender(tokens, notification);
  const invalidTokens: Array<{ id: string; token: string }> = [];

  result.invalidTokens.forEach((token) => {
    const device = devicesByToken.get(token);
    if (device) {
      invalidTokens.push({ id: device.id, token });
    }
  });

  return {
    success: result.success,
    failed: result.failed,
    invalidTokens,
  };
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

  const [androidResult, iosResult] = await Promise.all([
    sendPlatformBatch(androidDevices, fcm.isFCMAvailable, fcm.sendToDevices, notification),
    sendPlatformBatch(iosDevices, apns.isAPNsAvailable, apns.sendToDevices, notification),
  ]);

  return {
    success: androidResult.success + iosResult.success,
    failed: androidResult.failed + iosResult.failed,
    invalidTokens: [...androidResult.invalidTokens, ...iosResult.invalidTokens],
  };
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
