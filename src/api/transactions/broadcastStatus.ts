import { z } from 'zod';
import apiClient from '../client';

const schema = z.object({
  hasMore: z.boolean(),
  items: z.array(z.object({
    txid: z.string().regex(/^[a-f0-9]{64}$/i),
    status: z.enum(['checking', 'accepted', 'stalled']),
  })).max(20),
});

export type BroadcastStatus = z.infer<typeof schema>;

export function getUnresolvedBroadcasts(walletId: string, signal: AbortSignal) {
  return apiClient.get<BroadcastStatus>(
    `/wallets/${encodeURIComponent(walletId)}/broadcasts/unresolved`,
    undefined, undefined, { signal, schema },
  );
}
