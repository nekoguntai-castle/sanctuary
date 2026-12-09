import { beforeEach, describe, expect, it, vi } from 'vitest';

const { validateEncryptionKey } = vi.hoisted(() => ({ validateEncryptionKey: vi.fn() }));
vi.mock('../../../src/utils/encryption', () => ({ validateEncryptionKey }));

import { ensureWorkerEncryptionKey } from '../../../src/worker/startupEncryptionKey';
import type { Logger } from '../../../src/utils/logger';

describe('ensureWorkerEncryptionKey', () => {
  const log = { error: vi.fn() } as unknown as Logger;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true without logging when the key validates', async () => {
    validateEncryptionKey.mockResolvedValue(undefined);

    await expect(ensureWorkerEncryptionKey(log)).resolves.toBe(true);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs the fatal error with a hint and returns false when the key is rejected', async () => {
    validateEncryptionKey.mockRejectedValue(new Error('ENCRYPTION_KEY is required'));

    await expect(ensureWorkerEncryptionKey(log)).resolves.toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      'FATAL: Missing required environment variable',
      expect.objectContaining({
        error: 'ENCRYPTION_KEY is required',
        hint: expect.stringContaining('ENCRYPTION_KEY'),
      })
    );
  });
});
