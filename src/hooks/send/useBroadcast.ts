/**
 * useBroadcast Hook
 *
 * Handles transaction broadcasting, including post-broadcast cleanup
 * (query cache refresh and navigation).
 */

import { useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import * as bitcoin from 'bitcoinjs-lib';
import * as transactionsApi from '../../api/transactions';
import { ApiError } from '../../api/client';
import { useErrorHandler } from '../useErrorHandler';
import { useNotificationSound } from '../useNotificationSound';
import { usePriceFreeFormatter } from '../../contexts/CurrencyContext';
import { queryClient } from '../../providers/QueryProvider';
import { walletActivityKeys, walletKeys } from '../queries/useWallets';
import { isMultisigType } from '../../types';
import { createLogger } from '../../utils/logger';
import { toHex } from '../../utils/bufferUtils';
import { requirePositiveSatoshiNumber } from '../../utils/sendAmount';
import type { Wallet } from '../../types';
import type { TransactionState } from '../../contexts/send/types';
import { getReportedRecipient, type ApprovalAction, type TransactionData } from './types';
import type { BroadcastTransactionRequest } from '../../api/transactions';
import type { SendOperationLease } from './useSendOperationOwner';

const log = createLogger('Broadcast');

type CurrencyFormatter = (amount: number) => string;
type ShowSuccess = (message: string, title?: string) => void;
type ShowWarning = (message: string, title?: string) => void;

interface BroadcastPayloadBase {
  isMultisig: boolean;
  rawTxSkipped: boolean;
}

type BroadcastPayloadSelection = BroadcastPayloadBase & (
  | { source: 'rawTx'; psbtToUse: string | null; rawTxToUse: string }
  | { source: 'signedPsbt'; psbtToUse: string; rawTxToUse: undefined }
  | { source: null; psbtToUse: null; rawTxToUse: undefined }
);

type BroadcastPayloadWithSource =
  Exclude<BroadcastPayloadSelection, BroadcastPayloadBase & { source: null }>;

interface BroadcastMetadata {
  draftId?: string;
  replacesTxid?: string;
  intentId: string;
  intentDigest: string;
  recipient: string;
  amount: number;
  fee: number;
  utxos: TransactionData['utxos'];
}

export interface UseBroadcastDeps {
  walletId: string;
  wallet: Wallet;
  state: TransactionState;
  txData: TransactionData | null;
  unsignedPsbt: string | null;
  signedRawTx: string | null;
  setIsBroadcasting: (v: boolean) => void;
  setError: (v: string | null) => void;
  setApprovalAction: (v: ApprovalAction) => void;
  beginBroadcast: () => SendOperationLease | null;
}

/** Why a broadcast the server answered failed; the payjoin round asks the server what to do next. */
export interface BroadcastFailureInfo {
  status?: number;
  reason?: string;
}

export interface BroadcastOverrides {
  /** Broadcast this transaction's metadata instead of the rendered one (payjoin fallback). */
  transaction?: TransactionData;
  /** Called once when the broadcast request itself failed while this broadcast still owned the send. */
  onFailure?: (failure: BroadcastFailureInfo) => void;
}

export interface UseBroadcastResult {
  broadcastTransaction: (signedPsbt?: string, rawTxHex?: string, overrides?: BroadcastOverrides) => Promise<boolean>;
}

const selectBroadcastPayload = (
  wallet: Wallet,
  unsignedPsbt: string | null,
  signedRawTx: string | null,
  signedPsbt?: string,
  rawTxHex?: string
): BroadcastPayloadSelection => {
  const psbtToUse = signedPsbt || unsignedPsbt || null;
  const isMultisig = isMultisigType(wallet.type);
  const rawTxCandidate = rawTxHex || signedRawTx || undefined;
  const rawTxSkipped = isMultisig && !!rawTxCandidate;

  if (!isMultisig && rawTxCandidate) {
    return {
      source: 'rawTx',
      psbtToUse,
      rawTxToUse: rawTxCandidate,
      isMultisig,
      rawTxSkipped,
    };
  }

  if (psbtToUse) {
    return {
      source: 'signedPsbt',
      psbtToUse,
      rawTxToUse: undefined,
      isMultisig,
      rawTxSkipped,
    };
  }

  return {
    source: null,
    psbtToUse: null,
    rawTxToUse: undefined,
    isMultisig,
    rawTxSkipped,
  };
};

const hasBroadcastPayload = (payload: BroadcastPayloadSelection): payload is BroadcastPayloadWithSource => {
  return payload.source !== null;
};

const logBroadcastStart = (payload: BroadcastPayloadSelection): void => {
  log.info('Broadcasting transaction', {
    hasPsbt: !!payload.psbtToUse,
    hasRawTx: !!payload.rawTxToUse,
    isMultisig: payload.isMultisig,
    rawTxSkipped: payload.rawTxSkipped,
  });
};

const logPartialSignatureDetails = (input: bitcoin.Psbt['data']['inputs'][number], inputIndex: number): void => {
  if (!input.partialSig) {
    return;
  }

  log.info('BROADCAST PSBT SIGNATURES', {
    inputIndex,
    signatureCount: input.partialSig.length,
    signatures: input.partialSig.map(ps => ({
      pubkeyPrefix: toHex(ps.pubkey.slice(0, 8)),
      sigLength: ps.signature.length,
      sigHexStart: toHex(ps.signature.slice(0, 10)),
      sigHexEnd: toHex(ps.signature.slice(-5)),
    })),
  });
};

const logMultisigPsbtSignatures = (psbtToUse: string | null, isMultisig: boolean): void => {
  if (!psbtToUse || !isMultisig) {
    return;
  }

  try {
    const debugPsbt = bitcoin.Psbt.fromBase64(psbtToUse);
    debugPsbt.data.inputs.forEach(logPartialSignatureDetails);
  } catch (parseError) {
    log.warn('Failed to parse PSBT for debug', { error: parseError });
  }
};

const getEffectiveAmount = (txData: TransactionData): number => {
  if (txData.effectiveAmount !== undefined && txData.effectiveAmount !== 0) {
    return requirePositiveSatoshiNumber(txData.effectiveAmount, 'effective amount');
  }
  if (!txData.outputs?.length) throw new Error('Invalid effective amount');
  const total = txData.outputs.reduce(
    (sum, output) => sum + requirePositiveSatoshiNumber(output.amount, 'output amount'),
    0,
  );
  return requirePositiveSatoshiNumber(total, 'effective amount');
};

const getOutputsMessage = (
  outputCount: number,
  effectiveAmount: number,
  format: CurrencyFormatter
): string => {
  return outputCount > 1 ? `${outputCount} outputs` : format(effectiveAmount);
};

const showBroadcastSuccess = (
  showSuccess: ShowSuccess,
  format: CurrencyFormatter,
  txid: string,
  outputCount: number,
  effectiveAmount: number,
  fee: number
): void => {
  const outputsMsg = getOutputsMessage(outputCount, effectiveAmount, format);
  showSuccess(
    `Transaction broadcast successfully! TXID: ${txid.substring(0, 16)}... Amount: ${outputsMsg}, Fee: ${format(fee)}`,
    'Transaction Broadcast'
  );
};

const showBroadcastReconciliationWarning = (showWarning: ShowWarning, txid: string): void => {
  showWarning(
    `Transaction accepted with TXID ${txid}. Sanctuary is reconciling local wallet records; do not broadcast it again.`,
    'Transaction Accepted'
  );
};

const refetchBroadcastCaches = async (): Promise<void> => {
  // Refetch React Query caches so Dashboard updates immediately.
  // invalidateQueries only marks as stale and can race with navigate().
  await Promise.all([
    queryClient.refetchQueries({ queryKey: walletActivityKeys.pendingTransactions.all }),
    queryClient.refetchQueries({ queryKey: walletKeys.all }),
  ]);

  void Promise.all([
    queryClient.invalidateQueries({ queryKey: walletActivityKeys.recentTransactions.all }),
    queryClient.invalidateQueries({ queryKey: walletActivityKeys.balanceHistory.all }),
  ]).catch(error => log.warn('Could not refresh wallet history after acceptance', { error }));
};

interface BroadcastFailure {
  message: string;
  approvalAction: ApprovalAction;
}

const APPROVAL_SUBMIT_MESSAGE =
  'This wallet requires approval before this transaction can be broadcast. Submit it for approval instead.';
const APPROVAL_RECREATE_MESSAGE =
  'This draft cannot be broadcast without an approval. Delete the draft and create the transaction again.';
const APPROVAL_PENDING_MESSAGE =
  'This transaction is awaiting approval. It can be broadcast once it is approved.';

/** The structured details of an API error response, or null when it has none. */
const readApiErrorDetails = (err: ApiError): Record<string, unknown> | null => {
  const details = err.response?.details;
  return typeof details === 'object' && details !== null ? details as Record<string, unknown> : null;
};

const readForbiddenDetails = (err: unknown): Record<string, unknown> | null =>
  err instanceof ApiError && err.status === 403 ? readApiErrorDetails(err) : null;

const readApiErrorFailure = (err: unknown): BroadcastFailureInfo => {
  if (!(err instanceof ApiError)) return { status: undefined, reason: undefined };
  const reason = readApiErrorDetails(err)?.reason;
  return { status: err.status, reason: typeof reason === 'string' ? reason : undefined };
};

const getPendingApprovalFailure = (details: Record<string, unknown>): BroadcastFailure => {
  // `pending` is the only status that will resolve on its own; vetoed, expired or an older
  // server that omits the status all need a fresh draft.
  return details.approvalStatus === 'pending'
    ? { message: APPROVAL_PENDING_MESSAGE, approvalAction: null }
    : { message: APPROVAL_RECREATE_MESSAGE, approvalAction: 'recreate' };
};

/**
 * Maps a broadcast failure to the message and the approval workflow the review step
 * should offer. Submit for approval is only valid without a draft: saving over an
 * existing draft PATCHes it, and a PATCH never changes its approval status.
 */
const getBroadcastFailure = (err: unknown, stateDraftId: string | null): BroadcastFailure => {
  if (err instanceof ApiError && err.status === 0) {
    return {
      message: 'The server did not confirm the outcome. Check payment status and activity in this wallet before sending again.',
      approvalAction: null,
    };
  }
  const details = readForbiddenDetails(err);
  switch (details?.reason) {
    case 'approval_required':
      return (details.draftId ?? stateDraftId)
        ? { message: APPROVAL_RECREATE_MESSAGE, approvalAction: 'recreate' }
        : { message: APPROVAL_SUBMIT_MESSAGE, approvalAction: 'submit' };
    case 'approval_rejected':
      return { message: APPROVAL_RECREATE_MESSAGE, approvalAction: 'recreate' };
    case 'pending_approval':
      return getPendingApprovalFailure(details);
    default:
      return {
        message: err instanceof Error ? err.message : 'Failed to broadcast transaction',
        approvalAction: null,
      };
  }
};

const buildBroadcastRequest = (
  payload: BroadcastPayloadWithSource,
  metadata: BroadcastMetadata
): BroadcastTransactionRequest => {
  const metadataFields = {
    ...(metadata.draftId ? { draftId: metadata.draftId } : {}),
    ...(metadata.replacesTxid ? { replacesTxid: metadata.replacesTxid } : {}),
    recipient: metadata.recipient,
    amount: metadata.amount,
    fee: metadata.fee,
    utxos: metadata.utxos,
    intentId: metadata.intentId,
    intentDigest: metadata.intentDigest,
  };

  if (payload.source === 'rawTx') {
    return {
      ...metadataFields,
      rawTxHex: payload.rawTxToUse,
    };
  }

  return {
    ...metadataFields,
    signedPsbtBase64: payload.psbtToUse,
  };
};

export function useBroadcast({
  walletId,
  wallet,
  state,
  txData,
  unsignedPsbt,
  signedRawTx,
  setIsBroadcasting,
  setError,
  setApprovalAction,
  beginBroadcast,
}: UseBroadcastDeps): UseBroadcastResult {
  const navigate = useNavigate();
  const { format } = usePriceFreeFormatter();
  const { showSuccess, showWarning } = useErrorHandler();
  const { playEventSound } = useNotificationSound();
  const activeBroadcastLeaseRef = useRef<SendOperationLease | null>(null);

  // Broadcast signed transaction
  const broadcastTransaction = useCallback(async (
    signedPsbt?: string,
    rawTxHex?: string,
    overrides?: BroadcastOverrides,
  ): Promise<boolean> => {
    if (activeBroadcastLeaseRef.current?.isCurrent()) {
      return false;
    }

    const transaction = overrides?.transaction ?? txData;
    if (!transaction) {
      setError('No transaction to broadcast');
      return false;
    }

    const payload = selectBroadcastPayload(wallet, unsignedPsbt, signedRawTx, signedPsbt, rawTxHex);

    if (!hasBroadcastPayload(payload)) {
      setError('No signed transaction available');
      return false;
    }

    const lease = beginBroadcast();
    if (!lease) {
      setError('Transaction changed; review it again before broadcasting');
      return false;
    }
    activeBroadcastLeaseRef.current = lease;

    logBroadcastStart(payload);
    logMultisigPsbtSignatures(payload.psbtToUse, payload.isMultisig);

    setIsBroadcasting(true);
    setError(null);
    setApprovalAction(null);

    let accepted = false;
    try {
      const effectiveAmount = getEffectiveAmount(transaction);

      const broadcastResult = await transactionsApi.broadcastTransaction(walletId, buildBroadcastRequest(payload, {
        draftId: state.draftId ?? undefined,
        replacesTxid: state.replacesTxid ?? undefined,
        intentId: transaction.intentId,
        intentDigest: transaction.intentDigest,
        recipient: getReportedRecipient(transaction, state),
        amount: effectiveAmount,
        fee: transaction.fee,
        utxos: transaction.utxos,
      }));

      accepted = true;
      // The broadcast succeeded against the server regardless of whether this lease is still
      // current, so the toast and cache refresh are app-scoped concerns that must always run.
      // Only navigate() and other component-local state stay gated on lease.isCurrent().
      if (broadcastResult.persistenceStatus === 'pending_reconciliation') {
        showBroadcastReconciliationWarning(showWarning, broadcastResult.txid);
      } else {
        showBroadcastSuccess(showSuccess, format, broadcastResult.txid, state.outputs.length, effectiveAmount, transaction.fee);
        playEventSound('send');
      }
      await refetchBroadcastCaches().catch(error => {
        log.warn('Could not refresh wallet after acceptance', { error });
        showWarning('Transaction accepted. Refresh the wallet to see the latest activity. Do not resend.', 'Wallet refresh failed');
      });
      if (!lease.isCurrent()) return false;
      await navigate(`/wallets/${walletId}`);
      return true;
    } catch (err) {
      // Never enter the payment failure/fallback flow after an accepted response.
      if (accepted) {
        log.warn('Could not finish updating the interface after acceptance', { error: err });
        if (!lease.isCurrent()) return false;
        setError('Transaction accepted. Reopen the wallet to check its status. Do not resend.');
        return true;
      }
      if (!lease.isCurrent()) return false;
      log.error('Transaction broadcast failed', { error: err });
      const failure = getBroadcastFailure(err, state.draftId);
      setError(failure.message);
      setApprovalAction(failure.approvalAction);
      overrides?.onFailure?.(readApiErrorFailure(err));
      return false;
    } finally {
      // Clear `isBroadcasting` only if this broadcast is still the most recent attempt.
      // A lost lease without a replacement still clears so navigation never wedges, while
      // an older superseded attempt settling late never clears a newer broadcast's spinner.
      if (activeBroadcastLeaseRef.current === lease) {
        activeBroadcastLeaseRef.current = null;
        setIsBroadcasting(false);
      }
    }
  }, [walletId, txData, unsignedPsbt, signedRawTx, state, format, showSuccess, showWarning, playEventSound, navigate, wallet.type, setIsBroadcasting, setError, setApprovalAction, beginBroadcast]);

  return { broadcastTransaction };
}
