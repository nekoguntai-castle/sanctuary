import type { TransactionAction, TransactionState } from '../types';
import type { ReducerResult } from './types';

export function reduceSigning(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  if (action.type === 'SET_SIGNING_DEVICE') {
    return { ...state, signingDeviceId: action.deviceId };
  }

  if (action.type === 'SET_EXPANDED_DEVICE') {
    return { ...state, expandedDeviceId: action.deviceId };
  }

  if (action.type === 'TOGGLE_PSBT_OPTIONS') {
    return { ...state, showPsbtOptions: !state.showPsbtOptions };
  }

  if (action.type === 'SET_SHOW_PSBT_OPTIONS') {
    return { ...state, showPsbtOptions: action.show };
  }

  if (action.type === 'SET_PSBT_DEVICE_ID') {
    return { ...state, psbtDeviceId: action.deviceId };
  }

  return undefined;
}
