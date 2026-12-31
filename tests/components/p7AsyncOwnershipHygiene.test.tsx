import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as draftsApi from '../../src/api/drafts';
import * as walletsApi from '../../src/api/wallets';
import * as adminApi from '../../src/api/admin';
import * as consoleApi from '../../src/api/console';
import * as transactionsApi from '../../src/api/transactions';
import { useDraftListController } from '../../src/components/DraftList/useDraftListController';
import { WalletWebhooks } from '../../src/components/WalletDetail/WalletWebhooks';
import { useUsersGroupsController } from '../../src/components/UsersGroups/useUsersGroupsController';
import { useQRSigningModalController } from '../../src/components/qr/QRSigningModal/useQRSigningModalController';
import { useBackupHandlers } from '../../src/components/BackupRestore/hooks/useBackupHandlers';
import { useProxyTorControls } from '../../src/components/NodeConfig/useProxyTorControls';
import { useNetworkConnectionCardController } from '../../src/components/NetworkConnectionCard/NetworkConnectionCard/useNetworkConnectionCardController';
import { useConsoleResultsViewModel } from '../../src/components/ConsoleResults/consoleResultsModel';
import { FeatureFlags } from '../../src/components/FeatureFlags';
import { useConsoleDrawerController } from '../../src/components/ConsoleDrawer/useConsoleDrawerController';

vi.mock('../../src/api/drafts', () => ({
  getDrafts: vi.fn(),
  deleteDraft: vi.fn(),
  updateDraft: vi.fn(),
}));

vi.mock('../../src/api/wallets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api/wallets')>();
  return {
    ...actual,
    getWallets: vi.fn(),
    listWalletWebhooks: vi.fn(),
    createWalletWebhook: vi.fn(),
    updateWalletWebhook: vi.fn(),
    deleteWalletWebhook: vi.fn(),
    testWalletWebhook: vi.fn(),
    getWalletWebhookDeliveries: vi.fn(),
    replayWalletWebhookDelivery: vi.fn(),
  };
});

vi.mock('../../src/api/admin', () => ({
  getUsers: vi.fn(),
  getGroups: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  deleteUser: vi.fn(),
  createGroup: vi.fn(),
  updateGroup: vi.fn(),
  deleteGroup: vi.fn(),
  getFeatureFlags: vi.fn(),
  updateFeatureFlag: vi.fn(),
  resetFeatureFlag: vi.fn(),
  getFeatureFlagAuditLog: vi.fn(),
  createBackup: vi.fn(),
  validateBackup: vi.fn(),
  restoreBackup: vi.fn(),
  testProxy: vi.fn(),
  startTorContainer: vi.fn(),
  stopTorContainer: vi.fn(),
  getTorContainerStatus: vi.fn(),
  updateNodeConfig: vi.fn(),
  reorderElectrumServers: vi.fn(),
  addElectrumServer: vi.fn(),
  updateElectrumServer: vi.fn(),
  deleteElectrumServer: vi.fn(),
}));

vi.mock('../../src/api/console', () => ({
  listConsoleTools: vi.fn(),
  listConsoleSessions: vi.fn(),
  listPromptHistory: vi.fn(),
  getSessionTurns: vi.fn(),
  runConsoleTurn: vi.fn(),
  replayPromptHistory: vi.fn(),
  deletePromptHistory: vi.fn(),
  updatePromptHistory: vi.fn(),
  clearConsoleSession: vi.fn(),
}));

vi.mock('../../src/api/transactions', () => ({
  getTransactions: vi.fn(),
}));

vi.mock('../../src/contexts/CurrencyContext', () => ({
  usePriceFreeFormatter: () => ({ format: (sats: number) => `${sats} sats` }),
}));

vi.mock('../../src/contexts/AppNotificationContext', () => ({
  useAppNotifications: () => ({ addNotification: vi.fn() }),
}));

vi.mock('../../src/hooks/useUserPreference', () => ({
  useUserPreference: () => [false, vi.fn()] as const,
}));

vi.mock('../../src/hooks/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: vi.fn() }),
}));

vi.mock('../../src/hooks/useAIStatus', () => ({
  invalidateAIStatusCache: vi.fn(),
}));

vi.mock('../../src/hooks/useIntelligenceStatus', () => ({
  invalidateIntelligenceStatus: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('P7 async route/modal ownership and rollback hygiene', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('guards DraftList handleDelete and handleUploadPsbt against wallet switches (resolve and reject)', async () => {
    const draftA = { id: 'd-1', walletId: 'wallet-a', status: 'unsigned', psbtBase64: 'cHNidP8=', amount: 1000 } as any;
    const draftB = { id: 'd-1', walletId: 'wallet-b', status: 'unsigned', psbtBase64: 'cHNidP8=', amount: 2000 } as any;
    vi.mocked(draftsApi.getDrafts).mockImplementation(async (wId) => (wId === 'wallet-a' ? [draftA] : [draftB]));

    const deleteDeferred = deferred<void>();
    vi.mocked(draftsApi.deleteDraft).mockReturnValueOnce(deleteDeferred.promise);

    const wrapper = ({ children }: { children: React.ReactNode }) => <MemoryRouter>{children}</MemoryRouter>;
    const { result, rerender } = renderHook(
      ({ walletId }) => useDraftListController({ walletId, walletName: walletId }),
      { initialProps: { walletId: 'wallet-a' }, wrapper },
    );

    await waitFor(() => expect(result.current.drafts).toEqual([draftA]));

    let pendingDelete!: Promise<void>;
    act(() => {
      pendingDelete = result.current.handleDelete('d-1');
    });

    rerender({ walletId: 'wallet-b' });
    await waitFor(() => expect(result.current.drafts).toEqual([draftB]));

    await act(async () => {
      deleteDeferred.reject(new Error('wallet-a delete failed'));
      await pendingDelete;
    });
    expect(result.current.displayError).toBeNull();
    expect(result.current.drafts).toEqual([draftB]);

    // Stale upload resolving or failing after wallet switch must not reload or error on wallet B
    const uploadDeferred = deferred<any>();
    vi.mocked(draftsApi.updateDraft).mockReturnValueOnce(uploadDeferred.promise);
    const validPsbtFile = new File(['cHNidP8BAHECAAAAAQ=='], 'signed.psbt', { type: 'text/plain' });
    Object.defineProperty(validPsbtFile, 'text', { value: async () => 'cHNidP8BAHECAAAAAQ==' });

    let pendingUpload!: Promise<void>;
    act(() => {
      pendingUpload = result.current.handleUploadPsbt('d-1', validPsbtFile);
    });
    await waitFor(() => expect(draftsApi.updateDraft).toHaveBeenCalledTimes(1));
    rerender({ walletId: 'wallet-a' });
    await waitFor(() => expect(result.current.drafts).toEqual([draftA]));

    await act(async () => {
      uploadDeferred.reject(new Error('wallet-b upload failed'));
      await pendingUpload;
    });
    expect(result.current.displayError).toBeNull();

    // Also abort before updateDraft if wallet switches while file is being read
    const readGate = deferred<string>();
    const slowPsbtFile = new File(['cHNidP8BAHECAAAAAQ=='], 'slow.psbt', { type: 'text/plain' });
    Object.defineProperty(slowPsbtFile, 'text', { value: () => readGate.promise });
    let pendingSlowUpload!: Promise<void>;
    act(() => {
      pendingSlowUpload = result.current.handleUploadPsbt('d-1', slowPsbtFile);
    });
    rerender({ walletId: 'wallet-b' });
    await act(async () => {
      readGate.resolve('cHNidP8BAHECAAAAAQ==');
      await pendingSlowUpload;
    });
    expect(draftsApi.updateDraft).toHaveBeenCalledTimes(1);
  });

  it('guards WalletWebhooks form reset on wallet switch and ignores stale create/test responses', async () => {
    const createDeferred = deferred<any>();
    const testDeferred = deferred<{ success: boolean; message: string }>();
    const hookA = {
      id: 'wh-1',
      walletId: 'wallet-a',
      name: 'Alpha Hook',
      url: 'https://a.example/hook',
      enabled: true,
      eventTypes: ['transaction.confirmed'],
      authType: 'none',
      hasSecret: false,
      configuredHeaderNames: [],
      lastError: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as any;
    vi.mocked(walletsApi.listWalletWebhooks).mockImplementation(async (id) => (id === 'wallet-a' ? [hookA] : []));
    vi.mocked(walletsApi.createWalletWebhook).mockReturnValueOnce(createDeferred.promise);
    vi.mocked(walletsApi.testWalletWebhook).mockReturnValueOnce(testDeferred.promise);

    const { rerender } = render(<WalletWebhooks walletId="wallet-a" userRole="owner" />);
    await waitFor(() => expect(screen.getByText('Alpha Hook')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    fireEvent.change(screen.getByPlaceholderText('Endpoint name'), { target: { value: 'Secret Hook' } });
    fireEvent.change(screen.getByPlaceholderText('https://example.com/webhook'), {
      target: { value: 'https://secret.example/hook' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Add Webhook/i }));

    rerender(<WalletWebhooks walletId="wallet-b" userRole="owner" />);
    await waitFor(() => {
      expect((screen.getByPlaceholderText('Endpoint name') as HTMLInputElement).value).toBe('');
    });

    await act(async () => {
      testDeferred.resolve({ success: true, message: 'Stale Alpha test notice' });
      createDeferred.resolve({ id: 'wh-new' });
    });
    expect(screen.queryByText('Stale Alpha test notice')).not.toBeInTheDocument();
    expect(screen.queryByText('Webhook endpoint added')).not.toBeInTheDocument();
  });

  it('ignores stale UsersGroups modal mutations after modal close or target switch', async () => {
    const userA = { id: 'u-1', username: 'alice', email: 'a@example.com', isAdmin: false } as any;
    const userB = { id: 'u-2', username: 'bob', email: 'b@example.com', isAdmin: false } as any;
    const groupA = { id: 'g-1', name: 'Ops', members: [] } as any;
    const groupB = { id: 'g-2', name: 'Audit', members: [] } as any;
    vi.mocked(adminApi.getUsers).mockResolvedValue([userA, userB]);
    vi.mocked(adminApi.getGroups).mockResolvedValue([groupA, groupB]);

    const { result } = renderHook(() => useUsersGroupsController());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Stale createUser rejection ignored after closeCreateUser
    const createReject = deferred<any>();
    vi.mocked(adminApi.createUser).mockReturnValueOnce(createReject.promise);
    act(() => result.current.openCreateUser());
    let pendingCreate!: Promise<void>;
    act(() => {
      pendingCreate = result.current.handleCreateUser({
        username: 'newuser',
        password: 'Password123!',
        email: 'new@example.com',
        isAdmin: false,
      });
    });
    act(() => result.current.closeCreateUser());
    await act(async () => {
      createReject.reject(new Error('Stale create error'));
      await pendingCreate;
    });
    expect(result.current.createUserError).toBeNull();

    // Stale updateUser rejection ignored after switching to userB
    const updateUserReject = deferred<any>();
    vi.mocked(adminApi.updateUser).mockReturnValueOnce(updateUserReject.promise);
    act(() => result.current.handleEditUser(userA));
    let pendingUpdateUser!: Promise<void>;
    act(() => {
      pendingUpdateUser = result.current.handleUpdateUser({
        username: 'alice2',
        password: '',
        email: 'a@example.com',
        isAdmin: false,
      });
    });
    act(() => result.current.handleEditUser(userB));
    await act(async () => {
      updateUserReject.reject(new Error('Stale user error'));
      await pendingUpdateUser;
    });
    expect(result.current.editingUser?.id).toBe('u-2');
    expect(result.current.editUserError).toBeNull();

    // Stale updateGroup rejection ignored after switching to groupB
    const updateGroupReject = deferred<any>();
    vi.mocked(adminApi.updateGroup).mockReturnValueOnce(updateGroupReject.promise);
    act(() => result.current.handleEditGroup(groupA));
    let pendingUpdateGroup!: Promise<void>;
    act(() => {
      pendingUpdateGroup = result.current.handleUpdateGroup({ name: 'Ops2', memberIds: [] });
    });
    act(() => result.current.handleEditGroup(groupB));
    await act(async () => {
      updateGroupReject.reject(new Error('Stale group error'));
      await pendingUpdateGroup;
    });
    expect(result.current.editingGroup?.id).toBe('g-2');
    expect(result.current.editGroupError).toBeNull();
  });

  it('guards QRSigningModal finishSignedPsbt against reset/unmount while onSignedPsbt is in flight', async () => {
    const signResolve = deferred<void>();
    const onClose = vi.fn();
    const onSignedPsbt = vi.fn().mockReturnValueOnce(signResolve.promise);

    const { result } = renderHook(() => useQRSigningModalController({ onClose, onSignedPsbt }));
    act(() => result.current.showScanStep());
    act(() => result.current.handleQrScan([{ rawValue: 'cHNidP8BAHECAAAAAQ==' }]));

    // Navigating back to display resets scanner generation before callback settles
    act(() => result.current.showDisplayStep());
    await act(async () => {
      signResolve.resolve(undefined);
    });
    expect(onClose).not.toHaveBeenCalled();

    // Same for rejection after unmount
    const signReject = deferred<void>();
    onSignedPsbt.mockReturnValueOnce(signReject.promise);
    const second = renderHook(() => useQRSigningModalController({ onClose, onSignedPsbt }));
    act(() => second.result.current.showScanStep());
    act(() => second.result.current.handleQrScan([{ rawValue: 'cHNidP8BAHECAAAAAQ==' }]));
    second.unmount();
    await act(async () => {
      signReject.reject(new Error('late rejection'));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not schedule window.location.reload() if BackupRestore unmounts while restore is in flight', async () => {
    vi.useFakeTimers();
    const reloadSpy = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload: reloadSpy });
    const restoreDeferred = deferred<any>();
    vi.mocked(adminApi.restoreBackup).mockReturnValueOnce(restoreDeferred.promise);
    vi.mocked(adminApi.validateBackup).mockResolvedValue({ valid: true, issues: [], warnings: [], info: {} } as any);

    const { result, unmount } = renderHook(() => useBackupHandlers(null));
    const file = new File(['{"meta":{"version":"1.0.0"},"data":{}}'], 'backup.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', { value: async () => '{"meta":{"version":"1.0.0"},"data":{}}' });

    await act(async () => {
      await result.current.handleFileUpload({ target: { files: [file] } } as any);
    });
    act(() => result.current.setConfirmText('RESTORE'));

    let pendingRestore!: Promise<void>;
    act(() => {
      pendingRestore = result.current.handleRestore();
    });
    unmount();

    await act(async () => {
      restoreDeferred.resolve({ success: true, warnings: [] });
      await pendingRestore;
    });
    vi.advanceTimersByTime(5000);
    expect(reloadSpy).not.toHaveBeenCalled();

    // Also swallow restore error after unmount cleanly
    const restoreReject = deferred<any>();
    vi.mocked(adminApi.restoreBackup).mockReturnValueOnce(restoreReject.promise);
    const second = renderHook(() => useBackupHandlers(null));
    await act(async () => {
      await second.result.current.handleFileUpload({ target: { files: [file] } } as any);
    });
    act(() => second.result.current.setConfirmText('RESTORE'));
    let pendingErr!: Promise<void>;
    act(() => {
      pendingErr = second.result.current.handleRestore();
    });
    second.unmount();
    await act(async () => {
      restoreReject.reject(new Error('late restore failure'));
      await pendingErr;
    });
  });

  it('persists disabled Tor proxy on stopTorContainer, tolerates persist errors, and cleans up timers on unmount', async () => {
    vi.useFakeTimers();
    const setNodeConfig = vi.fn();
    const setTorContainerStatus = vi.fn();
    const setShowCustomProxy = vi.fn();
    const nodeConfig = { proxyEnabled: true, proxyHost: 'tor', proxyPort: 9050 } as any;
    const torContainerStatus = { exists: true, running: true, status: 'running' } as any;

    vi.mocked(adminApi.stopTorContainer).mockResolvedValue({ success: true, message: 'stopped' } as any);
    vi.mocked(adminApi.updateNodeConfig).mockRejectedValueOnce(new Error('save failed'));
    vi.mocked(adminApi.testProxy).mockResolvedValue({ success: true, message: 'ok' } as any);

    const { result, unmount } = renderHook(() =>
      useProxyTorControls({
        nodeConfig,
        setNodeConfig,
        torContainerStatus,
        setTorContainerStatus,
        showCustomProxy: false,
        setShowCustomProxy,
      }),
    );

    await act(async () => {
      await result.current.handleTorContainerToggle();
      await result.current.handleTorContainerToggle();
      await result.current.handleTestProxy();
      await result.current.handleTestProxy();
    });
    expect(adminApi.updateNodeConfig).toHaveBeenCalledWith(
      expect.objectContaining({ proxyEnabled: false, proxyHost: undefined, proxyPort: undefined }),
    );

    // Unmount clears pending proxyResetTimerRef and torRefreshTimerRef so getTorContainerStatus never runs
    unmount();
    vi.advanceTimersByTime(15_000);
    expect(adminApi.getTorContainerStatus).not.toHaveBeenCalled();

    // handleProxyPreset is a no-op when nodeConfig is null
    const nullConfigHook = renderHook(() =>
      useProxyTorControls({
        nodeConfig: null,
        setNodeConfig,
        torContainerStatus,
        setTorContainerStatus,
        showCustomProxy: false,
        setShowCustomProxy,
      }),
    );
    act(() => nullConfigHook.result.current.handleProxyPreset('tor'));
    nullConfigHook.unmount();

    // Post-unmount testProxy resolution/rejection and toggle completion do not throw or schedule timers
    const testResolve = deferred<any>();
    const testReject = deferred<any>();
    const stopDeferred = deferred<any>();
    vi.mocked(adminApi.testProxy).mockReturnValueOnce(testResolve.promise).mockReturnValueOnce(testReject.promise);
    vi.mocked(adminApi.stopTorContainer).mockReturnValueOnce(stopDeferred.promise);

    const second = renderHook(() =>
      useProxyTorControls({
        nodeConfig,
        setNodeConfig,
        torContainerStatus,
        setTorContainerStatus,
        showCustomProxy: false,
        setShowCustomProxy,
      }),
    );
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = second.result.current.handleTestProxy();
      p2 = second.result.current.handleTorContainerToggle();
    });
    second.unmount();
    await act(async () => {
      testResolve.resolve({ success: true, message: 'late' });
      stopDeferred.resolve({ success: true, message: 'late stop' });
      await Promise.all([p1, p2]);
    });

    const third = renderHook(() =>
      useProxyTorControls({
        nodeConfig,
        setNodeConfig,
        torContainerStatus,
        setTorContainerStatus,
        showCustomProxy: false,
        setShowCustomProxy,
      }),
    );
    let p3!: Promise<void>;
    act(() => {
      p3 = third.result.current.handleTestProxy();
    });
    third.unmount();
    await act(async () => {
      testReject.reject(new Error('late proxy fail'));
      await p3;
    });
  });

  it('rolls back NetworkConnectionCard server order when reorderElectrumServers fails', async () => {
    const server1 = { id: 's-1', label: 'S1', host: 'a.example', port: 50002, useSsl: true, priority: 1, enabled: true, network: 'mainnet' } as any;
    const server2 = { id: 's-2', label: 'S2', host: 'b.example', port: 50002, useSsl: true, priority: 2, enabled: true, network: 'mainnet' } as any;
    const onServersChange = vi.fn();
    vi.mocked(adminApi.reorderElectrumServers).mockRejectedValueOnce(new Error('reorder failed'));

    const { result } = renderHook(() =>
      useNetworkConnectionCardController({
        network: 'mainnet',
        config: {} as any,
        servers: [server1, server2],
        poolStats: null,
        onConfigChange: vi.fn(),
        onServersChange,
        onTestConnection: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleMoveServer('s-2', 'up');
    });

    expect(onServersChange).toHaveBeenNthCalledWith(1, [
      { ...server2, priority: 0 },
      { ...server1, priority: 1 },
    ]);
    expect(onServersChange).toHaveBeenNthCalledWith(2, [server1, server2]);
    expect(result.current.serverActionError).toBe('reorder failed');
  });

  it('reads ConsoleResults query from URL search params when location.state is absent and ignores invalid JSON', async () => {
    vi.mocked(walletsApi.getWallets).mockResolvedValue([{ id: 'w-1', name: 'Vault', network: 'mainnet' } as any]);
    vi.mocked(transactionsApi.getTransactions).mockResolvedValue([]);

    const query = {
      prompt: 'recent receives',
      walletFilters: [{ walletId: 'w-1', type: 'received' }],
    };
    const encoded = encodeURIComponent(JSON.stringify(query));

    const makeWrapper = (initialEntry: string) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
        </QueryClientProvider>
      );
    };

    const valid = renderHook(() => useConsoleResultsViewModel(), {
      wrapper: makeWrapper(`/console/results?query=${encoded}`),
    });
    await waitFor(() => expect(valid.result.current.parsedQuery?.prompt).toBe('recent receives'));

    const invalid = renderHook(() => useConsoleResultsViewModel(), {
      wrapper: makeWrapper('/console/results?query=%7Bnot-json'),
    });
    expect(invalid.result.current.parsedQuery).toBeNull();
  });

  it('refreshes open FeatureFlags audit log on toggle and guards duplicate in-flight actions per key', async () => {
    const toggleDeferred = deferred<any>();
    vi.mocked(adminApi.getFeatureFlags).mockResolvedValue([
      { key: 'aiAssistant', enabled: false, description: 'AI', category: 'general' } as any,
    ]);
    vi.mocked(adminApi.getFeatureFlagAuditLog).mockResolvedValue({ entries: [] } as any);
    vi.mocked(adminApi.updateFeatureFlag).mockReturnValueOnce(toggleDeferred.promise);

    render(<FeatureFlags />);
    await waitFor(() => expect(screen.getByText('aiAssistant')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Change History/i }));
    await waitFor(() => expect(adminApi.getFeatureFlagAuditLog).toHaveBeenCalledTimes(1));

    const toggle = screen.getByRole('switch');
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(adminApi.updateFeatureFlag).toHaveBeenCalledTimes(1);

    await act(async () => {
      toggleDeferred.resolve({ key: 'aiAssistant', enabled: true, description: 'AI', category: 'general' });
    });
    await waitFor(() => expect(adminApi.getFeatureFlagAuditLog).toHaveBeenCalledTimes(2));
  });

  it('does not invoke ConsoleDrawer onTurnComplete when drawer is closed while turn is in flight', async () => {
    vi.mocked(consoleApi.listConsoleTools).mockResolvedValue({ tools: [] });
    vi.mocked(consoleApi.listConsoleSessions).mockResolvedValue({ sessions: [] });
    vi.mocked(consoleApi.listPromptHistory).mockResolvedValue({ prompts: [] });
    const turnDeferred = deferred<any>();
    vi.mocked(consoleApi.runConsoleTurn).mockReturnValueOnce(turnDeferred.promise);

    const onTurnComplete = vi.fn();
    const { result, rerender } = renderHook(
      ({ isOpen }) =>
        useConsoleDrawerController({
          isOpen,
          wallets: [],
          selectedNetwork: 'mainnet',
          onTurnComplete,
        }),
      { initialProps: { isOpen: true } },
    );

    act(() => result.current.setInput('show my receives'));
    let pendingTurn!: Promise<void>;
    act(() => {
      pendingTurn = result.current.sendPrompt();
    });

    // Close drawer while turn is in flight
    rerender({ isOpen: false });

    await act(async () => {
      turnDeferred.resolve({
        session: { id: 'sess-1', title: 'Test', updatedAt: '2026-12-30T00:00:00.000Z' },
        turn: { id: 'turn-1', prompt: 'show my receives', answer: 'done', state: 'completed', toolTraces: [] },
        toolTraces: [],
        promptHistory: { id: 'ph-1', prompt: 'show my receives' },
      });
      await pendingTurn;
    });

    expect(onTurnComplete).not.toHaveBeenCalled();

    // Same for replayPrompt when drawer closes mid-replay
    const replayDeferred = deferred<any>();
    vi.mocked(consoleApi.replayPromptHistory).mockReturnValueOnce(replayDeferred.promise);
    rerender({ isOpen: true });
    let pendingReplay!: Promise<void>;
    act(() => {
      pendingReplay = result.current.replayPrompt('ph-1');
    });
    rerender({ isOpen: false });
    await act(async () => {
      replayDeferred.resolve({
        session: { id: 'sess-1', title: 'Test', updatedAt: '2026-12-30T00:00:00.000Z' },
        turn: { id: 'turn-2', prompt: 'show my receives', answer: 'done', state: 'completed', toolTraces: [] },
        toolTraces: [],
        promptHistory: { id: 'ph-1', prompt: 'show my receives' },
      });
      await pendingReplay;
    });
    expect(onTurnComplete).not.toHaveBeenCalled();
  });
});
