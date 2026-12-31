import type { ApprovalStatus, DraftLifecycleStatus } from '@sanctuary/shared/constants/drafts';
import type { PsbtSigningContext } from '@sanctuary/shared/schemas/psbtSigningContext';
import type { BlockData, QueuedBlocksSummary } from '../../../api/bitcoin';
import type { DraftTransaction } from '../../../api/drafts';
import type { Device, FeeEstimate, UTXO, Wallet } from '../../../types';
import type { SerializableTransactionState, WalletAddress } from '../../../contexts/send/types';

export interface DraftTransactionData {
  intentId?: string;
  intentDigest?: string;
  fee: number;
  totalInput: number;
  totalOutput: number;
  changeAmount: number;
  changeAddress?: string;
  effectiveAmount: number;
  /** The draft's stored recipient, which draft creation bound to the signing intent. */
  recipient?: string;
  selectedUtxoIds: string[];
  inputPaths?: string[];
  decoyOutputs?: Array<{ address: string; amount: number }>;
  signingContext?: PsbtSigningContext;
  draftStatus?: DraftLifecycleStatus;
  approvalStatus?: ApprovalStatus;
}

export interface LoadedSendTransactionPageData {
  devices: Device[];
  draftTxData?: DraftTransactionData;
  fees: FeeEstimate | null;
  initialState?: Partial<SerializableTransactionState>;
  mempoolBlocks: BlockData[];
  queuedBlocksSummary: QueuedBlocksSummary | null;
  utxos: UTXO[];
  wallet: Wallet | null;
  walletAddresses: WalletAddress[];
}

export interface SendTransactionPageController extends LoadedSendTransactionPageData {
  calculateFee: (numInputs: number, numOutputs: number, rate: number) => number;
  error: string | null;
  handleCancel: () => void;
  loading: boolean;
  walletId?: string;
}

export interface SendTransactionRouteState {
  draft?: Pick<DraftTransaction, 'id' | 'replacesTxid'>;
  preSelected?: string[];
}

export type SendTransactionLoadResult =
  | { kind: 'readOnly' }
  | { data: LoadedSendTransactionPageData; kind: 'loaded' };
