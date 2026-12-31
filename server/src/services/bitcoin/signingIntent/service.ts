import * as bitcoin from 'bitcoinjs-lib';
import { InvalidInputError } from '../../../errors/ApiError';
import {
  transactionSigningIntentRepository,
  type SigningIntentCreateDbClient,
  type SigningIntentDraftLockDbClient,
} from '../../../repositories/transactionSigningIntentRepository';
import { draftSigningIntentRepository } from '../../../repositories/draftSigningIntentRepository';
import { isBitcoinNetwork } from '../networks';
import {
  buildSigningIntentSnapshot,
  calculateSigningIntentDigest,
  defaultInputRoles,
  unsignedPsbtSha256,
} from './canonical';
import { authenticateIntentPrevouts } from './prevoutValidation';
import { toPrismaInputJson } from './json';
import { SigningIntentFeePolicySchema, SigningIntentSnapshotSchema } from './schema';
import { assertRequestedFeeRate } from './feePolicy';
import { PsbtSigningContextSchema } from '@sanctuary/shared/schemas/psbtSigningContext';
import { assertPsbtMatchesSigningContext } from '../psbtSigningContextValidation';
import {
  SIGNING_INTENT_SNAPSHOT_VERSION,
  maximumSigningIntentFeeRate,
  parseSigningIntentSource,
  type CreateSigningIntentInput,
  type SigningIntentFeePolicyV1,
  type SigningIntentEnvelope,
  type SigningIntentHandle,
  type IssuedSigningIntent,
  type PreparedSigningIntent,
  type IssuedSigningIntentHandle,
  type SigningIntentSource,
} from './types';

const DEFAULT_INTENT_LIFETIME_MS = 24 * 60 * 60 * 1000;

const parsePsbt = (value: string, field: string): bitcoin.Psbt => {
  try {
    return bitcoin.Psbt.fromBase64(value);
  } catch {
    throw new InvalidInputError('Invalid PSBT', field, { reason: 'invalid_psbt' });
  }
};

const parseSource = (value: string): SigningIntentSource => {
  const source = parseSigningIntentSource(value);
  if (source) return source;
  throw new InvalidInputError('Stored signing intent has an unsupported source', 'intentId', {
    reason: 'missing_intent',
  });
};

/** Parses the builder's fee policy and applies the per-transaction cap of the intent's source. */
const parseFeePolicy = (input: CreateSigningIntentInput): SigningIntentFeePolicyV1 => {
  const feePolicy = SigningIntentFeePolicySchema.parse(input.feePolicy);
  assertRequestedFeeRate(feePolicy.requestedFeeRateSatsPerVbyte, maximumSigningIntentFeeRate(input.source));
  return feePolicy;
};

/**
 * Validates an intent request and builds its canonical snapshot and digest
 * without writing anything (prevout authentication only reads). A caller that
 * must check the exact snapshot before it supersedes another intent prepares
 * first and calls persistSigningIntent only once those checks pass.
 */
export const prepareSigningIntent = async (
  input: CreateSigningIntentInput,
): Promise<PreparedSigningIntent> => {
  const psbt = parsePsbt(input.unsignedPsbtBase64, 'psbtBase64');
  const signingContext = PsbtSigningContextSchema.parse(input.signingContext);
  const feePolicy = parseFeePolicy(input);
  if (signingContext.walletId !== input.walletId || signingContext.network !== input.network) {
    throw new InvalidInputError('Signing context does not match signing intent scope');
  }
  const roles = input.inputRoles ?? defaultInputRoles(psbt.inputCount);
  assertPsbtMatchesSigningContext(psbt, signingContext, roles);
  const prevouts = await authenticateIntentPrevouts(
    input.walletId,
    input.network,
    psbt,
    roles,
    undefined,
    input.replacementTxid,
  );
  const snapshot = buildSigningIntentSnapshot(
    input.walletId,
    input.network,
    psbt,
    prevouts,
    feePolicy,
    input.replacementTxid,
  );
  return {
    input,
    signingContext,
    snapshot,
    snapshotDigest: calculateSigningIntentDigest(snapshot, signingContext),
    unsignedPsbtSha256: unsignedPsbtSha256(input.unsignedPsbtBase64),
  };
};

/**
 * Writes a prepared intent (superseding `input.supersedesIntentId`, if any) and issues its handle.
 * `prepared` must come unmodified from prepareSigningIntent: its digests are written as given, not
 * recomputed (loadSigningIntent re-authenticates them, so a mismatch fails closed on every read).
 */
export const persistSigningIntent = async (
  prepared: PreparedSigningIntent,
  client?: SigningIntentCreateDbClient,
): Promise<IssuedSigningIntent> => {
  const { input, signingContext, snapshot } = prepared;
  const payload = {
    walletId: input.walletId,
    createdByUserId: input.createdByUserId,
    network: input.network,
    source: input.source,
    snapshotVersion: SIGNING_INTENT_SNAPSHOT_VERSION,
    snapshot: toPrismaInputJson(snapshot),
    signingContext: toPrismaInputJson(signingContext),
    snapshotDigest: prepared.snapshotDigest,
    unsignedPsbtBase64: input.unsignedPsbtBase64,
    unsignedPsbtSha256: prepared.unsignedPsbtSha256,
    expiresAt: input.expiresAt ?? new Date(Date.now() + DEFAULT_INTENT_LIFETIME_MS),
    supersedesIntentId: input.supersedesIntentId,
  };
  const record = client
    ? await transactionSigningIntentRepository.create(payload, client)
    : await transactionSigningIntentRepository.create(payload);
  return {
    handle: { intentId: record.id, intentDigest: record.snapshotDigest, signingContext },
    snapshot,
  };
};

/** Prepares and persists an intent, returning only its handle (safe to spread into a response). */
export const createSigningIntent = async (
  input: CreateSigningIntentInput,
  client?: SigningIntentCreateDbClient,
): Promise<IssuedSigningIntentHandle> => (
  await persistSigningIntent(await prepareSigningIntent(input), client)
).handle;

const invalidIntent = (message: string, reason = 'missing_intent'): InvalidInputError =>
  new InvalidInputError(message, 'intentId', { reason });

type StoredSigningIntent = NonNullable<
  Awaited<ReturnType<typeof transactionSigningIntentRepository.findById>>
>;

const assertStoredIntentScope = (record: StoredSigningIntent, handle: SigningIntentHandle, walletId: string): void => {
  if (record.walletId !== walletId) throw invalidIntent('Signing intent was not found');
  if (record.snapshotDigest !== handle.intentDigest) throw invalidIntent('Signing intent digest does not match');
  if (record.snapshotVersion !== 1 && record.snapshotVersion !== SIGNING_INTENT_SNAPSHOT_VERSION) {
    throw invalidIntent('Signing intent version is unsupported');
  }
  if (record.supersededById || record.payjoinParkedAt) {
    throw invalidIntent('Signing intent has been superseded', 'stale_intent');
  }
  if (!isBitcoinNetwork(record.network)) throw invalidIntent('Signing intent network is invalid', 'wrong_network');
};

const resolveAuthenticatedReplay = (
  record: StoredSigningIntent,
  allowReplay: boolean,
): SigningIntentEnvelope['broadcastReplay'] | undefined => {
  if (!record.consumedAt) return undefined;
  const replayState = record.broadcastState === 'accepted' || record.broadcastState === 'complete'
    ? record.broadcastState
    : undefined;
  if (!allowReplay || !replayState || !record.broadcastTxid || !record.broadcastRawTx) {
    throw invalidIntent('Signing intent has already been consumed', 'duplicate_submission');
  }
  return {
    state: replayState,
    txid: record.broadcastTxid,
    rawTx: record.broadcastRawTx,
  };
};

const authenticateStoredSnapshot = (record: StoredSigningIntent, walletId: string) => {
  const parsed = SigningIntentSnapshotSchema.safeParse(record.snapshot);
  if (!parsed.success) throw invalidIntent('Signing intent snapshot is malformed');
  if (parsed.data.version !== record.snapshotVersion) {
    throw invalidIntent('Signing intent snapshot version does not match its stored version');
  }
  if (parsed.data.walletId !== walletId || parsed.data.network !== record.network) {
    throw invalidIntent('Signing intent identity does not match its stored scope');
  }
  return parsed.data;
};

const assertStoredPsbtAuthentic = (record: StoredSigningIntent): void => {
  if (unsignedPsbtSha256(record.unsignedPsbtBase64) !== record.unsignedPsbtSha256) {
    throw invalidIntent('Signing intent PSBT authentication failed');
  }
};

/**
 * An intent past its stored expiry (which never changes) stays live while an
 * actionable draft in the wallet references it and that draft has not expired,
 * but only for callers that opt in: signing, broadcast and payjoin. Draft
 * creation does not, so a live draft cannot seed a new draft with a fresh lifetime.
 */
const assertIntentLive = async (
  record: StoredSigningIntent,
  walletId: string,
  allowLiveDraftExtension: boolean,
): Promise<void> => {
  const now = new Date(Date.now());
  if (record.expiresAt.getTime() > now.getTime()) return;
  if (
    allowLiveDraftExtension
    && await draftSigningIntentRepository.hasLiveDraftForSigningIntent(walletId, record.id, now)
  ) {
    return;
  }
  throw invalidIntent('Signing intent has expired', 'stale_intent');
};

export const loadSigningIntent = async (
  handle: SigningIntentHandle,
  walletId: string,
  options: {
    allowConsumedBroadcastReplay?: boolean;
    allowLiveDraftExtension?: boolean;
    client?: SigningIntentDraftLockDbClient;
  } = {},
): Promise<SigningIntentEnvelope> => {
  const record = options.client
    ? await transactionSigningIntentRepository.findById(handle.intentId, options.client)
    : await transactionSigningIntentRepository.findById(handle.intentId);
  if (!record) throw invalidIntent('Signing intent was not found');
  assertStoredIntentScope(record, handle, walletId);
  const broadcastReplay = resolveAuthenticatedReplay(
    record,
    options.allowConsumedBroadcastReplay === true,
  );
  if (!broadcastReplay) {
    await assertIntentLive(record, walletId, options.allowLiveDraftExtension === true);
  }
  const snapshot = authenticateStoredSnapshot(record, walletId);
  const signingContext = PsbtSigningContextSchema.safeParse(record.signingContext);
  if (!signingContext.success || signingContext.data.walletId !== walletId) {
    throw invalidIntent('Signing intent account binding is malformed');
  }
  if (calculateSigningIntentDigest(snapshot, signingContext.data) !== record.snapshotDigest) {
    throw invalidIntent('Signing intent snapshot or account binding authentication failed');
  }
  assertStoredPsbtAuthentic(record);

  return {
    intentId: record.id,
    intentDigest: record.snapshotDigest,
    snapshot,
    unsignedPsbtBase64: record.unsignedPsbtBase64,
    unsignedPsbtSha256: record.unsignedPsbtSha256,
    source: parseSource(record.source),
    expiresAt: record.expiresAt,
    ...(record.payjoinDisclosedAt ? { payjoinDisclosedAt: record.payjoinDisclosedAt } : {}),
    signingContext: signingContext.data,
    ...(broadcastReplay && { broadcastReplay }),
  };
};

/**
 * Resolve the draft linked to a signing intent without exposing repository
 * ownership to HTTP adapters.
 */
export const findDraftBySigningIntent = (
  walletId: string,
  signingIntentId: string,
) => draftSigningIntentRepository.findDraftByWalletAndSigningIntent(walletId, signingIntentId);

/**
 * True when a payjoin proposal was minted from this intent (active or parked),
 * or when this intent was already disclosed to a payjoin receiver. Such an
 * original cannot be saved as a draft (C-D9).
 */
export const hasPayjoinReplacement = async (
  walletId: string,
  intentId: string,
  client?: SigningIntentDraftLockDbClient,
): Promise<boolean> => {
  const replacement = client
    ? await transactionSigningIntentRepository.findPayjoinReplacementFor(walletId, intentId, client)
    : await transactionSigningIntentRepository.findPayjoinReplacementFor(walletId, intentId);
  if (replacement !== null) return true;
  return client
    ? await transactionSigningIntentRepository.isPayjoinDisclosed(intentId, walletId, client)
    : await transactionSigningIntentRepository.isPayjoinDisclosed(intentId, walletId);
};
