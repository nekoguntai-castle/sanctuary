/**
 * Push Notification Service Tests
 *
 * Tests the unified push notification interface and notification formatting.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the sub-services
vi.mock('../../../src/services/push/fcm', () => ({
  initializeFCM: vi.fn(() => true),
  isFCMAvailable: vi.fn(() => true),
  shutdownFCM: vi.fn().mockResolvedValue(undefined),
  sendToDevices: vi.fn(),
}));

vi.mock('../../../src/services/push/apns', () => ({
  initializeAPNs: vi.fn(() => true),
  isAPNsAvailable: vi.fn(() => true),
  shutdownAPNs: vi.fn(),
  sendToDevices: vi.fn(),
}));

vi.mock('../../../src/services/push/readiness', () => ({
  reportInvalidPushCredentialFiles: vi.fn(),
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import * as fcm from '../../../src/services/push/fcm';
import * as apns from '../../../src/services/push/apns';
import { reportInvalidPushCredentialFiles } from '../../../src/services/push/readiness';
import {
  initializePushServices,
  shutdownPushServices,
  sendToDevices,
  formatTransactionNotification,
  Device,
  PushNotification,
} from '../../../src/services/push';

describe('Push Notification Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset availability to default (both available)
    vi.mocked(fcm.isFCMAvailable).mockReturnValue(true);
    vi.mocked(apns.isAPNsAvailable).mockReturnValue(true);
  });

  describe('initializePushServices', () => {
    it('should initialize both FCM and APNs', () => {
      initializePushServices();

      expect(fcm.initializeFCM).toHaveBeenCalled();
      expect(apns.initializeAPNs).toHaveBeenCalled();
      expect(reportInvalidPushCredentialFiles).toHaveBeenCalledTimes(1);
    });
  });

  describe('shutdownPushServices', () => {
    it('should shutdown both APNs and FCM providers', async () => {
      await shutdownPushServices();

      expect(apns.shutdownAPNs).toHaveBeenCalled();
      expect(fcm.shutdownFCM).toHaveBeenCalled();
    });
  });

  describe('sendToDevices', () => {
    const notification: PushNotification = {
      title: 'Batch Test',
      body: 'Batch Body',
    };

    it('should route devices to correct services', async () => {
      const devices: Device[] = [
        { id: 'd1', platform: 'android', pushToken: 'fcm-1' },
        { id: 'd2', platform: 'android', pushToken: 'fcm-2' },
        { id: 'd3', platform: 'ios', pushToken: 'apns-1' },
      ];

      vi.mocked(fcm.sendToDevices).mockResolvedValue({
        success: 2,
        failed: 0,
        invalidTokens: [],
      });

      vi.mocked(apns.sendToDevices).mockResolvedValue({
        success: 1,
        failed: 0,
        invalidTokens: [],
      });

      const result = await sendToDevices(devices, notification);

      expect(fcm.sendToDevices).toHaveBeenCalledWith(['fcm-1', 'fcm-2'], notification);
      expect(apns.sendToDevices).toHaveBeenCalledWith(['apns-1'], notification);
      expect(result.success).toBe(3);
      expect(result.failed).toBe(0);
    });

    it('should collect invalid tokens from both services', async () => {
      const devices: Device[] = [
        { id: 'd1', platform: 'android', pushToken: 'fcm-invalid' },
        { id: 'd2', platform: 'ios', pushToken: 'apns-invalid' },
      ];

      vi.mocked(fcm.sendToDevices).mockResolvedValue({
        success: 0,
        failed: 1,
        invalidTokens: ['fcm-invalid'],
      });

      vi.mocked(apns.sendToDevices).mockResolvedValue({
        success: 0,
        failed: 1,
        invalidTokens: ['apns-invalid'],
      });

      const result = await sendToDevices(devices, notification);

      expect(result.invalidTokens).toHaveLength(2);
      expect(result.invalidTokens).toContainEqual({ id: 'd1', token: 'fcm-invalid' });
      expect(result.invalidTokens).toContainEqual({ id: 'd2', token: 'apns-invalid' });
    });

    it('should count failures when service is not available', async () => {
      vi.mocked(fcm.isFCMAvailable).mockReturnValue(false);
      vi.mocked(apns.isAPNsAvailable).mockReturnValue(false);

      const devices: Device[] = [
        { id: 'd1', platform: 'android', pushToken: 'fcm-1' },
        { id: 'd2', platform: 'ios', pushToken: 'apns-1' },
      ];

      const result = await sendToDevices(devices, notification);

      expect(result.success).toBe(0);
      expect(result.failed).toBe(2);
    });

    it('should send FCM and APNs batches concurrently', async () => {
      const devices: Device[] = [
        { id: 'd1', platform: 'android', pushToken: 'fcm-1' },
        { id: 'd2', platform: 'ios', pushToken: 'apns-1' },
      ];

      let resolveFcm!: (value: { success: number; failed: number; invalidTokens: string[] }) => void;
      let apnsStartedBeforeFcmSettled = false;

      vi.mocked(fcm.sendToDevices).mockImplementation(
        () => new Promise((resolve) => { resolveFcm = resolve; })
      );
      vi.mocked(apns.sendToDevices).mockImplementation(async () => {
        apnsStartedBeforeFcmSettled = true;
        return { success: 1, failed: 0, invalidTokens: [] };
      });

      const pending = sendToDevices(devices, notification);
      await vi.waitFor(() => expect(apns.sendToDevices).toHaveBeenCalledTimes(1));
      expect(apnsStartedBeforeFcmSettled).toBe(true);

      resolveFcm({ success: 1, failed: 0, invalidTokens: [] });
      const result = await pending;
      expect(result).toEqual({ success: 2, failed: 0, invalidTokens: [] });
    });

    it('should handle empty device list', async () => {
      const result = await sendToDevices([], notification);

      expect(result.success).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.invalidTokens).toHaveLength(0);
    });
  });

  describe('formatTransactionNotification', () => {
    it('should format received transaction notification', () => {
      const notification = formatTransactionNotification(
        'received',
        'Main Wallet',
        50000000, // 0.5 BTC in sats
        'txid123'
      );

      expect(notification.title).toBe('Bitcoin Received');
      expect(notification.body).toBe('Main Wallet: +0.50000000 BTC');
      expect(notification.data).toEqual({
        type: 'transaction',
        txid: 'txid123',
        walletName: 'Main Wallet',
      });
    });

    it('should format sent transaction notification', () => {
      const notification = formatTransactionNotification(
        'sent',
        'Savings',
        -100000, // Production sent events carry a negative wallet delta
        'txid456'
      );

      expect(notification.title).toBe('Bitcoin Sent');
      expect(notification.body).toBe('Savings: -0.00100000 BTC');
      expect(notification.data?.type).toBe('transaction');
    });

    it('formats a consolidation with its fee, not as a sent payment', () => {
      const notification = formatTransactionNotification(
        'consolidation',
        'Savings',
        -321, // A consolidation's wallet delta is its fee
        'txid789'
      );

      expect(notification.title).toBe('Consolidation Sent');
      expect(notification.body).toBe('Savings: fee 0.00000321 BTC');
      expect(notification.data?.type).toBe('transaction');
    });

    it('should format confirmed transaction notification', () => {
      const notification = formatTransactionNotification(
        'confirmed',
        'Cold Storage',
        100000000, // 1 BTC in sats
        'txid789'
      );

      expect(notification.title).toBe('Transaction Confirmed');
      expect(notification.body).toBe('Cold Storage: 1.00000000 BTC confirmed');
      expect(notification.data?.type).toBe('confirmation');
    });

    it('should handle very small amounts', () => {
      const notification = formatTransactionNotification(
        'received',
        'Test',
        1, // 1 sat
        'txid000'
      );

      expect(notification.body).toBe('Test: +0.00000001 BTC');
    });

    it('should handle large amounts', () => {
      const notification = formatTransactionNotification(
        'received',
        'Whale Wallet',
        2100000000000000, // 21 million BTC in sats
        'txidmax'
      );

      expect(notification.body).toContain('21000000');
    });
  });
});
