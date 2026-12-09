import type { TransactionAction, TransactionState } from '../types';
import { deserializeState } from '../types';
import type { ReducerResult } from './types';

/**
 * A resumed draft's transaction is fixed by its server-built PSBT and signing
 * intent, so nothing that defines the transaction may change while it is open:
 * an edit would leave Review describing one transaction and the PSBT another.
 * To change a draft, delete it and start a new transaction.
 */
const DRAFT_LOCKED_ACTIONS: ReadonlySet<TransactionAction['type']> = new Set<TransactionAction['type']>([
  'PREV_STEP',
  'SET_TRANSACTION_TYPE',
  'ADD_OUTPUT',
  'REMOVE_OUTPUT',
  'UPDATE_OUTPUT',
  'SET_OUTPUT_ADDRESS',
  'SET_OUTPUT_AMOUNT',
  'TOGGLE_SEND_MAX',
  'SET_OUTPUTS',
  'SET_PAYJOIN_URL',
  'TOGGLE_COIN_CONTROL',
  'SET_SHOW_COIN_CONTROL',
  'SELECT_UTXO',
  'DESELECT_UTXO',
  'TOGGLE_UTXO',
  'SELECT_ALL_UTXOS',
  'CLEAR_UTXO_SELECTION',
  'SET_SELECTED_UTXOS',
  'SET_FEE_RATE',
  'TOGGLE_RBF',
  'SET_RBF_ENABLED',
  'TOGGLE_SUBTRACT_FEES',
  'SET_SUBTRACT_FEES',
  'TOGGLE_DECOYS',
  'SET_USE_DECOYS',
  'SET_DECOY_COUNT',
]);

/** True for an action a resumed draft refuses: an edit, or a step away from Review. */
export function isLockedInDraftMode(state: TransactionState, action: TransactionAction): boolean {
  if (!state.isDraftMode) return false;
  if (action.type === 'GO_TO_STEP') return action.step !== 'review';
  return DRAFT_LOCKED_ACTIONS.has(action.type);
}

export function reduceDraft(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  if (action.type === 'LOAD_DRAFT') {
    const deserialized = deserializeState(action.draft);
    return {
      ...state,
      ...deserialized,
      // Loading is resuming unless the payload opts out (a new send with pre-selected coins).
      isDraftMode: deserialized.isDraftMode ?? true,
    };
  }

  if (action.type === 'SET_DRAFT_ID') {
    return { ...state, draftId: action.id };
  }

  if (action.type === 'SET_DRAFT_MODE') {
    return { ...state, isDraftMode: action.isDraft };
  }

  return undefined;
}
