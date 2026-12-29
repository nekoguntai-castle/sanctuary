import { describe, expect, it } from 'vitest';

import {
  createInitialState,
  transactionReducer,
} from '../../../../src/contexts/send/reducer';
import type {
  OutputEntry,
  TransactionAction,
} from '../../../../src/contexts/send/types';

export const registerOutputManagementReducerContracts = () => {
  describe('Output management actions', () => {
    it('should add new output', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'ADD_OUTPUT' };

      const newState = transactionReducer(state, action);

      expect(newState.outputs).toHaveLength(2);
      expect(newState.outputs[1]).toEqual({
        id: expect.any(String),
        address: '',
        amount: '',
        sendMax: false,
      });
      expect(newState.outputs[1].id).not.toBe(newState.outputs[0].id);
      expect(newState.outputsValid).toHaveLength(2);
    });

    it('should remove output', () => {
      const state = createInitialState();
      state.outputs = [
        { address: 'addr1', amount: '1000', sendMax: false },
        { address: 'addr2', amount: '2000', sendMax: false },
      ];
      state.outputsValid = [true, true];

      const action: TransactionAction = { type: 'REMOVE_OUTPUT', index: 0 };

      const newState = transactionReducer(state, action);

      expect(newState.outputs).toHaveLength(1);
      expect(newState.outputs[0].address).toBe('addr2');
      expect(newState.outputsValid).toHaveLength(1);
    });

    it('should not remove last output', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'REMOVE_OUTPUT', index: 0 };

      const newState = transactionReducer(state, action);

      expect(newState.outputs).toHaveLength(1);
    });

    it('should decrement scanningOutputIndex when removing an output before it', () => {
      const state = createInitialState();
      state.outputs = [
        { address: 'addr1', amount: '1000', sendMax: false },
        { address: 'addr2', amount: '2000', sendMax: false },
        { address: 'addr3', amount: '3000', sendMax: false },
      ];
      state.outputsValid = [true, true, true];
      state.scanningOutputIndex = 2;

      const action: TransactionAction = { type: 'REMOVE_OUTPUT', index: 0 };

      const newState = transactionReducer(state, action);

      expect(newState.scanningOutputIndex).toBe(1);
    });

    it('should clear scanningOutputIndex when removing the scanning output', () => {
      const state = createInitialState();
      state.outputs = [
        { address: 'addr1', amount: '1000', sendMax: false },
        { address: 'addr2', amount: '2000', sendMax: false },
        { address: 'addr3', amount: '3000', sendMax: false },
      ];
      state.outputsValid = [true, true, true];
      state.scanningOutputIndex = 2;

      const action: TransactionAction = { type: 'REMOVE_OUTPUT', index: 2 };

      const newState = transactionReducer(state, action);

      expect(newState.scanningOutputIndex).toBeNull();
    });

    it('should leave scanningOutputIndex unchanged when removing a later output', () => {
      const state = createInitialState();
      state.outputs = [
        { address: 'addr1', amount: '1000', sendMax: false },
        { address: 'addr2', amount: '2000', sendMax: false },
        { address: 'addr3', amount: '3000', sendMax: false },
      ];
      state.outputsValid = [true, true, true];
      state.scanningOutputIndex = 0;

      const action: TransactionAction = { type: 'REMOVE_OUTPUT', index: 2 };

      const newState = transactionReducer(state, action);

      expect(newState.scanningOutputIndex).toBe(0);
    });

    it('should leave scanningOutputIndex null when it is already null and an output is removed', () => {
      const state = createInitialState();
      state.outputs = [
        { address: 'addr1', amount: '1000', sendMax: false },
        { address: 'addr2', amount: '2000', sendMax: false },
      ];
      state.outputsValid = [true, true];
      state.scanningOutputIndex = null;

      const action: TransactionAction = { type: 'REMOVE_OUTPUT', index: 0 };

      const newState = transactionReducer(state, action);

      expect(newState.scanningOutputIndex).toBeNull();
    });

    it('should update output field', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'UPDATE_OUTPUT',
        index: 0,
        field: 'address',
        value: 'bc1qtest',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].address).toBe('bc1qtest');
    });

    it('should clear amount and disable sendMax on other outputs via UPDATE_OUTPUT sendMax', () => {
      const state = createInitialState();
      state.outputs = [
        { address: 'bc1q1', amount: '1000', sendMax: true },
        { address: 'bc1q2', amount: '2000', sendMax: false },
      ];

      const action: TransactionAction = {
        type: 'UPDATE_OUTPUT',
        index: 1,
        field: 'sendMax',
        value: true,
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].sendMax).toBe(false);
      expect(newState.outputs[1].sendMax).toBe(true);
      expect(newState.outputs[1].amount).toBe('');
    });

    it('should set output address', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'SET_OUTPUT_ADDRESS',
        index: 0,
        address: 'bc1qnewaddress',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].address).toBe('bc1qnewaddress');
    });

    it('keeps an uppercase bech32 address typed one character at a time (caps lock, keyboard-wedge scanner) as typed', () => {
      const address = 'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4';
      let state = createInitialState();
      for (let length = 1; length <= address.length; length += 1) {
        state = transactionReducer(state, { type: 'SET_OUTPUT_ADDRESS', index: 0, address: address.slice(0, length) });
      }

      // Canonicalising per keystroke lowercased a valid-looking prefix and left a mixed-case, invalid address.
      expect(state.outputs[0].address).toBe(address);
    });

    it.each([
      ['a partially typed uppercase bech32 prefix', 'BC1Q'],
      ['a mixed-case bech32 address', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3T4'],
      ['a base58 address', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
    ])('stores %s as typed', (_label, address) => {
      const state = transactionReducer(createInitialState(), {
        type: 'SET_OUTPUT_ADDRESS',
        index: 0,
        address,
      });

      expect(state.outputs[0].address).toBe(address);
    });

    it('should set output amount', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'SET_OUTPUT_AMOUNT',
        index: 0,
        amount: '50000',
        displayValue: '50000',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].amount).toBe('50000');
      expect(newState.outputs[0].displayValue).toBe('50000');
    });

    it('should toggle sendMax', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'TOGGLE_SEND_MAX', index: 0 };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].sendMax).toBe(true);
      expect(newState.outputs[0].amount).toBe('');
    });

    it('should disable sendMax on other outputs when enabling', () => {
      const state = createInitialState();
      state.outputs = [
        { address: '', amount: '', sendMax: true },
        { address: '', amount: '', sendMax: false },
      ];

      const action: TransactionAction = { type: 'TOGGLE_SEND_MAX', index: 1 };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].sendMax).toBe(false);
      expect(newState.outputs[1].sendMax).toBe(true);
    });

    it('should allow toggling sendMax off without clearing amount', () => {
      const state = createInitialState();
      state.outputs = [{ address: 'bc1qtoggle', amount: '3000', sendMax: true }];

      const action: TransactionAction = { type: 'TOGGLE_SEND_MAX', index: 0 };
      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].sendMax).toBe(false);
      expect(newState.outputs[0].amount).toBe('3000');
    });

    it('should set all outputs', () => {
      const state = createInitialState();
      const newOutputs: OutputEntry[] = [
        { address: 'addr1', amount: '1000', sendMax: false },
        { address: 'addr2', amount: '2000', sendMax: false },
      ];
      const action: TransactionAction = { type: 'SET_OUTPUTS', outputs: newOutputs };

      const newState = transactionReducer(state, action);

      expect(newState.outputs).toEqual(newOutputs);
      expect(newState.outputsValid).toHaveLength(2);
    });

    it('should set outputs validation', () => {
      const state = createInitialState();
      const action: TransactionAction = {
        type: 'SET_OUTPUTS_VALID',
        valid: [true, false, true],
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputsValid).toEqual([true, false, true]);
    });

    it('should clear sendMax when manually setting amount via UPDATE_OUTPUT', () => {
      const state = createInitialState();
      state.outputs = [{ address: 'bc1qtest', amount: '', sendMax: true }];

      const action: TransactionAction = {
        type: 'UPDATE_OUTPUT',
        index: 0,
        field: 'amount',
        value: '50000',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].amount).toBe('50000');
      expect(newState.outputs[0].sendMax).toBe(false);
    });

    it('should not clear sendMax when setting empty amount via UPDATE_OUTPUT', () => {
      const state = createInitialState();
      state.outputs = [{ address: 'bc1qtest', amount: '1000', sendMax: true }];

      const action: TransactionAction = {
        type: 'UPDATE_OUTPUT',
        index: 0,
        field: 'amount',
        value: '',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].amount).toBe('');
      expect(newState.outputs[0].sendMax).toBe(true);
    });

    it('should clear sendMax when setting amount via SET_OUTPUT_AMOUNT', () => {
      const state = createInitialState();
      state.outputs = [{ address: 'bc1qtest', amount: '', sendMax: true }];

      const action: TransactionAction = {
        type: 'SET_OUTPUT_AMOUNT',
        index: 0,
        amount: '75000',
        displayValue: '75000',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].amount).toBe('75000');
      expect(newState.outputs[0].sendMax).toBe(false);
    });

    it('should not clear sendMax when setting empty amount via SET_OUTPUT_AMOUNT', () => {
      const state = createInitialState();
      state.outputs = [{ address: 'bc1qtest', amount: '1000', sendMax: true }];

      const action: TransactionAction = {
        type: 'SET_OUTPUT_AMOUNT',
        index: 0,
        amount: '',
        displayValue: '',
      };

      const newState = transactionReducer(state, action);

      expect(newState.outputs[0].amount).toBe('');
      expect(newState.outputs[0].sendMax).toBe(true);
    });

    it('should set scanning output index', () => {
      const state = createInitialState();
      const action: TransactionAction = { type: 'SET_SCANNING_OUTPUT_INDEX', index: 1 };

      const newState = transactionReducer(state, action);

      expect(newState.scanningOutputIndex).toBe(1);
    });
  });
};
