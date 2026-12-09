import { fireEvent,render,screen,within } from '@testing-library/react';
import { describe,expect,it,vi } from 'vitest';
import { TransactionSummary } from '../../../src/components/send/steps/review/TransactionSummary';

vi.mock('../../../src/components/TransactionFlowPreview', () => ({
  TransactionFlowPreview: (props: any) => (
    <div data-testid="tx-flow-preview">{props.isEstimate ? 'estimate' : 'final'}</div>
  ),
}));

vi.mock('../../../src/components/FiatDisplay', () => ({
  FiatDisplay: ({ sats }: { sats: number }) => <span>{`fiat:${sats}`}</span>,
}));

const BOUND_ADDRESS = 'bc1qbound';

/** One standard recipient whose address carries the payjoin endpoint. */
function boundPayjoinState(base: Record<string, unknown>) {
  return {
    ...base,
    transactionType: 'standard',
    outputs: [{ address: BOUND_ADDRESS, amount: '500', sendMax: false }],
    payjoinUrl: 'https://payjoin.example',
    payjoinAddress: BOUND_ADDRESS,
  };
}

function buildProps(overrides: Record<string, unknown> = {}) {
  const goToStep = vi.fn();
  return {
    state: {
      transactionType: 'standard',
      feeRate: 3,
      outputs: [
        { address: 'bc1qrecipient0', amount: '1200', sendMax: true },
        { address: 'bc1qrecipient1', amount: '800', sendMax: false },
      ],
      payjoinUrl: 'https://payjoin.example',
      payjoinAddress: 'bc1qrecipient0',
      rbfEnabled: true,
      useDecoys: true,
      decoyCount: 2,
      showCoinControl: true,
      selectedUTXOs: new Set(['u1', 'u2']),
    } as any,
    flowData: {
      inputs: [{ txid: 'tx-1', vout: 0, address: 'bc1qin1', label: 'in-1', amount: 2400 }],
      outputs: [{ address: 'bc1qout1', label: 'out-1', amount: 2000 }],
      totalInput: 2400,
      totalOutput: 2000,
      fee: 400,
    },
    txData: null,
    payjoinStatus: 'pending',
    changeAmount: 300,
    selectedTotal: 2400,
    estimatedFee: 400,
    totalOutputAmount: 2000,
    txTypeLabel: 'Standard Send',
    isDraftMode: false,
    format: (sats: number) => `${sats} sats`,
    goToStep,
    interactionLocked: false,
    ...overrides,
  };
}

describe('TransactionSummary', () => {
  it('renders review mode summary and triggers edit callbacks', () => {
    const props = buildProps();
    render(<TransactionSummary {...props} />);

    expect(screen.getByText('Review Transaction')).toBeInTheDocument();
    expect(screen.getByTestId('tx-flow-preview')).toHaveTextContent('estimate');
    // Two recipients: the endpoint is not bound to a single remaining recipient.
    expect(screen.queryByText('Payjoin enabled')).not.toBeInTheDocument();
    expect(screen.getByText('2000 sats')).toBeInTheDocument();
    expect(screen.getByText('2400 sats')).toBeInTheDocument();
    expect(screen.getAllByText('Change').length).toBeGreaterThan(0);
    expect(screen.getByText('Decoy Outputs')).toBeInTheDocument();
    expect(screen.getByText('2 UTXOs selected')).toBeInTheDocument();
    expect(screen.getByText('RBF (Replace-By-Fee)')).toBeInTheDocument();
    expect(screen.getByText('Enabled')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    const editButtons = screen.getAllByText('Edit');
    fireEvent.click(editButtons[0]);
    fireEvent.click(editButtons[1]);

    expect(props.goToStep).toHaveBeenCalledWith('type');
    expect(props.goToStep).toHaveBeenCalledWith('outputs');
  });

  it('renders draft mode with locked parameters and fallback payjoin text', () => {
    const props = buildProps({
      state: {
        transactionType: 'standard',
        feeRate: 2,
        outputs: [{ address: 'bc1qdraft', amount: '500', sendMax: false }],
        payjoinUrl: 'https://payjoin.example',
        payjoinAddress: 'bc1qdraft',
        rbfEnabled: false,
        useDecoys: false,
        decoyCount: 0,
        showCoinControl: false,
        selectedUTXOs: new Set(['u1']),
      },
      txData: { fee: 150 },
      payjoinStatus: 'failed',
      changeAmount: 0,
      selectedTotal: 1000,
      estimatedFee: 200,
      totalOutputAmount: 500,
      txTypeLabel: 'Consolidation',
      isDraftMode: true,
    });
    render(<TransactionSummary {...props} />);

    expect(screen.getByText('Resume Draft')).toBeInTheDocument();
    expect(screen.getByText('Saved Draft - Parameters Locked')).toBeInTheDocument();
    expect(screen.getByText(
      'A saved draft cannot be edited. To change it, delete the draft and start a new transaction.',
    )).toBeInTheDocument();
    expect(screen.getByTestId('tx-flow-preview')).toHaveTextContent('final');
    expect(screen.getByText('Payjoin (fallback)')).toBeInTheDocument();
    expect(screen.getAllByText('500 sats').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('650 sats')).toBeInTheDocument();
    expect(screen.getByText('Disabled')).toBeInTheDocument();

    expect(screen.queryByText('Change')).not.toBeInTheDocument();
    expect(screen.queryByText('Edit')).not.toBeInTheDocument();
    expect(screen.queryByText('Decoy Outputs')).not.toBeInTheDocument();
    expect(screen.queryByText('Coin Control')).not.toBeInTheDocument();
  });

  it('disables every edit transition while signing or broadcasting owns the review', () => {
    const props = buildProps({ interactionLocked: true });
    render(<TransactionSummary {...props} />);

    expect(screen.getByRole('button', { name: 'Change' })).toBeDisabled();
    screen.getAllByRole('button', { name: 'Edit' }).forEach(button => expect(button).toBeDisabled());
  });

  it('hides flow preview when inputs or outputs are empty and handles singular UTXO label', () => {
    const props = buildProps({
      state: {
        transactionType: 'standard',
        feeRate: 1,
        outputs: [{ address: '', amount: '0', sendMax: false }],
        payjoinUrl: '',
        rbfEnabled: true,
        useDecoys: false,
        decoyCount: 0,
        showCoinControl: true,
        selectedUTXOs: new Set(['only-one']),
      },
      flowData: {
        inputs: [],
        outputs: [],
        totalInput: 0,
        totalOutput: 0,
        fee: 0,
      },
      changeAmount: 0,
      selectedTotal: 0,
      estimatedFee: 10,
      totalOutputAmount: 0,
    });
    render(<TransactionSummary {...props} />);

    expect(screen.queryByTestId('tx-flow-preview')).not.toBeInTheDocument();
    expect(screen.getByText('(no address)')).toBeInTheDocument();
    expect(screen.getByText('1 UTXO selected')).toBeInTheDocument();
  });

  it('derives MAX Total Sending from the built transaction instead of the heuristic fee', () => {
    const props = buildProps({
      state: {
        ...buildProps().state,
        outputs: [{ address: 'bc1qmax', amount: '0', sendMax: true }],
      },
      txData: { totalInput: 100000, fee: 1200, changeAmount: 0, outputs: [{ address: 'bc1qmax', amount: 98800 }] },
      selectedTotal: 100000,
      estimatedFee: 500,
      totalOutputAmount: 0,
    });
    render(<TransactionSummary {...props} />);

    expect(screen.getByText('98800 sats')).toBeInTheDocument();
    expect(screen.getByText('1200 sats')).toBeInTheDocument();
    expect(screen.getByText('100000 sats')).toBeInTheDocument();
    expect(screen.queryByText('99500 sats')).not.toBeInTheDocument();
  });

  it('does not show 0 for a resumed MAX draft whose outputs carry no resolved amount', () => {
    const props = buildProps({
      state: {
        ...buildProps().state,
        outputs: [{ address: 'bc1qmax', amount: '0', sendMax: true }],
      },
      txData: { totalInput: 50000, fee: 700, changeAmount: 0, outputs: [{ address: 'bc1qmax', amount: 0, sendMax: true }] },
      isDraftMode: true,
      selectedTotal: 50000,
      estimatedFee: 300,
      totalOutputAmount: 0,
    });
    render(<TransactionSummary {...props} />);

    expect(screen.getByText('49300 sats')).toBeInTheDocument();
    expect(screen.getByText('50000 sats')).toBeInTheDocument();
  });

  it('shows the built output amount and totals under subtract-fees', () => {
    const props = buildProps({
      state: {
        ...buildProps().state,
        outputs: [{ address: 'bc1qfixed', amount: '100000', sendMax: false }],
      },
      txData: {
        totalInput: 150000,
        fee: 200,
        changeAmount: 50000,
        outputs: [{ address: 'bc1qfixed', amount: 99800 }],
      },
      changeAmount: 50000,
      selectedTotal: 150000,
      estimatedFee: 150,
      totalOutputAmount: 100000,
    });
    render(<TransactionSummary {...props} />);

    expect(screen.getAllByText('99800 sats').length).toBe(2);
    expect(screen.getAllByText('fiat:99800').length).toBe(2);
    expect(screen.getByText('100000 sats')).toBeInTheDocument();
    expect(screen.queryByText('100200 sats')).not.toBeInTheDocument();
  });

  it('shows MAX on a resumed send-max row with a stored amount of 0', () => {
    const props = buildProps({
      state: {
        ...buildProps().state,
        outputs: [{ address: 'bc1qmax', amount: '0', sendMax: true }],
      },
      txData: { totalInput: 50000, fee: 700, changeAmount: 0, outputs: [{ address: 'bc1qmax', amount: 0, sendMax: true }] },
      isDraftMode: true,
      selectedTotal: 50000,
      estimatedFee: 300,
      totalOutputAmount: 0,
    });
    render(<TransactionSummary {...props} />);

    expect(screen.getByText('MAX')).toBeInTheDocument();
  });

  it.each([
    ['negotiating', 'Payjoin (contacting receiver)'],
    ['awaiting-signature', 'Payjoin (sign proposal)'],
    ['broadcasting', 'Payjoin (broadcasting)'],
    ['success', 'Payjoin active'],
    ['skipped', 'Payjoin (not used)'],
    ['idle', 'Payjoin enabled'],
  ])('labels the %s payjoin status', (payjoinStatus, label) => {
    const props = buildProps({ payjoinStatus });
    render(<TransactionSummary {...props} state={boundPayjoinState(props.state) as any} />);

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('shows the payjoin badge only for a single bound recipient', () => {
    const props = buildProps({ payjoinStatus: 'idle' });
    const { rerender } = render(<TransactionSummary {...props} state={boundPayjoinState(props.state) as any} />);
    expect(screen.getByText('Payjoin enabled')).toBeInTheDocument();

    rerender(
      <TransactionSummary
        {...props}
        state={{ ...boundPayjoinState(props.state), payjoinAddress: 'bc1qother' } as any}
      />,
    );
    expect(screen.queryByText('Payjoin enabled')).not.toBeInTheDocument();
  });

  it('keeps the ordinary totals outside a payjoin proposal review', () => {
    const props = buildProps({
      payjoinStatus: 'awaiting-signature',
      txData: { fee: 400, effectiveAmount: 1, outputs: [{ address: 'bc1qrecipient0', amount: 2000 }] },
    });
    render(<TransactionSummary {...props} />);

    const row = (label: string) => screen.getByText(label).closest('.justify-between') as HTMLElement;
    expect(within(row('Total Sending')).getByText('2000 sats')).toBeInTheDocument();
    expect(within(row('Total (including fee)')).getByText('2400 sats')).toBeInTheDocument();
  });
});
