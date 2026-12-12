import { expect, it, vi } from 'vitest';
import client from '../../src/api/client';
import { getUnresolvedBroadcasts } from '../../src/api/transactions/broadcastStatus';

vi.mock('../../src/api/client', () => ({ default: { get: vi.fn() } }));

it('scopes unresolved broadcasts to one wallet and validates the response', async () => {
  const signal = new AbortController().signal;
  const response = { items: [{ status: 'checking', txid: 'a'.repeat(64) }], hasMore: false };
  vi.mocked(client.get).mockResolvedValueOnce(response);
  expect(await getUnresolvedBroadcasts('a/b', signal)).toEqual(response);
  const [path, , , options] = vi.mocked(client.get).mock.calls[0];
  expect(path).toBe('/wallets/a%2Fb/broadcasts/unresolved');
  await getUnresolvedBroadcasts('a/b', signal, '123:end');
  expect(vi.mocked(client.get).mock.calls[1][1]).toEqual({ before: '123:end' });
  expect(options?.schema?.safeParse({ ...response, nextCursor: '123:end' }).success).toBe(true);
  expect(options?.schema?.safeParse({ ...response, nextCursor: 'bad' }).success).toBe(false);
  expect(options?.signal).toBe(signal);
  expect(options?.schema?.safeParse(response)).toEqual({ success: true, data: response });
  expect(options?.schema?.safeParse({ ...response, items: [{ status: 'sent', txid: 'invalid' }] }).success).toBe(false);
});
