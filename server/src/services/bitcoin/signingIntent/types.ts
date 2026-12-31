import type { BitcoinNetwork } from '../networks';
import type { PsbtSigningContext } from '@sanctuary/shared/schemas/psbtSigningContext';

export const LEGACY_SIGNING_INTENT_SNAPSHOT_VERSION = 1 as const;
export const SIGNING_INTENT_SNAPSHOT_VERSION = 2 as const;
export const SIGNING_INTENT_MIN_FEE_RATE = 0.1;
export const SIGNING_INTENT_MAX_FEE_RATE = 1000;
/**
 * bitcoinjs-lib's default Psbt maximumFeeRate. Psbt.extractTransaction(), which
 * finalizePsbt (artifactValidation.ts) and the Trezor adapter call without
 * disableFeeCheck, throws when floor(fee / signed vsize) >= this, so a CPFP
 * child is authorized only while its fee is below this times its smallest
 * signed vsize. Bitcoin Core's default broadcast maxfeerate (10,000 sat/vB) is
 * further away and never the binding limit.
 */
export const CPFP_CHILD_FINALIZER_FEE_RATE_LIMIT = 5000;
/**
 * A CPFP child pays its parent's fee deficit, so its own rate may exceed
 * SIGNING_INTENT_MAX_FEE_RATE. It is still at most this, the stored-policy
 * ceiling for a `cpfp` intent: an authorized child's fee is below
 * CPFP_CHILD_FINALIZER_FEE_RATE_LIMIT times a vsize no larger than its
 * estimate, so its policy rate is below this too. The CPFP builder enforces
 * the per-package bound, which is at most this.
 */
export const SIGNING_INTENT_MAX_CPFP_CHILD_FEE_RATE = CPFP_CHILD_FINALIZER_FEE_RATE_LIMIT;

/** How long a broadcast claim (route or reconciliation) holds its lease. */
export const BROADCAST_LEASE_MS = 60_000;

export const SIGNING_INTENT_SOURCE_VALUES = [
  'standard',
  'batch',
  'hardware',
  'rbf',
  'cpfp',
  'advanced_batch',
  'agent',
  'payjoin',
] as const;

export type SigningIntentSource = typeof SIGNING_INTENT_SOURCE_VALUES[number];

/** A stored source string as a known source, or undefined for an unrecognized value. */
export const parseSigningIntentSource = (value: string): SigningIntentSource | undefined => (
  SIGNING_INTENT_SOURCE_VALUES.find(source => source === value)
);

/** The largest per-transaction fee rate an intent of `source` may authorize. */
export const maximumSigningIntentFeeRate = (source: SigningIntentSource): number => (
  source === 'cpfp' ? SIGNING_INTENT_MAX_CPFP_CHILD_FEE_RATE : SIGNING_INTENT_MAX_FEE_RATE
);
export type SigningIntentInputRole = 'wallet' | 'payjoin_peer';

export interface SigningIntentPrevout {
  amountSats: string;
  scriptPubKeyHex: string;
  role: SigningIntentInputRole;
}

export interface SigningIntentInput {
  txid: string;
  vout: number;
  sequence: number;
  prevout: SigningIntentPrevout;
}

export interface SigningIntentOutput {
  amountSats: string;
  scriptPubKeyHex: string;
}

interface SigningIntentTransactionSnapshot {
  version: number;
  locktime: number;
  replacementTxid?: string;
  inputs: SigningIntentInput[];
  outputs: SigningIntentOutput[];
}

export interface SigningIntentSnapshotV1 {
  version: typeof LEGACY_SIGNING_INTENT_SNAPSHOT_VERSION;
  walletId: string;
  network: BitcoinNetwork;
  transaction: SigningIntentTransactionSnapshot;
}

/**
 * Fee authorization is evaluated against the final witness-bearing transaction.
 * `expectedFeeSats` binds the exact absolute fee authorized at construction.
 * `roundingToleranceSats` is only an inclusive bound on the absolute difference
 * between that fee and `ceil(requestedFeeRateSatsPerVbyte * finalVsize)`; it
 * never authorizes the final fee to differ from `expectedFeeSats`.
 */
export interface SigningIntentFeePolicyV1 {
  version: 1;
  expectedFeeSats: number;
  requestedFeeRateSatsPerVbyte: number;
  roundingMode: 'ceil';
  roundingToleranceSats: number;
}

export interface SigningIntentSnapshotV2 {
  version: typeof SIGNING_INTENT_SNAPSHOT_VERSION;
  walletId: string;
  network: BitcoinNetwork;
  feePolicy: SigningIntentFeePolicyV1;
  transaction: SigningIntentTransactionSnapshot;
}

export type SigningIntentSnapshot = SigningIntentSnapshotV1 | SigningIntentSnapshotV2;

export interface SigningIntentHandle {
  intentId: string;
  intentDigest: string;
}

export type IssuedSigningIntentHandle = SigningIntentHandle & {
  signingContext: PsbtSigningContext;
};

/** An issued handle with the exact snapshot persisted for it (kept apart so responses spreading the handle never carry it). */
export interface IssuedSigningIntent {
  handle: IssuedSigningIntentHandle;
  snapshot: SigningIntentSnapshot;
}

/**
 * A validated, not yet persisted signing intent: what persistSigningIntent writes. `snapshotDigest`
 * and `unsignedPsbtSha256` are derived from `snapshot`, `signingContext` and `input`; never edit one
 * without the others.
 */
export interface PreparedSigningIntent {
  input: CreateSigningIntentInput;
  signingContext: PsbtSigningContext;
  snapshot: SigningIntentSnapshot;
  snapshotDigest: string;
  unsignedPsbtSha256: string;
}

export interface SigningIntentEnvelope extends SigningIntentHandle {
  signingContext?: PsbtSigningContext;
  snapshot: SigningIntentSnapshot;
  unsignedPsbtBase64: string;
  unsignedPsbtSha256: string;
  source: SigningIntentSource;
  expiresAt: Date;
  payjoinDisclosedAt?: Date | null;
  broadcastReplay?: {
    state: 'accepted' | 'complete';
    txid: string;
    rawTx: string;
  };
}

export interface CreateSigningIntentInput {
  walletId: string;
  createdByUserId: string;
  network: BitcoinNetwork;
  source: SigningIntentSource;
  unsignedPsbtBase64: string;
  feePolicy: SigningIntentFeePolicyV1;
  inputRoles?: SigningIntentInputRole[];
  supersedesIntentId?: string;
  replacementTxid?: string;
  expiresAt?: Date;
  signingContext: PsbtSigningContext;
}
