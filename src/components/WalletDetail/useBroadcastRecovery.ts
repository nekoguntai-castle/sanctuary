import { useEffect, useRef, useState } from 'react';
import { getUnresolvedBroadcasts, type BroadcastStatus } from '../../api/transactions/broadcastStatus';

type Page = { before?: string; result: BroadcastStatus };
type Request = 'refresh' | 'older' | 'latest';

/** The parent keys this hook by wallet and account. A failed page change
 * keeps the last visible page and retries that page's status, not navigation. */
export function useBroadcastRecovery(walletId: string) {
  const [page, setPage] = useState<Page>();
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef<(action: Request) => void>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    let current: Page | undefined;
    const refresh = () => void load('refresh');

    async function load(action: Request) {
      if (loading) return;
      loading = true;
      setBusy(true);
      clearTimeout(timer);
      try {
        let before = current?.before;
        if (action === 'older') before = current?.result.nextCursor;
        if (action === 'latest') before = undefined;
        const result = await getUnresolvedBroadcasts(walletId, controller.signal, before);
        if (controller.signal.aborted) return;
        current = { before, result };
        setPage(current);
        setStale(false);
        if (result.items.length) timer = setTimeout(refresh, 15_000);
      } catch {
        if (controller.signal.aborted) return;
        setStale(true);
        timer = setTimeout(refresh, 60_000);
      } finally {
        loading = false;
        if (!controller.signal.aborted) setBusy(false);
      }
    }

    request.current = load;
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      controller.abort();
      clearTimeout(timer);
    };
  }, [walletId]);

  return { page, stale, busy, request };
}
