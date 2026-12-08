/**
 * Auth API Tests
 *
 * Tests for authentication API: login, register, logout,
 * 2FA handling, cookie-backed session behavior, and user profile functions.
 */

import { beforeEach,describe,expect,it,vi } from 'vitest';

// Mock the API client. ADR 0001 / 0002: auth state lives in backend
// cookies, and the frontend calls endpoints through credentials:'include'.
const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPatch = vi.fn();

vi.mock('../../src/api/client', async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import('../../src/api/client')>()).ApiError,
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
  },
}));

import type { AuthResponse, PendingEmailVerificationResponse, TwoFactorRequiredResponse } from '../../src/api/auth';
import { ApiError } from '../../src/api/client';
import {
changePassword,
fetchTelegramChatId,
getCurrentUser,
getRegistrationStatus,
getUserGroups,
isPendingEmailVerification,
login,
logout,
register,
requires2FA,
resendPendingVerification,
searchUsers,
testTelegramConfig,
updatePreferences,
verifyEmail,
} from '../../src/api/auth';

describe('Auth API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ========================================
  // requires2FA type guard
  // ========================================
  describe('requires2FA', () => {
    it('should return true for 2FA required response', () => {
      const response: TwoFactorRequiredResponse = {
        requires2FA: true,
        tempToken: 'temp-123',
      };
      expect(requires2FA(response)).toBe(true);
    });

    it('should return false for normal auth response', () => {
      const response: AuthResponse = {
        user: {
          id: '1',
          username: 'test',
          isAdmin: false,
          preferences: {},
          createdAt: '2024-01-01',
        },
      };
      expect(requires2FA(response)).toBe(false);
    });
  });

  // ========================================
  // register
  // ========================================
  describe('register', () => {
    it('should POST registration data and return the auth response', async () => {
      // The backend sets the browser auth cookies on this response; the
      // response body carries only the user object for UserContext hydration.
      const mockResponse: AuthResponse = {
        user: {
          id: 'user-1',
          username: 'newuser',
          isAdmin: false,
          preferences: {},
          createdAt: '2024-01-01',
        },
      };
      mockPost.mockResolvedValue(mockResponse);

      const result = await register({
        username: 'newuser',
        password: 'securepass',
        email: 'newuser@example.com',
      });

      expect(mockPost).toHaveBeenCalledWith('/auth/register', {
        username: 'newuser',
        password: 'securepass',
        email: 'newuser@example.com',
      });
      expect(isPendingEmailVerification(result)).toBe(false);
      if (isPendingEmailVerification(result)) throw new Error('expected authenticated response');
      expect(result.user.username).toBe('newuser');
    });

    it('should post the required registration email', async () => {
      mockPost.mockResolvedValue({ user: { id: '1' } });

      await register({ username: 'user', password: 'pass', email: 'user@example.com' });

      expect(mockPost).toHaveBeenCalledWith('/auth/register', {
        username: 'user',
        password: 'pass',
        email: 'user@example.com',
      });
    });

    it('should return the pending email verification response shape', async () => {
      const mockResponse: PendingEmailVerificationResponse = {
        emailVerificationRequired: true,
        verificationEmailSent: true,
        email: 'user@example.com',
        message: 'Registration successful. Please check your email to verify your account.',
      };
      mockPost.mockResolvedValue(mockResponse);

      const result = await register({
        username: 'user',
        password: 'pass',
        email: 'user@example.com',
      });

      expect(isPendingEmailVerification(result)).toBe(true);
      expect(result).not.toHaveProperty('user');
    });
  });

  // ========================================
  // login
  // ========================================
  describe('login', () => {
    it('should POST login and return the auth response on success', async () => {
      const mockResponse: AuthResponse = {
        user: {
          id: 'user-1',
          username: 'testuser',
          isAdmin: false,
          preferences: {},
          createdAt: '2024-01-01',
        },
      };
      mockPost.mockResolvedValue(mockResponse);

      const result = await login({ username: 'testuser', password: 'pass' });

      expect(mockPost).toHaveBeenCalledWith('/auth/login', {
        username: 'testuser',
        password: 'pass',
      });
      expect(requires2FA(result)).toBe(false);
    });

    it('should return the 2FA pending shape when the backend requires 2FA', async () => {
      const mockResponse: TwoFactorRequiredResponse = {
        requires2FA: true,
        tempToken: 'temp-token',
      };
      mockPost.mockResolvedValue(mockResponse);

      const result = await login({ username: 'secureuser', password: 'pass' });

      expect(requires2FA(result)).toBe(true);
      expect((result as TwoFactorRequiredResponse).tempToken).toBe('temp-token');
    });
  });

  // ========================================
  // logout
  // ========================================
  describe('verifyEmail', () => {
    it('posts the token to the public verify endpoint', async () => {
      const response = { success: true, message: 'Email verified successfully', email: 'a@example.com' };
      mockPost.mockResolvedValue(response);

      await expect(verifyEmail('tok-123')).resolves.toEqual(response);

      expect(mockPost).toHaveBeenCalledWith('/auth/email/verify', { token: 'tok-123' });
    });
  });

  describe('resendPendingVerification', () => {
    it('posts the credentials to the pre-auth resend endpoint', async () => {
      const response = { success: true, message: 'If the account needs verification, a new email has been sent.' };
      mockPost.mockResolvedValue(response);

      await expect(resendPendingVerification({ username: 'alice', password: 'pw' })).resolves.toEqual(response);

      expect(mockPost).toHaveBeenCalledWith('/auth/email/resend-pending', { username: 'alice', password: 'pw' });
    });
  });

  describe('logout', () => {
    it('should POST /auth/logout through the mutation-safe client contract', async () => {
      mockPost.mockResolvedValue({ success: true });
      await expect(logout()).resolves.toEqual({ confirmed: true });
      expect(mockPost).toHaveBeenCalledWith('/auth/logout', {});
    });

    // Audit 2026-12-08, finding 14: every failure used to be swallowed, so a
    // failed POST left the HttpOnly cookies valid behind a logged-out UI.
    it('never throws, and reports an unanswered request as unconfirmed', async () => {
      // Logout is best-effort on the backend call: refresh-module cleanup
      // and React state reset in UserContext still run if the request fails
      // (for example, while offline), so the outcome is returned, not thrown.
      mockPost.mockRejectedValue(new Error('network down'));
      await expect(logout()).resolves.toEqual({ confirmed: false, reason: 'unreachable' });
    });

    // The real client wraps a network failure or its own timeout as status 0.
    it.each([0, 408])('reports a status %i failure as unreachable', async (status) => {
      mockPost.mockRejectedValue(new ApiError('Failed to fetch', status));
      await expect(logout()).resolves.toEqual({ confirmed: false, reason: 'unreachable' });
    });

    it.each([403, 500, 503])('reports a %i answer as unconfirmed', async (status) => {
      mockPost.mockRejectedValue(new ApiError('refused', status));
      await expect(logout()).resolves.toEqual({ confirmed: false, reason: 'rejected' });
    });

    it('treats a 401 as confirmed: no session is left to revoke', async () => {
      // The client has already refreshed and replayed once before a 401
      // surfaces here (ADR 0002).
      mockPost.mockRejectedValue(new ApiError('Unauthorized', 401));
      await expect(logout()).resolves.toEqual({ confirmed: true });
    });
  });

  // ========================================
  // getCurrentUser
  // ========================================
  describe('getCurrentUser', () => {
    it('should GET current user profile', async () => {
      const mockUser = {
        id: 'user-1',
        username: 'test',
        isAdmin: false,
        preferences: { darkMode: true },
        createdAt: '2024-01-01',
      };
      mockGet.mockResolvedValue(mockUser);

      const result = await getCurrentUser();

      expect(mockGet).toHaveBeenCalledWith('/auth/me');
      expect(result.username).toBe('test');
    });
  });

  // ========================================
  // updatePreferences
  // ========================================
  describe('updatePreferences', () => {
    it('should PATCH preferences', async () => {
      const prefs = { darkMode: true, unit: 'sats' as const };
      mockPatch.mockResolvedValue({ id: '1', preferences: prefs });

      await updatePreferences(prefs);

      expect(mockPatch).toHaveBeenCalledWith('/auth/me/preferences', prefs);
    });
  });

  // The legacy `isAuthenticated()` helper is intentionally absent: auth
  // state lives in backend cookies, and the frontend determines
  // "am I authenticated?" by calling /auth/me and interpreting the
  // response status. See tests/contexts/UserContext.test.tsx for the
  // /auth/me hydration test.

  // ========================================
  // changePassword
  // ========================================
  describe('changePassword', () => {
    it('should POST password change request', async () => {
      mockPost.mockResolvedValue({ message: 'Password changed' });

      const result = await changePassword({
        currentPassword: 'old',
        newPassword: 'new',
      });

      expect(mockPost).toHaveBeenCalledWith('/auth/me/change-password', {
        currentPassword: 'old',
        newPassword: 'new',
      });
      expect(result.message).toBe('Password changed');
    });
  });

  // ========================================
  // getUserGroups
  // ========================================
  describe('getUserGroups', () => {
    it('should GET user groups', async () => {
      const groups = [{ id: 'g1', name: 'Group 1', memberCount: 3, memberIds: ['1', '2', '3'] }];
      mockGet.mockResolvedValue(groups);

      const result = await getUserGroups();

      expect(mockGet).toHaveBeenCalledWith('/auth/me/groups');
      expect(result).toHaveLength(1);
    });
  });

  // ========================================
  // searchUsers
  // ========================================
  describe('searchUsers', () => {
    it('should GET search results with query param', async () => {
      mockGet.mockResolvedValue([{ id: '1', username: 'alice' }]);

      const result = await searchUsers('ali');

      expect(mockGet).toHaveBeenCalledWith('/auth/users/search', { q: 'ali' });
      expect(result[0].username).toBe('alice');
    });
  });

  // ========================================
  // getRegistrationStatus
  // ========================================
  describe('getRegistrationStatus', () => {
    it('should GET registration status', async () => {
      mockGet.mockResolvedValue({ enabled: true });

      const result = await getRegistrationStatus();

      expect(mockGet).toHaveBeenCalledWith('/auth/registration-status');
      expect(result.enabled).toBe(true);
    });
  });

  // ========================================
  // Telegram functions
  // ========================================
  describe('fetchTelegramChatId', () => {
    it('should POST bot token to fetch chat ID', async () => {
      mockPost.mockResolvedValue({ success: true, chatId: '12345', username: 'bot' });

      const result = await fetchTelegramChatId('bot-token-123');

      expect(mockPost).toHaveBeenCalledWith('/auth/telegram/chat-id', { botToken: 'bot-token-123' });
      expect(result.chatId).toBe('12345');
    });
  });

  describe('testTelegramConfig', () => {
    it('should POST test config', async () => {
      mockPost.mockResolvedValue({ success: true });

      const result = await testTelegramConfig('bot-token', 'chat-123');

      expect(mockPost).toHaveBeenCalledWith('/auth/telegram/test', {
        botToken: 'bot-token',
        chatId: 'chat-123',
      });
      expect(result.success).toBe(true);
    });
  });
});
