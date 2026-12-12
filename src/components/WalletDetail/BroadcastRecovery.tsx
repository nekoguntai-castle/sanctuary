import type { BroadcastStatus } from '../../api/transactions/broadcastStatus';
import { useBroadcastRecovery } from './useBroadcastRecovery';

const messages = {
  accepted: 'Accepted. Sanctuary is updating wallet records.',
  checking: 'Outcome uncertain. Sanctuary is checking the transaction.',
  stalled: 'Outcome still unknown. Automatic retries stopped. Sanctuary continues to look up this transaction without resending it.',
};

const button = 'rounded-md border border-current px-3 py-1.5 font-medium disabled:opacity-50';
const panel = 'space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm';

function PaymentEvidence({ item }: { item: BroadcastStatus['items'][number] }) {
  const { txid, status, acceptedAt, lastAttemptAt } = item;
  const time = acceptedAt ?? lastAttemptAt;
  return (
    <li className="space-y-1 border-t border-amber-500/30 pt-2">
      <p>{messages[status]}</p>
      <code className="block break-all text-xs select-all">{txid}</code>
      {time && (
        <p className="text-xs">
          {acceptedAt ? 'Accepted ' : 'Last attempt '}
          <time dateTime={time}>{new Date(time).toLocaleString()}</time>
        </p>
      )}
    </li>
  );
}

export function BroadcastRecovery({ walletId }: { walletId: string }) {
  const { page, stale, busy, request } = useBroadcastRecovery(walletId);
  const refresh = (
    <button type="button" className={button} disabled={busy} onClick={() => request.current?.('refresh')}>
      Refresh status
    </button>
  );

  if (!page?.result.items.length && !page?.before) {
    if (!stale) return null;
    return (
      <section role="status" className={panel}>
        <p>Could not check pending payments. If you recently sent a payment, verify its status before sending again.</p>
        {refresh}
      </section>
    );
  }

  const { before, result } = page;
  return (
    <section role="status" className={panel}>
      <h2 className="font-semibold">Payment status pending</h2>
      <p>Do not resend these payments while their status is pending.</p>
      {stale && <p>Refresh failed. Showing the last known status.</p>}
      {before && <p>Viewing older payments. Return to the newest payments to check recent submissions.</p>}
      {result.items.length ? (
        <ul className="space-y-3">
          {result.items.map(item => <PaymentEvidence key={item.txid} item={item} />)}
        </ul>
      ) : <p>No older pending payments remain. Check wallet activity for the outcome.</p>}
      {result.hasMore && !result.nextCursor && <p>Showing the 20 newest pending payments.</p>}
      <div className="flex flex-wrap gap-2">
        {refresh}
        {before && (
          <button type="button" className={button} disabled={busy} onClick={() => request.current?.('latest')}>
            Newest payments
          </button>
        )}
        {result.nextCursor && (
          <button type="button" className={button} disabled={busy} onClick={() => request.current?.('older')}>
            Older payments
          </button>
        )}
      </div>
    </section>
  );
}
