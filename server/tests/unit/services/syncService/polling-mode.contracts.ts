import { expect, it, vi } from "vitest";
import {
  mockGetWorkerHealthStatus,
  mockPrismaClient,
  mockSubscriptionsEnabled,
  mockWithLock,
  type SyncServiceTestContext,
} from "./syncServiceTestHarness";

export function registerSyncServicePollingModeTests(
  context: SyncServiceTestContext,
): void {
  describe("polling mode", () => {
    it("should start in-process polling when worker is unhealthy", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });

      await context.syncService.start();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "in-process",
      );
      expect(context.syncService["syncInterval"]).not.toBeNull();
      expect(context.syncService["confirmationInterval"]).not.toBeNull();
    });

    it("should defer polling to worker when worker is healthy", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });

      await context.syncService.start();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );
      expect(context.syncService["syncInterval"]).toBeNull();
      expect(context.syncService["confirmationInterval"]).toBeNull();
    });

    it("reports disabled subscription ownership when subscriptions are disabled", async () => {
      mockSubscriptionsEnabled.value = false;

      await context.syncService.start();

      expect(context.syncService.getHealthMetrics()).toMatchObject({
        subscriptionsEnabled: false,
        subscriptionOwnership: "disabled",
      });
    });

    it("should not run API confirmation polling while worker is healthy", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });

      await context.syncService.start();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(context.syncService["confirmationInterval"]).toBeNull();
    });

    it("should always start workerHealthPollTimer", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });

      await context.syncService.start();

      expect(context.syncService["workerHealthPollTimer"]).not.toBeNull();
    });

    it("should transition from worker-delegated to in-process when worker goes down", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      await context.syncService.start();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      context.syncService["evaluatePollingMode"]();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "in-process",
      );
      expect(context.syncService["syncInterval"]).not.toBeNull();
      expect(context.syncService["confirmationInterval"]).not.toBeNull();
    });

    // Regression: one failed probe (e.g. a load-balanced health URL landing
    // on a restarting worker) flipped the API into in-process polling and
    // back on the next check.
    it("does not take over polling until the worker fails consecutive checks", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true, failures: 0 });
      await context.syncService.start();

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 1 });
      context.syncService["evaluatePollingMode"]();
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 2 });
      context.syncService["evaluatePollingMode"]();
      expect(context.syncService.getHealthMetrics().pollingMode).toBe("worker-delegated");

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      context.syncService["evaluatePollingMode"]();
      expect(context.syncService.getHealthMetrics().pollingMode).toBe("in-process");
    });

    it("should transition from in-process to worker-delegated when worker recovers", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await context.syncService.start();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "in-process",
      );

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      context.syncService["evaluatePollingMode"]();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );
      expect(context.syncService["syncInterval"]).toBeNull();
      expect(context.syncService["confirmationInterval"]).toBeNull();
    });

    it("should not double-start polling intervals", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await context.syncService.start();

      const firstSyncInterval = context.syncService["syncInterval"];
      const firstConfirmInterval = context.syncService["confirmationInterval"];

      context.syncService["startPollingIntervals"]();

      expect(context.syncService["syncInterval"]).toBe(firstSyncInterval);
      expect(context.syncService["confirmationInterval"]).toBe(
        firstConfirmInterval,
      );
    });

    it("should not evaluate polling mode when service is stopped", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await context.syncService.start();
      await context.syncService.stop();

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      context.syncService["evaluatePollingMode"]();

      expect(context.syncService["syncInterval"]).toBeNull();
    });

    it("should be no-op when worker stays healthy (already delegated)", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      await context.syncService.start();

      context.syncService["evaluatePollingMode"]();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );
      expect(context.syncService["syncInterval"]).toBeNull();
    });

    it("should be no-op when worker stays unhealthy (already in-process)", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await context.syncService.start();

      const firstSyncInterval = context.syncService["syncInterval"];

      context.syncService["evaluatePollingMode"]();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "in-process",
      );
      expect(context.syncService["syncInterval"]).toBe(firstSyncInterval);
    });

    it("should clear workerHealthPollTimer on stop", async () => {
      await context.syncService.start();

      expect(context.syncService["workerHealthPollTimer"]).not.toBeNull();

      await context.syncService.stop();

      expect(context.syncService["workerHealthPollTimer"]).toBeNull();
    });

    it("should trigger evaluatePollingMode via the 30s timer", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      await context.syncService.start();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "in-process",
      );
    });

    it("should handle full round-trip: healthy → unhealthy → healthy via timer", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      await context.syncService.start();

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );
      expect(context.syncService["syncInterval"]).toBeNull();
      expect(context.syncService["confirmationInterval"]).toBeNull();

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "in-process",
      );
      expect(context.syncService["syncInterval"]).not.toBeNull();
      expect(context.syncService["confirmationInterval"]).not.toBeNull();
      const syncIntervalRef = context.syncService["syncInterval"];

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(context.syncService.getHealthMetrics().pollingMode).toBe(
        "worker-delegated",
      );
      expect(context.syncService["syncInterval"]).toBeNull();
      expect(context.syncService["confirmationInterval"]).toBeNull();
      expect(context.syncService["syncInterval"]).not.toBe(syncIntervalRef);
    });

    it("should increment transition metric on mode change", async () => {
      const { syncPollingModeTransitions } =
        await import("../../../../src/observability/metrics");
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      await context.syncService.start();

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      context.syncService["evaluatePollingMode"]();

      expect(syncPollingModeTransitions.inc).toHaveBeenCalledWith({
        from: "worker-delegated",
        to: "in-process",
      });

      mockGetWorkerHealthStatus.mockReturnValue({ healthy: true });
      context.syncService["evaluatePollingMode"]();

      expect(syncPollingModeTransitions.inc).toHaveBeenCalledWith({
        from: "in-process",
        to: "worker-delegated",
      });
    });

    it("P2-6: gates in-process fallback sweeps with separate distributed leases and in-process inFlight guards", async () => {
      mockGetWorkerHealthStatus.mockReturnValue({ healthy: false, failures: 3 });
      await context.syncService.start();

      // When another API replica holds the lease, neither sweep runs DB queries
      mockWithLock.mockResolvedValueOnce({ success: false, reason: "locked" } as any);
      mockPrismaClient.wallet.findMany.mockClear();
      await context.syncService["checkAndQueueStaleSyncs"]();
      expect(mockWithLock).toHaveBeenCalledWith(
        "api:sync-fallback:stuck",
        expect.any(Number),
        expect.any(Function),
      );
      expect(mockPrismaClient.wallet.findMany).not.toHaveBeenCalled();

      mockWithLock.mockResolvedValueOnce({ success: false, reason: "locked" } as any);
      mockPrismaClient.transaction.findMany.mockClear();
      await context.syncService["updateAllConfirmations"]();
      expect(mockWithLock).toHaveBeenLastCalledWith(
        "api:sync-fallback:confirmations",
        expect.any(Number),
        expect.any(Function),
      );
      expect(mockPrismaClient.transaction.findMany).not.toHaveBeenCalled();

      // Overlapping in-process ticks short-circuit before calling withLock a second time
      let releaseStuck!: () => void;
      mockWithLock.mockClear();
      mockWithLock.mockImplementationOnce(async (_key, _ttl, fn) => {
        await new Promise<void>((r) => { releaseStuck = r; });
        return { success: true, result: await fn() } as any;
      });
      const firstStuck = context.syncService["checkAndQueueStaleSyncs"]();
      const secondStuck = context.syncService["checkAndQueueStaleSyncs"]();
      await secondStuck;
      expect(mockWithLock).toHaveBeenCalledTimes(1);
      releaseStuck();
      await firstStuck;
    });
  });
}
