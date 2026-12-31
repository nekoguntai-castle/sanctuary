import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import type { ApprovalStatus, DraftLifecycleStatus } from '@sanctuary/shared/constants/drafts';
import type { TransactionState } from '../../../../contexts/send/types';
import type { TransactionData } from '../../../../hooks/send/types';
import type { AddressLookupResult } from '../../../../api/bitcoin';
import type { UTXO, Wallet } from '../../../../types';
import type { FlowInput, FlowOutput } from '../../../TransactionFlowPreview';
import { UNATTRIBUTED_SIGNATURE_ID, requiresApproval } from '../../../../hooks/send/types';
import type { ApprovalAction } from '../../../../hooks/send/types';
import { createLogger } from '../../../../utils/logger';
import { getBuiltChangeSats } from './transactionSummaryModel';
import { isPayjoinProposalReview } from './PayjoinProposalPanel';

// Decoding a payjoin proposal's P2TR outputs to addresses needs the ECC library.
bitcoin.initEccLib(ecc);

const log = createLogger('reviewStepData');

const RECEIVER_INPUT_LABEL = 'Receiver input';

export interface ReviewFlowData {
  inputs: FlowInput[];
  outputs: FlowOutput[];
  totalInput: number;
  totalOutput: number;
  fee: number;
}

interface BuildReviewFlowDataParams {
  state: TransactionState;
  utxos: UTXO[];
  spendableUtxos: UTXO[];
  txData?: TransactionData | null;
  selectedTotal: number;
  totalOutputAmount: number;
  estimatedFee: number;
  changeAmount: number;
  getAddressLabel: (address: string) => string | undefined;
  payjoinStatus: string;
  /** The signed original while a payjoin proposal is under review. */
  payjoinOriginalTxData: TransactionData | null;
  network: Wallet['network'];
}

/**
 * bitcoinjs network for a wallet network. Unlike the signer binding's
 * mainnet/testnet split, regtest keeps its own bech32 prefix (bcrt1).
 */
export function toBitcoinJsNetwork(network: Wallet['network']): bitcoin.Network {
  if (!network || network === 'mainnet') return bitcoin.networks.bitcoin;
  if (network === 'regtest') return bitcoin.networks.regtest;
  return bitcoin.networks.testnet;
}

export function getLookupAddressesForReview(
  outputs: TransactionState['outputs'],
  txData?: TransactionData | null
): string[] {
  const addresses = outputs
    .map(output => output.address)
    .filter(address => address && address.length > 0);

  if (txData?.changeAddress) addresses.push(txData.changeAddress);
  if (txData?.decoyOutputs) {
    addresses.push(...txData.decoyOutputs.map(decoy => decoy.address));
  }

  return addresses;
}

export function getReviewChangeAmount(
  outputs: TransactionState['outputs'],
  selectedTotal: number,
  totalOutputAmount: number,
  estimatedFee: number,
  txData?: TransactionData | null
): number {
  // The built transaction knows its real change (and decoy change); only estimate before the build.
  if (txData) return getBuiltChangeSats(txData);
  if (outputs.some(output => output.sendMax)) return 0;
  return Math.max(0, selectedTotal - totalOutputAmount - estimatedFee);
}

export function getKnownAddressSet(walletAddresses: Array<{ address: string }>): Set<string> {
  return new Set(walletAddresses.map(walletAddress => walletAddress.address));
}

export function getReviewAddressLabel(
  address: string,
  knownAddresses: Set<string>,
  walletName: string,
  addressLookup: Record<string, AddressLookupResult>
): string | undefined {
  if (knownAddresses.has(address)) return walletName;
  return addressLookup[address]?.walletName;
}

export function getReviewTransactionTypeLabel(transactionType: TransactionState['transactionType']): string {
  if (transactionType === 'consolidation') return 'Consolidation';
  if (transactionType === 'sweep') return 'Sweep';
  return 'Standard Send';
}

export function getRequiredSignatures(quorum: Wallet['quorum']): number {
  if (quorum && typeof quorum === 'object') return quorum.m;
  return quorum || 1;
}

/**
 * Count attributed device signatures (excluding the UI-only unattributed upload marker).
 */
export function getAttributedSignerCount(signedDevices: Set<string>): number {
  return signedDevices.size - Number(signedDevices.has(UNATTRIBUTED_SIGNATURE_ID));
}

/**
 * True when the server reports an approval status that blocks broadcast.
 */
export function isApprovalBlockingBroadcast(approvalStatus: ApprovalStatus | undefined): boolean {
  return Boolean(
    approvalStatus && approvalStatus !== 'not_required' && approvalStatus !== 'approved'
  );
}

/**
 * Whether Review has enough signatures to offer Broadcast.
 * Trusts server-derived `draftStatus === 'signed'` for resumed drafts (even when
 * partial signatures on a multisig PSBT are unattributed to device rows); otherwise
 * falls back to attributed client-side signer count for multisig and any signer for single-sig.
 */
export function hasEnoughReviewSignatures(
  isMultiSig: boolean,
  signedDevices: Set<string>,
  requiredSignatures: number,
  draftStatus?: DraftLifecycleStatus
): boolean {
  if (draftStatus === 'signed') return true;
  if (!isMultiSig) return signedDevices.size > 0;
  return getAttributedSignerCount(signedDevices) >= requiredSignatures;
}

export function canBroadcastReviewTransaction(
  txData: TransactionData | null | undefined,
  hasEnoughSignatures: boolean
): boolean {
  if (!txData || !hasEnoughSignatures) return false;
  return !isApprovalBlockingBroadcast(txData.approvalStatus);
}

function getInputUtxos(
  showCoinControl: boolean,
  selectedUtxoIds: Set<string>,
  utxos: UTXO[],
  spendableUtxos: UTXO[]
): UTXO[] {
  if (!showCoinControl || selectedUtxoIds.size === 0) return spendableUtxos;
  return utxos.filter(utxo => selectedUtxoIds.has(`${utxo.txid}:${utxo.vout}`));
}

function findMatchingUtxo(utxos: UTXO[], txid: string, vout: number): UTXO | undefined {
  return utxos.find(utxo => utxo.txid === txid && utxo.vout === vout);
}

function buildTxDataInput(
  input: TransactionData['utxos'][number],
  utxos: UTXO[],
  getAddressLabel: (address: string) => string | undefined
): FlowInput {
  const hasInputData = Boolean(input.address && input.amount);
  const fallbackUtxo = hasInputData ? undefined : findMatchingUtxo(utxos, input.txid, input.vout);
  const address = input.address || fallbackUtxo?.address || '';

  return {
    txid: input.txid,
    vout: input.vout,
    address,
    amount: input.amount || fallbackUtxo?.amount || 0,
    label: getAddressLabel(address),
  };
}

function buildUtxoInput(
  utxo: UTXO,
  getAddressLabel: (address: string) => string | undefined
): FlowInput {
  return {
    txid: utxo.txid,
    vout: utxo.vout,
    address: utxo.address,
    amount: utxo.amount,
    label: getAddressLabel(utxo.address),
  };
}

function buildReviewInputs(
  state: TransactionState,
  utxos: UTXO[],
  spendableUtxos: UTXO[],
  txData: TransactionData | null | undefined,
  getAddressLabel: (address: string) => string | undefined
): FlowInput[] {
  if (txData?.utxos) {
    return txData.utxos.map(input => buildTxDataInput(input, utxos, getAddressLabel));
  }

  return getInputUtxos(state.showCoinControl, state.selectedUTXOs, utxos, spendableUtxos)
    .map(utxo => buildUtxoInput(utxo, getAddressLabel));
}

function getStateOutputAmount(
  output: TransactionState['outputs'][number],
  selectedTotal: number,
  fee: number
): number {
  if (output.sendMax) return selectedTotal - fee;
  return parseInt(output.amount, 10) || 0;
}

function buildReviewOutputsFromTxData(
  txData: TransactionData,
  getAddressLabel: (address: string) => string | undefined
): FlowOutput[] {
  /* v8 ignore next -- callers only enter this helper after verifying txData.outputs is non-empty */
  return (txData.outputs ?? []).map(output => ({
    address: output.address,
    amount: output.amount,
    isChange: false,
    label: getAddressLabel(output.address),
  }));
}

function buildReviewOutputsFromState(
  state: TransactionState,
  selectedTotal: number,
  fee: number,
  getAddressLabel: (address: string) => string | undefined
): FlowOutput[] {
  return state.outputs.map(output => ({
    address: output.address,
    amount: getStateOutputAmount(output, selectedTotal, fee),
    isChange: false,
    label: getAddressLabel(output.address),
  }));
}

function appendDecoyOutputs(
  outputs: FlowOutput[],
  decoyOutputs: NonNullable<TransactionData['decoyOutputs']>,
  getAddressLabel: (address: string) => string | undefined
): void {
  decoyOutputs.forEach(decoy => {
    outputs.push({
      address: decoy.address,
      amount: decoy.amount,
      isChange: true,
      label: getAddressLabel(decoy.address),
    });
  });
}

function appendChangeOutput(
  outputs: FlowOutput[],
  txData: TransactionData | null | undefined,
  actualChangeAmount: number,
  getAddressLabel: (address: string) => string | undefined
): void {
  if (actualChangeAmount <= 0) return;

  const changeAddress = txData?.changeAddress || 'Change address';
  outputs.push({
    address: changeAddress,
    amount: actualChangeAmount,
    isChange: true,
    label: getAddressLabel(changeAddress),
  });
}

function buildReviewOutputs(params: BuildReviewFlowDataParams): FlowOutput[] {
  const fee = params.txData?.fee || params.estimatedFee;
  const hasTxOutputs = Boolean(params.txData?.outputs && params.txData.outputs.length > 0);
  const outputs = hasTxOutputs && params.txData
    ? buildReviewOutputsFromTxData(params.txData, params.getAddressLabel)
    : buildReviewOutputsFromState(params.state, params.selectedTotal, fee, params.getAddressLabel);
  const actualChangeAmount = params.txData?.changeAmount ?? params.changeAmount;

  if (params.txData?.decoyOutputs && params.txData.decoyOutputs.length > 0) {
    appendDecoyOutputs(outputs, params.txData.decoyOutputs, params.getAddressLabel);
  } else {
    appendChangeOutput(outputs, params.txData, actualChangeAmount, params.getAddressLabel);
  }

  return outputs;
}

interface ReviewProposal {
  proposal: TransactionData;
  original: TransactionData;
}

function getReviewProposal(params: BuildReviewFlowDataParams): ReviewProposal | null {
  if (!params.txData || !isPayjoinProposalReview(params.payjoinStatus, params.payjoinOriginalTxData)) return null;
  return { proposal: params.txData, original: params.payjoinOriginalTxData };
}

/**
 * The proposal's own outputs (the receiver's output grows by its input less
 * its fee share), so the preview sums to the proposal's total output. Change
 * is the wallet's change address or a Stonewall decoy. Null when the PSBT does
 * not decode; the caller then shows the built outputs.
 */
function buildProposalReviewOutputs(
  proposal: TransactionData,
  network: Wallet['network'],
  getAddressLabel: (address: string) => string | undefined
): FlowOutput[] | null {
  const changeAddresses = new Set([proposal.changeAddress, ...(proposal.decoyOutputs ?? []).map(decoy => decoy.address)]);
  try {
    const bitcoinNetwork = toBitcoinJsNetwork(network);
    return bitcoin.Psbt.fromBase64(proposal.psbtBase64).txOutputs.map(output => {
      const address = bitcoin.address.fromOutputScript(output.script, bitcoinNetwork);
      return {
        address,
        amount: Number(output.value),
        isChange: changeAddresses.has(address),
        label: getAddressLabel(address),
      };
    });
  } catch (error) {
    log.debug('Could not decode the payjoin proposal outputs; showing the built outputs', { error });
    return null;
  }
}

function labelReceiverInputs(inputs: FlowInput[], original: TransactionData): FlowInput[] {
  const originalOutpoints = new Set(original.utxos.map(utxo => `${utxo.txid}:${utxo.vout}`));
  return inputs.map(input => (
    originalOutpoints.has(`${input.txid}:${input.vout}`) ? input : { ...input, label: RECEIVER_INPUT_LABEL }
  ));
}

export function buildReviewFlowData(params: BuildReviewFlowDataParams): ReviewFlowData {
  const actualChangeAmount = params.txData?.changeAmount ?? params.changeAmount;
  const review = getReviewProposal(params);
  const inputs = buildReviewInputs(
    params.state,
    params.utxos,
    params.spendableUtxos,
    params.txData,
    params.getAddressLabel
  );
  const proposalOutputs = review
    && buildProposalReviewOutputs(review.proposal, params.network, params.getAddressLabel);

  return {
    inputs: review ? labelReceiverInputs(inputs, review.original) : inputs,
    outputs: proposalOutputs || buildReviewOutputs(params),
    totalInput: params.txData?.totalInput ?? params.selectedTotal,
    totalOutput: params.txData?.totalOutput ?? (params.totalOutputAmount + actualChangeAmount),
    fee: params.txData?.fee ?? params.estimatedFee,
  };
}

/**
 * 'submit' replaces signing with the approval workflow. It is only valid without a draft:
 * saving over an existing draft PATCHes it and never changes its approval status.
 */
export function getReviewApprovalMode(
  approvalAction: ApprovalAction,
  txData: TransactionData | null | undefined,
  draftId: string | null | undefined,
  isDraftMode: boolean
): ApprovalAction {
  if (approvalAction) return approvalAction;
  if (txData?.approvalStatus === 'pending') return 'pending';
  if (txData?.approvalStatus === 'rejected' || txData?.approvalStatus === 'expired') {
    return 'recreate';
  }
  const proactive = requiresApproval(txData?.policyEvaluation) && !draftId && !isDraftMode;
  return proactive ? 'submit' : null;
}
