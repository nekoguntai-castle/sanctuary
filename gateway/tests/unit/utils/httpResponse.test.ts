import { describe, expect, it, vi } from 'vitest';
import { cancelResponseBody } from '../../../src/utils/httpResponse';

describe('cancelResponseBody', () => {
  it('cancels the response body stream when present', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const log = { debug: vi.fn() };

    await cancelResponseBody({ body: { cancel } as unknown as ReadableStream<Uint8Array> }, log);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(log.debug).not.toHaveBeenCalled();
  });

  it('no-ops cleanly when response body is null or undefined', async () => {
    const log = { debug: vi.fn() };

    await cancelResponseBody({ body: null }, log);
    await cancelResponseBody({ body: undefined as unknown as null }, log);

    expect(log.debug).not.toHaveBeenCalled();
  });

  it('logs at debug and swallows errors when body cancellation rejects', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('stream locked'));
    const log = { debug: vi.fn() };

    await expect(
      cancelResponseBody({ body: { cancel } as unknown as ReadableStream<Uint8Array> }, log),
    ).resolves.toBeUndefined();

    expect(log.debug).toHaveBeenCalledWith('Failed to cancel unconsumed response body', {
      error: 'stream locked',
    });
  });
});
