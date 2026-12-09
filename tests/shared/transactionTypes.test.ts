import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UTXO_SELECTION_STRATEGY,
  LEGACY_TRANSACTION_TYPE_ALIASES,
  PENDING_TRANSACTION_TYPES,
  PERSISTED_TRANSACTION_TYPES,
  PRIVACY_GRADES,
  PUBLIC_TRANSACTION_TYPES,
  RBF_STATUSES,
  TRANSACTION_FILTER_TYPES,
  UTXO_SELECTION_STRATEGIES,
  isPendingTransactionType,
  isPersistedTransactionType,
  isPrivacyGrade,
  isPublicTransactionType,
  isRbfStatus,
  isTransactionConfirmed,
  isTransactionInBlock,
  isUtxoSelectionStrategy,
  normalizeTransactionTypeAlias,
} from '@sanctuary/shared/constants/transactions';

describe('transaction type constants', () => {
  it('defines persisted, public, filter, pending, and alias transaction values', () => {
    expect(PERSISTED_TRANSACTION_TYPES).toEqual(['sent', 'received', 'consolidation']);
    expect(PUBLIC_TRANSACTION_TYPES).toEqual(['sent', 'received', 'consolidation', 'receive']);
    expect(TRANSACTION_FILTER_TYPES).toBe(PERSISTED_TRANSACTION_TYPES);
    expect(PENDING_TRANSACTION_TYPES).toEqual(['sent', 'received']);
    expect(LEGACY_TRANSACTION_TYPE_ALIASES).toEqual({
      send: 'sent',
      receive: 'received',
    });
  });

  it('guards transaction value domains separately', () => {
    expect(isPersistedTransactionType('received')).toBe(true);
    expect(isPersistedTransactionType('receive')).toBe(false);
    expect(isPublicTransactionType('receive')).toBe(true);
    expect(isPublicTransactionType('send')).toBe(false);
    expect(isPendingTransactionType('consolidation')).toBe(false);
    expect(isPendingTransactionType('sent')).toBe(true);
  });

  it('normalizes only persisted values and explicit legacy aliases', () => {
    expect(normalizeTransactionTypeAlias('received')).toBe('received');
    expect(normalizeTransactionTypeAlias(' receive ')).toBe('received');
    expect(normalizeTransactionTypeAlias('SEND')).toBe('sent');
    expect(normalizeTransactionTypeAlias('self')).toBeNull();
    expect(normalizeTransactionTypeAlias(null)).toBeNull();
  });

  it('defines public UTXO selection strategies and default', () => {
    expect(UTXO_SELECTION_STRATEGIES).toEqual([
      'privacy',
      'efficiency',
      'oldest_first',
      'largest_first',
      'smallest_first',
    ]);
    expect(DEFAULT_UTXO_SELECTION_STRATEGY).toBe('efficiency');
    expect(isUtxoSelectionStrategy('privacy')).toBe(true);
    expect(isUtxoSelectionStrategy('branch_and_bound')).toBe(false);
  });

  it('defines RBF and privacy grade values', () => {
    expect(RBF_STATUSES).toEqual(['active', 'replaced', 'confirmed']);
    expect(PRIVACY_GRADES).toEqual(['excellent', 'good', 'fair', 'poor']);
    expect(isRbfStatus('active')).toBe(true);
    expect(isRbfStatus('pending')).toBe(false);
    expect(isPrivacyGrade('excellent')).toBe(true);
    expect(isPrivacyGrade('unknown')).toBe(false);
  });

  it('separates the block fact from the confirmation count', () => {
    // [confirmations, blockHeight, inBlock, confirmed] over every storable state.
    const table: Array<[number, number | null | undefined, boolean, boolean]> = [
      [0, null, false, false],
      [0, undefined, false, false],
      [0, 0, false, false],
      [0, 850_000, true, false],
      [1, 850_000, true, true],
      [144, 850_000, true, true],
    ];
    for (const [confirmations, blockHeight, inBlock, confirmed] of table) {
      expect(isTransactionInBlock({ blockHeight })).toBe(inBlock);
      expect(isTransactionConfirmed({ confirmations })).toBe(confirmed);
    }
  });

  it('fails closed on values no writer stores', () => {
    expect(isTransactionInBlock({ blockHeight: -1 })).toBe(false);
    expect(isTransactionInBlock({})).toBe(false);
    expect(isTransactionConfirmed({ confirmations: -1 })).toBe(false);
    expect(isTransactionConfirmed({ confirmations: Number.NaN })).toBe(false);
  });
});
