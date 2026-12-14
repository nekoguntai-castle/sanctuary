import { randomUUID } from 'node:crypto';
import { Prisma } from '../../../generated/prisma/client';
import {
  MAX_RECONCILE_ATTEMPTS,
  transactionSigningIntentRepository,
} from '../../../repositories/transactionSigningIntentRepository';
import { createLogger } from '../../../utils/logger';
import { getErrorMessage } from '../../../utils/errors';
import {
  broadcastAuthenticatedRawTransaction,
  getTransactionDetails,
  isNodeAnsweredBroadcastFailure,
} from '../blockchain';
import { authenticateNodeTransaction } from '../nodeTransactionAuthentication';
import { isBitcoinNetwork, type BitcoinNetwork } from '../networks';
import { isCpfpChildParentConfirmed } from '../parentConfirmation';
import { publishPersistedBroadcast } from '../transactions/broadcasting';
import { persistTransaction } from '../transactions/persistTransaction';
import {
  DurableBroadcastMetadataSchema,
  type DurableBroadcastMetadata,
} from './broadcastLifecycle';
import { toPrismaInputJson } from './json';
import { SigningIntentSnapshotSchema } from './schema';
import { BROADCAST_LEASE_MS, parseSigningIntentSource } from './types';

const log = createLogger('BITCOIN:SIGNING_INTENT_RECONCILIATION');
const CPFP_PARENT_CONFIRMED_ERROR = 'CPFP parent confirmed; child withheld';

/** A row that cannot heal itself. Report it once per process, then quietly. */
class MalformedAcceptedBroadcastError extends Error {
  constructor() {
    super('Accepted broadcast lacks a valid durable artifact');
  }
}
// Holds one id per broken row, so it stays as small as that set of rows.
const reportedMalformedIntents = new Set<string>();

const parseMetadata = (value: Prisma.JsonValue | null): DurableBroadcastMetadata | null => {
  const parsed = DurableBroadcastMetadataSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const reconcileAccepted = async (record: {
  id: string;
  walletId: string;
  broadcastTxid: string | null;
  broadcastRawTx: string | null;
  broadcastMetadata: Prisma.JsonValue | null;
}): Promise<boolean> => {
  const metadata = parseMetadata(record.broadcastMetadata);
  if (!record.broadcastTxid || !record.broadcastRawTx || !metadata) {
    // Use the same deferral path as a posting failure. Otherwise broken rows
    // can occupy every slot ahead of recoverable payments indefinitely.
    throw new MalformedAcceptedBroadcastError();
  }
  const persisted = await persistTransaction(record.walletId, record.broadcastTxid, record.broadcastRawTx, metadata, {
    signingIntentId: record.id,
  });
  await publishPersistedBroadcast(record.walletId, record.broadcastTxid, record.broadcastRawTx, metadata, persisted);
  return transactionSigningIntentRepository.markBroadcastComplete(record.id, record.broadcastTxid);
};

/**
 * Keep a failed re-broadcast uncertain, or stop re-broadcasting (`stalled`) once
 * enough attempts got a node answer. Attempts that never reached a node give
 * their claim increment back, so an outage cannot advance the cap.
 */
const recordUncertainFailure = async (
  intentId: string,
  leaseToken: string,
  attemptCount: number,
  error: unknown,
): Promise<void> => {
  const message = getErrorMessage(error);
  const nodeAnswered = isNodeAnsweredBroadcastFailure(error);
  if (nodeAnswered && attemptCount >= MAX_RECONCILE_ATTEMPTS) {
    log.warn('Signing intent broadcast stalled after repeated node-answered attempts', {
      intentId,
      attempts: attemptCount,
      error: message,
    });
    await transactionSigningIntentRepository.markBroadcastStalled(intentId, leaseToken, message);
    return;
  }
  await transactionSigningIntentRepository.markBroadcastUnknown(intentId, leaseToken, message, {
    countAttempt: nodeAnswered,
  });
};

/**
 * The child txid is unknown to the node here. If its parent is mined, a
 * re-submission can only add a confirmable child that pays the package
 * deficit for nothing, so it is withheld and the intent becomes lookup-only
 * (a later lookup still accepts the child if it surfaces). A failed parent
 * lookup throws to the caller's catch: the intent stays uncertain, uncounted.
 */
const withholdConfirmedCpfpChild = async (
  record: { id: string; walletId: string; source: string; broadcastTxid: string | null },
  network: BitcoinNetwork,
  inputs: ReadonlyArray<{ txid: string }>,
  leaseToken: string,
): Promise<boolean> => {
  if (parseSigningIntentSource(record.source) !== 'cpfp'
    || !await isCpfpChildParentConfirmed(inputs, network, record.walletId)) {
    return false;
  }
  log.warn('CPFP parent is confirmed; withholding the child re-submission', {
    intentId: record.id,
    txid: record.broadcastTxid,
  });
  await transactionSigningIntentRepository.markBroadcastWithheld(record.id, leaseToken, CPFP_PARENT_CONFIRMED_ERROR);
  return true;
};

const reconcileUncertain = async (record: {
  id: string;
  walletId: string;
  network: string;
  source: string;
  snapshotDigest: string;
  snapshot: Prisma.JsonValue;
  broadcastTxid: string | null;
  broadcastRawTx: string | null;
  broadcastMetadata: Prisma.JsonValue | null;
}, now: Date): Promise<boolean> => {
  const metadata = parseMetadata(record.broadcastMetadata);
  if (!isBitcoinNetwork(record.network) || !record.broadcastTxid || !record.broadcastRawTx || !metadata) {
    return false;
  }
  const leaseToken = randomUUID();
  const claim = await transactionSigningIntentRepository.claimBroadcast({
    id: record.id,
    digest: record.snapshotDigest,
    txid: record.broadcastTxid,
    rawTx: record.broadcastRawTx,
    metadata: toPrismaInputJson(metadata),
    leaseToken,
    now,
    // From the clock when this row is claimed: a slow earlier row must not shorten this lease.
    leaseExpiresAt: new Date(Date.now() + BROADCAST_LEASE_MS),
    allowStalled: false,
  });
  if (claim.status !== 'claimed') return claim.status === 'complete';
  let found = false;
  try {
    authenticateNodeTransaction(record.broadcastTxid, await getTransactionDetails(record.broadcastTxid, record.network));
    found = true;
  } catch (lookupError) {
    log.debug('Accepted transaction lookup missed; retrying the exact durable artifact', {
      intentId: record.id,
      txid: record.broadcastTxid,
      error: getErrorMessage(lookupError),
    });
  }
  // Once the node has authenticated the exact bytes, a failed local write
  // must never be treated as a lookup miss or a failed network submission.
  if (found) {
    const accepted = await transactionSigningIntentRepository.markBroadcastAccepted(record.id, leaseToken);
    return accepted ? reconcileAccepted(record) : false;
  }
  try {
    const snapshot = SigningIntentSnapshotSchema.safeParse(record.snapshot);
    if (!snapshot.success) return false;
    if (await withholdConfirmedCpfpChild(record, record.network, snapshot.data.transaction.inputs, leaseToken)) return false;
    await broadcastAuthenticatedRawTransaction({
      rawTx: record.broadcastRawTx,
      expectedTxid: record.broadcastTxid,
      network: record.network,
      replacement: typeof snapshot.data.transaction.replacementTxid === 'string',
      allowDefiniteRejection: false,
    });
  } catch (error) {
    // Once an earlier submission may have crossed the node boundary, even a
    // later preflight rejection (for example, "input already spent") is not
    // proof that the exact transaction was rejected. Never roll this state
    // back to ready; retain it for another lookup/reconciliation pass.
    await recordUncertainFailure(record.id, leaseToken, claim.record.broadcastAttemptCount, error);
    return false;
  }
  const accepted = await transactionSigningIntentRepository.markBroadcastAccepted(record.id, leaseToken);
  if (!accepted) return false;
  return reconcileAccepted(record);
};

/**
 * Lookup-only pass for a stalled intent (never re-broadcasts): if its txid is
 * now known to the node, move it to accepted and finish persistence.
 */
const lookupStalledIntent = async (record: {
  id: string;
  walletId: string;
  network: string;
  broadcastTxid: string | null;
  broadcastRawTx: string | null;
  broadcastMetadata: Prisma.JsonValue | null;
}, now: Date): Promise<boolean> => {
  if (!isBitcoinNetwork(record.network) || !record.broadcastTxid) return false;
  if (!await transactionSigningIntentRepository.claimStalledBroadcastLookup(record.id, now)) return false;
  try {
    authenticateNodeTransaction(record.broadcastTxid, await getTransactionDetails(record.broadcastTxid, record.network));
  } catch (lookupError) {
    log.debug('Stalled transaction lookup missed; leaving the intent stalled', {
      intentId: record.id,
      txid: record.broadcastTxid,
      error: getErrorMessage(lookupError),
    });
    return false;
  }
  const accepted = await transactionSigningIntentRepository.markStalledBroadcastAccepted(
    record.id,
    record.broadcastTxid,
    now,
  );
  return accepted ? reconcileAccepted(record) : false;
};

const lookupStalledIntentIsolated = async (
  record: Parameters<typeof lookupStalledIntent>[0],
  now: Date,
): Promise<void> => {
  try {
    await lookupStalledIntent(record, now);
  } catch (error) {
    log.error('Stalled signing intent lookup failed', {
      intentId: record.id,
      txid: record.broadcastTxid,
      error: getErrorMessage(error),
    });
    return;
  }
};

export const reconcileSigningIntentBroadcasts = async (
  now = new Date(),
  limit = 50,
): Promise<{ examined: number; completed: number }> => {
  const records = await transactionSigningIntentRepository.listBroadcastsForReconciliation(now, limit);
  let completed = 0;
  for (const record of records) {
    try {
      const done = record.broadcastState === 'accepted'
        ? await reconcileAccepted(record)
        : await reconcileUncertain(record, now);
      if (done) completed += 1;
    } catch (error) {
      const repeated = error instanceof MalformedAcceptedBroadcastError && reportedMalformedIntents.has(record.id);
      if (error instanceof MalformedAcceptedBroadcastError) reportedMalformedIntents.add(record.id);
      log[repeated ? 'debug' : 'error']('Signing intent broadcast reconciliation failed', {
        intentId: record.id,
        txid: record.broadcastTxid,
        error: getErrorMessage(error),
      });
      // An accepted row that keeps failing goes to the back of the next batch
      // (a no-op for any other state); a failed deferral only skips that.
      await transactionSigningIntentRepository.deferAcceptedReconciliation(record.id, now)
        .catch((deferError: unknown) => log.warn('Could not defer failed signing intent reconciliation', {
          intentId: record.id,
          error: getErrorMessage(deferError),
        }));
    }
  }
  const stalled = await transactionSigningIntentRepository.listStalledBroadcastsForLookup(now, limit);
  for (const record of stalled) {
    await lookupStalledIntentIsolated(record, now);
  }
  return { examined: records.length, completed };
};
