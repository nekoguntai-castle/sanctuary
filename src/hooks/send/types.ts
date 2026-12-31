/**
 * Shared types and helpers for send transaction hooks.
 *
 * Contains the public API types, transaction data shape, and utility functions
 * used across all sub-hooks in the send transaction flow.
 */

import type { Wallet, Device } from '../../types';
import type { PayjoinAttemptStatus, TransactionState } from '../../contexts/send/types';
import type { DeviceType } from '../../services/hardwareWallet/types';
import type { ApprovalStatus, DraftLifecycleStatus } from '@sanctuary/shared/constants/drafts';
import type { PsbtSigningContext } from '@sanctuary/shared/schemas/psbtSigningContext';
import type { PolicyEvaluationSummary } from '../../api/transactions/types';
import { canonicalSegwitAddressCase } from '@sanctuary/shared/utils/bitcoin';
import { createLogger } from '../../utils/logger';

const log = createLogger('SendTxHelpers');

export interface TransactionData {
  psbtBase64: string;
  signingContext?: PsbtSigningContext;
  intentId: string;
  intentDigest: string;
  fee: number;
  totalInput: number;
  totalOutput: number;
  changeAmount: number;
  changeAddress?: string;
  effectiveAmount?: number;
  /**
   * The recipient the server binds this transaction to (its first output outside
   * the wallet), when it differs from the first entered output: a batch may pay one
   * of the wallet's own addresses first. Absent: the first entered output.
   */
  recipient?: string;
  utxos: Array<{
    txid: string;
    vout: number;
    address?: string;
    amount?: number;
  }>;
  outputs?: Array<{ address: string; amount: number; sendMax?: boolean }>;
  inputPaths?: string[];
  decoyOutputs?: Array<{ address: string; amount: number }>;
  policyEvaluation?: PolicyEvaluationSummary;
  /** Server-derived lifecycle status for a resumed draft ('unsigned' | 'partial' | 'signed'). */
  draftStatus?: DraftLifecycleStatus;
  /** Server-derived vault-policy approval status for a resumed draft. */
  approvalStatus?: ApprovalStatus;
}

/**
 * The recipient a broadcast or draft save reports: the server-bound one when the
 * transaction data carries it, else the first entered output (canonical case).
 */
export function getReportedRecipient(txData: Pick<TransactionData, 'recipient'>, state: TransactionState): string {
  return canonicalSegwitAddressCase(txData.recipient ?? state.outputs[0].address);
}

/** Why the review step offers (or withholds) the approval workflow instead of signing. */
export type ApprovalAction = 'submit' | 'pending' | 'recreate' | null;

/** True when an enforce-mode approval_required policy holds this spend (monitor mode does not). */
export function requiresApproval(policyEvaluation: PolicyEvaluationSummary | undefined): boolean {
  return Boolean(policyEvaluation?.triggered.some(entry => entry.action === 'approval_required'));
}

export interface UseSendTransactionActionsProps {
  walletId: string;
  wallet: Wallet;
  state: TransactionState;
  // Initial values for draft mode
  initialPsbt?: string | null;
  initialTxData?: TransactionData | null;
  // Adopts a newly created draft's id into the caller's persisted state
  // (e.g. dispatch({ type: 'SET_DRAFT_ID', id })) so a later save updates
  // that draft instead of creating a duplicate.
  setDraftId: (id: string | null) => void;
}

export interface UseSendTransactionActionsResult {
  // State
  isCreating: boolean;
  isSigning: boolean;
  isBroadcasting: boolean;
  isSavingDraft: boolean;
  error: string | null;
  txData: TransactionData | null;
  /** The working PSBT, which may already be partially or fully signed. */
  unsignedPsbt: string | null;
  signedRawTx: string | null;  // Raw tx hex from Trezor signing
  signedDevices: Set<string>;
  payjoinStatus: PayjoinAttemptStatus;
  /** True while /attempt runs or a release-then-fallback is in flight: Broadcast and navigation are locked. */
  isPayjoinBusy: boolean;
  /** Round two (and a fallback after a proposal) never signs on a connected USB device. */
  payjoinUsbBlocked: boolean;
  /** The signed original a payjoin round falls back to, while one is in progress. */
  payjoinOriginalTxData: TransactionData | null;
  approvalAction: ApprovalAction;

  // Actions
  createTransaction: () => Promise<TransactionData | null>;
  signWithDevice: (device: Device) => Promise<boolean>;
  broadcastTransaction: (signedPsbt?: string, rawTxHex?: string) => Promise<boolean>;
  /** Abort the payjoin attempt, or drop a proposal, and broadcast the signed original instead. */
  sendWithoutPayjoin: () => Promise<boolean>;
  saveDraft: (label?: string) => Promise<string | null>;
  downloadPsbt: () => void;
  uploadSignedPsbt: (file: File, deviceId?: string, deviceFingerprint?: string) => Promise<void>;
  processQrSignedPsbt: (signedPsbt: string, deviceId: string) => Promise<void>;
  markDeviceSigned: (deviceId: string) => void;
  clearError: () => void;
  reset: () => void;
}

/**
 * Map device type string to hardware wallet DeviceType
 * E.g., "trezor-safe-7" -> "trezor", "ledger-nano-x" -> "ledger"
 */
export function getHardwareWalletType(deviceType: string): DeviceType | null {
  const normalizedType = deviceType.toLowerCase();
  if (normalizedType.includes('trezor')) return 'trezor';
  if (normalizedType.includes('ledger')) return 'ledger';
  if (normalizedType.includes('coldcard')) return 'coldcard';
  if (normalizedType.includes('bitbox')) return 'bitbox';
  if (normalizedType.includes('passport') || normalizedType.includes('foundation'))
    return 'passport';
  if (normalizedType.includes('jade') || normalizedType.includes('blockstream')) return 'jade';
  return null;
}

/**
 * Extract xpubs from a multisig descriptor keyed by fingerprint
 * Returns a map of fingerprint (lowercase) -> xpub for Trezor multisig signing
 */
export function extractXpubsFromDescriptor(
  descriptor: string | undefined
): Record<string, string> | undefined {
  if (!descriptor) {
    log.warn('extractXpubsFromDescriptor: No descriptor provided');
    return undefined;
  }

  log.info('extractXpubsFromDescriptor: Parsing descriptor', {
    descriptorLength: descriptor.length,
    descriptorPreview: descriptor.substring(0, 100) + '...',
  });

  // Match patterns like [fingerprint/path]xpub...
  // Handles sortedmulti, wsh, sh-wsh descriptors
  // The xpub can contain any base58 character (alphanumeric except 0, O, I, l)
  const keyRegex = /\[([a-fA-F0-9]{8})\/[^\]]+\]([xyztuvYZTUV]pub[1-9A-HJ-NP-Za-km-z]+)/g;
  const xpubMap: Record<string, string> = {};

  let match;
  while ((match = keyRegex.exec(descriptor)) !== null) {
    const fingerprint = match[1].toLowerCase();
    const xpub = match[2];
    log.info('extractXpubsFromDescriptor: Found xpub', {
      fingerprint,
      xpubPrefix: xpub.substring(0, 20),
      xpubLength: xpub.length,
    });
    xpubMap[fingerprint] = xpub;
  }

  if (Object.keys(xpubMap).length === 0) {
    log.warn('extractXpubsFromDescriptor: No xpubs found in descriptor');
    return undefined;
  }

  log.info('extractXpubsFromDescriptor: Extracted xpubs', {
    fingerprints: Object.keys(xpubMap),
    count: Object.keys(xpubMap).length,
  });

  return xpubMap;
}

/**
 * UI-only marker for a signature uploaded without a device. It is not a
 * wallet device id, so it must never be sent as a draft `signedDeviceId`.
 */
export const UNATTRIBUTED_SIGNATURE_ID = 'psbt-signed';
