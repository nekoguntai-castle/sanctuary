import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { app } from './auth2faTestHarness';
import { mockPrismaClient } from '../auth.testHelpers';
import { expectCanonicalAuthSessionUser } from '../authSessionUser.contractHelper';
import { Prisma } from '../../../../src/generated/prisma/client';
import { TWO_FA_ACCOUNT_RATE_LIMIT_MESSAGE } from '../../../../src/services/rateLimiting/policyMessages';

function totpStepAlreadyConsumedError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`jti`)', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

export function registerTwoFactorVerifyContracts() {
  it('rejects and clears a stale browser cookie pair before 2FA verification executes', async () => {
    mockPrismaClient.user.findUnique.mockClear();
    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', ['sanctuary_access=stale-access'])
      .send({ tempToken: 'preserved-temp-token', code: '123456' })
      .expect(403);

    expect(response.body.code).toBe('AUTH_CSRF_SESSION_STALE');
    expect(response.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringMatching(/^sanctuary_access=;/),
      expect.stringMatching(/^sanctuary_refresh=;/),
      expect.stringMatching(/^sanctuary_csrf=;/),
    ]));
    expect(mockPrismaClient.user.findUnique).not.toHaveBeenCalled();
  });

  it('should return 400 when tempToken or code is missing', async () => {
    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'some-token' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Temporary token and verification code are required');
  });

  it('should return 401 when tempToken is invalid', async () => {
    const { verify2FAToken } = await import('../../../../src/utils/jwt');
    const mockVerify2FA = vi.mocked(verify2FAToken);
    mockVerify2FA.mockRejectedValueOnce(new Error('Invalid token'));

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'invalid-token', code: '123456' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid or expired temporary token');
  });

  it('should return 401 when user not found or 2FA not enabled', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue(null);

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: '123456' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid authentication state');
  });

  it('should return 401 when code is invalid', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: null,
    });

    const { verifyTokenStep } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: false });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: '000000' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid verification code');
  });

  it('should reject a replayed TOTP code whose time step was already consumed (today: accepted)', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: null,
    });

    const { verifyTokenStep } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: true, timeStep: 41152264 });
    // A prior submission (or a concurrent one) already consumed this step.
    mockPrismaClient.consumedTotpStep.create.mockRejectedValueOnce(totpStepAlreadyConsumedError());

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: '123456' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid verification code');
  });

  it('should return 401 when the temporary token session version is stale', async () => {
    const { verify2FAToken } = await import('../../../../src/utils/jwt');
    vi.mocked(verify2FAToken).mockResolvedValueOnce({
      userId: 'test-user-id',
      username: 'testuser',
      isAdmin: false,
      sessionVersion: 1,
    });
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      isAdmin: false,
      sessionVersion: 2,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: null,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'stale-token', code: '123456' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid or expired temporary token');
  });

  it('should successfully verify 2FA and return tokens', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      email: 'test@example.com',
      emailVerified: true,
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      preferences: { darkMode: true },
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: '123456' });

    expect(response.status).toBe(200);
    // Phase 6: browser auth is cookie-only; JSON body no longer carries tokens.
    expect(response.body.token).toBeUndefined();
    expect(response.body.refreshToken).toBeUndefined();
    expectCanonicalAuthSessionUser(response.body.user, {
      id: 'test-user-id',
      username: 'testuser',
      email: 'test@example.com',
      emailVerified: true,
      isAdmin: false,
      preferences: { darkMode: true },
      twoFactorEnabled: true,
      usingDefaultPassword: false,
    });
  });

  it('should successfully verify using backup code', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      email: 'test@example.com',
      emailVerified: true,
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
      preferences: { darkMode: true },
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    // Reset and configure mocks for backup code path
    const twoFactorService = await import('../../../../src/services/twoFactorService');
    vi.mocked(twoFactorService.isBackupCode).mockReset().mockReturnValue(true);
    vi.mocked(twoFactorService.verifyBackupCode).mockReset().mockResolvedValue({ valid: true, updatedCodesJson: '[]' });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: 'BACKUP-CODE' });

    expect(response.status).toBe(200);
    // Phase 6: tokens are delivered via Set-Cookie, not body.
    expect(response.body.token).toBeUndefined();
    const setCookie = response.headers['set-cookie'];
    expect(setCookie).toBeDefined();
    expect(mockPrismaClient.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'test-user-id',
        twoFactorEnabled: true,
        twoFactorSecret: { not: null },
        twoFactorBackupCodes: '[{"hash":"h1"}]',
      },
      data: {
        twoFactorBackupCodes: '[]',
      },
    });
  });

  it('should reject a backup code result that lacks durable updated JSON', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      email: 'test@example.com',
      emailVerified: true,
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
      preferences: { darkMode: true },
    });

    const twoFactorService = await import('../../../../src/services/twoFactorService');
    vi.mocked(twoFactorService.isBackupCode).mockReset().mockReturnValue(true);
    vi.mocked(twoFactorService.verifyBackupCode).mockReset().mockResolvedValue({
      valid: true,
      updatedCodesJson: null,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: 'BACKUP-CODE' });

    expect(response.status).toBe(401);
    expect(mockPrismaClient.user.update).not.toHaveBeenCalled();
    expect(mockPrismaClient.user.updateMany).not.toHaveBeenCalled();
  });

  it('should reject a concurrently reused backup code when compare-and-swap loses', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      email: 'test@example.com',
      emailVerified: true,
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
      preferences: { darkMode: true },
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 0 });

    const twoFactorService = await import('../../../../src/services/twoFactorService');
    vi.mocked(twoFactorService.isBackupCode).mockReset().mockReturnValue(true);
    vi.mocked(twoFactorService.verifyBackupCode).mockReset().mockResolvedValue({ valid: true, updatedCodesJson: '[]' });
    const { createRefreshToken } = await import('../../../../src/services/refreshTokenService');
    vi.mocked(createRefreshToken).mockClear();

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: 'BACKUP-CODE' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid verification code');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(createRefreshToken).not.toHaveBeenCalled();
  });

  it('should reject invalid backup code', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
    });

    // Reset and configure mocks for backup code path with invalid code
    const twoFactorService = await import('../../../../src/services/twoFactorService');
    vi.mocked(twoFactorService.isBackupCode).mockReset().mockReturnValue(true);
    vi.mocked(twoFactorService.verifyBackupCode).mockReset().mockResolvedValue({
      valid: false,
      updatedCodesJson: null,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: 'INVALID-BACKUP' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid verification code');
  });

  it('should handle errors gracefully', async () => {
    mockPrismaClient.user.findUnique.mockRejectedValue(new Error('Database error'));

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: '123456' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
  });

  it('Phase 2: sets sanctuary_access/refresh/csrf cookies and X-Access-Expires-At header on success', async () => {
    // Earlier tests in this describe block leave twoFactorService mocks in
    // the backup-code-path state. Reset them to the happy-path TOTP config
    // so this test exercises the same code path as the original success
    // test at "should successfully verify 2FA and return tokens".
    const twoFactorService = await import('../../../../src/services/twoFactorService');
    vi.mocked(twoFactorService.isBackupCode).mockReset().mockReturnValue(false);
    vi.mocked(twoFactorService.verifyTokenStep).mockReset().mockReturnValue({ valid: true, timeStep: 1 });

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      email: 'test@example.com',
      emailVerified: true,
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      preferences: { darkMode: true },
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ tempToken: 'valid-token', code: '123456' });

    expect(response.status).toBe(200);
    // Phase 6: JSON fields are gone; tokens are delivered via cookies.
    expect(response.body.token).toBeUndefined();
    expect(response.body.refreshToken).toBeUndefined();

    const setCookie = response.headers['set-cookie'];
    const rawCookies: string[] = Array.isArray(setCookie)
      ? (setCookie as string[])
      : typeof setCookie === 'string'
        ? [setCookie as string]
        : [];
    const names = rawCookies.map((c) => c.split(';')[0].split('=')[0]);
    expect(names).toContain('sanctuary_access');
    expect(names).toContain('sanctuary_refresh');
    expect(names).toContain('sanctuary_csrf');

    const accessCookie = rawCookies.find((c) => c.startsWith('sanctuary_access='));
    expect(accessCookie).toContain('HttpOnly');
    expect(accessCookie).toContain('SameSite=Strict');
    expect(accessCookie).toContain('Path=/');
    expect(accessCookie).not.toContain('Domain=');

    const refreshCookie = rawCookies.find((c) => c.startsWith('sanctuary_refresh='));
    expect(refreshCookie).toContain('HttpOnly');
    expect(refreshCookie).toContain('SameSite=Strict');
    expect(refreshCookie).toContain('Path=/api/v1/auth');
    expect(refreshCookie).not.toContain('Domain=');

    const csrfCookie = rawCookies.find((c) => c.startsWith('sanctuary_csrf='));
    expect(csrfCookie).not.toContain('HttpOnly');
    expect(csrfCookie).toContain('SameSite=Strict');
    expect(csrfCookie).toContain('Path=/');
    expect(csrfCookie).not.toContain('Domain=');
    expect(csrfCookie?.match(/Expires=([^;]+)/)?.[1]).toBe(
      accessCookie?.match(/Expires=([^;]+)/)?.[1],
    );

    const expiresHeader = response.headers['x-access-expires-at'];
    expect(typeof expiresHeader).toBe('string');
    const date = new Date(expiresHeader as string);
    expect(Number.isNaN(date.getTime())).toBe(false);
  });

  describe('per-account attempt cap', () => {
    const pending2faUser = {
      id: 'test-user-id',
      username: 'testuser',
      isAdmin: false,
      sessionVersion: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: null,
    };

    async function expectCodeNotChecked() {
      const twoFactorService = await import('../../../../src/services/twoFactorService');
      expect(twoFactorService.verifyTokenStep).not.toHaveBeenCalled();
      expect(twoFactorService.isBackupCode).not.toHaveBeenCalled();
      expect(twoFactorService.verifyBackupCode).not.toHaveBeenCalled();
    }

    it('returns 429 with Retry-After and does not check the code when the account bucket is exhausted', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue(pending2faUser);
      const { rateLimitService } = await import('../../../../src/services/rateLimiting');
      const { auditService } = await import('../../../../src/services/auditService');
      vi.mocked(rateLimitService.consume).mockResolvedValueOnce({
        allowed: false, remaining: 0, limit: 10, resetAt: Date.now() + 900_000, retryAfter: 900,
      });

      const response = await request(app)
        .post('/api/v1/auth/2fa/verify')
        .send({ tempToken: 'valid-token', code: '123456' });

      expect(response.status).toBe(429);
      expect(response.headers['retry-after']).toBe('900');
      expect(response.body.message).toBe(TWO_FA_ACCOUNT_RATE_LIMIT_MESSAGE);
      expect(rateLimitService.consume).toHaveBeenCalledWith('auth:2fa-account', 'user:test-user-id');
      expect(auditService.log).toHaveBeenCalledWith(expect.objectContaining({
        action: 'TWO_FACTOR_FAILED',
        details: expect.objectContaining({ reason: 'account_rate_limited' }),
      }));
      await expectCodeNotChecked();
    });

    it('returns 429 without a Retry-After header when the denial carries no retryAfter', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue(pending2faUser);
      const { rateLimitService } = await import('../../../../src/services/rateLimiting');
      vi.mocked(rateLimitService.consume).mockResolvedValueOnce({
        allowed: false, remaining: 0, limit: 10, resetAt: Date.now() + 900_000,
      });

      const response = await request(app)
        .post('/api/v1/auth/2fa/verify')
        .send({ tempToken: 'valid-token', code: '123456' });

      expect(response.status).toBe(429);
      expect(response.headers['retry-after']).toBeUndefined();
      await expectCodeNotChecked();
    });

    it('fails closed with 503 and does not check the code when the limiter is unavailable', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue(pending2faUser);
      const { rateLimitService } = await import('../../../../src/services/rateLimiting');
      vi.mocked(rateLimitService.consume).mockRejectedValueOnce(new Error('Redis rate limiter unavailable'));

      const response = await request(app)
        .post('/api/v1/auth/2fa/verify')
        .send({ tempToken: 'valid-token', code: '123456' });

      expect(response.status).toBe(503);
      await expectCodeNotChecked();
    });
  });
}
