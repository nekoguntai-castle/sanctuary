import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockConfig, mockGenerateRequestSignature, mockLogger } = vi.hoisted(() => ({
  mockConfig: {
    backendUrl: 'http://backend:3001',
    gatewaySecret: 'gateway-secret-with-32-characters!!',
    backendRequestTimeoutMs: 5000,
  },
  mockGenerateRequestSignature: vi.fn(() => ({
    signature: 'sig-123',
    timestamp: '1700000000000',
  })),
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../../src/config', () => ({
  config: mockConfig,
}));

vi.mock('../../../src/services/backendEvents/auth', () => ({
  generateRequestSignature: mockGenerateRequestSignature,
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

import {
  getDevicesForUser,
  removeInvalidDevice,
} from '../../../src/services/backendEvents/deviceTokens';

describe('backendEvents deviceTokens', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockConfig.gatewaySecret = 'gateway-secret-with-32-characters!!';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('getDevicesForUser', () => {
    it('uses signed headers when gateway secret is configured', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue([
          { id: 'd1', platform: 'ios', pushToken: 'tok', userId: 'u1' },
        ]),
      });

      const devices = await getDevicesForUser('u1');

      expect(mockGenerateRequestSignature).toHaveBeenCalledWith(
        'GET',
        '/api/v1/push/by-user/u1',
        null
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'http://backend:3001/api/v1/push/by-user/u1',
        expect.objectContaining({
          headers: {
            'X-Gateway-Signature': 'sig-123',
            'X-Gateway-Timestamp': '1700000000000',
          },
          signal: expect.any(AbortSignal),
        })
      );
      expect(devices).toEqual([{ id: 'd1', platform: 'ios', pushToken: 'tok', userId: 'u1' }]);
    });

    it('still uses signed headers when gateway secret is empty', async () => {
      mockConfig.gatewaySecret = '';
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue([]),
      });

      await getDevicesForUser('u1');

      expect(mockGenerateRequestSignature).toHaveBeenCalledWith(
        'GET',
        '/api/v1/push/by-user/u1',
        null
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'http://backend:3001/api/v1/push/by-user/u1',
        expect.objectContaining({
          headers: {
            'X-Gateway-Signature': 'sig-123',
            'X-Gateway-Timestamp': '1700000000000',
          },
          signal: expect.any(AbortSignal),
        })
      );
    });

    it('returns empty list and cancels unconsumed body for non-success responses', async () => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 503,
        body: { cancel },
      });

      await expect(getDevicesForUser('u1')).resolves.toEqual([]);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to fetch devices for user',
        expect.objectContaining({ userId: 'u1', status: 503 })
      );
    });

    it('returns empty list on fetch failures', async () => {
      fetchMock.mockRejectedValueOnce(new Error('network down'));

      await expect(getDevicesForUser('u1')).resolves.toEqual([]);
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Error fetching devices',
        expect.objectContaining({ error: 'network down' })
      );
    });
  });

  describe('removeInvalidDevice', () => {
    it('uses signed delete request, cancels unconsumed body, and logs successful cleanup', async () => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      fetchMock.mockResolvedValueOnce({ ok: true, body: { cancel } });

      await removeInvalidDevice('device-1', 'abcdefghijklmnopqrstuvwxyz');

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(mockGenerateRequestSignature).toHaveBeenCalledWith(
        'DELETE',
        '/api/v1/push/device/device-1',
        null
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'http://backend:3001/api/v1/push/device/device-1',
        expect.objectContaining({
          method: 'DELETE',
          headers: {
            'X-Gateway-Signature': 'sig-123',
            'X-Gateway-Timestamp': '1700000000000',
          },
          signal: expect.any(AbortSignal),
        })
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        'Removed invalid push token',
        expect.objectContaining({ deviceId: 'device-1', token: 'abcdefghij...' })
      );
    });

    it('warns and cancels unconsumed body when backend does not accept token removal', async () => {
      mockConfig.gatewaySecret = '';
      const cancel = vi.fn().mockResolvedValue(undefined);
      fetchMock.mockResolvedValueOnce({ ok: false, status: 404, body: { cancel } });

      await removeInvalidDevice('device-2', 'tok-2');

      expect(cancel).toHaveBeenCalledTimes(1);

      expect(fetchMock).toHaveBeenCalledWith(
        'http://backend:3001/api/v1/push/device/device-2',
        expect.objectContaining({
          method: 'DELETE',
          headers: {
            'X-Gateway-Signature': 'sig-123',
            'X-Gateway-Timestamp': '1700000000000',
          },
          signal: expect.any(AbortSignal),
        })
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to remove invalid token',
        expect.objectContaining({ deviceId: 'device-2', status: 404 })
      );
    });

    it('logs errors from removal failures without throwing', async () => {
      fetchMock.mockRejectedValueOnce(new Error('timeout'));

      await expect(removeInvalidDevice('device-3', 'tok-3')).resolves.toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Error removing invalid token',
        expect.objectContaining({ deviceId: 'device-3', error: 'timeout' })
      );
    });
  });
});
