/**
 * Job-lock renewal: a renewal that cannot be confirmed is retried until the
 * lease safety deadline; only a definite ownership mismatch, or reaching that
 * deadline unconfirmed, terminates the worker.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { capturedLogs } from './workerJobQueueTestHarness';
import {
  recordLockOwnershipLoss,
  recordLockRenewalRecovery,
  type DistributedLock,
  type LockRenewalResult,
} from '../../../../src/infrastructure/distributedLock';
import {
  LEASE_SAFETY_MARGIN_MS,
  RENEWAL_RETRY_MAX_DELAY_MS,
  processJobWithLock,
} from '../../../../src/worker/workerJobQueue/jobProcessor';
import type { JobExecutionContext } from '../../../../src/jobs/types';

const LOCK_KEY = 'sync:wallet:renewal';
const TTL_MS = 300_000;
const REFRESH_MS = TTL_MS / 3;
/** Offset from acquisition at which an unconfirmed lease must already be given up. */
const DEADLINE_MS = TTL_MS - LEASE_SAFETY_MARGIN_MS;

const RENEWAL_LOST: LockRenewalResult = { status: 'lost', loss: 'renewal_lost' };
const OWNERSHIP_MISMATCH: LockRenewalResult = { status: 'lost', loss: 'ownership_mismatch' };

type Renew = (lock: DistributedLock, ttlMs: number) => Promise<LockRenewalResult>;

const extendedFrom = (lock: DistributedLock, ttlMs: number): LockRenewalResult => ({
  status: 'extended',
  lock: { ...lock, expiresAt: Date.now() + ttlMs },
});

function startLockedJob(renewImpl: Renew, acquiredLock?: Partial<DistributedLock>) {
  const startedAt = Date.now();
  const lock: DistributedLock = {
    key: LOCK_KEY,
    token: 'token-renewal',
    expiresAt: startedAt + TTL_MS,
    isLocal: false,
    ...acquiredLock,
  };
  const renew = vi.fn(renewImpl);
  const release = vi.fn(async () => 'deleted' as const);
  const hardTerminate = vi.fn((_exitCode: number): never => {
    throw new Error('test hard termination');
  });
  let finishHandler!: (value: unknown) => void;
  let execution: JobExecutionContext | undefined;

  const run = processJobWithLock(
    'sync:renewal',
    {
      handler: (_job, context) => {
        execution = context;
        return new Promise((resolve) => { finishHandler = resolve; });
      },
      lockOptions: { lockKey: () => LOCK_KEY, lockTtlMs: TTL_MS },
    },
    { id: 'j-renewal', data: {} } as any,
    {
      hardTerminate,
      lockOperations: { acquire: vi.fn(async () => lock), renew, release },
    },
  );
  // Observe the outcome up front so a termination never surfaces as unhandled.
  const outcome = run.then(
    (value) => ({ resolved: value as unknown }),
    (error: Error) => ({ rejected: error }),
  );

  return {
    lock,
    startedAt,
    renew,
    release,
    hardTerminate,
    outcome,
    finish: (value: unknown) => finishHandler(value),
    getExecution: () => execution,
  };
}

const logsAt = (level: string) => capturedLogs.filter((entry) => entry.level === level);

describe('processJobWithLock renewal loss handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedLogs.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the job alive when a lost renewal is followed by a confirmed one', async () => {
    const results = [RENEWAL_LOST];
    const job = startLockedJob(async (lock, ttlMs) => results.shift() ?? extendedFrom(lock, ttlMs));

    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(job.renew).toHaveBeenCalledTimes(1);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(job.getExecution()?.signal.aborted).toBe(false);
    // The confirmed lease is still running, so the handler keeps its proof.
    expect(job.getExecution()?.acquiredLock).toEqual({ key: LOCK_KEY, token: 'token-renewal' });
    const warnings = logsAt('warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].meta).toEqual({
      jobId: 'j-renewal',
      lockKey: LOCK_KEY,
      loss: 'renewal_lost',
      msUntilDeadline: DEADLINE_MS - REFRESH_MS,
    });

    await vi.advanceTimersByTimeAsync(250);
    expect(job.renew).toHaveBeenCalledTimes(2);
    expect(recordLockRenewalRecovery).toHaveBeenCalledExactlyOnceWith(LOCK_KEY);
    expect(logsAt('info').map((entry) => entry.message)).toEqual([
      'Lock renewal recovered: sync:renewal',
    ]);

    // The normal schedule resumes from the recovery, and the old deadline is gone.
    await vi.advanceTimersByTimeAsync(REFRESH_MS - 1);
    expect(job.renew).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(job.renew).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(job.hardTerminate).not.toHaveBeenCalled();

    job.finish({ ok: true });
    await expect(job.outcome).resolves.toEqual({ resolved: { ok: true } });
    expect(job.release).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ token: 'token-renewal' }),
    );
    expect(recordLockOwnershipLoss).not.toHaveBeenCalled();
    expect(logsAt('warn')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a thrown renewal as unconfirmed, not as lost ownership', async () => {
    let calls = 0;
    const job = startLockedJob(async (lock, ttlMs) => {
      calls += 1;
      if (calls === 1) throw new Error('socket closed');
      return extendedFrom(lock, ttlMs);
    });

    await vi.advanceTimersByTimeAsync(REFRESH_MS + 250);

    expect(job.renew).toHaveBeenCalledTimes(2);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(recordLockRenewalRecovery).toHaveBeenCalledExactlyOnceWith(LOCK_KEY);
    job.finish('done');
    await expect(job.outcome).resolves.toEqual({ resolved: 'done' });
  });

  it('terminates immediately on an ownership mismatch', async () => {
    const job = startLockedJob(async () => OWNERSHIP_MISMATCH);

    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
    expect(job.renew).toHaveBeenCalledTimes(1);
    expect(job.getExecution()?.signal.aborted).toBe(true);
    expect(job.getExecution()?.acquiredLock).toBeUndefined();
    expect(recordLockOwnershipLoss).toHaveBeenCalledExactlyOnceWith(LOCK_KEY, 'ownership_mismatch');
    expect(job.release).not.toHaveBeenCalled();
    expect(logsAt('warn')).toHaveLength(0);
    await expect(job.outcome).resolves.toEqual({
      rejected: expect.objectContaining({ name: 'LockOwnershipLostError' }),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still terminates when reporting the loss throws', async () => {
    vi.mocked(recordLockOwnershipLoss).mockImplementationOnce(() => {
      throw new Error('metrics unavailable');
    });
    const job = startLockedJob(async () => OWNERSHIP_MISMATCH);

    await vi.advanceTimersByTimeAsync(REFRESH_MS);

    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
    expect(job.getExecution()?.signal.aborted).toBe(true);
  });

  it('terminates immediately when a retry reports an ownership mismatch', async () => {
    const results = [RENEWAL_LOST, OWNERSHIP_MISMATCH];
    const job = startLockedJob(async () => results.shift() ?? RENEWAL_LOST);

    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);

    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
    expect(recordLockOwnershipLoss).toHaveBeenCalledExactlyOnceWith(LOCK_KEY, 'ownership_mismatch');
    expect(recordLockRenewalRecovery).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries an unconfirmed renewal with bounded backoff and terminates before the lock can expire', async () => {
    const attemptTimes: number[] = [];
    let terminatedAt: number | undefined;
    const job = startLockedJob(async () => {
      attemptTimes.push(Date.now());
      return RENEWAL_LOST;
    });
    job.hardTerminate.mockImplementation((): never => {
      terminatedAt = Date.now();
      throw new Error('test hard termination');
    });

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(job.getExecution()?.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
    expect(terminatedAt).toBe(job.startedAt + DEADLINE_MS);
    // The margin, asserted: the Redis key cannot have expired for another 15 s.
    expect(job.lock.expiresAt - (terminatedAt as number)).toBe(LEASE_SAFETY_MARGIN_MS);
    expect(LEASE_SAFETY_MARGIN_MS).toBe(15_000);
    expect(job.getExecution()?.signal.aborted).toBe(true);
    expect(recordLockOwnershipLoss).toHaveBeenCalledExactlyOnceWith(LOCK_KEY, 'renewal_lost');
    expect(job.release).not.toHaveBeenCalled();
    await expect(job.outcome).resolves.toEqual({
      rejected: expect.objectContaining({ name: 'LockOwnershipLostError' }),
    });

    const gaps = attemptTimes.slice(1).map((time, index) => time - attemptTimes[index]);
    expect(gaps.slice(0, 6)).toEqual([250, 500, 1000, 2000, 4000, RENEWAL_RETRY_MAX_DELAY_MS]);
    expect(Math.max(...gaps)).toBe(RENEWAL_RETRY_MAX_DELAY_MS);
    // One warning for the whole episode, however many retries it took.
    expect(logsAt('warn')).toHaveLength(1);
    expect(logsAt('error').map((entry) => entry.message)).toEqual([
      'Lost distributed lock; terminating worker: sync:renewal',
    ]);

    const attemptsAtTermination = job.renew.mock.calls.length;
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(job.renew).toHaveBeenCalledTimes(attemptsAtTermination);
    expect(job.hardTerminate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports the last renewal error when the deadline terminates the worker', async () => {
    const job = startLockedJob(async () => {
      throw new Error('socket closed');
    });

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
    expect(logsAt('error')[0].meta).toEqual({
      jobId: 'j-renewal',
      lockKey: LOCK_KEY,
      loss: 'renewal_lost',
      error: 'socket closed',
    });
  });

  it('does not let a renewal that never resolves carry the job past the deadline', async () => {
    const job = startLockedJob(() => new Promise<LockRenewalResult>(() => undefined));

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(job.renew).toHaveBeenCalledTimes(1);
    expect(job.hardTerminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
    expect(Date.now()).toBe(job.lock.expiresAt - LEASE_SAFETY_MARGIN_MS);
    expect(recordLockOwnershipLoss).toHaveBeenCalledExactlyOnceWith(LOCK_KEY, 'renewal_lost');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a retry that never resolves carry the job past the deadline', async () => {
    let calls = 0;
    const job = startLockedJob(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(RENEWAL_LOST)
        : new Promise<LockRenewalResult>(() => undefined);
    });

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(job.renew).toHaveBeenCalledTimes(2);
    expect(job.hardTerminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('measures the deadline from the recorded expiry when that is the earlier bound', async () => {
    const job = startLockedJob(async () => RENEWAL_LOST, { expiresAt: Date.now() + 200_000 });

    await vi.advanceTimersByTimeAsync(200_000 - LEASE_SAFETY_MARGIN_MS - 1);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not trust a recorded expiry later than the lease it requested', async () => {
    const job = startLockedJob(async () => RENEWAL_LOST, { expiresAt: Date.now() + 10 * TTL_MS });

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('measures a renewed lease from when the renewal was requested, not when it answered', async () => {
    let calls = 0;
    const job = startLockedJob(async (lock, ttlMs) => {
      calls += 1;
      if (calls > 1) return RENEWAL_LOST;
      const requested = extendedFrom(lock, ttlMs);
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      return requested;
    });

    // Requested at REFRESH_MS, answered 20 s later; the next refresh follows the answer.
    await vi.advanceTimersByTimeAsync(REFRESH_MS + DEADLINE_MS - 1);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(job.hardTerminate).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('renews again at once when a confirmation arrives later than the refresh interval', async () => {
    let calls = 0;
    const job = startLockedJob(async (lock, ttlMs) => {
      calls += 1;
      const requested = extendedFrom(lock, ttlMs);
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, REFRESH_MS + 50_000));
      return requested;
    });

    await vi.advanceTimersByTimeAsync(2 * REFRESH_MS + 50_000 - 1);
    expect(job.renew).toHaveBeenCalledTimes(1);
    // The lease confirmed late is already more than a third spent, so the next
    // renewal is due at once. Fake timers run a zero delay set mid-tick 1 ms on.
    await vi.advanceTimersByTimeAsync(2);
    expect(job.renew).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(REFRESH_MS - 1);
    expect(job.renew).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(job.renew).toHaveBeenCalledTimes(3);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(logsAt('warn')).toHaveLength(0);

    job.finish('done');
    await expect(job.outcome).resolves.toEqual({ resolved: 'done' });
  });

  it('cancels retries and releases the confirmed token when the handler settles in the uncertain window', async () => {
    const job = startLockedJob(async () => RENEWAL_LOST);

    await vi.advanceTimersByTimeAsync(REFRESH_MS + 100);
    expect(job.renew).toHaveBeenCalledTimes(1);

    job.finish({ committed: true });
    await expect(job.outcome).resolves.toEqual({ resolved: { committed: true } });
    // Release is compare-and-delete by token, so it is safe without a confirmed renewal.
    expect(job.release).toHaveBeenCalledExactlyOnceWith(job.lock);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(job.renew).toHaveBeenCalledTimes(1);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(recordLockOwnershipLoss).not.toHaveBeenCalled();
  });

  it.each([
    ['a late unconfirmed result', RENEWAL_LOST, true],
    ['a late ownership mismatch', OWNERSHIP_MISMATCH, false],
  ])('ignores %s from a retry that was in flight at settlement', async (_label, late, releases) => {
    let calls = 0;
    let resolveRetry!: (result: LockRenewalResult) => void;
    const job = startLockedJob(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(RENEWAL_LOST)
        : new Promise<LockRenewalResult>((resolve) => { resolveRetry = resolve; });
    });

    await vi.advanceTimersByTimeAsync(REFRESH_MS + 250);
    expect(job.renew).toHaveBeenCalledTimes(2);

    job.finish({ committed: true });
    await vi.advanceTimersByTimeAsync(10);
    resolveRetry(late);

    await expect(job.outcome).resolves.toEqual({ resolved: { committed: true } });
    expect(job.hardTerminate).not.toHaveBeenCalled();
    // A mismatch means another owner held the key while the handler ran: it is
    // counted even though nothing is left to terminate.
    if (releases) expect(recordLockOwnershipLoss).not.toHaveBeenCalled();
    else expect(recordLockOwnershipLoss).toHaveBeenCalledExactlyOnceWith(LOCK_KEY, 'ownership_mismatch');
    expect(job.release).toHaveBeenCalledTimes(releases ? 1 : 0);
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(job.renew).toHaveBeenCalledTimes(2);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('adopts a renewal confirmed after settlement began and releases that lease', async () => {
    let resolveRenewal!: (result: LockRenewalResult) => void;
    const job = startLockedJob(
      () => new Promise<LockRenewalResult>((resolve) => { resolveRenewal = resolve; }),
    );

    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    job.finish('done');
    await vi.advanceTimersByTimeAsync(10);
    const renewed = { ...job.lock, expiresAt: Date.now() + TTL_MS };
    resolveRenewal({ status: 'extended', lock: renewed });

    await expect(job.outcome).resolves.toEqual({ resolved: 'done' });
    expect(job.release).toHaveBeenCalledExactlyOnceWith(renewed);
    expect(recordLockRenewalRecovery).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops waiting for a hung renewal at the deadline once the handler has settled', async () => {
    const job = startLockedJob(() => new Promise<LockRenewalResult>(() => undefined));

    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    job.finish('done');
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - REFRESH_MS - 1);
    expect(job.release).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(job.outcome).resolves.toEqual({ resolved: 'done' });
    expect(job.release).toHaveBeenCalledExactlyOnceWith(job.lock);
    expect(job.hardTerminate).not.toHaveBeenCalled();
    expect(recordLockOwnershipLoss).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
