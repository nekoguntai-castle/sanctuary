import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as adminApi from '../../../../src/api/admin';
import { useWalletAgentLinks } from '../../../../src/components/WalletDetail/hooks/useWalletAgentLinks';

vi.mock('../../../../src/api/admin', () => ({
  getWalletAgents: vi.fn(),
}));

vi.mock('../../../../src/utils/errorHandler', () => ({
  logError: vi.fn(),
}));

vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

describe('useWalletAgentLinks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns empty links without calling API when walletId is missing or user is not admin', () => {
    const { result: nonAdmin } = renderHook(() => useWalletAgentLinks('wallet-1', false));
    expect(nonAdmin.current).toEqual([]);

    const { result: noWallet } = renderHook(() => useWalletAgentLinks(undefined, true));
    expect(noWallet.current).toEqual([]);

    expect(adminApi.getWalletAgents).not.toHaveBeenCalled();
  });

  it('maps funding and operational agent link badges with wallet-name fallbacks', async () => {
    vi.mocked(adminApi.getWalletAgents).mockResolvedValueOnce([
      {
        id: 'agent-1',
        name: 'Treasury Agent',
        status: 'active',
        fundingWalletId: 'wallet-1',
        operationalWalletId: 'wallet-ops',
        operationalWallet: { name: 'Ops Hot' },
      },
      {
        id: 'agent-2',
        name: 'Fallback Agent',
        status: 'paused',
        fundingWalletId: 'wallet-fund-id',
        operationalWalletId: 'wallet-1',
      },
    ] as any);

    const { result } = renderHook(() => useWalletAgentLinks('wallet-1', true));

    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(result.current).toEqual([
      {
        agentId: 'agent-1',
        agentName: 'Treasury Agent',
        role: 'funding',
        linkedWalletName: 'Ops Hot',
        status: 'active',
      },
      {
        agentId: 'agent-2',
        agentName: 'Fallback Agent',
        role: 'operational',
        linkedWalletName: 'wallet-fund-id',
        status: 'paused',
      },
    ]);
  });

  it('maps fallback operationalWalletId when operationalWallet is absent', async () => {
    vi.mocked(adminApi.getWalletAgents).mockResolvedValueOnce([
      {
        id: 'agent-3',
        name: 'ID Fallback Agent',
        status: 'active',
        fundingWalletId: 'wallet-1',
        operationalWalletId: 'wallet-ops-id',
      },
      {
        id: 'agent-4',
        name: 'Funding Name Agent',
        status: 'active',
        fundingWalletId: 'wallet-fund-2',
        fundingWallet: { name: 'Named Vault' },
        operationalWalletId: 'wallet-1',
      },
    ] as any);

    const { result } = renderHook(() => useWalletAgentLinks('wallet-1', true));

    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(result.current).toEqual([
      {
        agentId: 'agent-3',
        agentName: 'ID Fallback Agent',
        role: 'funding',
        linkedWalletName: 'wallet-ops-id',
        status: 'active',
      },
      {
        agentId: 'agent-4',
        agentName: 'Funding Name Agent',
        role: 'operational',
        linkedWalletName: 'Named Vault',
        status: 'active',
      },
    ]);
  });

  it('clears stale links immediately when walletId changes before the new fetch resolves and ignores late stale responses', async () => {
    let resolveWallet2!: (agents: any[]) => void;
    let resolveWallet1Late!: (agents: any[]) => void;

    vi.mocked(adminApi.getWalletAgents)
      .mockResolvedValueOnce([
        {
          id: 'agent-1',
          name: 'Wallet 1 Agent',
          status: 'active',
          fundingWalletId: 'wallet-1',
          operationalWalletId: 'wallet-ops',
          operationalWallet: { name: 'Ops' },
        },
      ] as any)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveWallet2 = resolve; }) as any)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveWallet1Late = resolve; }) as any);

    const { result, rerender } = renderHook(
      ({ walletId, isAdmin }) => useWalletAgentLinks(walletId, isAdmin),
      { initialProps: { walletId: 'wallet-1' as string | undefined, isAdmin: true } },
    );

    await waitFor(() => expect(result.current).toHaveLength(1));

    // Switch to wallet-2 while its request is pending: stale wallet-1 badges must clear immediately
    rerender({ walletId: 'wallet-2', isAdmin: true });
    expect(result.current).toEqual([]);

    // Switch to wallet-3 before wallet-2 resolves
    rerender({ walletId: 'wallet-3', isAdmin: true });

    // Stale wallet-2 response resolves after switching away -> must be ignored
    await act(async () => {
      resolveWallet2([
        {
          id: 'agent-2',
          name: 'Stale Wallet 2 Agent',
          status: 'active',
          fundingWalletId: 'wallet-2',
          operationalWalletId: 'wallet-ops-2',
        },
      ]);
      await Promise.resolve();
    });
    expect(result.current).toEqual([]);

    // Current wallet-3 resolves
    await act(async () => {
      resolveWallet1Late([
        {
          id: 'agent-3',
          name: 'Wallet 3 Agent',
          status: 'active',
          fundingWalletId: 'wallet-3',
          operationalWalletId: 'wallet-ops-3',
        },
      ]);
      await Promise.resolve();
    });
    expect(result.current).toHaveLength(1);
    expect(result.current[0].agentName).toBe('Wallet 3 Agent');
  });

  it('clears links on API failure and ignores rejections after unmount', async () => {
    let rejectPending!: (error: Error) => void;
    vi.mocked(adminApi.getWalletAgents)
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPending = reject; }) as any);

    const { result, rerender, unmount } = renderHook(
      ({ walletId }) => useWalletAgentLinks(walletId, true),
      { initialProps: { walletId: 'wallet-1' } },
    );

    await waitFor(() => expect(adminApi.getWalletAgents).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual([]);

    rerender({ walletId: 'wallet-2' });
    unmount();

    await act(async () => {
      rejectPending(new Error('late error after unmount'));
      await Promise.resolve();
    });
  });
});
