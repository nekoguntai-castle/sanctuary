import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { app } from './auth2faTestHarness';
import { mockPrismaClient } from '../auth.testHelpers';
import { Prisma } from '../../../../src/generated/prisma/client';

function totpStepAlreadyConsumedError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`jti`)', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

export function registerTwoFactorSetupContracts() {
  it('should return 404 when user not found', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue(null);

    const response = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .send({});

    expect(response.status).toBe(404);
    expect(response.body.message).toContain('User not found');
  });

  it('should return 400 when 2FA is already enabled', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorEnabled: true,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('2FA is already enabled');
  });

  it('should successfully start 2FA setup', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorEnabled: false,
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    const response = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .send({});

    expect(response.status).toBe(200);
    // The manual-entry code is the base32 secret; only the ciphertext is stored.
    expect(response.body.secret).toBe('JBSWY3DPEHPK3PXP');
    expect(response.body.qrCodeDataUrl).toBeDefined();
    expect(mockPrismaClient.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'test-user-id', twoFactorEnabled: false },
      data: expect.objectContaining({ twoFactorSecret: 'iv:tag:ct' }),
    }));

    const { auditService } = await import('../../../../src/services/auditService');
    const auditOptions = vi.mocked(auditService.logFromRequest).mock.calls.map((call) => call[3]);
    expect(auditOptions).toContainEqual({ details: { userId: 'test-user-id' } });
    expect(JSON.stringify(auditOptions)).not.toContain('JBSWY3DPEHPK3PXP');
  });

  it('should handle errors gracefully', async () => {
    mockPrismaClient.user.findUnique.mockRejectedValue(new Error('Database error'));

    const response = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .send({});

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
  });

  it('should return 409 Conflict when 2FA is enabled concurrently during setup', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorEnabled: false,
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 0 });

    const response = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .send({});

    expect(response.status).toBe(409);
  });
}

export function registerTwoFactorEnableContracts() {
  it('should return 400 when token is missing', async () => {
    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Verification token is required');
  });

  it('should return 404 when user not found', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue(null);

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(404);
    expect(response.body.message).toContain('User not found');
  });

  it('should return 400 when secret not set (setup not started)', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: null,
      twoFactorEnabled: false,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Please start 2FA setup first');
  });

  it('should return 400 when 2FA already enabled', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: 'some-secret',
      twoFactorEnabled: true,
    });

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('2FA is already enabled');
  });

  it('should return 400 when verification code is invalid', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: 'some-secret',
      twoFactorEnabled: false,
    });

    const { verifyTokenStep } = await import('../../../../src/services/twoFactorService');
    const mockVerifyTokenStep = vi.mocked(verifyTokenStep);
    mockVerifyTokenStep.mockReturnValueOnce({ valid: false });

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '000000' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Invalid verification code');
  });

  it('should reject a replayed verification code whose time step was already consumed (today: accepted)', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: 'some-secret',
      twoFactorEnabled: false,
    });

    const { verifyTokenStep } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: true, timeStep: 41152264 });
    mockPrismaClient.consumedTotpStep.create.mockRejectedValueOnce(totpStepAlreadyConsumedError());

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Invalid verification code');
  });

  it('fails closed when a valid verification reports no time step (nothing to consume)', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: 'some-secret',
      twoFactorEnabled: false,
    });

    const { verifyTokenStep } = await import('../../../../src/services/twoFactorService');
    vi.mocked(verifyTokenStep).mockReturnValueOnce({ valid: true });

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Invalid verification code');
    expect(mockPrismaClient.revokedToken.create).not.toHaveBeenCalled();
  });

  it('should successfully enable 2FA', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: 'some-secret',
      twoFactorEnabled: false,
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 1 });

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.backupCodes).toHaveLength(8);
  });

  it('should handle errors gracefully', async () => {
    mockPrismaClient.user.findUnique.mockRejectedValue(new Error('Database error'));

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
  });

  it('should return 409 Conflict when the pending secret changed concurrently before enable commits', async () => {
    mockPrismaClient.user.findUnique.mockResolvedValue({
      id: 'test-user-id',
      username: 'testuser',
      twoFactorSecret: 'secret-s1',
      twoFactorEnabled: false,
    });
    mockPrismaClient.user.updateMany.mockResolvedValue({ count: 0 });

    const response = await request(app)
      .post('/api/v1/auth/2fa/enable')
      .send({ token: '123456' });

    expect(response.status).toBe(409);
  });
}
