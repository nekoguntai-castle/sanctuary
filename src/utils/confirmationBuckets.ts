import { isTransactionConfirmed } from '@sanctuary/shared/constants/transactions';

export type ConfirmationBucket =
  | 'pending'
  | 'confirming'
  | 'confirmed'
  | 'deep'
  | 'threshold_pending';

export type ConfirmationFilter =
  | 'all'
  | 'unconfirmed'
  | 'confirming'
  | 'confirmed'
  | 'deep';

export function getConfirmationBucket(
  confirmations: number | undefined,
  confirmationThreshold?: number,
  deepConfirmationThreshold?: number,
): ConfirmationBucket {
  const safeConfirmations = confirmations ?? 0;

  if (!isTransactionConfirmed({ confirmations: safeConfirmations })) {
    return 'pending';
  }

  if (confirmationThreshold === undefined || deepConfirmationThreshold === undefined) {
    return 'threshold_pending';
  }

  if (safeConfirmations >= deepConfirmationThreshold) {
    return 'deep';
  }

  if (safeConfirmations >= confirmationThreshold) {
    return 'confirmed';
  }

  return 'confirming';
}

export function matchesConfirmationFilter(
  confirmations: number | undefined,
  filter: ConfirmationFilter,
  confirmationThreshold?: number,
  deepConfirmationThreshold?: number,
): boolean {
  if (filter === 'all') {
    return true;
  }

  const safeConfirmations = confirmations ?? 0;
  if (filter === 'unconfirmed') {
    return !isTransactionConfirmed({ confirmations: safeConfirmations });
  }

  if (filter === 'deep') {
    if (deepConfirmationThreshold === undefined) {
      return true;
    }
    return safeConfirmations >= deepConfirmationThreshold;
  }

  if (confirmationThreshold === undefined) {
    return true;
  }

  if (filter === 'confirmed') {
    return safeConfirmations >= confirmationThreshold;
  }

  return (
    isTransactionConfirmed({ confirmations: safeConfirmations }) &&
    safeConfirmations < confirmationThreshold
  );
}
