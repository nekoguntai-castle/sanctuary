import {
  listUnresolvedBroadcasts,
  MAX_RECONCILE_ATTEMPTS,
} from '../../../repositories/transactionSigningIntentRepository';

const DISPLAY_LIMIT = 20;

export async function getUnresolvedBroadcasts(walletId: string) {
  const rows = await listUnresolvedBroadcasts(walletId, DISPLAY_LIMIT + 1);
  return {
    hasMore: rows.length > DISPLAY_LIMIT,
    items: rows.slice(0, DISPLAY_LIMIT).map(row => ({
      txid: row.broadcastTxid,
      // An active claim can be a retry. Only acceptance is conclusive.
      status: row.broadcastState === 'accepted' ? 'accepted'
        : row.broadcastState === 'unknown' && row.broadcastAttemptCount >= MAX_RECONCILE_ATTEMPTS
          ? 'stalled' : 'checking',
    })),
  };
}
