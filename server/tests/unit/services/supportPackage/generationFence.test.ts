/**
 * Non-regression: the support-package fence latched silently. Nothing was
 * logged where it was set, so an operator saw only a generic 503 until the
 * API process happened to be restarted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockError = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => ({ error: mockError }),
}));

describe('support package generation fence', () => {
  beforeEach(() => {
    vi.resetModules();
    mockError.mockClear();
  });

  async function load() {
    return import('../../../../src/services/supportPackage/generationFence');
  }

  it('starts open', async () => {
    const fence = await load();
    expect(fence.isSupportPackageGenerationFenced()).toBe(false);
    expect(mockError).not.toHaveBeenCalled();
  });

  it('latches and logs the collector that failed to quiesce', async () => {
    const fence = await load();

    fence.fenceSupportPackageGeneration('notificationWorker');

    expect(fence.isSupportPackageGenerationFenced()).toBe(true);
    expect(mockError).toHaveBeenCalledTimes(1);
    expect(mockError).toHaveBeenCalledWith(
      expect.stringContaining('restart the API service'),
      { collector: 'notificationWorker', code: 'collector_quiescence_failed' },
    );
  });

  it('logs once however many collectors fail to quiesce', async () => {
    const fence = await load();

    fence.fenceSupportPackageGeneration('first');
    fence.fenceSupportPackageGeneration('second');

    expect(fence.isSupportPackageGenerationFenced()).toBe(true);
    expect(mockError).toHaveBeenCalledTimes(1);
    expect(mockError.mock.calls[0][1]).toMatchObject({ collector: 'first' });
  });
});
