import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AgentManagement } from '../../src/components/AgentManagement';
import * as adminApi from '../../src/api/admin';
import * as walletsApi from '../../src/api/wallets';

vi.mock('../../src/api/admin', () => ({
  getWalletAgents: vi.fn(),
  getWalletAgentOptions: vi.fn(),
  createWalletAgent: vi.fn(),
  updateWalletAgent: vi.fn(),
  revokeWalletAgent: vi.fn(),
  getAgentFundingOverrides: vi.fn(),
  createAgentFundingOverride: vi.fn(),
  revokeAgentFundingOverride: vi.fn(),
  createAgentApiKey: vi.fn(),
  revokeAgentApiKey: vi.fn(),
}));

const currentUser = vi.hoisted(() => ({ value: { id: 'user-1' } as { id: string } | null }));
vi.mock('../../src/contexts/UserContext', () => ({
  useCurrentUser: () => currentUser.value,
}));

vi.mock('../../src/api/wallets', () => ({
  validateImport: vi.fn(),
  importWallet: vi.fn(),
  validateXpub: vi.fn(),
}));

const writeTextMock = vi.fn();

const agent = {
  id: 'agent-1',
  userId: 'user-1',
  name: 'Treasury Agent',
  status: 'active',
  fundingWalletId: 'funding-1',
  operationalWalletId: 'operational-1',
  signerDeviceId: 'device-1',
  maxFundingAmountSats: '100000',
  maxOperationalBalanceSats: null,
  dailyFundingLimitSats: null,
  weeklyFundingLimitSats: null,
  cooldownMinutes: 10,
  minOperationalBalanceSats: '25000',
  largeOperationalSpendSats: '75000',
  largeOperationalFeeSats: '5000',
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
  fundingWallet: {
    id: 'funding-1',
    name: 'Funding',
    type: 'multi_sig',
    network: 'testnet3',
  },
  operationalWallet: {
    id: 'operational-1',
    name: 'Operational',
    type: 'single_sig',
    network: 'testnet3',
  },
  signerDevice: {
    id: 'device-1',
    label: 'Agent Signer',
    fingerprint: 'aabbccdd',
  },
  apiKeys: [
    {
      id: 'key-1',
      agentId: 'agent-1',
      createdByUserId: 'admin-1',
      name: 'Runtime',
      keyPrefix: 'agt_prefix',
      scope: { allowedActions: ['create_funding_draft'] },
      lastUsedAt: null,
      lastUsedIp: null,
      lastUsedAgent: null,
      expiresAt: null,
      createdAt: '2026-04-16T00:00:00.000Z',
      revokedAt: null,
    },
  ],
} as any;

const options = {
  users: [
    {
      id: 'user-1',
      username: 'alice',
      email: 'alice@example.com',
      emailVerified: true,
      isAdmin: false,
      createdAt: '2026-04-16T00:00:00.000Z',
      updatedAt: '2026-04-16T00:00:00.000Z',
    },
  ],
  wallets: [
    {
      id: 'funding-1',
      name: 'Funding',
      type: 'multi_sig',
      network: 'testnet3',
      accessUserIds: ['user-1'],
      deviceIds: ['device-1'],
    },
    {
      id: 'operational-1',
      name: 'Operational',
      type: 'single_sig',
      network: 'testnet3',
      accessUserIds: ['user-1'],
      deviceIds: [],
    },
  ],
  devices: [
    {
      id: 'device-1',
      label: 'Agent Signer',
      fingerprint: 'aabbccdd',
      type: 'ledger',
      userId: 'user-1',
      walletIds: ['funding-1'],
    },
  ],
};

const importedOperationalWallet = {
  id: 'operational-imported',
  name: 'Imported Ops',
  type: 'single_sig',
  network: 'testnet3',
  accessUserIds: ['user-1'],
  deviceIds: [],
};

const fundingOverride = {
  id: 'override-1',
  agentId: 'agent-1',
  fundingWalletId: 'funding-1',
  operationalWalletId: 'operational-1',
  createdByUserId: 'admin-1',
  reason: 'Emergency refill',
  maxAmountSats: '150000',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  status: 'active',
  usedAt: null,
  usedDraftId: null,
  revokedAt: null,
  createdAt: '2026-04-16T00:00:00.000Z',
  updatedAt: '2026-04-16T00:00:00.000Z',
} as any;

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="current-route">{location.pathname}</div>;
}

function renderAgentManagement() {
  return render(
    <MemoryRouter initialEntries={['/admin/agents']}>
      <LocationProbe />
      <Routes>
        <Route path="/admin/agents" element={<AgentManagement />} />
        <Route path="/admin/agent-wallets" element={<div>Agent Wallets route</div>} />
        <Route path="/wallets/import" element={<div>Import Wallet route</div>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('AgentManagement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.value = { id: 'user-1' };
    vi.mocked(adminApi.getWalletAgents).mockResolvedValue([agent]);
    vi.mocked(adminApi.getWalletAgentOptions).mockResolvedValue(options);
    vi.mocked(adminApi.createWalletAgent).mockResolvedValue(agent);
    vi.mocked(adminApi.updateWalletAgent).mockResolvedValue({
      ...agent,
      status: 'paused',
    });
    vi.mocked(adminApi.revokeWalletAgent).mockResolvedValue({
      ...agent,
      status: 'revoked',
      revokedAt: '2026-04-16T01:00:00.000Z',
    });
    vi.mocked(adminApi.getAgentFundingOverrides).mockResolvedValue([fundingOverride]);
    vi.mocked(adminApi.createAgentFundingOverride).mockResolvedValue(fundingOverride);
    vi.mocked(adminApi.revokeAgentFundingOverride).mockResolvedValue({
      ...fundingOverride,
      status: 'revoked',
      revokedAt: '2026-04-16T01:00:00.000Z',
    });
    vi.mocked(adminApi.createAgentApiKey).mockResolvedValue({
      ...agent.apiKeys[0],
      id: 'key-2',
      name: 'New Runtime',
      apiKey: 'agt_'.padEnd(68, 'a'),
    });
    vi.mocked(adminApi.revokeAgentApiKey).mockResolvedValue({
      ...agent.apiKeys[0],
      revokedAt: '2026-04-16T01:00:00.000Z',
    });
    vi.mocked(walletsApi.validateImport).mockResolvedValue({
      valid: true,
      format: 'descriptor',
      walletType: 'single_sig',
      scriptType: 'native_segwit',
      network: 'testnet3',
      devices: [],
      suggestedName: 'Imported Ops',
    });
    vi.mocked(walletsApi.importWallet).mockResolvedValue({
      wallet: {
        id: importedOperationalWallet.id,
        name: importedOperationalWallet.name,
        type: importedOperationalWallet.type,
        scriptType: 'native_segwit',
        network: importedOperationalWallet.network,
        quorum: null,
        totalSigners: null,
        descriptor: 'wpkh([abcd1234/84h/1h/0h]tpub.../0/*)',
      },
      devicesCreated: 0,
      devicesReused: 0,
      createdDeviceIds: [],
      reusedDeviceIds: [],
    });
    vi.mocked(walletsApi.validateXpub).mockResolvedValue({
      valid: true,
      descriptor: 'wpkh([aabbccdd/84h/1h/0h]tpub-inline/<0;1>/*)',
      scriptType: 'native_segwit',
      firstAddress: 'tb1qagent',
      xpub: 'tpub-inline',
      fingerprint: 'aabbccdd',
      accountPath: "84'/1'/0'",
    });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true)
    );
    writeTextMock.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
  });

  it('loads and renders wallet agent summary, policy, and key metadata', async () => {
    renderAgentManagement();

    expect(await screen.findByText('Treasury Agent')).toBeInTheDocument();
    expect(screen.getByText('Active agents')).toBeInTheDocument();
    expect(screen.getByText('Funding')).toBeInTheDocument();
    expect(screen.getByText('Operational')).toBeInTheDocument();
    expect(screen.getByText(/Request cap: 100,000 sats/)).toBeInTheDocument();
    expect(screen.getByText(/Refill alert: 25,000 sats/)).toBeInTheDocument();
    expect(screen.getByText(/Large spend: 75,000 sats/)).toBeInTheDocument();
    expect(screen.getByText(/Runtime/)).toBeInTheDocument();
  });

  it('disables every action, including Edit, for a revoked agent', async () => {
    vi.mocked(adminApi.getWalletAgents).mockResolvedValue([
      { ...agent, status: 'revoked', revokedAt: '2026-04-16T01:00:00.000Z' },
    ]);
    renderAgentManagement();

    expect(await screen.findByText('Treasury Agent')).toBeInTheDocument();
    // Revocation is terminal on the server; an edit would only return 409.
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Issue Key' })).toBeDisabled();
  });

  it('renders empty and recoverable load-error states', async () => {
    const user = userEvent.setup();
    vi.mocked(adminApi.getWalletAgents).mockRejectedValueOnce(new Error('network down'));

    const { unmount } = renderAgentManagement();

    expect(await screen.findByText('network down')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('Treasury Agent')).toBeInTheDocument();
    expect(adminApi.getWalletAgents).toHaveBeenCalledTimes(2);
    unmount();

    vi.mocked(adminApi.getWalletAgents).mockResolvedValueOnce([]);
    renderAgentManagement();

    expect(await screen.findByText('No wallet agents registered.')).toBeInTheDocument();
  });

  it('creates an agent using filtered wallet and signer options', async () => {
    const user = userEvent.setup();
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: /Add Agent Wallet/i }));
    await user.type(screen.getByPlaceholderText('Treasury funding agent'), 'Ops Agent');

    let selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'user-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.getByRole('link', { name: 'Open full import page' })).toHaveAttribute(
      'href',
      '/wallets/import'
    );
    selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'funding-1');
    await user.selectOptions(selects[1], 'operational-1');
    await user.selectOptions(selects[2], 'device-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    await user.type(screen.getByPlaceholderText('0'), '15');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    await user.type(screen.getByLabelText('Refill threshold'), '20000');
    await user.type(screen.getByLabelText('Large spend alert'), '90000');
    await user.type(screen.getByLabelText('Large fee alert'), '4000');
    await user.type(screen.getByLabelText('Rejected attempt alert count'), '4');
    await user.type(screen.getByLabelText('Failure lookback minutes'), '45');
    await user.type(screen.getByLabelText('Alert dedupe minutes'), '90');

    await user.click(screen.getAllByRole('button', { name: 'Add Agent Wallet' }).at(-1)!);

    await waitFor(() =>
      expect(adminApi.createWalletAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Ops Agent',
          userId: 'user-1',
          fundingWalletId: 'funding-1',
          operationalWalletId: 'operational-1',
          signerDeviceId: 'device-1',
          cooldownMinutes: 15,
          minOperationalBalanceSats: '20000',
          largeOperationalSpendSats: '90000',
          largeOperationalFeeSats: '4000',
          repeatedFailureThreshold: 4,
          repeatedFailureLookbackMinutes: 45,
          alertDedupeMinutes: 90,
          requireHumanApproval: true,
        })
      )
    );
    expect(await screen.findByText('Agent Wallets route')).toBeInTheDocument();
    expect(screen.getByTestId('current-route')).toHaveTextContent('/admin/agent-wallets');
  });

  it('imports a watch-only operational wallet inline and creates with the imported wallet', async () => {
    const user = userEvent.setup();
    const initialOptions = {
      ...options,
      wallets: [options.wallets[0]],
    };
    const optionsWithImported = {
      ...options,
      wallets: [options.wallets[0], importedOperationalWallet],
    };
    vi.mocked(adminApi.getWalletAgentOptions)
      .mockResolvedValue(optionsWithImported)
      .mockResolvedValueOnce(initialOptions)
      .mockResolvedValueOnce(optionsWithImported);

    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: /Add Agent Wallet/i }));
    await user.type(screen.getByPlaceholderText('Treasury funding agent'), 'Ops Agent');
    let selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'user-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'funding-1');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await user.type(screen.getByPlaceholderText('Agent operational wallet'), 'Imported Ops');
    await user.type(screen.getByPlaceholderText(/wpkh/), 'wpkh(tpub-inline/0/*)');
    await user.click(screen.getByRole('button', { name: 'Import and select' }));

    await waitFor(() => expect(walletsApi.importWallet).toHaveBeenCalled());
    expect(walletsApi.validateImport).toHaveBeenCalledWith({
      descriptor: 'wpkh(tpub-inline/0/*)',
    });
    expect(walletsApi.importWallet).toHaveBeenCalledWith({
      data: 'wpkh(tpub-inline/0/*)',
      name: 'Imported Ops',
      network: 'testnet3',
    });

    selects = screen.getAllByRole('combobox');
    expect((selects[1] as HTMLSelectElement).value).toBe('operational-imported');
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getAllByRole('button', { name: 'Add Agent Wallet' }).at(-1)!);

    await waitFor(() =>
      expect(adminApi.createWalletAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          fundingWalletId: 'funding-1',
          operationalWalletId: 'operational-imported',
        })
      )
    );
  });

  it('rejects a raw extended public key without verified origin evidence', async () => {
    const user = userEvent.setup();
    const initialOptions = {
      ...options,
      wallets: [options.wallets[0]],
    };
    const optionsWithImported = {
      ...options,
      wallets: [options.wallets[0], importedOperationalWallet],
    };
    vi.mocked(adminApi.getWalletAgentOptions)
      .mockResolvedValue(optionsWithImported)
      .mockResolvedValueOnce(initialOptions)
      .mockResolvedValueOnce(optionsWithImported);
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: /Add Agent Wallet/i }));
    await user.type(screen.getByPlaceholderText('Treasury funding agent'), 'Ops Agent');
    let selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'user-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'funding-1');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await user.type(screen.getByPlaceholderText('Agent operational wallet'), 'Imported Ops');
    await user.type(screen.getByPlaceholderText(/wpkh/), 'tpub-inline');
    await user.click(screen.getByRole('button', { name: 'Import and select' }));

    expect(await screen.findByText(/verified master fingerprint and account-path evidence/)).toBeInTheDocument();
    expect(walletsApi.validateXpub).not.toHaveBeenCalled();
    expect(walletsApi.validateImport).not.toHaveBeenCalled();
    expect(walletsApi.importWallet).not.toHaveBeenCalled();
  });

  const optionsWithSecondUser = {
    ...options,
    users: [
      ...options.users,
      { ...options.users[0], id: 'user-2', username: 'bob', email: 'bob@example.com' },
    ],
    wallets: [
      ...options.wallets,
      {
        id: 'funding-2',
        name: 'Shared Funding',
        type: 'multi_sig',
        network: 'testnet3',
        accessUserIds: ['user-1', 'user-2'],
        deviceIds: [],
      },
    ],
  };

  async function openWalletStepFor(user: ReturnType<typeof userEvent.setup>, userId: string) {
    vi.mocked(adminApi.getWalletAgentOptions).mockReset().mockResolvedValue(optionsWithSecondUser);
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: /Add Agent Wallet/i }));
    await user.type(screen.getByPlaceholderText('Treasury funding agent'), 'Ops Agent');
    let selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], userId);
    await user.click(screen.getByRole('button', { name: 'Next' }));
    selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'funding-2');
  }

  it('disables the inline operational import when the agent user is not the importing admin', async () => {
    const user = userEvent.setup();
    await openWalletStepFor(user, 'user-2');

    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    expect(screen.getByText(/Only bob can import their operational wallet/)).toBeInTheDocument();
  });

  it('disables the inline operational import when no current user is loaded', async () => {
    const user = userEvent.setup();
    currentUser.value = null;
    await openWalletStepFor(user, 'user-1');

    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    expect(screen.getByText(/Only alice can import their operational wallet/)).toBeInTheDocument();
  });

  it('keeps the inline operational import enabled when the agent user is the importer', async () => {
    const user = userEvent.setup();
    await openWalletStepFor(user, 'user-1');

    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled();
    expect(screen.queryByText(/can import their operational wallet/)).not.toBeInTheDocument();
  });

  it('rejects raw multisig extended keys in the operational wallet import', async () => {
    const user = userEvent.setup();
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: /Add Agent Wallet/i }));
    await user.type(screen.getByPlaceholderText('Treasury funding agent'), 'Ops Agent');
    let selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'user-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'funding-1');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await user.type(screen.getByPlaceholderText(/wpkh/), 'Zpub-agent');
    await user.click(screen.getByRole('button', { name: 'Import and select' }));

    expect(
      await screen.findByText(
        'Operational agent wallets must use a single-sig xpub/ypub/zpub. Use the multisig wallet as the funding wallet instead.'
      )
    ).toBeInTheDocument();
    expect(walletsApi.validateXpub).not.toHaveBeenCalled();
    expect(walletsApi.validateImport).not.toHaveBeenCalled();
    expect(walletsApi.importWallet).not.toHaveBeenCalled();
  });

  it('rejects inline operational imports that are not single-sig', async () => {
    const user = userEvent.setup();
    vi.mocked(walletsApi.validateImport).mockResolvedValueOnce({
      valid: true,
      format: 'descriptor',
      walletType: 'multi_sig',
      scriptType: 'native_segwit',
      network: 'testnet3',
      quorum: 2,
      totalSigners: 3,
      devices: [],
    });

    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: /Add Agent Wallet/i }));
    await user.type(screen.getByPlaceholderText('Treasury funding agent'), 'Ops Agent');
    let selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'user-1');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[0], 'funding-1');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await user.type(screen.getByPlaceholderText(/wpkh/), 'wsh(sortedmulti(...))');
    await user.click(screen.getByRole('button', { name: 'Import and select' }));

    expect(
      await screen.findByText('Operational agent wallets must be single-sig watch-only wallets.')
    ).toBeInTheDocument();
    expect(walletsApi.importWallet).not.toHaveBeenCalled();
  });

  it('updates agent policy and issues a one-time key', async () => {
    const user = userEvent.setup();
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const selects = screen.getAllByRole('combobox');
    await user.selectOptions(selects[1], 'paused');
    const capInput = screen.getByDisplayValue('100000');
    await user.clear(capInput);
    await user.type(capInput, '250000');
    const refillInput = screen.getByDisplayValue('25000');
    await user.clear(refillInput);
    await user.type(refillInput, '30000');
    await user.click(screen.getByRole('button', { name: 'Save Agent' }));

    await waitFor(() =>
      expect(adminApi.updateWalletAgent).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({
          status: 'paused',
          maxFundingAmountSats: '250000',
          minOperationalBalanceSats: '30000',
          largeOperationalSpendSats: '75000',
          largeOperationalFeeSats: '5000',
          repeatedFailureThreshold: 3,
          repeatedFailureLookbackMinutes: 60,
          alertDedupeMinutes: 120,
        })
      )
    );

    await user.click(screen.getByRole('button', { name: 'Issue Key' }));
    await user.type(screen.getByPlaceholderText('Agent runtime key'), 'New Runtime');
    await user.click(screen.getByRole('button', { name: 'Create Key' }));

    await waitFor(() =>
      expect(adminApi.createAgentApiKey).toHaveBeenCalledWith('agent-1', {
        name: 'New Runtime',
        allowedActions: ['create_funding_draft'],
      })
    );
    expect(await screen.findByDisplayValue(/^agt_/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('creates and revokes owner funding overrides', async () => {
    const user = userEvent.setup();
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: 'Overrides' }));

    expect(await screen.findByText('Emergency refill')).toBeInTheDocument();
    expect(adminApi.getAgentFundingOverrides).toHaveBeenCalledWith('agent-1');

    await user.type(screen.getByPlaceholderText('250000'), '250000');
    await user.type(screen.getByLabelText('Expires at'), '2026-04-18T09:30');
    await user.type(screen.getByPlaceholderText('Emergency refill'), '  Higher refill  ');
    await user.click(screen.getByRole('button', { name: 'Create Override' }));

    await waitFor(() =>
      expect(adminApi.createAgentFundingOverride).toHaveBeenCalledWith('agent-1', {
        maxAmountSats: '250000',
        expiresAt: expect.any(String),
        reason: 'Higher refill',
      })
    );

    await user.click(screen.getAllByRole('button', { name: 'Revoke' }).at(-1)!);
    await waitFor(() => expect(adminApi.revokeAgentFundingOverride).toHaveBeenCalledWith('agent-1', 'override-1'));
  });

  it('renders owner funding override history statuses', async () => {
    const user = userEvent.setup();
    vi.mocked(adminApi.getAgentFundingOverrides).mockResolvedValueOnce([
      fundingOverride,
      {
        ...fundingOverride,
        id: 'override-used',
        reason: 'Used refill',
        status: 'used',
        usedAt: '2026-04-16T02:00:00.000Z',
        usedDraftId: 'draft-1',
      },
      {
        ...fundingOverride,
        id: 'override-revoked',
        reason: 'Revoked refill',
        status: 'revoked',
        revokedAt: '2026-04-16T03:00:00.000Z',
      },
      {
        ...fundingOverride,
        id: 'override-expired',
        reason: 'Expired refill',
        expiresAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: 'Overrides' }));

    expect(await screen.findByText('Used refill')).toBeInTheDocument();
    expect(screen.getByText('Revoked refill')).toBeInTheDocument();
    expect(screen.getByText('Expired refill')).toBeInTheDocument();
    expect(screen.getAllByText('Active').length).toBeGreaterThan(0);
    expect(screen.getByText('Used')).toBeInTheDocument();
    expect(screen.getByText('Revoked')).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
  });

  it('surfaces owner funding override create and revoke failures', async () => {
    const user = userEvent.setup();
    vi.mocked(adminApi.createAgentFundingOverride).mockRejectedValueOnce(new Error('create failed'));
    vi.mocked(adminApi.revokeAgentFundingOverride).mockRejectedValueOnce(new Error('revoke failed'));

    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: 'Overrides' }));

    await user.type(await screen.findByPlaceholderText('250000'), '250000');
    await user.type(screen.getByLabelText('Expires at'), '2026-04-18T09:30');
    await user.type(screen.getByPlaceholderText('Emergency refill'), 'Higher refill');
    await user.click(screen.getByRole('button', { name: 'Create Override' }));
    expect(await screen.findByText('create failed')).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Revoke' }).at(-1)!);
    expect(await screen.findByText('revoke failed')).toBeInTheDocument();
  });

  it('does not revoke owner funding overrides when confirmation is cancelled', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false)
    );

    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: 'Overrides' }));
    await screen.findByText('Emergency refill');
    await user.click(screen.getAllByRole('button', { name: 'Revoke' }).at(-1)!);

    expect(adminApi.revokeAgentFundingOverride).not.toHaveBeenCalled();
  });

  it('reports when a one-time key cannot be copied', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });

    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByRole('button', { name: 'Issue Key' }));
    await user.type(screen.getByPlaceholderText('Agent runtime key'), 'New Runtime');
    await user.click(screen.getByRole('button', { name: 'Create Key' }));
    expect(await screen.findByDisplayValue(/^agt_/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy' }));

    expect(await screen.findByText('Clipboard is not available in this browser')).toBeInTheDocument();
  });

  it('revokes keys and agents after confirmation', async () => {
    const user = userEvent.setup();
    renderAgentManagement();

    await screen.findByText('Treasury Agent');
    await user.click(screen.getByText('Revoke', { selector: 'button.text-rose-500' }));
    await waitFor(() => expect(adminApi.revokeAgentApiKey).toHaveBeenCalledWith('agent-1', 'key-1'));

    await user.click(screen.getAllByRole('button', { name: 'Revoke' }).at(-1)!);
    await waitFor(() => expect(adminApi.revokeWalletAgent).toHaveBeenCalledWith('agent-1'));
  });

  it('keeps AgentKeyModal mounted during and after handleCreateKey background reload, even on reload failure', async () => {
    const user = userEvent.setup();
    renderAgentManagement();

    await screen.findByText('Treasury Agent');

    // Prepare a slow background reload that will eventually reject
    let rejectReload!: (error: Error) => void;
    vi.mocked(adminApi.getWalletAgents).mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectReload = reject; })
    );

    await user.click(screen.getByRole('button', { name: 'Issue Key' }));
    await user.type(screen.getByPlaceholderText('Agent runtime key'), 'Background Reload Key');
    await user.click(screen.getByRole('button', { name: 'Create Key' }));

    // One-time API key modal remains mounted while background reload is in flight
    const keyInput = await screen.findByDisplayValue(/^agt_/);
    expect(keyInput).toBeInTheDocument();
    expect(screen.getByText(/This token is shown once/)).toBeInTheDocument();

    // Background reload fails -> reports via actionError without unmounting AgentKeyModal
    rejectReload(new Error('Background refresh failed'));

    expect(await screen.findByText('Background refresh failed')).toBeInTheDocument();
    expect(screen.getByDisplayValue(/^agt_/)).toBeInTheDocument();
  });
});
