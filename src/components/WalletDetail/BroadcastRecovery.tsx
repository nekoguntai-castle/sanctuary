import { useEffect, useState } from 'react';
import { getUnresolvedBroadcasts, type BroadcastStatus } from '../../api/transactions/broadcastStatus';

const messages = {
  accepted: 'Accepted. Sanctuary is updating wallet records.',
  checking: 'Outcome uncertain. Sanctuary is checking the transaction.',
  stalled: 'Outcome still unknown. Automatic retries stopped. Check the transaction ID on your node.',
};

/** Mounted per wallet and account. Keep the last known warning on transient errors. */
export function BroadcastRecovery({ walletId }: { walletId: string }) {
  const [result, setResult] = useState<BroadcastStatus>();
  const [stale, setStale] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    async function refresh() {
      if (loading) return;
      loading = true;
      clearTimeout(timer);
      try {
        const next = await getUnresolvedBroadcasts(walletId, controller.signal);
        if (controller.signal.aborted) return;
        setResult(next);
        setStale(false);
        if (next.items.length) timer = setTimeout(refresh, 15_000);
      } catch {
        if (controller.signal.aborted) return;
        setStale(true);
        timer = setTimeout(refresh, 60_000);
      } finally {
        loading = false;
      }
    }
    void refresh();
    // A send may have started in another tab while this wallet was idle.
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      controller.abort();
      clearTimeout(timer);
    };
  }, [walletId]);

  if (!result?.items.length) {
    if (!stale) return null;
    return (
      <p role="status" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
        Could not check pending payments. If you recently sent a payment, verify its status before sending again.
      </p>
    );
  }
  return (
    <section role="status" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
      <h2 className="font-semibold">Payment status pending</h2>
      <p>Do not resend these payments while their status is pending.</p>
      {stale && <p>Refresh failed. Showing the last known status.</p>}
      <ul className="space-y-2 mt-3">
        {result.items.map(({ txid, status }) => (
          <li key={txid}>
            <p>{messages[status]}</p>
            <code className="break-all text-xs select-all">{txid}</code>
          </li>
        ))}
      </ul>
      {result.hasMore && <p>Showing the 20 newest pending payments.</p>}
    </section>
  );
}
