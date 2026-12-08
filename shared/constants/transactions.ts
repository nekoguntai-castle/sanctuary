/**
 * Canonical transaction type values.
 *
 * Persisted transaction rows use `sent`, `received`, and `consolidation`.
 * Public response contracts still accept the legacy `receive` spelling for
 * compatibility. Natural-language and legacy inputs may say `send`/`receive`,
 * but filters should normalize those aliases before reaching storage queries.
 */

export const PERSISTED_TRANSACTION_TYPES = [
  'sent',
  'received',
  'consolidation',
] as const;

export type PersistedTransactionType = (typeof PERSISTED_TRANSACTION_TYPES)[number];

export const PUBLIC_TRANSACTION_TYPES = [
  ...PERSISTED_TRANSACTION_TYPES,
  'receive',
] as const;

export type PublicTransactionType = (typeof PUBLIC_TRANSACTION_TYPES)[number];

export const TRANSACTION_FILTER_TYPES = PERSISTED_TRANSACTION_TYPES;
export type TransactionFilterType = PersistedTransactionType;

export const PENDING_TRANSACTION_TYPES = ['sent', 'received'] as const;
export type PendingTransactionType = (typeof PENDING_TRANSACTION_TYPES)[number];

export const RBF_STATUSES = [
  'active',
  'replaced',
  'confirmed',
] as const;

export type RbfStatus = (typeof RBF_STATUSES)[number];

export const PRIVACY_GRADES = [
  'excellent',
  'good',
  'fair',
  'poor',
] as const;

export type PrivacyGrade = (typeof PRIVACY_GRADES)[number];

export const UTXO_SELECTION_STRATEGIES = [
  'privacy',
  'efficiency',
  'oldest_first',
  'largest_first',
  'smallest_first',
] as const;

export type UtxoSelectionStrategy = (typeof UTXO_SELECTION_STRATEGIES)[number];

export const DEFAULT_UTXO_SELECTION_STRATEGY: UtxoSelectionStrategy = 'efficiency';

export const LEGACY_TRANSACTION_TYPE_ALIASES = {
  send: 'sent',
  receive: 'received',
} as const;

export type LegacyTransactionTypeAlias = keyof typeof LEGACY_TRANSACTION_TYPE_ALIASES;

function includesString<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

export function isPersistedTransactionType(value: unknown): value is PersistedTransactionType {
  return includesString(PERSISTED_TRANSACTION_TYPES, value);
}

export function isPublicTransactionType(value: unknown): value is PublicTransactionType {
  return includesString(PUBLIC_TRANSACTION_TYPES, value);
}

export function isPendingTransactionType(value: unknown): value is PendingTransactionType {
  return includesString(PENDING_TRANSACTION_TYPES, value);
}

export function isRbfStatus(value: unknown): value is RbfStatus {
  return includesString(RBF_STATUSES, value);
}

export function isPrivacyGrade(value: unknown): value is PrivacyGrade {
  return includesString(PRIVACY_GRADES, value);
}

export function isUtxoSelectionStrategy(value: unknown): value is UtxoSelectionStrategy {
  return includesString(UTXO_SELECTION_STRATEGIES, value);
}

export function normalizeTransactionTypeAlias(value: unknown): PersistedTransactionType | null {
  if (typeof value !== 'string') return null;

  const normalized = value.trim().toLowerCase();
  if (isPersistedTransactionType(normalized)) return normalized;
  return LEGACY_TRANSACTION_TYPE_ALIASES[normalized as LegacyTransactionTypeAlias] ?? null;
}

/**
 * Confirmation facts of a wallet transaction row, shared by server and client.
 *
 * A row carries two independent facts (see the stored-state table in
 * `server/src/repositories/transactions/confirmationState.ts`):
 *
 * - `blockHeight`: the block the transaction was last observed in, or
 *   null (legacy rows: 0) while it has only been seen in the mempool.
 * - `confirmations`: that block's depth below the authoritative tip, 0 when
 *   there is no block or the recorded block is above the tip.
 *
 * They disagree for exactly one storable state: `confirmations === 0` with a
 * positive `blockHeight` (tip lag, or a lower-tip reconciliation). Such a row
 * is in a block but not confirmed, so the two predicates below are NOT
 * complements. Pick the one whose fact the caller actually needs.
 */
export function isTransactionInBlock<T extends { blockHeight?: number | null }>(
  transaction: T,
): transaction is T & { blockHeight: number } {
  return typeof transaction.blockHeight === 'number' && transaction.blockHeight > 0;
}

/** At least one confirmation against the authoritative chain tip. */
export function isTransactionConfirmed(transaction: { confirmations: number }): boolean {
  return transaction.confirmations > 0;
}
