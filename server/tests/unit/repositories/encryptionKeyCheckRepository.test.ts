import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  systemSetting: {
    findUnique: vi.fn(),
    createMany: vi.fn(),
    updateMany: vi.fn(),
  },
  user: { findMany: vi.fn() },
  webhookEndpoint: { findMany: vi.fn() },
}));

vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: prismaMock,
}));

import { encryptionKeyCheckRepository } from '../../../src/repositories/encryptionKeyCheckRepository';
import {
  ENCRYPTION_KEY_CHECK_KEY,
  isOperationalSystemSettingKey,
} from '../../../src/repositories/operationalSystemSettings';

describe('encryptionKeyCheckRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stores the value under an operational key', () => {
    expect(ENCRYPTION_KEY_CHECK_KEY).toBe('operational.encryption.key-check.v1');
    expect(isOperationalSystemSettingKey(ENCRYPTION_KEY_CHECK_KEY)).toBe(true);
  });

  it('reads the stored value, or null when the database has none', async () => {
    prismaMock.systemSetting.findUnique.mockResolvedValueOnce({ value: 'v1:abc' });
    await expect(encryptionKeyCheckRepository.readStoredValue()).resolves.toBe('v1:abc');
    expect(prismaMock.systemSetting.findUnique).toHaveBeenCalledWith({
      where: { key: ENCRYPTION_KEY_CHECK_KEY },
      select: { value: true },
    });

    prismaMock.systemSetting.findUnique.mockResolvedValueOnce(null);
    await expect(encryptionKeyCheckRepository.readStoredValue()).resolves.toBeNull();
  });

  it('inserts without overwriting and reports whether it wrote', async () => {
    prismaMock.systemSetting.createMany.mockResolvedValueOnce({ count: 1 });
    await expect(encryptionKeyCheckRepository.insertIfAbsent('v1:abc')).resolves.toBe(true);
    expect(prismaMock.systemSetting.createMany).toHaveBeenCalledWith({
      data: [{ key: ENCRYPTION_KEY_CHECK_KEY, value: 'v1:abc' }],
      skipDuplicates: true,
    });

    prismaMock.systemSetting.createMany.mockResolvedValueOnce({ count: 0 });
    await expect(encryptionKeyCheckRepository.insertIfAbsent('v1:abc')).resolves.toBe(false);
  });

  it('replaces only while the stored value is the expected one', async () => {
    prismaMock.systemSetting.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(encryptionKeyCheckRepository.replaceIfUnchanged('v1:old', 'v1:new')).resolves.toBe(true);
    expect(prismaMock.systemSetting.updateMany).toHaveBeenCalledWith({
      where: { key: ENCRYPTION_KEY_CHECK_KEY, value: 'v1:old' },
      data: { value: 'v1:new' },
    });

    prismaMock.systemSetting.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(encryptionKeyCheckRepository.replaceIfUnchanged('v1:old', 'v1:new')).resolves.toBe(false);
  });

  it('samples a bounded set of 2FA and webhook secrets that are in use', async () => {
    prismaMock.user.findMany.mockResolvedValueOnce([
      { twoFactorSecret: 'user-secret' },
      { twoFactorSecret: null },
    ]);
    prismaMock.webhookEndpoint.findMany.mockResolvedValueOnce([{ secretEncrypted: 'webhook-secret' }]);

    await expect(encryptionKeyCheckRepository.sampleStoredSecrets())
      .resolves.toEqual(['user-secret', 'webhook-secret']);
    expect(prismaMock.user.findMany).toHaveBeenCalledWith({
      where: { twoFactorEnabled: true, twoFactorSecret: { not: null } },
      select: { twoFactorSecret: true },
      orderBy: { id: 'asc' },
      take: 25,
    });
    expect(prismaMock.webhookEndpoint.findMany).toHaveBeenCalledWith({
      where: { enabled: true, secretEncrypted: { not: null } },
      select: { secretEncrypted: true },
      orderBy: { id: 'asc' },
      take: 25,
    });
  });
});
