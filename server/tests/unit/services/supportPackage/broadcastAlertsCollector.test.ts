import { describe, it, expect, vi } from 'vitest';

const { backlog, collectorMap } = vi.hoisted(() => ({
  backlog: vi.fn(),
  collectorMap: new Map<string, () => Promise<Record<string, unknown>>>(),
}));

vi.mock('../../../../src/repositories/broadcastNotificationRepository', () => ({
  getBroadcastAlertBacklog: backlog,
}));
vi.mock('../../../../src/services/supportPackage/collectors/registry', () => ({
  registerCollector: (name: string, fn: () => Promise<Record<string, unknown>>) => {
    collectorMap.set(name, fn);
  },
}));

import '../../../../src/services/supportPackage/collectors/broadcastAlerts';

describe('broadcastAlerts collector', () => {
  const collect = () => collectorMap.get('broadcastAlerts')!();

  it('reports pending and exhausted alert counts', async () => {
    backlog.mockResolvedValueOnce({ pending: 2, exhausted: 1 });
    await expect(collect()).resolves.toEqual({ pending: 2, exhausted: 1 });
  });

  it('reports the error instead of failing the package', async () => {
    backlog.mockRejectedValueOnce(new Error('db down'));
    await expect(collect()).resolves.toEqual({ error: 'db down' });
  });
});
