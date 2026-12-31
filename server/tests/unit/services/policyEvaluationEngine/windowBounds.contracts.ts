import { describe, expect, it, vi } from 'vitest';
import {
  makePolicy,
  mockPolicyRepo,
  mockVaultPolicyService,
  getPolicyEvaluationEngine,
  type PolicyEvaluationEngineTestContext,
} from './policyEvaluationEngineTestHarness';

export function registerPolicyWindowBoundsTests(context: PolicyEvaluationEngineTestContext): void {
  const { walletId, userId, recipient } = context;

  describe('getWindowBounds (via evaluateVelocity and evaluateSpendingLimit)', () => {
    it('computes hourly, daily, weekly, and monthly window bounds in UTC from one timestamp', async () => {
      vi.useFakeTimers();
      try {
        // 2026-03-08T02:30:00.000Z (Sunday; also straddles US DST & differs from negative/positive local offsets)
        vi.setSystemTime(new Date('2026-03-08T02:30:45.123Z'));
        mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
          makePolicy({
            id: 'p-spend',
            name: 'UTC Spend Caps',
            type: 'spending_limit',
            enforcement: 'monitor',
            config: { daily: 5_000_000, weekly: 20_000_000, monthly: 100_000_000, scope: 'wallet' },
          }),
          makePolicy({
            id: 'p-vel',
            name: 'UTC Velocity Caps',
            type: 'velocity',
            enforcement: 'monitor',
            config: { maxPerHour: 10, maxPerDay: 20, maxPerWeek: 50, scope: 'wallet' },
          }),
        ]);
        mockPolicyRepo.findOrCreateUsageWindow.mockResolvedValue({
          id: 'w1',
          totalSpent: BigInt(0),
          txCount: 0,
        });

        await getPolicyEvaluationEngine().recordUsage(walletId, userId, BigInt(100));

        const callsByType = new Map(
          mockPolicyRepo.findOrCreateUsageWindow.mock.calls.map(([arg]) => [arg.windowType, arg]),
        );

        expect(callsByType.get('hourly')?.windowStart.toISOString()).toBe('2026-03-08T02:00:00.000Z');
        expect(callsByType.get('hourly')?.windowEnd.toISOString()).toBe('2026-03-08T03:00:00.000Z');
        expect(callsByType.get('daily')?.windowStart.toISOString()).toBe('2026-03-08T00:00:00.000Z');
        expect(callsByType.get('daily')?.windowEnd.toISOString()).toBe('2026-03-09T00:00:00.000Z');
        expect(callsByType.get('weekly')?.windowStart.toISOString()).toBe('2026-03-08T00:00:00.000Z');
        expect(callsByType.get('weekly')?.windowEnd.toISOString()).toBe('2026-03-15T00:00:00.000Z');
        expect(callsByType.get('monthly')?.windowStart.toISOString()).toBe('2026-03-01T00:00:00.000Z');
        expect(callsByType.get('monthly')?.windowEnd.toISOString()).toBe('2026-04-01T00:00:00.000Z');
      } finally {
        vi.useRealTimers();
      }
    });

    it('exercises hourly window bounds via velocity evaluation', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Hourly Check',
          type: 'velocity',
          enforcement: 'monitor',
          config: { maxPerHour: 10, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().evaluatePolicies({
        walletId, userId, recipient,
        amount: BigInt(100),
      });

      const call = mockPolicyRepo.findUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('hourly');
      expect(call.windowStart).toBeInstanceOf(Date);
      expect(call.windowStart.getUTCMinutes()).toBe(0);
      expect(call.windowStart.getUTCSeconds()).toBe(0);
    });

    it('exercises daily window bounds via spending_limit evaluation', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Daily Check',
          type: 'spending_limit',
          enforcement: 'enforce',
          config: { daily: 5_000_000, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().evaluatePolicies({
        walletId, userId, recipient,
        amount: BigInt(100),
      });

      const call = mockPolicyRepo.findUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('daily');
      expect(call.windowStart).toBeInstanceOf(Date);
      expect(call.windowStart.getUTCHours()).toBe(0);
    });

    it('exercises weekly window bounds via spending_limit evaluation', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Weekly Check',
          type: 'spending_limit',
          enforcement: 'enforce',
          config: { weekly: 20_000_000, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().evaluatePolicies({
        walletId, userId, recipient,
        amount: BigInt(100),
      });

      const call = mockPolicyRepo.findUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('weekly');
      expect(call.windowStart).toBeInstanceOf(Date);
      expect(call.windowStart.getUTCDay()).toBe(0);
    });

    it('exercises monthly window bounds via spending_limit evaluation', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Monthly Check',
          type: 'spending_limit',
          enforcement: 'monitor',
          config: { monthly: 100_000_000, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().evaluatePolicies({
        walletId, userId, recipient,
        amount: BigInt(100),
      });

      const call = mockPolicyRepo.findUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('monthly');
      expect(call.windowStart).toBeInstanceOf(Date);
      // Monthly window: start should be first of month in UTC
      expect(call.windowStart.getUTCDate()).toBe(1);
    });

    it('exercises daily window bounds via recordUsage (spending_limit)', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Daily Cap',
          type: 'spending_limit',
          enforcement: 'monitor',
          config: { daily: 5_000_000, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findOrCreateUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().recordUsage(walletId, userId, BigInt(100));

      const call = mockPolicyRepo.findOrCreateUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('daily');
      expect(call.windowEnd.getTime() - call.windowStart.getTime()).toBe(86_400_000);
    });

    it('exercises hourly window bounds via recordUsage', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Hourly Velocity',
          type: 'velocity',
          enforcement: 'monitor',
          config: { maxPerHour: 10, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findOrCreateUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().recordUsage(walletId, userId, BigInt(100));

      const call = mockPolicyRepo.findOrCreateUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('hourly');
      expect(call.windowStart).toBeInstanceOf(Date);
      expect(call.windowEnd).toBeInstanceOf(Date);
      expect(call.windowEnd.getTime() - call.windowStart.getTime()).toBe(3_600_000);
    });

    it('exercises weekly window bounds via recordUsage (velocity)', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Weekly Velocity',
          type: 'velocity',
          enforcement: 'monitor',
          config: { maxPerWeek: 50, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findOrCreateUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().recordUsage(walletId, userId, BigInt(100));

      const call = mockPolicyRepo.findOrCreateUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('weekly');
      expect(call.windowEnd.getTime() - call.windowStart.getTime()).toBe(604_800_000);
    });

    it('exercises monthly window bounds via recordUsage (spending_limit)', async () => {
      mockVaultPolicyService.getActivePoliciesForWallet.mockResolvedValue([
        makePolicy({
          id: 'p1',
          name: 'Monthly Cap',
          type: 'spending_limit',
          enforcement: 'monitor',
          config: { monthly: 100_000_000, scope: 'wallet' },
        }),
      ]);

      mockPolicyRepo.findOrCreateUsageWindow.mockResolvedValue({
        id: 'w1',
        totalSpent: BigInt(0),
        txCount: 0,
      });

      await getPolicyEvaluationEngine().recordUsage(walletId, userId, BigInt(100));

      const call = mockPolicyRepo.findOrCreateUsageWindow.mock.calls[0][0];
      expect(call.windowType).toBe('monthly');
      expect(call.windowStart.getUTCDate()).toBe(1);
    });
  });
}
