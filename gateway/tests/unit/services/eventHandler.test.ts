/**
 * Event Handler Unit Tests
 *
 * Tests handleEvent() in isolation by mocking its dependencies:
 * push service, device tokens, and notification formatting.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

const mockSendToDevices = vi.fn();
vi.mock('../../../src/services/push', () => ({
  sendToDevices: (...args: unknown[]) => mockSendToDevices(...args),
}));

const mockGetDevicesForUser = vi.fn();
const mockRemoveInvalidDevice = vi.fn();
vi.mock('../../../src/services/backendEvents/deviceTokens', () => ({
  getDevicesForUser: (...args: unknown[]) => mockGetDevicesForUser(...args),
  removeInvalidDevice: (...args: unknown[]) => mockRemoveInvalidDevice(...args),
}));

const mockFormatNotificationForEvent = vi.fn();
vi.mock('../../../src/services/backendEvents/notifications', () => ({
  PUSH_EVENT_TYPES: ['transaction', 'confirmation', 'ai_insight', 'consolidation_suggestion'],
  formatNotificationForEvent: (...args: unknown[]) => mockFormatNotificationForEvent(...args),
}));

import { handleEvent } from '../../../src/services/backendEvents/eventHandler';
import type { BackendEvent } from '../../../src/services/backendEvents/types';

describe('handleEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should skip events that are not push event types', async () => {
    await handleEvent({ type: 'balance', walletId: 'w1', userId: 'u1', data: {} });
    await handleEvent({ type: 'sync', walletId: 'w1', userId: 'u1', data: {} });

    expect(mockGetDevicesForUser).not.toHaveBeenCalled();
    expect(mockSendToDevices).not.toHaveBeenCalled();
  });

  it('should skip events without userId', async () => {
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    await handleEvent({
      type: 'transaction',
      walletId: 'w1',
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    } as BackendEvent);

    expect(mockGetDevicesForUser).not.toHaveBeenCalled();
  });

  it('fans out to distinct plural users and suppresses duplicate devices', async () => {
    mockGetDevicesForUser
      .mockResolvedValueOnce([
        { id: 'shared', platform: 'android', pushToken: 'tok-shared', userId: 'u1' },
        { id: 'u1-only', platform: 'ios', pushToken: 'tok-u1', userId: 'u1' },
      ])
      .mockResolvedValueOnce([
        { id: 'shared', platform: 'android', pushToken: 'tok-shared', userId: 'u2' },
        { id: 'u2-only', platform: 'android', pushToken: 'tok-u2', userId: 'u2' },
      ]);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockSendToDevices.mockResolvedValue({ success: 3, failed: 0, invalidTokens: [] });

    await handleEvent({
      type: 'transaction', walletId: 'w1', userIds: ['u1', 'u2', 'u1'],
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });

    expect(mockGetDevicesForUser.mock.calls.map(([userId]) => userId)).toEqual(['u1', 'u2']);
    expect(mockFormatNotificationForEvent).toHaveBeenCalledTimes(1);
    expect(mockSendToDevices).toHaveBeenCalledWith([
      { id: 'shared', platform: 'android', pushToken: 'tok-shared' },
      { id: 'u1-only', platform: 'ios', pushToken: 'tok-u1' },
      { id: 'u2-only', platform: 'android', pushToken: 'tok-u2' },
    ], expect.any(Object));
  });

  it('bounds concurrent audience device lookups', async () => {
    const releases: Array<() => void> = [];
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockGetDevicesForUser.mockImplementation(() => new Promise((resolve) => {
      releases.push(() => resolve([]));
    }));

    const handling = handleEvent({
      type: 'transaction', walletId: 'w1', userIds: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'],
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });
    await vi.waitFor(() => expect(mockGetDevicesForUser).toHaveBeenCalledTimes(5));

    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(mockGetDevicesForUser).toHaveBeenCalledTimes(6));
    releases.splice(0).forEach((release) => release());
    await handling;
    expect(mockGetDevicesForUser.mock.calls.map(([userId]) => userId))
      .toEqual(['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
  });

  it('combines plural and legacy recipients without duplicate lookups', async () => {
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockGetDevicesForUser.mockResolvedValue([]);
    await handleEvent({
      type: 'transaction', walletId: 'w1', userId: 'legacy', userIds: ['new', 'legacy', ''],
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });
    expect(mockGetDevicesForUser.mock.calls.map(([userId]) => userId)).toEqual(['new', 'legacy']);
    expect(mockSendToDevices).not.toHaveBeenCalled();
  });

  it('does no provider work for an explicitly empty audience', async () => {
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    await handleEvent({
      type: 'transaction', walletId: 'w1', userIds: [],
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });
    expect(mockGetDevicesForUser).not.toHaveBeenCalled();
    expect(mockSendToDevices).not.toHaveBeenCalled();
  });

  it('should skip when user has no registered devices', async () => {
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockGetDevicesForUser.mockResolvedValue([]);

    await handleEvent({
      type: 'transaction',
      walletId: 'w1',
      userId: 'u1',
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });

    expect(mockGetDevicesForUser).toHaveBeenCalledWith('u1');
    expect(mockSendToDevices).not.toHaveBeenCalled();
  });

  it('skips backend device lookup when formatNotificationForEvent returns null', async () => {
    mockFormatNotificationForEvent.mockReturnValue(null);

    await handleEvent({
      type: 'confirmation',
      walletId: 'w1',
      userId: 'u1',
      data: { txid: 'tx1', confirmations: 2 },
    });

    expect(mockFormatNotificationForEvent).toHaveBeenCalled();
    expect(mockGetDevicesForUser).not.toHaveBeenCalled();
    expect(mockSendToDevices).not.toHaveBeenCalled();
  });

  it('should send push notification for valid event', async () => {
    const devices = [
      { id: 'd1', platform: 'android', pushToken: 'tok1', userId: 'u1' },
      { id: 'd2', platform: 'ios', pushToken: 'tok2', userId: 'u1' },
    ];
    const notification = { title: 'Bitcoin Received', body: 'Main: 1000 sats', data: {} };

    mockGetDevicesForUser.mockResolvedValue(devices);
    mockFormatNotificationForEvent.mockReturnValue(notification);
    mockSendToDevices.mockResolvedValue({ success: 2, failed: 0, invalidTokens: [] });

    await handleEvent({
      type: 'transaction',
      walletId: 'w1',
      walletName: 'Main',
      userId: 'u1',
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });

    expect(mockSendToDevices).toHaveBeenCalledWith(
      [
        { id: 'd1', platform: 'android', pushToken: 'tok1' },
        { id: 'd2', platform: 'ios', pushToken: 'tok2' },
      ],
      notification
    );
  });

  it('should map device fields correctly (only id, platform, pushToken)', async () => {
    mockGetDevicesForUser.mockResolvedValue([
      { id: 'd1', platform: 'ios', pushToken: 'apns-tok', userId: 'u1', extraField: 'ignored' },
    ]);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockSendToDevices.mockResolvedValue({ success: 1, failed: 0, invalidTokens: [] });

    await handleEvent({
      type: 'confirmation',
      walletId: 'w1',
      userId: 'u1',
      data: { txid: 'tx1', confirmations: 1 },
    });

    const pushDevices = mockSendToDevices.mock.calls[0][0];
    expect(pushDevices[0]).toEqual({ id: 'd1', platform: 'ios', pushToken: 'apns-tok' });
    expect(pushDevices[0]).not.toHaveProperty('userId');
    expect(pushDevices[0]).not.toHaveProperty('extraField');
  });

  it('should remove invalid tokens after push delivery', async () => {
    mockGetDevicesForUser.mockResolvedValue([
      { id: 'd1', platform: 'android', pushToken: 'bad-tok', userId: 'u1' },
    ]);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockSendToDevices.mockResolvedValue({
      success: 0,
      failed: 1,
      invalidTokens: [{ id: 'd1', token: 'bad-tok' }],
    });
    mockRemoveInvalidDevice.mockResolvedValue(undefined);

    await handleEvent({
      type: 'transaction',
      walletId: 'w1',
      userId: 'u1',
      data: { txid: 'tx1', type: 'sent', amount: 5000 },
    });

    expect(mockRemoveInvalidDevice).toHaveBeenCalledWith('d1', 'bad-tok');
  });

  it('removes multiple invalid tokens in bounded parallel batches', async () => {
    const devices = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((id) => ({
      id,
      platform: 'android' as const,
      pushToken: `tok-${id}`,
      userId: 'u1',
    }));
    const releases: Array<() => void> = [];
    mockGetDevicesForUser.mockResolvedValue(devices);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockSendToDevices.mockResolvedValue({
      success: 0,
      failed: 6,
      invalidTokens: devices.map((d) => ({ id: d.id, token: d.pushToken })),
    });
    mockRemoveInvalidDevice.mockImplementation(() => new Promise<void>((resolve) => {
      releases.push(resolve);
    }));

    const handling = handleEvent({
      type: 'ai_insight',
      walletId: 'w1',
      userId: 'u1',
      data: { insightId: 'ins1', insightType: 'utxo_health', severity: 'warning' },
    });

    await vi.waitFor(() => expect(mockRemoveInvalidDevice).toHaveBeenCalledTimes(5));
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(mockRemoveInvalidDevice).toHaveBeenCalledTimes(6));
    releases.splice(0).forEach((release) => release());
    await handling;

    expect(mockRemoveInvalidDevice).toHaveBeenCalledWith('d1', 'tok-d1');
    expect(mockRemoveInvalidDevice).toHaveBeenCalledWith('d6', 'tok-d6');
  });

  it('removes a duplicate invalid device only once', async () => {
    mockGetDevicesForUser.mockResolvedValue([
      { id: 'd1', platform: 'android', pushToken: 'tok1', userId: 'u1' },
    ]);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockSendToDevices.mockResolvedValue({
      success: 0,
      failed: 2,
      invalidTokens: [
        { id: 'd1', token: 'tok1' },
        { id: 'd1', token: 'tok1' },
      ],
    });
    mockRemoveInvalidDevice.mockResolvedValue(undefined);

    await handleEvent({
      type: 'transaction', walletId: 'w1', userIds: ['u1'],
      data: { txid: 'tx1', type: 'received', amount: 1000 },
    });

    expect(mockRemoveInvalidDevice).toHaveBeenCalledTimes(1);
    expect(mockRemoveInvalidDevice).toHaveBeenCalledWith('d1', 'tok1');
  });

  it('should not call removeInvalidDevice when there are no invalid tokens', async () => {
    mockGetDevicesForUser.mockResolvedValue([
      { id: 'd1', platform: 'android', pushToken: 'tok1', userId: 'u1' },
    ]);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
    mockSendToDevices.mockResolvedValue({ success: 1, failed: 0, invalidTokens: [] });

    await handleEvent({
      type: 'consolidation_suggestion',
      walletId: 'w1',
      userId: 'u1',
      data: { feeRate: 2 },
    });

    expect(mockRemoveInvalidDevice).not.toHaveBeenCalled();
  });

  it('should handle all push event types', async () => {
    const pushTypes = [
      'transaction',
      'confirmation',
      'ai_insight',
      'consolidation_suggestion',
    ] as const;

    for (const type of pushTypes) {
      vi.clearAllMocks();
      mockGetDevicesForUser.mockResolvedValue([
        { id: 'd1', platform: 'android', pushToken: 'tok1', userId: 'u1' },
      ]);
      mockFormatNotificationForEvent.mockReturnValue({ title: 'Test', body: 'Test', data: {} });
      mockSendToDevices.mockResolvedValue({ success: 1, failed: 0, invalidTokens: [] });

      await handleEvent({
        type,
        walletId: 'w1',
        userId: 'u1',
        data: { txid: 'tx1', type: 'received', amount: 1000 },
      } as BackendEvent);

      expect(mockGetDevicesForUser).toHaveBeenCalledWith('u1');
    }
  });

  it('should pass the full event to formatNotificationForEvent', async () => {
    const event: BackendEvent = {
      type: 'ai_insight',
      walletId: 'w1',
      walletName: 'Vault',
      userId: 'u1',
      data: {
        insightId: 'ins1',
        insightType: 'utxo_health',
        severity: 'critical',
      },
    };

    mockGetDevicesForUser.mockResolvedValue([
      { id: 'd1', platform: 'ios', pushToken: 'tok1', userId: 'u1' },
    ]);
    mockFormatNotificationForEvent.mockReturnValue({ title: 'Sign', body: 'Sign please', data: {} });
    mockSendToDevices.mockResolvedValue({ success: 1, failed: 0, invalidTokens: [] });

    await handleEvent(event);

    expect(mockFormatNotificationForEvent).toHaveBeenCalledWith(event);
  });
});
