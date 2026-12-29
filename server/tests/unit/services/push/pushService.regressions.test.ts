import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPrismaClient, resetPrismaMocks } from '../../../mocks/prisma';

vi.mock('../../../../src/models/prisma', () => ({
  __esModule: true,
  default: mockPrismaClient,
}));

vi.mock('../../../../src/services/deadLetterQueue', () => ({
  recordPushFailure: vi.fn(),
}));

const mockProvider = {
  name: 'mock-provider',
  send: vi.fn(),
  isHealthy: vi.fn().mockResolvedValue(true),
};
const mockRegistry = {
  getAll: vi.fn(() => [mockProvider]),
  getHealth: vi.fn().mockResolvedValue({
    healthyProviders: 1,
    providers: [{ name: 'mock', healthy: true }],
  }),
  shutdown: vi.fn(),
};

const mockHasConfiguredProviders = vi.fn();
const mockGetProviderForPlatform = vi.fn();
const mockInitializePushProviders = vi.fn();

vi.mock('../../../../src/services/push/providers', () => ({
  createPushProviderRegistry: vi.fn(() => mockRegistry),
  initializePushProviders: (...args: unknown[]) => mockInitializePushProviders(...args),
  getProviderForPlatform: (...args: unknown[]) => mockGetProviderForPlatform(...args),
  hasConfiguredProviders: (...args: unknown[]) => mockHasConfiguredProviders(...args),
}));

vi.mock('../../../../src/services/push/credentials', () => ({
  hasPushCredentials: vi.fn(() => false),
}));

vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { notifyNewTransactions } from '../../../../src/services/push/pushService';

describe('Push Service regressions', () => {
  beforeEach(() => {
    resetPrismaMocks();
    vi.clearAllMocks();
    mockHasConfiguredProviders.mockReturnValue(true);
    mockGetProviderForPlatform.mockReturnValue(mockProvider);
  });

  it('fetches push devices once per user across multiple transactions and skips removed invalid devices', async () => {
    const walletId = 'wallet-batch-1';
    mockPrismaClient.wallet.findUnique.mockResolvedValue({
      id: walletId,
      name: 'My Wallet',
    });

    mockPrismaClient.user.findMany.mockResolvedValue([
      {
        id: 'user-1',
        username: 'alice',
        preferences: {
          telegram: {
            wallets: {
              [walletId]: {
                enabled: true,
                notifyReceived: true,
                notifySent: true,
                notifyConsolidation: false,
              },
            },
          },
        },
        _count: { pushDevices: 2 },
      },
    ]);

    mockPrismaClient.pushDevice.findMany.mockResolvedValue([
      {
        id: 'd1',
        userId: 'user-1',
        platform: 'ios',
        token: 'bad-token',
        lastUsedAt: new Date(),
      },
      {
        id: 'd2',
        userId: 'user-1',
        platform: 'android',
        token: 'good-token',
        lastUsedAt: new Date(),
      },
    ]);

    mockProvider.send
      .mockResolvedValueOnce({ success: false, error: 'BadDeviceToken' })
      .mockResolvedValue({ success: true });

    const result = await notifyNewTransactions(walletId, [
      { txid: 'tx1', type: 'received', amount: BigInt(100000) },
      { txid: 'tx2', type: 'sent', amount: BigInt(-50000) },
    ]);

    expect(result).toEqual({ success: true, usersNotified: 1 });
    expect(mockPrismaClient.pushDevice.findMany).toHaveBeenCalledTimes(1);
    expect(mockProvider.send).toHaveBeenCalledTimes(3);
  });
});
