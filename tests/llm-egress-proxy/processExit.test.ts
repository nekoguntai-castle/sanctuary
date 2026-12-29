import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitNow } from '../../llm-egress-proxy/src/processExit';

describe('llm-egress-proxy processExit utility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delegates immediate exits to process.exit', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    exitNow(1);

    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
