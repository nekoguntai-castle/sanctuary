/**
 * The transaction under review has one owner (implicit-state audit, findings 10 and 11).
 *
 * Mounts the real wizard: provider, reducer, useSendTransactionActions and the
 * review step. Only the network, the QR modal and the hardware layer are faked.
 * A resumed draft used to render a frozen reducer snapshot while sign, combine
 * and broadcast worked on the hook's live copy.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as bitcoin from 'bitcoinjs-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createTransaction: vi.fn(),
  createBatchTransaction: vi.fn(),
  broadcastTransaction: vi.fn(),
  createDraft: vi.fn(),
  updateDraft: vi.fn(),
  deleteDraft: vi.fn(),
  downloadBinary: vi.fn(),
  signedQrPsbt: { current: '' },
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../src/contexts/CurrencyContext', () => ({
  useCurrency: () => ({ format: (sats: number) => `${sats} sats`, unit: 'sats' }),
  usePriceFreeFormatter: () => ({ format: (sats: number) => `${sats} sats`, unit: 'sats' }),
}));
vi.mock('../../../src/hooks/useErrorHandler', () => ({
  useErrorHandler: () => ({ handleError: vi.fn(), showSuccess: vi.fn(), showInfo: vi.fn(), showWarning: vi.fn() }),
}));
vi.mock('../../../src/hooks/useNotificationSound', () => ({
  useNotificationSound: () => ({ playEventSound: vi.fn() }),
}));
vi.mock('../../../src/hooks/useHardwareWallet', () => ({
  useHardwareWallet: () => ({ isConnected: false, device: null, connect: vi.fn(), disconnect: vi.fn(), signPSBT: vi.fn() }),
}));
vi.mock('../../../src/api/transactions', () => ({
  createTransaction: mocks.createTransaction,
  createBatchTransaction: mocks.createBatchTransaction,
  broadcastTransaction: mocks.broadcastTransaction,
}));
vi.mock('../../../src/api/drafts', () => ({
  createDraft: mocks.createDraft,
  updateDraft: mocks.updateDraft,
  deleteDraft: mocks.deleteDraft,
}));
vi.mock('../../../src/api/payjoin', () => ({ attemptPayjoin: vi.fn(), releasePayjoinOriginal: vi.fn() }));
vi.mock('../../../src/api/bitcoin', () => ({
  lookupAddresses: vi.fn().mockImplementation(() => new Promise(() => {})),
}));
vi.mock('../../../src/providers/QueryProvider', () => ({
  queryClient: { refetchQueries: vi.fn().mockResolvedValue(undefined), invalidateQueries: vi.fn() },
}));
vi.mock('../../../src/utils/download', () => ({ downloadBinary: mocks.downloadBinary }));
vi.mock('../../../src/components/send/steps/review/deviceCapabilities', () => ({
  getDeviceCapabilities: () => ({ methods: ['qr', 'airgap'], labels: {}, blockedReason: '' }),
}));
vi.mock('../../../src/components/TransactionFlowPreview', () => ({
  TransactionFlowPreview: ({ outputs }: { outputs: Array<{ address: string; amount: number }> }) => (
    <ul data-testid="flow-outputs">
      {outputs.map(output => <li key={output.address}>{`${output.address}=${output.amount}`}</li>)}
    </ul>
  ),
}));
vi.mock('../../../src/components/FiatDisplay', () => ({ FiatDisplay: () => null }));
vi.mock('../../../src/components/qr', () => ({
  QRSigningModal: ({ psbtBase64, deviceLabel, onSignedPsbt, onClose }: {
    psbtBase64: string;
    deviceLabel: string;
    onSignedPsbt: (psbt: string) => Promise<void>;
    onClose: () => void;
  }) => (
    <div data-testid="qr-modal" aria-label={`QR for ${deviceLabel}`}>
      <span data-testid="qr-psbt">{psbtBase64}</span>
      <button onClick={() => { void onSignedPsbt(mocks.signedQrPsbt.current).catch(() => undefined); }}>
        Deliver signed QR
      </button>
      <button onClick={onClose}>Close QR</button>
    </div>
  ),
}));
// Stands in for any caller that tries to leave Review or edit the transaction.
vi.mock('../../../src/components/send/steps/review/PayjoinProposalPanel', async (importActual) => {
  const actual = await importActual<typeof import('../../../src/components/send/steps/review/PayjoinProposalPanel')>();
  const { useSendTransaction } = await import('../../../src/contexts/send');
  function EditAttempts() {
    const ctx = useSendTransaction();
    return (
      <div>
        <span data-testid="can-go-back">{String(ctx.canGoBack)}</span>
        <button onClick={ctx.prevStep}>attempt back</button>
        <button onClick={() => ctx.goToStep('outputs')}>attempt jump</button>
        <button onClick={() => ctx.updateOutputAmount(0, '99999')}>attempt amount edit</button>
        <button onClick={() => ctx.setFeeRate(77)}>attempt fee edit</button>
      </div>
    );
  }
  return {
    ...actual,
    PayjoinRoundOneNotice: (props: { visible: boolean }) => (
      <>
        <EditAttempts />
        <actual.PayjoinRoundOneNotice {...props} />
      </>
    ),
  };
});

import { SendTransactionWizard } from '../../../src/components/send/SendTransactionWizard';
import {
  buildDraftTxData,
  buildInitialState,
} from '../../../src/components/send/SendTransactionPage/sendTransactionPageHelpers';
import { UNATTRIBUTED_SIGNATURE_ID } from '../../../src/hooks/send/types';
import type { DraftTransaction } from '../../../src/api/drafts';
import type { SerializableTransactionState } from '../../../src/contexts/send/types';
import { WalletType } from '../../../src/types';
import type { Device, UTXO, Wallet } from '../../../src/types';
import { bytesToBase64 } from '../../../src/utils/psbtFormat';
import { testPsbtSigningContext } from '../../fixtures/psbtSigningContext';

const SCRIPT = Uint8Array.from([0x00, 0x14, ...new Array(20).fill(0x11)]);
const INPUT_TXID = 'a'.repeat(64);

const buildPsbt = (): string => {
  const psbt = new bitcoin.Psbt();
  psbt.addInput({ hash: INPUT_TXID, index: 0, witnessUtxo: { script: SCRIPT, value: 10123n } });
  psbt.addOutput({ script: SCRIPT, value: 10000n });
  return psbt.toBase64();
};

const signedBy = (psbtBase64: string, keyByte: number): string => {
  const psbt = bitcoin.Psbt.fromBase64(psbtBase64);
  psbt.updateInput(0, {
    partialSig: [{
      pubkey: Uint8Array.from([0x02, ...new Array(32).fill(keyByte)]),
      signature: Uint8Array.from([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x01]),
    }],
  });
  return psbt.toBase64();
};

const signatureCount = (psbtBase64: string): number =>
  bitcoin.Psbt.fromBase64(psbtBase64).data.inputs[0].partialSig?.length ?? 0;

const DRAFT_PSBT = buildPsbt();
const SIGNED_BY_A = signedBy(DRAFT_PSBT, 0x22);
const SIGNED_BY_B = signedBy(DRAFT_PSBT, 0x33);

const devices = [
  { id: 'dev-a', type: 'passport', label: 'Passport A', fingerprint: 'aaaaaaaa' },
  { id: 'dev-b', type: 'passport', label: 'Passport B', fingerprint: 'bbbbbbbb' },
] as Device[];

const utxos = [
  { txid: INPUT_TXID, vout: 0, address: 'bc1qsource', amount: 10123, confirmations: 6, spendable: true },
] as UTXO[];

const wallet = (type: WalletType): Wallet => ({
  id: 'wallet-1',
  name: 'Vault',
  type,
  network: 'mainnet',
  balance: 10123,
  scriptType: 'native_segwit',
  quorum: type === WalletType.MULTI_SIG ? { m: 2, n: 3 } : { m: 1, n: 1 },
} as Wallet);

const draft = (override: Partial<DraftTransaction> = {}): DraftTransaction => ({
  id: 'draft-1',
  walletId: 'wallet-1',
  userId: 'user-1',
  recipient: 'bc1qrecipient',
  amount: 10000,
  feeRate: 5,
  selectedUtxoIds: [`${INPUT_TXID}:0`],
  enableRBF: true,
  subtractFees: false,
  sendMax: false,
  isRBF: false,
  outputs: [{ address: 'bc1qrecipient', amount: 10000 }],
  psbtBase64: DRAFT_PSBT,
  signingContext: testPsbtSigningContext,
  signingIntentId: 'intent-1',
  signingIntentDigest: 'd'.repeat(64),
  fee: 123,
  totalInput: 10123,
  totalOutput: 10000,
  changeAmount: 0,
  effectiveAmount: 10000,
  inputPaths: [],
  status: 'unsigned',
  signedDeviceIds: [],
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  ...override,
} as DraftTransaction);

const resumeDraft = (
  type: WalletType,
  draftData: DraftTransaction = draft(),
  stateOverride: Partial<SerializableTransactionState> = {},
) => {
  const initialState = buildInitialState({
    draftData,
    utxos,
    addresses: [],
    showInfo: vi.fn(),
    walletType: type,
  });
  return render(
    <SendTransactionWizard
      wallet={wallet(type)}
      devices={devices}
      utxos={utxos}
      walletAddresses={[]}
      fees={null}
      initialState={{ ...initialState, ...stateOverride }}
      draftTxData={buildDraftTxData(draftData)}
      onCancel={vi.fn()}
    />,
  );
};

/** Opens the QR modal of the first cosigner that has not signed yet and returns the PSBT it shows. */
const openQrFor = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
  await user.click(screen.getAllByRole('button', { name: 'QR Code' })[0]);
  expect(screen.getByLabelText(`QR for ${label}`)).toBeInTheDocument();
  return screen.getByTestId('qr-psbt').textContent;
};

const downloadedPsbt = (): string => bytesToBase64(mocks.downloadBinary.mock.calls.at(-1)?.[0] as Uint8Array);

describe('SendTransactionWizard: one owner for the transaction under review', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateDraft.mockResolvedValue(undefined);
    mocks.deleteDraft.mockResolvedValue(undefined);
    mocks.broadcastTransaction.mockResolvedValue({ txid: 'f'.repeat(64) });
    mocks.signedQrPsbt.current = SIGNED_BY_A;
  });

  it('keeps a resumed draft on Review with its outputs, and Review, QR, export and sign share one PSBT', async () => {
    const user = userEvent.setup();
    resumeDraft(WalletType.MULTI_SIG);

    expect(screen.getByText('Resume Draft')).toBeInTheDocument();
    expect(screen.getByTestId('can-go-back')).toHaveTextContent('false');
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();

    await user.click(screen.getByText('attempt back'));
    await user.click(screen.getByText('attempt jump'));
    await user.click(screen.getByText('attempt amount edit'));
    await user.click(screen.getByText('attempt fee edit'));

    // Still the saved draft: nothing was edited and nothing was rebuilt.
    expect(screen.getByText('Resume Draft')).toBeInTheDocument();
    expect(screen.getByTestId('flow-outputs')).toHaveTextContent('bc1qrecipient=10000');
    expect(screen.getByText('5 sat/vB')).toBeInTheDocument();
    expect(mocks.createTransaction).not.toHaveBeenCalled();
    expect(mocks.createBatchTransaction).not.toHaveBeenCalled();

    // Review's QR, the exported file and the signing action all hold the draft's PSBT.
    expect(await openQrFor(user, 'Passport A')).toBe(DRAFT_PSBT);
    await user.click(screen.getAllByTitle('Download PSBT to sign on device')[0]);
    expect(downloadedPsbt()).toBe(DRAFT_PSBT);

    await user.click(screen.getByText('Deliver signed QR'));
    await waitFor(() => expect(mocks.updateDraft).toHaveBeenCalledWith(
      'wallet-1',
      'draft-1',
      { signedPsbtBase64: expect.any(String), signedDeviceId: 'dev-a' },
      expect.anything(),
    ));
    expect(screen.queryByText(/Transaction changed/)).not.toBeInTheDocument();
  });

  it('shows the next cosigner the partially signed PSBT, not the draft as first saved', async () => {
    const user = userEvent.setup();
    resumeDraft(WalletType.MULTI_SIG);

    expect(await openQrFor(user, 'Passport A')).toBe(DRAFT_PSBT);
    await user.click(screen.getByText('Deliver signed QR'));
    await waitFor(() => expect(mocks.updateDraft).toHaveBeenCalledTimes(1));
    const combined = mocks.updateDraft.mock.calls[0][2].signedPsbtBase64 as string;
    expect(signatureCount(combined)).toBe(1);
    await user.click(screen.getByText('Close QR'));

    const shownToSecondSigner = await openQrFor(user, 'Passport B');
    expect(shownToSecondSigner).toBe(combined);
    expect(shownToSecondSigner).not.toBe(DRAFT_PSBT);

    await user.click(screen.getAllByTitle('Download PSBT to sign on device').at(-1) as HTMLElement);
    expect(downloadedPsbt()).toBe(combined);

    // The second signature completes the quorum on the same working PSBT.
    mocks.signedQrPsbt.current = SIGNED_BY_B;
    await user.click(screen.getByText('Deliver signed QR'));
    await waitFor(() => expect(mocks.updateDraft).toHaveBeenCalledTimes(2));
    expect(signatureCount(mocks.updateDraft.mock.calls[1][2].signedPsbtBase64 as string)).toBe(2);
    expect(await screen.findByRole('button', { name: /Broadcast Transaction/ })).toBeEnabled();
  });

  it('leaves Broadcast unavailable on a 2-of-3 wallet when the only signature is unattributed', () => {
    resumeDraft(
      WalletType.MULTI_SIG,
      draft({ signedPsbtBase64: SIGNED_BY_A }),
      { signedDevices: [UNATTRIBUTED_SIGNATURE_ID] },
    );

    expect(screen.queryByRole('button', { name: /Broadcast Transaction/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign Transaction/ })).toBeInTheDocument();
  });

  it('does not let an unattributed signature top up one attributed signature to a 2-of-3 quorum', () => {
    resumeDraft(
      WalletType.MULTI_SIG,
      draft({ signedPsbtBase64: SIGNED_BY_A, signedDeviceIds: ['dev-a'] }),
      { signedDevices: ['dev-a', UNATTRIBUTED_SIGNATURE_ID] },
    );

    expect(screen.queryByRole('button', { name: /Broadcast Transaction/ })).not.toBeInTheDocument();
  });

  it('still lets a single-sig wallet broadcast after an unattributed signed PSBT upload', async () => {
    resumeDraft(WalletType.SINGLE_SIG);

    expect(screen.getByRole('button', { name: 'Sign & Broadcast' })).toBeInTheDocument();
    expect(screen.queryByText('Signed PSBT uploaded')).not.toBeInTheDocument();

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([SIGNED_BY_A], 'signed.psbt', { type: 'text/plain' })] },
      });
    });

    expect(await screen.findByText('Signed PSBT uploaded')).toBeInTheDocument();
    const broadcast = screen.getByRole('button', { name: 'Broadcast' });
    expect(broadcast).toBeEnabled();

    await userEvent.setup().click(broadcast);
    await waitFor(() => expect(mocks.broadcastTransaction).toHaveBeenCalledWith(
      'wallet-1',
      expect.objectContaining({ signedPsbtBase64: SIGNED_BY_A, draftId: 'draft-1' }),
    ));
  });

  it('resumes a single-sig draft that was saved with an unattributed signature ready to broadcast', () => {
    resumeDraft(WalletType.SINGLE_SIG, draft({ signedPsbtBase64: SIGNED_BY_A }));

    expect(screen.getByText('Signed PSBT uploaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Broadcast' })).toBeEnabled();
  });
});
