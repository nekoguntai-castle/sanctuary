import type { z } from 'zod';
import { PendingPaymentsSchema as schema } from '@sanctuary/shared/schemas/transactionResponses';
import apiClient from '../client';

export type BroadcastStatus = z.infer<typeof schema>;

export function getUnresolvedBroadcasts(walletId: string, signal: AbortSignal, before?: string) {
  return apiClient.get<BroadcastStatus>(
    `/wallets/${encodeURIComponent(walletId)}/broadcasts/unresolved`,
    before ? { before } : undefined, undefined, { signal, schema },
  );
}
