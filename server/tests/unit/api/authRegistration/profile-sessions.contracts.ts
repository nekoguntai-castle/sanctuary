import { describe, expect, it, vi } from 'vitest';
import { app } from './authRegistrationTestHarness';
import request from 'supertest';
import { mockPrismaClient } from '../../../mocks/prisma';
import { Prisma } from '../../../../src/generated/prisma/client';
import { OPERATOR_ATTESTED_EVIDENCE_LABEL } from '@sanctuary/shared/constants/hardwareWalletCapabilities';
import { getConfig } from '../../../../src/config';

export function registerAuthProfileSessionsTests(): void {
  describe('GET /auth/me - Get Current User', () => {
    it('should return current user without password', async () => {
      const mockUser = {
        id: 'test-user-id',
        username: 'testuser',
        email: 'test@example.com',
        isAdmin: false,
        preferences: { darkMode: true },
        createdAt: new Date(),
        twoFactorEnabled: false,
        password: 'hashed-password-value',
      };

      mockPrismaClient.user.findUnique.mockResolvedValue(mockUser);
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .get('/api/v1/auth/me');

      expect(response.status).toBe(200);
      expect(response.body.username).toBe('testuser');
      expect(response.body.password).toBeUndefined();
      expect(response.body.usingDefaultPassword).toBe(false);
      expect(response.body.hardwareWalletAttestation).toEqual({
        vendors: [],
        label: OPERATOR_ATTESTED_EVIDENCE_LABEL,
      });
    });

    it('reports the operator-attested vendors for this instance', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'test-user-id',
        username: 'testuser',
        email: 'test@example.com',
        isAdmin: false,
        preferences: null,
        createdAt: new Date(),
        twoFactorEnabled: false,
        password: 'hashed-password-value',
      });
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);
      const config = getConfig() as { hardwareWallet?: { operatorAttestedVendors: readonly string[] } };
      config.hardwareWallet = { operatorAttestedVendors: ['trezor'] };

      try {
        const response = await request(app).get('/api/v1/auth/me');

        expect(response.status).toBe(200);
        expect(response.body.hardwareWalletAttestation).toEqual({
          vendors: ['trezor'],
          label: OPERATOR_ATTESTED_EVIDENCE_LABEL,
        });
      } finally {
        delete config.hardwareWallet;
      }
    });

    it('should detect when user is using default password', async () => {
      const mockUser = {
        id: 'test-user-id',
        username: 'testuser',
        email: 'test@example.com',
        isAdmin: false,
        preferences: null,
        createdAt: new Date(),
        twoFactorEnabled: false,
        password: 'initial-password-hash',
      };

      mockPrismaClient.user.findUnique.mockResolvedValue(mockUser);
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'initialPassword_test-user-id',
        value: 'initial-password-hash', // Same as user's current password
      });

      const response = await request(app)
        .get('/api/v1/auth/me');

      expect(response.status).toBe(200);
      expect(response.body.usingDefaultPassword).toBe(true);
    });

    it('should return 404 when user not found', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .get('/api/v1/auth/me');

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    });

    it('should handle database errors gracefully', async () => {
      mockPrismaClient.user.findUnique.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .get('/api/v1/auth/me');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('PATCH /auth/me/preferences - Update Preferences', () => {
    it('returns the normal 409 envelope after bounded serialization conflicts', async () => {
      const conflict = new Prisma.PrismaClientKnownRequestError('write conflict', {
        code: 'P2034',
        clientVersion: 'test',
      });
      mockPrismaClient.$transaction.mockRejectedValue(conflict);

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ darkMode: false });

      expect(response.status).toBe(409);
      expect(response.body).toEqual(expect.objectContaining({
        error: 'Conflict',
        code: 'CONFLICT',
      }));
      expect(mockPrismaClient.$transaction).toHaveBeenCalledTimes(3);
      expect(mockPrismaClient.user.update).not.toHaveBeenCalled();
    });

    it('should update user preferences', async () => {
      const currentUser = {
        preferences: { darkMode: true, theme: 'sanctuary' },
      };

      const updatedUser = {
        id: 'test-user-id',
        username: 'testuser',
        email: 'test@example.com',
        isAdmin: false,
        preferences: { darkMode: false, theme: 'sanctuary', unit: 'btc' },
        twoFactorEnabled: false,
        createdAt: new Date(),
      };

      mockPrismaClient.user.findUnique.mockResolvedValue(currentUser);
      mockPrismaClient.user.update.mockResolvedValue(updatedUser);

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ darkMode: false, unit: 'btc' });

      expect(response.status).toBe(200);
      expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
        where: { id: 'test-user-id' },
        data: {
          preferences: expect.objectContaining({
            darkMode: false,
            unit: 'btc',
          }),
        },
        select: expect.any(Object),
      });
    });

    it('merges a telegram patch one level deep so per-wallet settings survive a global save', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        preferences: {
          telegram: { botToken: 'a', chatId: '1', enabled: true, wallets: { w1: { enabled: true } } },
        },
      });
      mockPrismaClient.user.update.mockResolvedValue({ id: 'test-user-id', preferences: {} });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ telegram: { enabled: false } });

      expect(response.status).toBe(200);
      const persisted = mockPrismaClient.user.update.mock.calls[0][0].data.preferences;
      expect(persisted.telegram).toEqual({
        botToken: 'a',
        chatId: '1',
        enabled: false,
        wallets: { w1: { enabled: true } },
      });
    });

    it('still replaces telegram wallets when the patch carries an explicit wallets key', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        preferences: { telegram: { botToken: 'a', enabled: true, wallets: { w1: { enabled: true } } } },
      });
      mockPrismaClient.user.update.mockResolvedValue({ id: 'test-user-id', preferences: {} });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ telegram: { wallets: {} } });

      expect(response.status).toBe(200);
      const persisted = mockPrismaClient.user.update.mock.calls[0][0].data.preferences;
      expect(persisted.telegram.wallets).toEqual({});
    });

    it('keeps stored telegram settings untouched by a patch without telegram', async () => {
      const telegram = { botToken: 'a', enabled: true, wallets: { w1: { enabled: true } } };
      mockPrismaClient.user.findUnique.mockResolvedValue({ preferences: { telegram } });
      mockPrismaClient.user.update.mockResolvedValue({ id: 'test-user-id', preferences: {} });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ darkMode: false });

      expect(response.status).toBe(200);
      expect(mockPrismaClient.user.update.mock.calls[0][0].data.preferences.telegram).toEqual(telegram);
    });

    it('should merge with default preferences for new users', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({ preferences: null });
      mockPrismaClient.user.update.mockResolvedValue({
        id: 'test-user-id',
        username: 'testuser',
        email: null,
        isAdmin: false,
        preferences: { darkMode: true, theme: 'sanctuary', unit: 'sats' },
        twoFactorEnabled: false,
        createdAt: new Date(),
      });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ unit: 'sats' });

      expect(response.status).toBe(200);
      // Should include defaults merged with new values
      expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
        where: { id: 'test-user-id' },
        data: {
          preferences: expect.objectContaining({
            darkMode: true, // default
            theme: 'sanctuary', // default
            unit: 'sats', // provided
          }),
        },
        select: expect.any(Object),
      });
    });

    it('should canonicalize stored preference values and preserve unknown preference keys', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        preferences: {
          darkMode: false,
          fiatCurrency: 'EUR',
          existingUnknown: 'keep-me',
        },
      });
      mockPrismaClient.user.update.mockResolvedValue({
        id: 'test-user-id',
        username: 'testuser',
        email: null,
        isAdmin: false,
        preferences: {},
        twoFactorEnabled: false,
        createdAt: new Date(),
      });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({
          fiatCurrency: ' usd ',
          selectedNetwork: 'testnet',
          customPreference: { enabled: true },
          notificationSounds: {
            enabled: true,
            volume: 40,
            confirmation: {
              sound: 'chime',
              mobileOnlyKey: 'preserve nested extension',
            },
          },
        });

      expect(response.status).toBe(200);
      expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
        where: { id: 'test-user-id' },
        data: {
          preferences: expect.objectContaining({
            darkMode: false,
            existingUnknown: 'keep-me',
            fiatCurrency: 'USD',
            selectedNetwork: 'testnet3',
            customPreference: { enabled: true },
            notificationSounds: expect.objectContaining({
              enabled: true,
              volume: 40,
              confirmation: expect.objectContaining({
                sound: 'chime',
                mobileOnlyKey: 'preserve nested extension',
              }),
            }),
          }),
        },
        select: expect.any(Object),
      });
    });

    it('should accept empty preference patches and preserve existing preferences', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        preferences: {
          darkMode: false,
          fiatCurrency: 'eur',
          selectedNetwork: 'testnet',
          customPreference: 'existing',
        },
      });
      mockPrismaClient.user.update.mockResolvedValue({
        id: 'test-user-id',
        username: 'testuser',
        email: null,
        isAdmin: false,
        preferences: {},
        twoFactorEnabled: false,
        createdAt: new Date(),
      });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({});

      expect(response.status).toBe(200);
      expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
        where: { id: 'test-user-id' },
        data: {
          preferences: expect.objectContaining({
            darkMode: false,
            customPreference: 'existing',
            unit: 'sats',
            fiatCurrency: 'EUR',
            selectedNetwork: 'testnet3',
          }),
        },
        select: expect.any(Object),
      });
    });

    it('should ignore malformed stored preferences when merging a valid patch', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        preferences: ['legacy-array-preferences'],
      });
      mockPrismaClient.user.update.mockResolvedValue({
        id: 'test-user-id',
        username: 'testuser',
        email: null,
        isAdmin: false,
        preferences: {},
        twoFactorEnabled: false,
        createdAt: new Date(),
      });

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ showFiat: false });

      expect(response.status).toBe(200);
      const preferences = mockPrismaClient.user.update.mock.calls[0][0].data.preferences;
      expect(Array.isArray(preferences)).toBe(false);
      expect(preferences).not.toHaveProperty('0');
      expect(preferences).toEqual(expect.objectContaining({
        showFiat: false,
        unit: 'sats',
        fiatCurrency: 'USD',
      }));
    });

    it('should reject non-object preference updates', async () => {
      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send(['darkMode']);

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(mockPrismaClient.user.update).not.toHaveBeenCalled();
    });

    it('should reject invalid known preference field types', async () => {
      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ darkMode: 'yes' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(mockPrismaClient.user.update).not.toHaveBeenCalled();
    });

    it('should reject invalid known preference values even when unknown keys are valid', async () => {
      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({
          unit: 'mbtc',
          patternOpacity: -1,
          flyoutOpacity: 49,
          customPreference: true,
        });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(mockPrismaClient.user.update).not.toHaveBeenCalled();
    });

    it('should handle database errors gracefully', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({ preferences: {} });
      mockPrismaClient.user.update.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .patch('/api/v1/auth/me/preferences')
        .send({ darkMode: true });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('GET /auth/me/groups - Get User Groups', () => {
    it('should return user groups', async () => {
      const mockGroups = [
        {
          id: 'group-1',
          name: 'Family',
          description: 'Family group',
          members: [
            { userId: 'test-user-id', role: 'owner' },
            { userId: 'user-2', role: 'member' },
          ],
        },
      ];

      mockPrismaClient.group.findMany.mockResolvedValue(mockGroups);

      const response = await request(app)
        .get('/api/v1/auth/me/groups');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(response.body[0].name).toBe('Family');
      expect(response.body[0].memberCount).toBe(2);
    });

    it('should return empty array when user has no groups', async () => {
      mockPrismaClient.group.findMany.mockResolvedValue([]);

      const response = await request(app)
        .get('/api/v1/auth/me/groups');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
    });

    it('should handle database errors gracefully', async () => {
      mockPrismaClient.group.findMany.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .get('/api/v1/auth/me/groups');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('GET /auth/users/search - Search Users', () => {
    it('should search users by username', async () => {
      const mockUsers = [
        { id: 'user-1', username: 'testuser1' },
        { id: 'user-2', username: 'testuser2' },
      ];

      mockPrismaClient.user.findMany.mockResolvedValue(mockUsers);

      const response = await request(app)
        .get('/api/v1/auth/users/search?q=test');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(2);
      expect(mockPrismaClient.user.findMany).toHaveBeenCalledWith({
        where: {
          username: {
            contains: 'test',
            mode: 'insensitive',
          },
        },
        select: { id: true, username: true },
        take: 10,
      });
    });

    it('should reject query shorter than 2 characters', async () => {
      const response = await request(app)
        .get('/api/v1/auth/users/search?q=a');

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Validation failed');
      expect(response.body.details.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'q',
            message: expect.stringContaining('at least 2 characters'),
          }),
        ])
      );
    });

    it('should reject missing query parameter', async () => {
      const response = await request(app)
        .get('/api/v1/auth/users/search');

      expect(response.status).toBe(400);
    });

    it('should handle database errors gracefully', async () => {
      mockPrismaClient.user.findMany.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .get('/api/v1/auth/users/search?q=test');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  // ========================================
  // Sessions Routes
  // ========================================

  describe('GET /auth/sessions - List Sessions', () => {
    it('should return user sessions', async () => {
      const { getUserSessions } = await import('../../../../src/services/refreshTokenService');
      const mockGetUserSessions = vi.mocked(getUserSessions);

      const mockSessions = [
        {
          id: 'session-1',
          deviceId: null,
          deviceName: 'Chrome on Mac',
          userAgent: 'Mozilla/5.0...',
          ipAddress: '192.168.1.1',
          createdAt: new Date('2024-01-01'),
          lastUsedAt: new Date('2024-01-10'),
          isCurrent: true,
        },
        {
          id: 'session-2',
          deviceId: null,
          deviceName: 'Firefox on Windows',
          userAgent: 'Mozilla/5.0...',
          ipAddress: '192.168.1.2',
          createdAt: new Date('2024-01-02'),
          lastUsedAt: new Date('2024-01-08'),
          isCurrent: false,
        },
      ];

      mockGetUserSessions.mockResolvedValue(mockSessions);

      const response = await request(app)
        .get('/api/v1/auth/sessions');

      expect(response.status).toBe(200);
      expect(response.body.sessions).toHaveLength(2);
      expect(response.body.count).toBe(2);
      expect(response.body.sessions[0].deviceName).toBe('Chrome on Mac');
      expect(response.body.sessions[0].isCurrent).toBe(true);
    });

    it('should mark current session when refresh token header provided', async () => {
      const { getUserSessions } = await import('../../../../src/services/refreshTokenService');
      const mockGetUserSessions = vi.mocked(getUserSessions);

      mockGetUserSessions.mockResolvedValue([]);

      await request(app)
        .get('/api/v1/auth/sessions')
        .set('X-Refresh-Token', 'some-refresh-token');

      expect(mockGetUserSessions).toHaveBeenCalledWith('test-user-id', 'hashed-token');
    });

    it('should mark current session from sanctuary_refresh cookie before header fallback', async () => {
      const { getUserSessions } = await import('../../../../src/services/refreshTokenService');
      const { hashToken } = await import('../../../../src/utils/jwt');
      const mockGetUserSessions = vi.mocked(getUserSessions);
      const mockHashToken = vi.mocked(hashToken);

      mockGetUserSessions.mockResolvedValue([]);

      await request(app)
        .get('/api/v1/auth/sessions')
        .set('Cookie', ['sanctuary_refresh=cookie-refresh-token'])
        .set('X-Refresh-Token', 'header-refresh-token');

      expect(mockHashToken).toHaveBeenCalledWith('cookie-refresh-token');
      expect(mockGetUserSessions).toHaveBeenCalledWith('test-user-id', 'hashed-token');
    });

    it('derives expiresIn from signed JWT exp/iat claims with safe fallback', async () => {
      const { decodeToken } = await import('../../../../src/utils/jwt');
      const { getAccessTokenExpiresInSeconds } = await import('../../../../src/api/auth/sessionResponse');
      const mockDecode = vi.mocked(decodeToken);

      mockDecode.mockReturnValueOnce({ iat: 1000, exp: 1900 } as any);
      expect(getAccessTokenExpiresInSeconds('tok-15m')).toBe(900);

      const now = Math.floor(Date.now() / 1000);
      mockDecode.mockReturnValueOnce({ exp: now + 600 } as any);
      expect(getAccessTokenExpiresInSeconds('tok-exp-only')).toBeGreaterThanOrEqual(598);

      mockDecode.mockReturnValueOnce(null);
      expect(getAccessTokenExpiresInSeconds('tok-invalid')).toBe(3600);
    });

    it('should show Unknown Device when deviceName is missing', async () => {
      const { getUserSessions } = await import('../../../../src/services/refreshTokenService');
      const mockGetUserSessions = vi.mocked(getUserSessions);

      const mockSessions = [
        {
          id: 'session-1',
          deviceId: null,
          deviceName: null, // No device name
          userAgent: 'Mozilla/5.0...',
          ipAddress: '192.168.1.1',
          createdAt: new Date('2024-01-01'),
          lastUsedAt: new Date('2024-01-10'),
          isCurrent: false,
        },
      ];

      mockGetUserSessions.mockResolvedValue(mockSessions);

      const response = await request(app)
        .get('/api/v1/auth/sessions');

      expect(response.status).toBe(200);
      expect(response.body.sessions[0].deviceName).toBe('Unknown Device');
    });

    it('should handle service errors gracefully', async () => {
      const { getUserSessions } = await import('../../../../src/services/refreshTokenService');
      const mockGetUserSessions = vi.mocked(getUserSessions);

      mockGetUserSessions.mockRejectedValue(new Error('Service error'));

      const response = await request(app)
        .get('/api/v1/auth/sessions');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('DELETE /auth/sessions/:id - Revoke Session', () => {
    it('should revoke a session', async () => {
      const { revokeSession } = await import('../../../../src/services/refreshTokenService');
      const mockRevokeSession = vi.mocked(revokeSession);

      mockRevokeSession.mockResolvedValue(true);

      const response = await request(app)
        .delete('/api/v1/auth/sessions/session-1');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(mockRevokeSession).toHaveBeenCalledWith('session-1', 'test-user-id');
    });

    it('should return 404 when session not found', async () => {
      const { revokeSession } = await import('../../../../src/services/refreshTokenService');
      const mockRevokeSession = vi.mocked(revokeSession);

      mockRevokeSession.mockResolvedValue(false);

      const response = await request(app)
        .delete('/api/v1/auth/sessions/non-existent');

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    });

    it('should audit revoke session with unknown username fallback', async () => {
      const { revokeSession } = await import('../../../../src/services/refreshTokenService');
      const mockRevokeSession = vi.mocked(revokeSession);
      const { auditService } = await import('../../../../src/services/auditService');

      mockRevokeSession.mockResolvedValue(true);

      const response = await request(app)
        .delete('/api/v1/auth/sessions/session-unknown-user')
        .set('X-Test-No-Username', '1');

      expect(response.status).toBe(200);
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'unknown',
          details: expect.objectContaining({ sessionId: 'session-unknown-user' }),
        })
      );
    });

    it('should handle service errors gracefully', async () => {
      const { revokeSession } = await import('../../../../src/services/refreshTokenService');
      const mockRevokeSession = vi.mocked(revokeSession);

      mockRevokeSession.mockRejectedValue(new Error('Service error'));

      const response = await request(app)
        .delete('/api/v1/auth/sessions/session-1');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  // ========================================
  // Login Routes
  // ========================================

}
