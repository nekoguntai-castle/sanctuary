import { createOutputEntry, type OutputEntry, type TransactionAction, type TransactionState } from '../types';
import type { ReducerResult } from './types';

export function reduceTransactionType(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  if (action.type !== 'SET_TRANSACTION_TYPE') {
    return undefined;
  }

  // Set up outputs based on type
  let outputs: OutputEntry[] = state.outputs;
  let outputsValid = state.outputsValid;

  if (action.txType === 'consolidation' || action.txType === 'sweep') {
    // Consolidation/sweep: single output with sendMax
    outputs = [createOutputEntry(true)];
    outputsValid = [null];
  } else if (action.txType === 'standard' && state.transactionType !== 'standard') {
    // Reset to standard output
    outputs = [createOutputEntry(false)];
    outputsValid = [null];
  }

  // A different send type no longer carries the payjoin endpoint the BIP21 recipient came with.
  const keepsPayjoin = action.txType === state.transactionType;

  return {
    ...state,
    transactionType: action.txType,
    outputs,
    outputsValid,
    payjoinUrl: keepsPayjoin ? state.payjoinUrl : null,
    payjoinAddress: keepsPayjoin ? state.payjoinAddress : null,
  };
}
