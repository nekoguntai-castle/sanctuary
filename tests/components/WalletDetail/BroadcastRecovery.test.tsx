import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BroadcastRecovery } from '../../../src/components/WalletDetail/BroadcastRecovery';
import { getUnresolvedBroadcasts } from '../../../src/api/transactions/broadcastStatus';

vi.mock('../../../src/api/transactions/broadcastStatus', () => ({ getUnresolvedBroadcasts: vi.fn() }));
const list = vi.mocked(getUnresolvedBroadcasts);
const txid = 'a'.repeat(64);
const empty = { hasMore: false, items: [] };

beforeEach(() => {
  vi.useFakeTimers();
  list.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('keeps uncertain sends visible through a failed refresh and stops polling after recovery', async () => {
  list.mockResolvedValueOnce({ hasMore: true, items: [
    { txid, status: 'checking' },
    { txid: 'b'.repeat(64), status: 'stalled' },
    { txid: 'c'.repeat(64), status: 'accepted' },
  ] }).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(empty);
  await act(async () => { render(<BroadcastRecovery walletId="wallet" />); });
  expect(screen.getByText(txid)).toBeVisible();
  expect(screen.getByText(/Do not resend/)).toBeVisible();
  expect(screen.getByText(/Automatic retries stopped/)).toBeVisible();
  expect(screen.getByText(/updating wallet records/)).toBeVisible();
  expect(screen.getByText(/20 newest/)).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByText(/last known status/)).toBeVisible();
  expect(screen.getByText(txid)).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.queryByRole('status')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(list).toHaveBeenCalledTimes(3);
});

it.each(['resolve', 'reject'])('ignores a late %s after closing the wallet', async (outcome) => {
  let finish!: () => void;
  list.mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => outcome === 'resolve' ? resolve(empty) : reject(new Error('aborted'));
  }));
  const view = render(<BroadcastRecovery walletId="wallet" />);
  view.unmount();
  await act(async () => {
    finish();
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('distinguishes a failed lookup from an empty wallet and rechecks on focus', async () => {
  list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({ hasMore: false, items: [{ txid, status: 'accepted' }] });
  const view = render(<BroadcastRecovery walletId="wallet" />);
  await act(async () => {});
  expect(screen.getByText(/Could not check pending payments/)).toBeVisible();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('status')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText(txid)).toBeVisible();
  view.unmount();
  window.dispatchEvent(new Event('focus'));
  expect(list).toHaveBeenCalledTimes(3);
});

it('renders a single page without the overflow notice', async () => {
  list.mockResolvedValueOnce({ hasMore: false, items: [{ txid, status: 'checking' }] });
  await act(async () => { render(<BroadcastRecovery walletId="wallet" />); });
  expect(screen.getByText(txid)).toBeVisible();
  expect(screen.queryByText(/20 newest/)).toBeNull();
});

it('follows a stable boundary, retains the previous page on failure and returns to newest', async () => {
  const at = '2026-12-01T01:02:03.000Z';
  const first = { hasMore: true, nextCursor: '123:end', items: [
    { txid, status: 'accepted' as const, acceptedAt: at },
  ] };
  const older = { hasMore: false, items: [
    { txid: 'b'.repeat(64), status: 'stalled' as const, lastAttemptAt: at },
  ] };
  list.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(older).mockResolvedValueOnce(empty).mockResolvedValueOnce(first);
  await act(async () => { render(<BroadcastRecovery walletId="wallet" />); });
  const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  expect(screen.getByText(/Accepted $/i, { normalizer: value => value })).toBeVisible();
  await click('Older payments');
  expect(screen.getByText(txid)).toBeVisible();
  expect(screen.getByText(/last known/)).toBeVisible();
  await click('Older payments');
  expect(list).toHaveBeenLastCalledWith('wallet', expect.any(AbortSignal), '123:end');
  expect(screen.getByText(/Last attempt/)).toBeVisible();
  expect(screen.queryByText(txid)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(list).toHaveBeenLastCalledWith('wallet', expect.any(AbortSignal), '123:end');
  expect(screen.getByText(/No older/)).toBeVisible();
  await click('Newest payments');
  expect(list).toHaveBeenLastCalledWith('wallet', expect.any(AbortSignal), undefined);
  expect(screen.getByText(txid)).toBeVisible();
});

it('allows an immediate manual status check after a failed initial lookup', async () => {
  list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(empty);
  await act(async () => { render(<BroadcastRecovery walletId="wallet" />); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh status' })); });
  expect(screen.queryByRole('status')).toBeNull();
  expect(list).toHaveBeenCalledTimes(2);
});

it('cancels outstanding work when the wallet closes', async () => {
  list.mockImplementation(() => new Promise(() => {}));
  const view = render(<BroadcastRecovery walletId="wallet" />);
  const [wallet, signal] = list.mock.calls[0];
  expect(wallet).toBe('wallet');
  view.unmount();
  expect(signal.aborted).toBe(true);
});
