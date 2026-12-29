import { describe,expect,it } from 'vitest';
import {
createInitialState,
transactionReducer,
} from '../../../src/contexts/send/reducer';
import type {
OutputEntry,
TransactionAction,
TransactionState,
WizardStep
} from '../../../src/contexts/send/types';
import { getBoundPayjoinUrl } from '../../../src/contexts/send/reducerParts/payjoin';
import { registerOutputManagementReducerContracts } from './reducer/reducer.output.contracts';

const PJ_URL = 'https://receiver.example/pj';
// Pattern-valid bech32 (canonicalSegwitAddressCase only lowercases a valid all-uppercase address).
const MAINNET = `bc1q${'a'.repeat(38)}`;
const OTHER = `bc1q${'c'.repeat(38)}`;

function boundState(addresses: string[], bound: string, txType: 'standard' | 'consolidation' = 'standard') {
  return {
    ...createInitialState(),
    transactionType: txType,
    outputs: addresses.map((address) => ({ address, amount: '1000', sendMax: false })),
    outputsValid: addresses.map(() => null),
    payjoinUrl: PJ_URL,
    payjoinAddress: bound,
  };
}

describe('transactionReducer', () => {
  describe('createInitialState', () => {
    it('should create initial state with default fee rate', () => {
      const state = createInitialState(10);

      expect(state.currentStep).toBe('type');
      expect(state.feeRate).toBe(10);
      expect(state.outputs).toHaveLength(1);
      expect(state.transactionType).toBeNull();
      expect(state.rbfEnabled).toBe(true);
    });

    it('should create state with default outputs', () => {
      const state = createInitialState();

      expect(state.outputs[0]).toEqual({
        id: expect.any(String),
        address: '',
        amount: '',
        sendMax: false,
      });
    });

    it('should initialize sets correctly', () => {
      const state = createInitialState();

      expect(state.completedSteps).toBeInstanceOf(Set);
      expect(state.selectedUTXOs).toBeInstanceOf(Set);
      expect(state.signedDevices).toBeInstanceOf(Set);
      expect(state.completedSteps.size).toBe(0);
    });
  });

  describe('Navigation actions', () => {
    it('should go to next step', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'NEXT_STEP' };

      const newState = transactionReducer(state, action);

      expect(newState.currentStep).toBe('outputs');
      expect(newState.completedSteps.has('type')).toBe(true);
    });

    it('should not go to next step when already on last step', () => {
      const state = { ...createInitialState(), currentStep: 'success' as WizardStep };
      const action: TransactionAction = { type: 'NEXT_STEP' };

      const newState = transactionReducer(state, action);

      expect(newState).toBe(state);
    });

    it('should go to previous step', () => {
      const state = { ...createInitialState(), currentStep: 'outputs' as WizardStep };
      const action: TransactionAction = { type: 'PREV_STEP' };

      const newState = transactionReducer(state, action);

      expect(newState.currentStep).toBe('type');
    });

    it('should not go to previous step when already on first step', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'PREV_STEP' };

      const newState = transactionReducer(state, action);

      expect(newState).toBe(state);
    });

    it('should jump to specific step if allowed', () => {
      const state = createInitialState();
      state.completedSteps.add('outputs');

      const action: TransactionAction = { type: 'GO_TO_STEP', step: 'outputs' };

      const newState = transactionReducer(state, action);

      expect(newState.currentStep).toBe('outputs');
    });

    it('should not jump to uncompleted future step', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'GO_TO_STEP', step: 'review' };

      const newState = transactionReducer(state, action);

      // Should remain on current step
      expect(newState.currentStep).toBe('type');
    });

    it('should mark step as completed', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'MARK_STEP_COMPLETED', step: 'type' };

      const newState = transactionReducer(state, action);

      expect(newState.completedSteps.has('type')).toBe(true);
    });

    it('should unmark step as completed', () => {
      const state = createInitialState();
      state.completedSteps.add('type');

      const action: TransactionAction = { type: 'UNMARK_STEP_COMPLETED', step: 'type' };

      const newState = transactionReducer(state, action);

      expect(newState.completedSteps.has('type')).toBe(false);
    });
  });

  describe('Transaction type actions', () => {
    it('should set transaction type to standard', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_TRANSACTION_TYPE', txType: 'standard' };

      const newState = transactionReducer(state, action);

      expect(newState.transactionType).toBe('standard');
      expect(newState.outputs).toHaveLength(1);
      expect(newState.outputs[0].sendMax).toBe(false);
    });

    it('should not reset outputs when already standard', () => {
      const state = createInitialState();
      state.transactionType = 'standard';
      state.outputs = [{ address: 'bc1qalready', amount: '21000', sendMax: false }];
      state.outputsValid = [true];

      const action: TransactionAction = { type: 'SET_TRANSACTION_TYPE', txType: 'standard' };
      const newState = transactionReducer(state, action);

      expect(newState.outputs).toEqual([{ address: 'bc1qalready', amount: '21000', sendMax: false }]);
      expect(newState.outputsValid).toEqual([true]);
    });

    it('should set transaction type to consolidation with sendMax', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_TRANSACTION_TYPE', txType: 'consolidation' };

      const newState = transactionReducer(state, action);

      expect(newState.transactionType).toBe('consolidation');
      expect(newState.outputs).toHaveLength(1);
      expect(newState.outputs[0].sendMax).toBe(true);
    });

    it('should set transaction type to sweep with sendMax', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_TRANSACTION_TYPE', txType: 'sweep' };

      const newState = transactionReducer(state, action);

      expect(newState.transactionType).toBe('sweep');
      expect(newState.outputs[0].sendMax).toBe(true);
    });
  });

  registerOutputManagementReducerContracts();

  describe('Payjoin actions', () => {
    it('should set payjoin URL', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'SET_PAYJOIN_URL',
        url: 'https://example.com/payjoin',
        address: 'bc1qbound',
      };

      const newState = transactionReducer(state, action);

      expect(newState.payjoinUrl).toBe('https://example.com/payjoin');
      expect(newState.payjoinAddress).toBe('bc1qbound');
    });
  });

  describe('Coin control actions', () => {
    it('should toggle coin control', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_COIN_CONTROL' };

      const newState = transactionReducer(state, action);

      expect(newState.showCoinControl).toBe(true);
    });

    it('should set coin control visibility', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_SHOW_COIN_CONTROL', show: true };

      const newState = transactionReducer(state, action);

      expect(newState.showCoinControl).toBe(true);
    });

    it('should select UTXO', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SELECT_UTXO', utxoId: 'utxo-1' };

      const newState = transactionReducer(state, action);

      expect(newState.selectedUTXOs.has('utxo-1')).toBe(true);
      expect(newState.showCoinControl).toBe(true);
    });

    it('should deselect UTXO', () => {
      const state = createInitialState();
      state.selectedUTXOs.add('utxo-1');

      const action: TransactionAction = { type: 'DESELECT_UTXO', utxoId: 'utxo-1' };

      const newState = transactionReducer(state, action);

      expect(newState.selectedUTXOs.has('utxo-1')).toBe(false);
    });

    it('should toggle UTXO selection', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_UTXO', utxoId: 'utxo-1' };

      const newState = transactionReducer(state, action);
      expect(newState.selectedUTXOs.has('utxo-1')).toBe(true);

      const newState2 = transactionReducer(newState, action);
      expect(newState2.selectedUTXOs.has('utxo-1')).toBe(false);
    });

    it('should select all UTXOs', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'SELECT_ALL_UTXOS',
        utxoIds: ['utxo-1', 'utxo-2', 'utxo-3'],
      };

      const newState = transactionReducer(state, action);

      expect(newState.selectedUTXOs.size).toBe(3);
      expect(newState.selectedUTXOs.has('utxo-1')).toBe(true);
      expect(newState.selectedUTXOs.has('utxo-2')).toBe(true);
      expect(newState.selectedUTXOs.has('utxo-3')).toBe(true);
    });

    it('should clear UTXO selection', () => {
      const state = createInitialState();
      state.selectedUTXOs.add('utxo-1');
      state.selectedUTXOs.add('utxo-2');

      const action: TransactionAction = { type: 'CLEAR_UTXO_SELECTION' };

      const newState = transactionReducer(state, action);

      expect(newState.selectedUTXOs.size).toBe(0);
    });

    it('should set selected UTXOs from provided list', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'SET_SELECTED_UTXOS',
        utxoIds: ['utxo-a', 'utxo-b'],
      };

      const newState = transactionReducer(state, action);

      expect(newState.selectedUTXOs.has('utxo-a')).toBe(true);
      expect(newState.selectedUTXOs.has('utxo-b')).toBe(true);
      expect(newState.selectedUTXOs.size).toBe(2);
    });
  });

  describe('Fee actions', () => {
    it('should set fee rate', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_FEE_RATE', rate: 25 };

      const newState = transactionReducer(state, action);

      expect(newState.feeRate).toBe(25);
    });

    it('should toggle RBF', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_RBF' };

      const newState = transactionReducer(state, action);

      expect(newState.rbfEnabled).toBe(false);
    });

    it('should set RBF enabled', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_RBF_ENABLED', enabled: false };

      const newState = transactionReducer(state, action);

      expect(newState.rbfEnabled).toBe(false);
    });

    it('should toggle subtract fees', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_SUBTRACT_FEES' };

      const newState = transactionReducer(state, action);

      expect(newState.subtractFees).toBe(true);
    });

    it('should set subtract fees', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_SUBTRACT_FEES', enabled: true };

      const newState = transactionReducer(state, action);

      expect(newState.subtractFees).toBe(true);
    });
  });

  describe('Decoy actions', () => {
    it('should toggle decoys', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_DECOYS' };

      const newState = transactionReducer(state, action);

      expect(newState.useDecoys).toBe(true);
    });

    it('should set use decoys', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_USE_DECOYS', enabled: true };

      const newState = transactionReducer(state, action);

      expect(newState.useDecoys).toBe(true);
    });

    it('should set decoy count', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_DECOY_COUNT', count: 3 };

      const newState = transactionReducer(state, action);

      expect(newState.decoyCount).toBe(3);
    });
  });

  describe('Signing actions', () => {
    it('should set signing device', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_SIGNING_DEVICE', deviceId: 'device-1' };

      const newState = transactionReducer(state, action);

      expect(newState.signingDeviceId).toBe('device-1');
    });

    it('should set expanded device', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_EXPANDED_DEVICE', deviceId: 'device-1' };

      const newState = transactionReducer(state, action);

      expect(newState.expandedDeviceId).toBe('device-1');
    });

    it('should toggle PSBT options', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_PSBT_OPTIONS' };

      const newState = transactionReducer(state, action);

      expect(newState.showPsbtOptions).toBe(true);
    });

    it('should set PSBT options visibility explicitly', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_SHOW_PSBT_OPTIONS', show: true };

      const newState = transactionReducer(state, action);

      expect(newState.showPsbtOptions).toBe(true);
    });

    it('should set PSBT device id', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_PSBT_DEVICE_ID', deviceId: 'device-psbt' };

      const newState = transactionReducer(state, action);

      expect(newState.psbtDeviceId).toBe('device-psbt');
    });
  });

  describe('Draft actions', () => {
    it('should set draft ID', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_DRAFT_ID', id: 'draft-123' };

      const newState = transactionReducer(state, action);

      expect(newState.draftId).toBe('draft-123');
    });

    it('should set draft mode', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_DRAFT_MODE', isDraft: true };

      const newState = transactionReducer(state, action);

      expect(newState.isDraftMode).toBe(true);
    });

    it('should load draft', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'LOAD_DRAFT',
        draft: {
          outputs: [{ address: 'bc1qtest', amount: '50000', sendMax: false }],
          feeRate: 15,
          rbfEnabled: false,
          selectedUTXOs: ['utxo-1', 'utxo-2'],
        },
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs).toEqual([
        { address: 'bc1qtest', amount: '50000', sendMax: false },
      ]);
      expect(newState.feeRate).toBe(15);
      expect(newState.rbfEnabled).toBe(false);
      expect(newState.selectedUTXOs.size).toBe(2);
      expect(newState.isDraftMode).toBe(true);
    });

    it('loads initial state without entering draft mode when the payload opts out', () => {
      const newState = transactionReducer(createInitialState(), {
        type: 'LOAD_DRAFT',
        draft: { isDraftMode: false, selectedUTXOs: ['utxo-1'], showCoinControl: true },
      });

      expect(newState.isDraftMode).toBe(false);
      expect(newState.selectedUTXOs.has('utxo-1')).toBe(true);
    });
  });

  describe('Draft lock', () => {
    const resumedDraft = () => transactionReducer(createInitialState(), {
      type: 'LOAD_DRAFT',
      draft: {
        currentStep: 'review',
        completedSteps: ['type', 'outputs'],
        transactionType: 'standard',
        outputs: [
          { address: 'bc1qtest', amount: '50000', sendMax: false },
          { address: 'bc1qsecond', amount: '20000', sendMax: false },
        ],
        outputsValid: [true, true],
        feeRate: 15,
        selectedUTXOs: ['utxo-1'],
        showCoinControl: true,
        draftId: 'draft-1',
        unsignedPsbt: 'cHNidP8draft',
        signedDevices: ['device-1'],
      },
    });

    const lockedActions: TransactionAction[] = [
      { type: 'PREV_STEP' },
      { type: 'GO_TO_STEP', step: 'outputs' },
      { type: 'GO_TO_STEP', step: 'type' },
      { type: 'SET_TRANSACTION_TYPE', txType: 'sweep' },
      { type: 'ADD_OUTPUT' },
      { type: 'REMOVE_OUTPUT', index: 0 },
      { type: 'UPDATE_OUTPUT', index: 0, field: 'amount', value: '1' },
      { type: 'SET_OUTPUT_ADDRESS', index: 0, address: 'bc1qother' },
      { type: 'SET_OUTPUT_AMOUNT', index: 0, amount: '1' },
      { type: 'TOGGLE_SEND_MAX', index: 0 },
      { type: 'SET_OUTPUTS', outputs: [] },
      { type: 'SET_PAYJOIN_URL', url: 'https://example.com/pj', address: 'bc1qtest' },
      { type: 'TOGGLE_COIN_CONTROL' },
      { type: 'SET_SHOW_COIN_CONTROL', show: false },
      { type: 'SELECT_UTXO', utxoId: 'utxo-2' },
      { type: 'DESELECT_UTXO', utxoId: 'utxo-1' },
      { type: 'TOGGLE_UTXO', utxoId: 'utxo-1' },
      { type: 'SELECT_ALL_UTXOS', utxoIds: ['utxo-1', 'utxo-2'] },
      { type: 'CLEAR_UTXO_SELECTION' },
      { type: 'SET_SELECTED_UTXOS', utxoIds: [] },
      { type: 'SET_FEE_RATE', rate: 99 },
      { type: 'TOGGLE_RBF' },
      { type: 'SET_RBF_ENABLED', enabled: false },
      { type: 'TOGGLE_SUBTRACT_FEES' },
      { type: 'SET_SUBTRACT_FEES', enabled: true },
      { type: 'TOGGLE_DECOYS' },
      { type: 'SET_USE_DECOYS', enabled: true },
      { type: 'SET_DECOY_COUNT', count: 4 },
    ];

    it.each(lockedActions)('refuses $type while a draft is resumed', (action) => {
      const state = resumedDraft();

      expect(transactionReducer(state, action)).toBe(state);
    });

    it.each(lockedActions)('still applies $type to a new send', (action) => {
      const state: TransactionState = { ...resumedDraft(), isDraftMode: false };

      expect(transactionReducer(state, action)).not.toBe(state);
    });

    it('keeps a resumed draft able to reach Review and to adopt bookkeeping', () => {
      const state: TransactionState = {
        ...resumedDraft(),
        currentStep: 'outputs',
        completedSteps: new Set<WizardStep>(['type', 'outputs', 'review']),
      };

      expect(transactionReducer(state, { type: 'GO_TO_STEP', step: 'review' }).currentStep).toBe('review');
      expect(transactionReducer(state, { type: 'NEXT_STEP' }).currentStep).toBe('review');
      expect(transactionReducer(state, { type: 'SET_DRAFT_ID', id: 'draft-2' }).draftId).toBe('draft-2');
    });

    it('ends with RESET, which starts a new editable send', () => {
      const reset = transactionReducer(resumedDraft(), { type: 'RESET' });

      expect(reset.isDraftMode).toBe(false);
      expect(transactionReducer(reset, { type: 'SET_FEE_RATE', rate: 99 }).feeRate).toBe(99);
    });
  });

  describe('UI actions', () => {
    it('should reset state', () => {
      const state = createInitialState(15);
      state.outputs = [{ address: 'bc1qtest', amount: '50000', sendMax: false }];
      state.currentStep = 'review';

      const action: TransactionAction = { type: 'RESET' };

      const newState = transactionReducer(state, action);

      expect(newState.currentStep).toBe('type');
      expect(newState.feeRate).toBe(15); // Preserves fee rate
      expect(newState.outputs).toEqual([
        { id: expect.any(String), address: '', amount: '', sendMax: false },
      ]);
    });
  });

  describe('Immutability', () => {
    it('should not mutate original state', () => {
      const state = createInitialState();
      const originalOutputs = state.outputs;
      const originalSelectedUTXOs = state.selectedUTXOs;

      const action: TransactionAction = {
        type: 'SET_OUTPUT_ADDRESS',
        index: 0,
        address: 'bc1qtest',
      };

      const newState = transactionReducer(state, action);

      expect(state.outputs).toBe(originalOutputs);
      expect(state.selectedUTXOs).toBe(originalSelectedUTXOs);
      expect(newState.outputs).not.toBe(originalOutputs);
    });

    it('should create new Set instances', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SELECT_UTXO', utxoId: 'utxo-1' };

      const newState = transactionReducer(state, action);

      expect(newState.selectedUTXOs).not.toBe(state.selectedUTXOs);
    });

    it('should not mutate output entries when sendMax exclusivity changes', () => {
      const state = createInitialState();
      const firstOutput: OutputEntry = { address: 'bc1q1', amount: '1000', sendMax: true };
      const secondOutput: OutputEntry = { address: 'bc1q2', amount: '2000', sendMax: false };
      state.outputs = [firstOutput, secondOutput];

      const action: TransactionAction = {
        type: 'UPDATE_OUTPUT',
        index: 1,
        field: 'sendMax',
        value: true,
      };

      const newState = transactionReducer(state, action);

      expect(firstOutput.sendMax).toBe(true);
      expect(secondOutput.sendMax).toBe(false);
      expect(newState.outputs[0].sendMax).toBe(false);
      expect(newState.outputs[1].sendMax).toBe(true);
      expect(newState.outputs[0]).not.toBe(firstOutput);
      expect(newState.outputs[1]).not.toBe(secondOutput);
    });
  });

  describe('payjoin binding', () => {
    it('clears the endpoint when the bound output is removed', () => {
      const next = transactionReducer(boundState([OTHER, MAINNET], MAINNET), { type: 'REMOVE_OUTPUT', index: 1 });

      expect(next.payjoinUrl).toBeNull();
      expect(next.payjoinAddress).toBeNull();
    });

    it('clears the endpoint on a transaction type switch', () => {
      const next = transactionReducer(boundState([MAINNET], MAINNET), {
        type: 'SET_TRANSACTION_TYPE',
        txType: 'consolidation',
      });

      expect(next.payjoinUrl).toBeNull();
      expect(next.payjoinAddress).toBeNull();
    });

    it('clears the endpoint when the bound address is replaced', () => {
      const next = transactionReducer(boundState([MAINNET], MAINNET), {
        type: 'SET_OUTPUT_ADDRESS',
        index: 0,
        address: OTHER,
      });

      expect(next.payjoinUrl).toBeNull();
      expect(next.payjoinAddress).toBeNull();
    });

    it('clears the endpoint when UPDATE_OUTPUT replaces the bound address', () => {
      const next = transactionReducer(boundState([MAINNET], MAINNET), {
        type: 'UPDATE_OUTPUT',
        index: 0,
        field: 'address',
        value: OTHER,
      });

      expect(next.payjoinUrl).toBeNull();
    });

    it('keeps the binding when an unrelated output is removed', () => {
      const next = transactionReducer(boundState([MAINNET, OTHER], MAINNET), { type: 'REMOVE_OUTPUT', index: 1 });

      expect(next.payjoinUrl).toBe(PJ_URL);
      expect(next.payjoinAddress).toBe(MAINNET);
      expect(getBoundPayjoinUrl(next)).toBe(PJ_URL);
    });

    it('clears the endpoint through the consolidation auto-fill path', () => {
      let state = transactionReducer(boundState([MAINNET], MAINNET), {
        type: 'SET_TRANSACTION_TYPE',
        txType: 'consolidation',
      });
      state = transactionReducer(state, { type: 'SET_OUTPUT_ADDRESS', index: 0, address: MAINNET });

      expect(state.payjoinUrl).toBeNull();
      expect(state.payjoinAddress).toBeNull();
    });

    it('keeps the binding when the type is re-selected unchanged', () => {
      const next = transactionReducer(boundState([MAINNET], MAINNET), {
        type: 'SET_TRANSACTION_TYPE',
        txType: 'standard',
      });

      expect(next.payjoinUrl).toBe(PJ_URL);
      expect(next.payjoinAddress).toBe(MAINNET);
    });

    it('leaves a binding whose address is not among the outputs to the selector', () => {
      const next = transactionReducer(boundState([OTHER, ''], MAINNET), {
        type: 'SET_OUTPUT_ADDRESS',
        index: 1,
        address: MAINNET,
      });

      expect(next.payjoinUrl).toBe(PJ_URL);
      expect(getBoundPayjoinUrl(next)).toBeNull();
    });

    it.each([
      ['two outputs', boundState([MAINNET, OTHER], MAINNET)],
      ['a different remaining address', boundState([OTHER], MAINNET)],
      ['a non-standard type', boundState([MAINNET], MAINNET, 'consolidation')],
      ['no bound address', { ...boundState([MAINNET], MAINNET), payjoinAddress: null }],
      ['a pattern-invalid uppercase placeholder', boundState(['BC1QRECIPIENT'], 'bc1qrecipient')],
    ])('getBoundPayjoinUrl returns null for %s', (_label, state) => {
      expect(getBoundPayjoinUrl(state)).toBeNull();
    });

    it('getBoundPayjoinUrl equates the uppercase and lowercase forms of a valid bech32 address', () => {
      expect(getBoundPayjoinUrl(boundState([MAINNET.toUpperCase()], MAINNET))).toBe(PJ_URL);
    });
  });

  describe('Default case', () => {
    it('should return unchanged state for unknown action', () => {
      const state = createInitialState();
      const action = { type: 'UNKNOWN_ACTION' } as any;

      const newState = transactionReducer(state, action);

      expect(newState).toBe(state);
    });
  });
});
