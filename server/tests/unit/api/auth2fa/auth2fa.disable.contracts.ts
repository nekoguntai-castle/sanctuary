import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { app } from './auth2faTestHarness';
import { mockPrismaClient } from '../auth.testHelpers';
import { hashPassword } from '../../../../src/utils/password';
import { Prisma } from '../../../../src/generated/prisma/client';

function totpStepAlreadyConsumedError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`jti`)', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

export function registerTwoFactorDisableContracts() {
  it('should return 400 when password or token is missing', async () => {
    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: 'password123' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Password and 2FA token are required');
  });

  it('should return 404 when user not found', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue(null);

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: 'password123', token: '123456' });

    expect(response.status).toBe(404);
    expect(response.body.message).toContain('User not found');
  });

  it('should return 400 when 2FA is not enabled', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorEnabled: false,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: 'password123', token: '123456' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('2FA is not enabled');
  });

  it('should return 401 when password is wrong', async () => {
    const hashedPassword = await hashPassword('CorrectPassword123!');

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: 'WrongPassword123!', token: '123456' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid password');
    expect(response.body.code).toBe('STEP_UP_CREDENTIAL_INVALID');
  });

  it('should return 401 when 2FA token is invalid', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: null,
    });

    const { verifyTokenStep, verifyBackupCode } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: false });
    vi.mocked(verifyBackupCode).mockResolvedValueOnce({
      valid: false,
      updatedCodesJson: null,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: '000000' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid 2FA code');
  });

  it('should reject a replayed 2FA token whose time step was already consumed, then fail the backup-code fallback too (today: accepted)', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
    });

    const { verifyTokenStep, verifyBackupCode } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: true, timeStep: 41152264 });
    mockPrismaClient.consumedTotpStep.create.mockRejectedValueOnce(totpStepAlreadyConsumedError());
    vi.mocked(verifyBackupCode).mockResolvedValueOnce({ valid: false, updatedCodesJson: null });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: '123456' });

    expect(response.status).toBe(401);
    expect(response.body.message).toContain('Invalid 2FA code');
    expect(verifyBackupCode).toHaveBeenCalledWith('[{"hash":"h1"}]', '123456');
  });

  it('should allow disabling via a valid backup code when the replayed TOTP token loses the consume race', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    const { verifyTokenStep, verifyBackupCode } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: true, timeStep: 41152264 });
    mockPrismaClient.consumedTotpStep.create.mockRejectedValueOnce(totpStepAlreadyConsumedError());
    vi.mocked(verifyBackupCode).mockReset().mockResolvedValue({ valid: true, updatedCodesJson: '[]' });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: 'ABCD-EFGH' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  it('should allow disabling via backup code when TOTP token fails', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
      twoFactorBackupCodes: '[{"hash":"h1"}]',
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    const { verifyTokenStep, verifyBackupCode } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: false });
    vi.mocked(verifyBackupCode).mockReset().mockResolvedValue({ valid: true, updatedCodesJson: '[]' });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: 'ABCD-EFGH' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  it('should allow disabling using backup code when 2FA secret is missing', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: null,
      twoFactorBackupCodes: '[{"hash":"h1"}]',
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    const { verifyTokenStep, verifyBackupCode } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReset().mockReturnValue({ valid: true, timeStep: 1 });
    vi.mocked(verifyBackupCode).mockReset().mockResolvedValue({ valid: true, updatedCodesJson: '[]' });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: 'BACKUP-CODE' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(verifyTokenStep).not.toHaveBeenCalled();
    expect(verifyBackupCode).toHaveBeenCalledWith('[{"hash":"h1"}]', 'BACKUP-CODE');
  });

  it('should successfully disable 2FA', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: '123456' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  it('should handle disable errors gracefully', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
    });
    mockPrismaClient.user.updateMany.mockRejectedValueOnce(new Error('Write failed'));

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: '123456' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
  });

  it('should return 409 Conflict when 2FA state changed concurrently before disable commits', async () => {
    const correctPassword = 'CorrectPassword123!';
    const hashedPassword = await hashPassword(correctPassword);

    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'some-secret',
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 0 });

    const response = await request(app)
      .post('/api/v1/auth/2fa/disable')
      .send({ password: correctPassword, token: '123456' });

    expect(response.status).toBe(409);
  });
}
