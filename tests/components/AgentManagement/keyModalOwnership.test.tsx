import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentManagement } from '../../../src/components/AgentManagement';
import { AgentOverridesModal } from '../../../src/components/AgentManagement/AgentOverridesModal';
import { ModalWrapper } from '../../../src/components/ui/ModalWrapper';
import { getConfirmationStatus } from '../../../src/components/TransactionList/TransactionList/detailsModel';
import { matchesConfirmationFilter } from '../../../src/utils/confirmationBuckets';
import { TrezorAdapter } from '../../../src/services/hardwareWallet/adapters/trezor/trezorAdapter';
import type { TrezorConnectClient } from '../../../src/services/hardwareWallet/adapters/trezor/types';
import * as adminApi from '../../../src/api/admin';

vi.mock('../../../src/contexts/UserContext', () => ({
  useCurrentUser: () => ({ id: 'user-1' }),
}));

vi.mock('../../../src/api/admin', () => ({
  getWalletAgents: vi.fn(),
  getWalletAgentOptions: vi.fn(),
  createWalletAgent: vi.fn(),
  updateWalletAgent: vi.fn(),
  revokeWalletAgent: vi.fn(),
  createAgentApiKey: vi.fn(),
  revokeAgentApiKey: vi.fn(),
  getAgentFundingOverrides: vi.fn(),
  createAgentFundingOverride: vi.fn(),
  revokeAgentFundingOverride: vi.fn(),
}));

function makeAgent(id: string, name: string): adminApi.WalletAgentMetadata {
  return {
    id,
    userId: 'user-1',
    name,
    status: 'active',
    fundingWalletId: 'funding-1',
    operationalWalletId: 'operational-1',
    signerDeviceId: 'device-1',
    maxFundingAmountSats: '100000',
    maxOperationalBalanceSats: null,
    dailyFundingLimitSats: null,
    weeklyFundingLimitSats: null,
    cooldownMinutes: 10,
    minOperationalBalanceSats: null,
    largeOperationalSpendSats: null,
    largeOperationalFeeSats: null,
    repeatedFailureThreshold: 3,
    repeatedFailureLookbackMinutes: 60,
    alertDedupeMinutes: 120,
    requireHumanApproval: true,
    notifyOnOperationalSpend: true,
    pauseOnUnexpectedSpend: false,
    lastFundingDraftAt: null,
    createdAt: '2026-04-16T00:00:00.000Z',
    updatedAt: '2026-04-16T00:00:00.000Z',
    revokedAt: null,
    user: { id: 'user-1', username: 'alice', isAdmin: false },
    fundingWallet: { id: 'funding-1', name: 'Funding', type: 'multi_sig', network: 'testnet3' },
    operationalWallet: { id: 'operational-1', name: 'Operational', type: 'single_sig', network: 'testnet3' },
    signerDevice: { id: 'device-1', label: 'Agent Signer', fingerprint: 'aabbccdd' },
    apiKeys: [],
  } as unknown as adminApi.WalletAgentMetadata;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const agentA = makeAgent('agent-a', 'Agent Alpha');
const agentB = makeAgent('agent-b', 'Agent Beta');

describe('P6 modal ownership, confirmation status, and Trezor disposal', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(adminApi.getWalletAgents).mockResolvedValue([agentA, agentB]);
    vi.mocked(adminApi.getWalletAgentOptions).mockResolvedValue({
      users: [],
      wallets: [],
      devices: [],
    });
  });

  it('blocks closing AgentKeyModal while key creation is in flight and never attributes Agent A secret to Agent B', async () => {
    const keyDeferred = deferred<adminApi.CreatedAgentApiKey>();
    vi.mocked(adminApi.createAgentApiKey).mockReturnValue(keyDeferred.promise);

    const router = createMemoryRouter(
      [{ path: '/admin/agents', element: <AgentManagement /> }],
      { initialEntries: ['/admin/agents'] },
    );
    render(<RouterProvider router={router} />);

    const user = userEvent.setup();
    const issueButtons = await screen.findAllByRole('button', { name: /Issue Key/i });
    await user.click(issueButtons[0]);

    expect(screen.getByText('Issue key for Agent Alpha')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('Agent runtime key'), 'Alpha Runtime');
    await user.click(screen.getByRole('button', { name: 'Create Key' }));

    // While key creation is in flight, Escape, backdrop click, close button, and Cancel must not dismiss the modal
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.getByText('Issue key for Agent Alpha')).toBeInTheDocument();

    await act(async () => {
      keyDeferred.resolve({
        id: 'key-a',
        agentId: 'agent-a',
        createdByUserId: 'user-1',
        name: 'Alpha Runtime',
        keyPrefix: 'agt_alpha',
        apiKey: 'agt_secret_alpha_only',
        scope: { allowedActions: ['create_funding_draft'] },
        createdAt: '2026-12-30T00:00:00.000Z',
        lastUsedAt: null,
        lastUsedIp: null,
        lastUsedAgent: null,
        expiresAt: null,
        revokedAt: null,
      });
    });

    await waitFor(() => {
      expect(screen.getByDisplayValue('agt_secret_alpha_only')).toBeInTheDocument();
    });

    // Closing Agent Alpha's modal and opening Agent Beta's modal never shows Agent Alpha's secret
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await user.click(screen.getAllByRole('button', { name: /Issue Key/i })[1]);
    expect(screen.getByText('Issue key for Agent Beta')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('agt_secret_alpha_only')).not.toBeInTheDocument();
  });

  it('ignores stale AgentOverridesModal responses when switching agents mid-request', async () => {
    const loadA = deferred<adminApi.AgentFundingOverrideMetadata[]>();
    const loadB = deferred<adminApi.AgentFundingOverrideMetadata[]>();
    vi.mocked(adminApi.getAgentFundingOverrides)
      .mockReturnValueOnce(loadA.promise)
      .mockReturnValueOnce(loadB.promise);

    const onClose = vi.fn();
    const { rerender } = render(<AgentOverridesModal agent={agentA} onClose={onClose} />);
    rerender(<AgentOverridesModal agent={agentB} onClose={onClose} />);

    await act(async () => {
      loadB.resolve([
        {
          id: 'ov-b',
          agentId: 'agent-b',
          fundingWalletId: 'funding-1',
          operationalWalletId: 'operational-1',
          createdByUserId: 'user-1',
          reason: 'Beta emergency',
          maxAmountSats: '50000',
          expiresAt: '2027-01-01T00:00:00.000Z',
          status: 'active',
          usedAt: null,
          usedDraftId: null,
          revokedAt: null,
          createdAt: '2026-12-30T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
        },
      ]);
    });

    await waitFor(() => {
      expect(screen.getByText('Beta emergency')).toBeInTheDocument();
    });

    await act(async () => {
      loadA.resolve([
        {
          id: 'ov-a',
          agentId: 'agent-a',
          fundingWalletId: 'funding-1',
          operationalWalletId: 'operational-1',
          createdByUserId: 'user-1',
          reason: 'Stale Alpha override',
          maxAmountSats: '99999',
          expiresAt: '2027-01-01T00:00:00.000Z',
          status: 'active',
          usedAt: null,
          usedDraftId: null,
          revokedAt: null,
          createdAt: '2026-12-30T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
        },
      ]);
    });

    expect(screen.queryByText('Stale Alpha override')).not.toBeInTheDocument();
    expect(screen.getByText('Beta emergency')).toBeInTheDocument();

    // Also ignore stale load rejections, stale create, and stale revoke after switching agents
    const loadRejectA = deferred<adminApi.AgentFundingOverrideMetadata[]>();
    const loadOkB = deferred<adminApi.AgentFundingOverrideMetadata[]>();
    vi.mocked(adminApi.getAgentFundingOverrides)
      .mockReturnValueOnce(loadRejectA.promise)
      .mockReturnValueOnce(loadOkB.promise);

    rerender(<AgentOverridesModal agent={agentA} onClose={onClose} />);
    rerender(<AgentOverridesModal agent={agentB} onClose={onClose} />);

    await act(async () => {
      loadRejectA.reject(new Error('Alpha load failed'));
      loadOkB.resolve([
        {
          id: 'ov-b2',
          agentId: 'agent-b',
          fundingWalletId: 'funding-1',
          operationalWalletId: 'operational-1',
          createdByUserId: 'user-1',
          reason: 'Beta active',
          maxAmountSats: '50000',
          expiresAt: '2027-01-01T00:00:00.000Z',
          status: 'active',
          usedAt: null,
          usedDraftId: null,
          revokedAt: null,
          createdAt: '2026-12-30T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
        },
      ]);
    });
    expect(screen.queryByText('Alpha load failed')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Beta active')).toBeInTheDocument());

    const user = userEvent.setup();
    const createPending = deferred<adminApi.AgentFundingOverrideMetadata>();
    vi.mocked(adminApi.createAgentFundingOverride).mockReturnValueOnce(createPending.promise);
    vi.mocked(adminApi.getAgentFundingOverrides).mockResolvedValue([]);

    await user.type(screen.getByLabelText('Maximum sats'), '75000');
    fireEvent.change(screen.getByLabelText('Expires at'), { target: { value: '2027-01-01T12:00' } });
    await user.type(screen.getByLabelText('Reason'), 'Refill');
    await user.click(screen.getByRole('button', { name: 'Create Override' }));
    rerender(<AgentOverridesModal agent={agentA} onClose={onClose} />);
    await act(async () => {
      createPending.resolve({} as adminApi.AgentFundingOverrideMetadata);
    });

    const createFailPending = deferred<adminApi.AgentFundingOverrideMetadata>();
    vi.mocked(adminApi.createAgentFundingOverride).mockReturnValueOnce(createFailPending.promise);
    await user.type(screen.getByLabelText('Maximum sats'), '75000');
    fireEvent.change(screen.getByLabelText('Expires at'), { target: { value: '2027-01-01T12:00' } });
    await user.type(screen.getByLabelText('Reason'), 'Refill 2');
    await user.click(screen.getByRole('button', { name: 'Create Override' }));
    rerender(<AgentOverridesModal agent={agentB} onClose={onClose} />);
    await act(async () => {
      createFailPending.reject(new Error('Stale create error'));
    });
    expect(screen.queryByText('Stale create error')).not.toBeInTheDocument();

    // Stale revoke resolution & rejection after switching agents
    vi.mocked(adminApi.getAgentFundingOverrides).mockResolvedValueOnce([
      {
        id: 'ov-r1',
        agentId: 'agent-a',
        fundingWalletId: 'funding-1',
        operationalWalletId: 'operational-1',
        createdByUserId: 'user-1',
        reason: 'Revoke target 1',
        maxAmountSats: '50000',
        expiresAt: '2027-01-01T00:00:00.000Z',
        status: 'active',
        usedAt: null,
        usedDraftId: null,
        revokedAt: null,
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    ]);
    rerender(<AgentOverridesModal agent={agentA} onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('Revoke target 1')).toBeInTheDocument());
    const revokePending = deferred<adminApi.AgentFundingOverrideMetadata>();
    vi.mocked(adminApi.revokeAgentFundingOverride).mockReturnValueOnce(revokePending.promise);
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    rerender(<AgentOverridesModal agent={agentB} onClose={onClose} />);
    await act(async () => {
      revokePending.resolve({} as adminApi.AgentFundingOverrideMetadata);
    });

    vi.mocked(adminApi.getAgentFundingOverrides).mockResolvedValueOnce([
      {
        id: 'ov-r2',
        agentId: 'agent-a',
        fundingWalletId: 'funding-1',
        operationalWalletId: 'operational-1',
        createdByUserId: 'user-1',
        reason: 'Revoke target 2',
        maxAmountSats: '50000',
        expiresAt: '2027-01-01T00:00:00.000Z',
        status: 'active',
        usedAt: null,
        usedDraftId: null,
        revokedAt: null,
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    ]);
    rerender(<AgentOverridesModal agent={agentA} onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('Revoke target 2')).toBeInTheDocument());
    const revokeFail = deferred<adminApi.AgentFundingOverrideMetadata>();
    vi.mocked(adminApi.revokeAgentFundingOverride).mockReturnValueOnce(revokeFail.promise);
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    rerender(<AgentOverridesModal agent={agentB} onClose={onClose} />);
    await act(async () => {
      revokeFail.reject(new Error('Stale revoke error'));
    });
    expect(screen.queryByText('Stale revoke error')).not.toBeInTheDocument();
  });

  it('blocks backdrop and Escape dismissal on ModalWrapper when closeDisabled is true', () => {
    const onClose = vi.fn();
    render(
      <ModalWrapper title="Locked Modal" onClose={onClose} closeDisabled>
        <div>Body</div>
      </ModalWrapper>,
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('renders neutral threshold_pending confirmation status while thresholds are undefined', () => {
    expect(matchesConfirmationFilter(undefined, 'unconfirmed')).toBe(true);
    expect(getConfirmationStatus(1, undefined, undefined)).toMatchObject({
      icon: 'clock',
      label: '1 Confirmation',
    });
    expect(getConfirmationStatus(2, undefined, undefined)).toMatchObject({
      icon: 'clock',
      label: '2 Confirmations',
    });
    expect(getConfirmationStatus(0, undefined, undefined)).toMatchObject({
      icon: 'clock',
      label: 'Pending Confirmation',
    });
    expect(getConfirmationStatus(10, 1, 6)).toMatchObject({
      icon: 'shield',
      label: '10 Confirmations (Final)',
    });
  });

  it('shows error when AgentOverridesModal fails to load overrides for the active agent', async () => {
    vi.mocked(adminApi.getAgentFundingOverrides).mockRejectedValueOnce(new Error('Overrides offline'));

    render(<AgentOverridesModal agent={agentA} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Overrides offline')).toBeInTheDocument();
    });
  });

  it('disposes TrezorConnect on terminal logout and re-initializes on subsequent connect', async () => {
    const client: TrezorConnectClient = {
      init: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn(),
      dispose: vi.fn().mockResolvedValue(undefined),
      getFeatures: vi.fn().mockResolvedValue({
        ok: false,
        error: { message: 'Device not found', code: undefined },
      }),
      getDeviceState: vi.fn(),
      getPublicKey: vi.fn(),
      getAddress: vi.fn(),
      signTransaction: vi.fn(),
    };
    const adapter = new TrezorAdapter(client);

    await expect(adapter.connect()).rejects.toThrow();
    expect(client.init).toHaveBeenCalledTimes(1);

    await adapter.dispose();
    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
    expect(adapter.getDevice()).toBeNull();

    // After dispose(), initialized is reset to false so next connect() calls init() again
    await expect(adapter.connect()).rejects.toThrow();
    expect(client.init).toHaveBeenCalledTimes(2);
  });
});
