import { describe, expect, it, vi } from 'vitest';
import { app } from './authRegistrationTestHarness';
import request from 'supertest';
import { hashPassword, PASSWORD_POLICY } from '../../../../src/utils/password';
import { mockPrismaClient } from '../../../mocks/prisma';
import {
  mockCreateVerificationToken,
  mockIsSmtpConfigured,
  mockIsVerificationRequired,
} from '../auth.testHelpers';
import { expectCanonicalAuthSessionUser } from '../authSessionUser.contractHelper';

export function registerAuthRegistrationLoginTests(): void {
  describe('auth session response helper', () => {
    it('uses session-version zero and canonical user defaults for incomplete records', async () => {
      const { prepareAuthSession } = await import('../../../../src/api/auth/sessionResponse');
      const { createRefreshToken } = await import('../../../../src/services/refreshTokenService');
      const createRefreshTokenMock = vi.mocked(createRefreshToken);
      createRefreshTokenMock.mockClear();

      const session = await prepareAuthSession(
        {
          id: 'fallback-user-id',
          username: 'fallbackuser',
          isAdmin: false,
        },
        { clientInfo: {} },
      );

      expect(createRefreshTokenMock).toHaveBeenCalledWith(
        'fallback-user-id',
        { userAgent: undefined, ipAddress: undefined },
        0,
        expect.objectContaining({ jti: 'token-jti' }),
      );
      expectCanonicalAuthSessionUser(session.responseBody.user, {
        id: 'fallback-user-id',
        username: 'fallbackuser',
        email: null,
        emailVerified: false,
        isAdmin: false,
        preferences: null,
        twoFactorEnabled: false,
        usingDefaultPassword: false,
      });
    });
  });

  describe('GET /auth/registration-status - Check Registration Status', () => {
    it('should return enabled when registration is enabled', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });

      const response = await request(app)
        .get('/api/v1/auth/registration-status');

      expect(response.status).toBe(200);
      expect(response.body.enabled).toBe(true);
    });

    it('should return disabled when registration is disabled', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'false',
      });

      const response = await request(app)
        .get('/api/v1/auth/registration-status');

      expect(response.status).toBe(200);
      expect(response.body.enabled).toBe(false);
    });

    it('should return disabled when setting does not exist', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .get('/api/v1/auth/registration-status');

      expect(response.status).toBe(200);
      expect(response.body.enabled).toBe(false);
    });

    it('should return 500 on error', async () => {
      mockPrismaClient.systemSetting.findUnique.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .get('/api/v1/auth/registration-status');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('POST /auth/register - Register New User', () => {
    function mockEnabledPublicRegistration(): void {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });
    }

    function mockUniqueRegistrationIdentity(): void {
      mockPrismaClient.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
    }

    function mockCreatedUnverifiedUser(): void {
      mockPrismaClient.user.create.mockResolvedValue({
        id: 'new-user-id',
        username: 'newuser',
        email: 'new@example.com',
        emailVerified: false,
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
    }

    it('should reject when registration is disabled', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'false',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(403);
      expect(response.body.message).toContain('Public registration is disabled');
    });

    it('should default to disabled registration when setting is missing', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(403);
      expect(response.body.message).toContain('Public registration is disabled');
    });

    it('should reject when username is missing', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ password: 'StrongPassword123!', email: 'test@example.com' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Username, password, and email are required');
    });

    it('should reject invalid registration field types', async () => {
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 42, password: 'StrongPassword123!', email: 'test@example.com' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_INPUT');
      expect(response.body.message).toContain('Username, password, and email are required');
    });

    it('should reject malformed usernames during registration', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'bad-name!', password: 'StrongPassword123!', email: 'test@example.com' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Username can only contain letters, numbers, and underscores');
      expect(mockPrismaClient.user.findUnique).not.toHaveBeenCalled();
    });

    it('should reject weak password', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'weak', email: 'new@example.com' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Password does not meet strength requirements');
    });

    it('should reject passwords above the UTF-8 byte limit', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({
          username: 'newuser',
          password: 'A1' + 'a'.repeat(PASSWORD_POLICY.maxUtf8Bytes - 1),
          email: 'new@example.com',
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Password does not meet strength requirements');
      expect(mockPrismaClient.user.findUnique).not.toHaveBeenCalled();
    });

    it('should reject when username already exists', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });
      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'existing-user-id',
        username: 'existinguser',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'existinguser', password: 'StrongPassword123!', email: 'existing@example.com' });

      expect(response.status).toBe(409);
      expect(response.body.message).toContain('Username already exists');
    });

    it('should reject case-only duplicate usernames', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });
      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'existing-user-id',
        username: 'admin',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'Admin', password: 'StrongPassword123!', email: 'admin@example.com' });

      expect(response.status).toBe(409);
      expect(response.body.message).toContain('Username already exists');
      expect(mockPrismaClient.user.findUnique).toHaveBeenCalledWith({
        where: { username: 'admin' },
      });
    });

    it('should successfully register and authenticate a new user when verification is not required', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockCreatedUnverifiedUser();
      mockIsVerificationRequired.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      // Phase 6: browser auth is cookie-only; JSON body no longer carries tokens.
      expect(response.body.token).toBeUndefined();
      expect(response.body.refreshToken).toBeUndefined();
      expectCanonicalAuthSessionUser(response.body.user, {
        id: 'new-user-id',
        username: 'newuser',
        email: 'new@example.com',
        emailVerified: false,
        isAdmin: false,
        preferences: { darkMode: true },
        twoFactorEnabled: false,
        usingDefaultPassword: false,
      });
      expect(response.body.emailVerificationRequired).toBe(false);
    });

    it('should store mixed-case registration usernames as lowercase', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockPrismaClient.user.create.mockResolvedValue({
        id: 'new-user-id',
        username: 'newuser',
        email: 'new@example.com',
        emailVerified: false,
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      mockIsVerificationRequired.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: '  NewUser  ', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.body.user.username).toBe('newuser');
      expect(mockPrismaClient.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            username: 'newuser',
          }),
        })
      );
    });

    it('should store mixed-case registration emails as lowercase', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockPrismaClient.user.create.mockResolvedValue({
        id: 'new-user-id',
        username: 'newuser',
        email: 'mixed@example.com',
        emailVerified: false,
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      mockIsVerificationRequired.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'Mixed@Example.COM' });

      expect(response.status).toBe(201);
      expect(mockPrismaClient.user.findUnique).toHaveBeenNthCalledWith(2, {
        where: { email: 'mixed@example.com' },
      });
      expect(mockPrismaClient.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: 'mixed@example.com',
          }),
        })
      );
    });

    it('should authenticate immediately when a created user is already email verified', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockPrismaClient.user.create.mockResolvedValue({
        id: 'new-user-id',
        username: 'newuser',
        email: 'new@example.com',
        emailVerified: true,
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      mockIsVerificationRequired.mockResolvedValue(true);
      mockIsSmtpConfigured.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.headers['set-cookie']).toBeDefined();
      expect(response.body.user.emailVerified).toBe(true);
      expect(response.body.emailVerificationRequired).toBe(false);
      expect(response.body.message).toBe('Registration successful.');
    });

    it('should create a pending verification account without auth cookies when verification is required', async () => {
      const { createRefreshToken } = await import('../../../../src/services/refreshTokenService');
      const createRefreshTokenMock = vi.mocked(createRefreshToken);
      createRefreshTokenMock.mockClear();
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockCreatedUnverifiedUser();

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.headers['x-access-expires-at']).toBeUndefined();
      expect(createRefreshTokenMock).not.toHaveBeenCalled();
      expect(response.body.user).toBeUndefined();
      expect(response.body.emailVerificationRequired).toBe(true);
      expect(response.body.verificationEmailSent).toBe(false);
      expect(response.body.email).toBe('new@example.com');
    });

    it('should handle database errors gracefully', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });
      mockPrismaClient.user.findUnique.mockResolvedValue(null);
      mockPrismaClient.user.create.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });

    it('should reject invalid email format', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'invalid-email' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Invalid email');
    });

    it('should reject duplicate email address', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });
      // First findUnique for username check (not found)
      mockPrismaClient.user.findUnique
        .mockResolvedValueOnce(null)
        // Second findUnique for email check (found - duplicate)
        .mockResolvedValueOnce({ id: 'existing-user', email: 'existing@example.com' });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'existing@example.com' });

      expect(response.status).toBe(409);
      expect(response.body.message).toContain('Email address is already in use');
    });

    it('should create user with emailVerified false', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockCreatedUnverifiedUser();
      mockIsVerificationRequired.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.body.user.emailVerified).toBe(false);
    });

    it('should send verification email when SMTP is configured', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockCreatedUnverifiedUser();
      mockIsSmtpConfigured.mockResolvedValue(true);
      mockCreateVerificationToken.mockResolvedValue({ success: true });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.body.user).toBeUndefined();
      expect(response.body.emailVerificationRequired).toBe(true);
      expect(response.body.verificationEmailSent).toBe(true);
      expect(mockCreateVerificationToken).toHaveBeenCalledWith(
        'new-user-id',
        'new@example.com',
        'newuser'
      );
    });

    it('should still register when verification email delivery fails', async () => {
      mockEnabledPublicRegistration();
      mockUniqueRegistrationIdentity();
      mockCreatedUnverifiedUser();
      mockIsSmtpConfigured.mockResolvedValue(true);
      mockCreateVerificationToken.mockResolvedValue({ success: false, error: 'SMTP failure' });

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.body.user).toBeUndefined();
      expect(response.body.emailVerificationRequired).toBe(true);
      expect(response.body.verificationEmailSent).toBe(false);
    });

    it('should return a generic success message when verification is not required', async () => {
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue({
        key: 'registrationEnabled',
        value: 'true',
      });
      mockPrismaClient.user.findUnique.mockResolvedValue(null);
      mockPrismaClient.user.create.mockResolvedValue({
        id: 'new-user-id',
        username: 'newuser',
        email: 'new@example.com',
        emailVerified: false,
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      mockIsVerificationRequired.mockResolvedValue(false);
      mockIsSmtpConfigured.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ username: 'newuser', password: 'StrongPassword123!', email: 'new@example.com' });

      expect(response.status).toBe(201);
      expect(response.body.emailVerificationRequired).toBe(false);
      expect(response.body.message).toBe('Registration successful.');
    });
  });

  describe('POST /auth/login - User Login', () => {
    it('should reject when username is missing', async () => {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ password: 'password123' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Username and password are required');
    });

    it('should reject non-string usernames', async () => {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 42, password: 'password123' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Username and password are required');
      expect(mockPrismaClient.user.findUnique).not.toHaveBeenCalled();
    });

    it('should reject when password is missing', async () => {
      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Username and password are required');
    });

    it('should reject non-existent user', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'nonexistent', password: 'password123' });

      expect(response.status).toBe(401);
      expect(response.body.message).toContain('Invalid username or password');
    });

    it('should reject wrong password', async () => {
      // Create a user with a known hashed password
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        password: hashedPassword,
        twoFactorEnabled: false,
      });

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: 'WrongPassword123!' });

      expect(response.status).toBe(401);
      expect(response.body.message).toContain('Invalid username or password');
    });

    it('should return 2FA required when user has 2FA enabled', async () => {
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: true,
        password: hashedPassword,
        isAdmin: false,
        twoFactorEnabled: true,
        twoFactorSecret: 'SOME2FASECRET',
      });
      // Mock initial password check
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      expect(response.status).toBe(200);
      expect(response.body.requires2FA).toBe(true);
      expect(response.body.tempToken).toBeDefined();
    });

    it.each([
      ['null', null],
      ['missing', undefined],
      ['empty', ''],
    ])('fails closed when 2FA is enabled but the secret is %s', async (_label, twoFactorSecret) => {
      const { auditService } = await import('../../../../src/services/auditService');
      const { createRefreshToken } = await import('../../../../src/services/refreshTokenService');
      vi.mocked(auditService.log).mockClear();
      vi.mocked(createRefreshToken).mockClear();
      const correctPassword = 'CorrectPassword123!';

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: true,
        password: await hashPassword(correctPassword),
        isAdmin: true,
        sessionVersion: 0,
        twoFactorEnabled: true,
        twoFactorSecret,
        twoFactorBackupCodes: '[]',
      });
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      // No session, no 2FA challenge, and no session cookies.
      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        error: 'Two-Factor Authentication Unavailable',
        message: 'Two-factor authentication for this account is in an invalid state. Ask an administrator to reset it.',
      });
      expect(response.body.requires2FA).toBeUndefined();
      expect(response.body.tempToken).toBeUndefined();
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(createRefreshToken).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledTimes(1);
      expect(auditService.log).toHaveBeenCalledWith(expect.objectContaining({
        userId: 'user-id',
        action: 'LOGIN_FAILED',
        success: false,
        errorMsg: 'Two-factor state invalid: enabled without a secret',
      }));
    });

    it('does not reveal the invalid 2FA state to a caller with the wrong password', async () => {
      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        password: await hashPassword('CorrectPassword123!'),
        twoFactorEnabled: true,
        twoFactorSecret: null,
      });

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: 'WrongPassword123!' });

      expect(response.status).toBe(401);
      expect(response.body.message).toContain('Invalid username or password');
    });

    it('logs in with password alone while 2FA setup is pending (secret stored, not enabled)', async () => {
      const correctPassword = 'CorrectPassword123!';
      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: true,
        password: await hashPassword(correctPassword),
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        twoFactorSecret: 'PENDINGSETUPSECRET',
        preferences: null,
      });
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      expect(response.status).toBe(200);
      expect(response.body.requires2FA).toBeUndefined();
      expect(response.body.user).toMatchObject({ id: 'user-id', twoFactorEnabled: false });
    });

    it('should return token on successful login', async () => {
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: true,
        password: hashedPassword,
        isAdmin: false,
        sessionVersion: 0,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      expect(response.status).toBe(200);
      // Phase 6: browser auth is cookie-only; JSON body no longer carries tokens.
      expect(response.body.token).toBeUndefined();
      expect(response.body.refreshToken).toBeUndefined();
      expectCanonicalAuthSessionUser(response.body.user, {
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: true,
        isAdmin: false,
        preferences: { darkMode: true },
        twoFactorEnabled: false,
        usingDefaultPassword: false,
      });
      expect(response.body.usingDefaultPassword).toBeUndefined();
    });

    it('should login with a mixed-case username and surrounding whitespace', async () => {
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'admin',
        email: 'admin@example.com',
        emailVerified: true,
        password: hashedPassword,
        isAdmin: true,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      mockPrismaClient.systemSetting.findUnique.mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: '  Admin  ', password: correctPassword });

      expect(response.status).toBe(200);
      expect(response.body.user.username).toBe('admin');
      expect(mockPrismaClient.user.findUnique).toHaveBeenCalledWith({
        where: { username: 'admin' },
      });
    });

    it('should block unverified user when verification required', async () => {
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: false, // Not verified
        password: hashedPassword,
        isAdmin: false,
        twoFactorEnabled: false,
      });
      // isVerificationRequired returns true (default from beforeEach)

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('Email Not Verified');
      expect(response.body.emailVerificationRequired).toBe(true);
      expect(response.body.email).toBe('test@example.com');
      expect(response.body.canResend).toBe(true);
    });

    // Skip these tests because they hit the rate limiter threshold from previous tests
    it('should allow unverified user when verification not required', async () => {
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: false, // Not verified but ok
        password: hashedPassword,
        isAdmin: false,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      // Override default to not require verification
      mockIsVerificationRequired.mockResolvedValue(false);

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      expect(response.status).toBe(200);
      // Phase 6: tokens are delivered via cookies, not the JSON body.
      expect(response.body.token).toBeUndefined();
    });

    // Skip this test because it hits the rate limiter threshold from previous tests
    it('should include emailVerified in successful login response', async () => {
      const correctPassword = 'CorrectPassword123!';
      const hashedPassword = await hashPassword(correctPassword);

      mockPrismaClient.user.findUnique.mockResolvedValue({
        id: 'user-id',
        username: 'testuser',
        email: 'test@example.com',
        emailVerified: true,
        password: hashedPassword,
        isAdmin: false,
        twoFactorEnabled: false,
        preferences: { darkMode: true },
      });
      // Verification is required, but user is verified so login should succeed

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: correctPassword });

      expect(response.status).toBe(200);
      expect(response.body.user.emailVerified).toBe(true);
    });

    // Skip this test because it hits the rate limiter threshold from previous tests
    it('should handle database errors gracefully', async () => {
      mockPrismaClient.user.findUnique.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: 'password123' });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });

    it('should return 500 when login query fails unexpectedly', async () => {
      mockPrismaClient.user.findUnique.mockRejectedValue(new Error('Database error'));

      const response = await request(app)
        .post('/api/v1/auth/login')
        .send({ username: 'testuser', password: 'password123' });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });
  });

  // ========================================
  // Password Routes
  // ========================================

}
