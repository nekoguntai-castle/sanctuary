/**
 * useDraftManagement Hook
 *
 * Handles saving and updating transaction drafts.
 * Supports both creating new drafts and updating existing ones,
 * including persisting signature state for multisig flows.
 */

import { useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import * as draftsApi from '../../api/drafts';
import { ApiError } from '../../api/client';
import { useErrorHandler } from '../useErrorHandler';
import { createLogger } from '../../utils/logger';
import type { OutputEntry, TransactionState } from '../../contexts/send/types';
import { getBoundPayjoinUrl } from '../../contexts/send/reducerParts/payjoin';
import type { CreateDraftRequest } from '../../api/drafts';
import { getReportedRecipient, UNATTRIBUTED_SIGNATURE_ID, type TransactionData } from './types';
import type { SendOperationLease } from './useSendOperationOwner';
import {
  requirePositiveSatoshiAmount,
  requirePositiveSatoshiNumber,
} from '../../utils/sendAmount';

const log = createLogger('DraftMgmt');

type DraftApiOutput = { address: string; amount: number; sendMax?: boolean };

const toDraftApiOutput = (output: OutputEntry): DraftApiOutput => {
  return {
    address: output.address,
    amount: output.sendMax ? 0 : requirePositiveSatoshiAmount(output.amount),
    sendMax: output.sendMax,
  };
};

const getEffectiveDraftAmount = (currentTxData: TransactionData, state: TransactionState): number => {
  if (currentTxData.effectiveAmount !== undefined) {
    return requirePositiveSatoshiNumber(currentTxData.effectiveAmount, 'effective amount');
  }

  if (currentTxData.outputs?.length) {
    const total = currentTxData.outputs.reduce(
      (sum, output) => sum + requirePositiveSatoshiNumber(output.amount, 'draft output amount'),
      0,
    );
    return requirePositiveSatoshiNumber(total, 'effective amount');
  }

  return requirePositiveSatoshiAmount(state.outputs[0].amount);
};

const getUsedUtxoIds = (currentTxData: TransactionData): string[] => {
  return currentTxData.utxos?.map(utxo => `${utxo.txid}:${utxo.vout}`) || [];
};

const getDraftInputs = (currentTxData: TransactionData): CreateDraftRequest['inputs'] => {
  const inputs = currentTxData.utxos?.map(utxo => ({
    txid: utxo.txid,
    vout: utxo.vout,
    address: utxo.address || '',
    amount: utxo.amount || 0,
  })) || [];

  return inputs.length > 0 ? inputs : undefined;
};

const getDraftOutputs = (currentTxData: TransactionData, apiOutputs: DraftApiOutput[]): DraftApiOutput[] => {
  return currentTxData.outputs?.length
    ? currentTxData.outputs.map((txOutput, index) => ({
        address: txOutput.address,
        amount: txOutput.sendMax
          ? 0
          : requirePositiveSatoshiNumber(txOutput.amount, 'draft output amount'),
        sendMax: txOutput.sendMax ?? apiOutputs[index]?.sendMax ?? false,
      }))
    : apiOutputs;
};

const buildDraftRequest = (
  state: TransactionState,
  currentTxData: TransactionData,
  apiOutputs: DraftApiOutput[],
  label?: string
): CreateDraftRequest => {
  const usedUtxoIds = getUsedUtxoIds(currentTxData);
  if (!currentTxData.signingContext) {
    throw new Error('This transaction has no server-issued signing context and cannot be saved for later signing');
  }

  return {
    recipient: getReportedRecipient(currentTxData, state),
    amount: getEffectiveDraftAmount(currentTxData, state),
    feeRate: state.feeRate,
    selectedUtxoIds: usedUtxoIds.length > 0 ? usedUtxoIds : undefined,
    enableRBF: state.rbfEnabled,
    subtractFees: state.subtractFees,
    sendMax: state.outputs.some(output => output.sendMax),
    outputs: getDraftOutputs(currentTxData, apiOutputs),
    inputs: getDraftInputs(currentTxData),
    decoyOutputs: currentTxData.decoyOutputs,
    payjoinUrl: getBoundPayjoinUrl(state) || undefined,
    psbtBase64: currentTxData.psbtBase64,
    intentId: currentTxData.intentId,
    intentDigest: currentTxData.intentDigest,
    fee: currentTxData.fee,
    totalInput: currentTxData.totalInput,
    totalOutput: currentTxData.totalOutput,
    changeAmount: currentTxData.changeAmount || 0,
    changeAddress: currentTxData.changeAddress,
    effectiveAmount: currentTxData.effectiveAmount,
    inputPaths: currentTxData.inputPaths || [],
    label,
  };
};

// The server records one signed device per update, so a draft with several signers needs one PATCH each.
// It records a device only when that device's key signed the PSBT; a device that returned just a raw
// transaction (Trezor single-sig) leaves the PSBT unchanged, so there is nothing to attribute.
const getDraftSignedDeviceIds = (
  unsignedPsbt: string | null,
  currentTxData: TransactionData,
  signedDevices: Set<string>
): string[] => {
  if (unsignedPsbt === currentTxData.psbtBase64) return [];
  return Array.from(signedDevices).filter(deviceId => deviceId !== UNATTRIBUTED_SIGNATURE_ID);
};

// Idempotent server-side, so retrying after a partial failure converges.
const patchRemainingSignedDevices = async (
  walletId: string,
  draftId: string,
  remainingDeviceIds: string[],
  lease: SendOperationLease,
): Promise<void> => {
  for (const signedDeviceId of remainingDeviceIds) {
    if (!lease.isCurrent()) return;
    await draftsApi.updateDraft(walletId, draftId, { signedDeviceId }, lease.signal);
  }
};

const hasSignedPsbtState = (
  unsignedPsbt: string | null,
  currentTxData: TransactionData,
  signedDevices: Set<string>
): boolean => {
  // Trezor can return a raw transaction without changing the PSBT, so device state is part of signing detection.
  return signedDevices.size > 0 || unsignedPsbt !== currentTxData.psbtBase64;
};

const buildSignedDraftUpdate = (
  unsignedPsbt: string | null,
  currentTxData: TransactionData,
  signedDevices: Set<string>
): { signedPsbtBase64?: string; signedDeviceId?: string } => {
  const hasSignatures = hasSignedPsbtState(unsignedPsbt, currentTxData, signedDevices);
  return {
    signedPsbtBase64: hasSignatures && unsignedPsbt ? unsignedPsbt : undefined,
    signedDeviceId: getDraftSignedDeviceIds(unsignedPsbt, currentTxData, signedDevices)[0],
  };
};

const updateExistingDraft = async (
  walletId: string,
  draftId: string,
  unsignedPsbt: string | null,
  currentTxData: TransactionData,
  signedDevices: Set<string>,
  lease: SendOperationLease,
): Promise<string> => {
  await draftsApi.updateDraft(
    walletId,
    draftId,
    buildSignedDraftUpdate(unsignedPsbt, currentTxData, signedDevices),
    lease.signal,
  );
  const remainingDeviceIds = getDraftSignedDeviceIds(unsignedPsbt, currentTxData, signedDevices).slice(1);
  await patchRemainingSignedDevices(walletId, draftId, remainingDeviceIds, lease);
  return draftId;
};

const shouldSaveSignedStateForNewDraft = (
  unsignedPsbt: string | null,
  currentTxData: TransactionData,
  signedDevices: Set<string>
): boolean => {
  return Boolean(unsignedPsbt && hasSignedPsbtState(unsignedPsbt, currentTxData, signedDevices));
};

const saveSignedStateForNewDraft = async (
  walletId: string,
  draftId: string,
  unsignedPsbt: string,
  currentTxData: TransactionData,
  signedDevices: Set<string>,
  lease: SendOperationLease,
): Promise<void> => {
  log.info('Saving signed PSBT to newly created draft', {
    draftId,
    signedDevices: Array.from(signedDevices),
    psbtChanged: unsignedPsbt !== currentTxData.psbtBase64,
  });
  const [firstDeviceId, ...remainingDeviceIds] = getDraftSignedDeviceIds(unsignedPsbt, currentTxData, signedDevices);
  await draftsApi.updateDraft(walletId, draftId, {
    signedPsbtBase64: unsignedPsbt,
    signedDeviceId: firstDeviceId,
  }, lease.signal);
  await patchRemainingSignedDevices(walletId, draftId, remainingDeviceIds, lease);
};

const createNewDraft = async (
  walletId: string,
  draftRequest: CreateDraftRequest,
  unsignedPsbt: string | null,
  currentTxData: TransactionData,
  signedDevices: Set<string>,
  lease: SendOperationLease,
  setDraftId: (id: string | null) => void,
): Promise<string | null> => {
  const result = await draftsApi.createDraft(walletId, draftRequest, lease.signal);
  if (!lease.isCurrent()) return null;

  // Adopt the new id immediately so a later save updates rather than
  // re-creates, even if the signed-state follow-up write below fails.
  setDraftId(result.id);

  if (shouldSaveSignedStateForNewDraft(unsignedPsbt, currentTxData, signedDevices)) {
    await saveSignedStateForNewDraft(
      walletId,
      result.id,
      unsignedPsbt as string,
      currentTxData,
      signedDevices,
      lease,
    );
    if (!lease.isCurrent()) return null;
  }

  return result.id;
};

const resolveCurrentTxData = async (
  txData: TransactionData | null,
  createTransaction: () => Promise<TransactionData | null>
): Promise<TransactionData | null> => {
  return txData || createTransaction();
};

const getSaveDraftError = (err: unknown): string => {
  return err instanceof ApiError ? err.message : 'Failed to save draft';
};

const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'AbortError';

export interface UseDraftManagementDeps {
  walletId: string;
  state: TransactionState;
  txData: TransactionData | null;
  unsignedPsbt: string | null;
  signedDevices: Set<string>;
  createTransaction: () => Promise<TransactionData | null>;
  beginDraftSave: () => SendOperationLease | null;
  setIsSavingDraft: (v: boolean) => void;
  setError: (v: string | null) => void;
  setDraftId: (id: string | null) => void;
}

export interface UseDraftManagementResult {
  saveDraft: (label?: string) => Promise<string | null>;
}

export function useDraftManagement({
  walletId,
  state,
  txData,
  unsignedPsbt,
  signedDevices,
  createTransaction,
  beginDraftSave,
  setIsSavingDraft,
  setError,
  setDraftId,
}: UseDraftManagementDeps): UseDraftManagementResult {
  const navigate = useNavigate();
  const { showSuccess } = useErrorHandler();
  const activeSaveRef = useRef(false);

  // Save as draft
  const saveDraft = useCallback(async (label?: string): Promise<string | null> => {
    if (activeSaveRef.current) {
      return null;
    }
    activeSaveRef.current = true;
    let lease: SendOperationLease | null = null;

    try {
      const currentTxData = await resolveCurrentTxData(txData, createTransaction);
      if (!currentTxData) {
        return null;
      }

      lease = beginDraftSave();
      if (!lease) return null;
      const stateSnapshot = structuredClone(state) as TransactionState;
      const unsignedPsbtSnapshot = txData ? unsignedPsbt : currentTxData.psbtBase64;
      const signedDevicesSnapshot = new Set(signedDevices);

      setIsSavingDraft(true);
      setError(null);

      let draftId: string;
      const apiOutputs = stateSnapshot.outputs.map(toDraftApiOutput);

      if (stateSnapshot.draftId) {
        draftId = await updateExistingDraft(
          walletId,
          stateSnapshot.draftId,
          unsignedPsbtSnapshot,
          currentTxData,
          signedDevicesSnapshot,
          lease,
        );
        if (!lease.isCurrent()) return null;
        showSuccess('Draft updated successfully', 'Draft Saved');
      } else {
        const draftRequest = buildDraftRequest(stateSnapshot, currentTxData, apiOutputs, label);
        const createdDraftId = await createNewDraft(
          walletId,
          draftRequest,
          unsignedPsbtSnapshot,
          currentTxData,
          signedDevicesSnapshot,
          lease,
          setDraftId,
        );
        if (!createdDraftId) return null;
        draftId = createdDraftId;
        showSuccess('Transaction saved as draft', 'Draft Saved');
      }

      if (!lease.isCurrent()) return null;
      navigate(`/wallets/${walletId}`);
      return draftId;
    } catch (err) {
      if (!lease || !lease.isCurrent() || isAbortError(err)) return null;
      log.error('Failed to save draft', { error: err });
      setError(getSaveDraftError(err));
      return null;
    } finally {
      activeSaveRef.current = false;
      if (lease?.isCurrent()) setIsSavingDraft(false);
    }
  }, [walletId, txData, unsignedPsbt, signedDevices, state, createTransaction, beginDraftSave, showSuccess, navigate, setIsSavingDraft, setError, setDraftId]);

  return { saveDraft };
}
