import { createOutputEntry, type OutputEntry, type TransactionAction, type TransactionState } from '../types';
import { clearPayjoinIfUnbound } from './payjoin';
import type { ReducerResult } from './types';

function copyOutputs(outputs: OutputEntry[]): OutputEntry[] {
  return outputs.map((output) => ({ ...output }));
}

function disableSendMaxOnOtherOutputs(
  outputs: OutputEntry[],
  activeIndex: number
): void {
  outputs.forEach((output, index) => {
    if (index !== activeIndex) {
      output.sendMax = false;
    }
  });
}

function reduceOutputCollectionChange(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  if (action.type === 'ADD_OUTPUT') {
    return {
      ...state,
      outputs: [...state.outputs, createOutputEntry(false)],
      outputsValid: [...state.outputsValid, null],
    };
  }

  if (action.type === 'REMOVE_OUTPUT') {
    if (state.outputs.length <= 1) return state;

    const { scanningOutputIndex } = state;
    const newScanningOutputIndex =
      scanningOutputIndex === null
        ? null
        : scanningOutputIndex === action.index
          ? null
          : scanningOutputIndex > action.index
            ? scanningOutputIndex - 1
            : scanningOutputIndex;

    return {
      ...state,
      outputs: state.outputs.filter((_, i) => i !== action.index),
      outputsValid: state.outputsValid.filter((_, i) => i !== action.index),
      scanningOutputIndex: newScanningOutputIndex,
    };
  }

  if (action.type === 'SET_OUTPUTS') {
    return {
      ...state,
      outputs: action.outputs,
      outputsValid: action.outputs.map(() => null),
    };
  }

  return undefined;
}

/** Output changes that drop the payjoin endpoint's bound address also drop the endpoint. */
export function reduceOutputCollection(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  const next = reduceOutputCollectionChange(state, action);
  return next && clearPayjoinIfUnbound(state, next);
}

export function reduceOutputEditing(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  const next = reduceOutputEdit(state, action);
  return next && clearPayjoinIfUnbound(state, next);
}

function reduceOutputEdit(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  if (action.type === 'UPDATE_OUTPUT') {
    const newOutputs = copyOutputs(state.outputs);
    newOutputs[action.index] = {
      ...newOutputs[action.index],
      [action.field]: action.value,
    };

    // If setting sendMax, clear amount and unset on other outputs
    if (action.field === 'sendMax' && action.value === true) {
      disableSendMaxOnOtherOutputs(newOutputs, action.index);
      newOutputs[action.index].amount = '';
    }

    // If manually setting amount, clear sendMax (user is overriding max)
    if (action.field === 'amount' && action.value && newOutputs[action.index].sendMax) {
      newOutputs[action.index].sendMax = false;
    }

    return { ...state, outputs: newOutputs };
  }

  if (action.type === 'SET_OUTPUT_ADDRESS') {
    const newOutputs = copyOutputs(state.outputs);
    newOutputs[action.index] = {
      ...newOutputs[action.index],
      // Stored as given: this runs per keystroke, and canonicalising a valid-looking uppercase
      // prefix would leave caps-lock typing mixed-case. Whole values are canonicalised where they arrive.
      address: action.address,
    };
    return { ...state, outputs: newOutputs };
  }

  if (action.type === 'SET_OUTPUT_AMOUNT') {
    const newOutputs = copyOutputs(state.outputs);
    newOutputs[action.index] = {
      ...newOutputs[action.index],
      amount: action.amount,
      displayValue: action.displayValue,
      // Clear sendMax when user manually sets an amount
      sendMax: action.amount ? false : newOutputs[action.index].sendMax,
    };
    return { ...state, outputs: newOutputs };
  }

  if (action.type === 'TOGGLE_SEND_MAX') {
    const newOutputs = copyOutputs(state.outputs);
    const newValue = !newOutputs[action.index].sendMax;

    newOutputs[action.index] = {
      ...newOutputs[action.index],
      sendMax: newValue,
    };

    // If enabling, disable on other outputs and clear amount
    if (newValue) {
      disableSendMaxOnOtherOutputs(newOutputs, action.index);
      newOutputs[action.index].amount = '';
    }

    return { ...state, outputs: newOutputs };
  }

  return undefined;
}

export function reduceOutputMetadata(
  state: TransactionState,
  action: TransactionAction
): ReducerResult {
  if (action.type === 'SET_OUTPUTS_VALID') {
    return { ...state, outputsValid: action.valid };
  }

  if (action.type === 'SET_SCANNING_OUTPUT_INDEX') {
    return { ...state, scanningOutputIndex: action.index };
  }

  return undefined;
}
