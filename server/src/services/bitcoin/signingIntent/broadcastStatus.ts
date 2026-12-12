import {
  listUnresolvedBroadcasts,
  readDraftBroadcasts,
  MAX_RECONCILE_ATTEMPTS,
} from '../../../repositories/transactionSigningIntentRepository';

import type { DraftPaymentStage } from '@sanctuary/shared/constants/drafts';
import type { DraftTransaction } from '../../../generated/prisma/client';

function pendingStage(row: { broadcastState: string; broadcastAttemptCount: number }) {
  // A claim can be a retry and does not establish acceptance.
  if (row.broadcastState === 'accepted') return 'accepted';
  return row.broadcastState === 'unknown' && row.broadcastAttemptCount >= MAX_RECONCILE_ATTEMPTS
    ? 'stalled' : 'checking';
}

export type DraftWithPaymentStage = DraftTransaction & { paymentStage?: DraftPaymentStage };

export async function withPaymentStages(
  walletId: string, drafts: DraftTransaction[],
): Promise<DraftWithPaymentStage[]> {
  const ids = new Set(drafts.flatMap(draft => draft.signingIntentId ? [draft.signingIntentId] : []));
  if (!ids.size) return drafts;
  const { intents, confirmed } = await readDraftBroadcasts(walletId, [...ids]);
  const stages = new Map<string, DraftPaymentStage>();
  for (const intent of intents) {
    const stage = intent.broadcastState === 'complete'
      ? (intent.broadcastTxid && confirmed.has(intent.broadcastTxid) ? 'confirmed' : 'recorded')
      : pendingStage(intent);
    stages.set(intent.id, stage);
  }
  return drafts.map(draft => {
    const paymentStage = draft.signingIntentId && stages.get(draft.signingIntentId);
    return paymentStage ? { ...draft, paymentStage } : draft;
  });
}

const DISPLAY_LIMIT = 20;

export async function getUnresolvedBroadcasts(walletId: string) {
  const rows = await listUnresolvedBroadcasts(walletId, DISPLAY_LIMIT + 1);
  return {
    hasMore: rows.length > DISPLAY_LIMIT,
    items: rows.slice(0, DISPLAY_LIMIT).map(row => ({
      txid: row.broadcastTxid,
      status: pendingStage(row),
    })),
  };
}
