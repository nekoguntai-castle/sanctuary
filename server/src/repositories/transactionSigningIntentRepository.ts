import { Prisma } from '../generated/prisma/client';
import type { TransactionSigningIntent } from '../generated/prisma/client';
import prisma from '../models/prisma';

export interface CreateTransactionSigningIntentRecord {
  walletId: string;
  createdByUserId: string;
  network: string;
  source: string;
  snapshotVersion: number;
  snapshot: Prisma.InputJsonValue;
  signingContext?: Prisma.InputJsonValue;
  snapshotDigest: string;
  unsignedPsbtBase64: string;
  unsignedPsbtSha256: string;
  expiresAt: Date;
  supersedesIntentId?: string;
}

/**
 * Node-answered re-broadcast attempts after which an intent is marked held
 * with `broadcastHoldReason = 'stalled'`. Attempts that never got a node
 * answer give their increment back, so only node-answered attempts count.
 */
export const MAX_RECONCILE_ATTEMPTS = 60;

export type BroadcastHoldReason = 'stalled' | 'withheld';

export interface BroadcastClaimInput {
  id: string;
  digest: string;
  txid: string;
  rawTx: string;
  metadata: Prisma.InputJsonValue;
  leaseToken: string;
  now: Date;
  leaseExpiresAt: Date;
  /** User broadcasts may resume a `stalled` intent; the reconciler must not (default false). */
  allowStalled?: boolean;
  /**
   * Skip the `ready` step: only an `unknown` or expired-`claimed` attempt may be
   * resumed. A retry that reuses reservations held by an earlier attempt must not
   * start a fresh broadcast if that attempt was released back to `ready`.
   */
  resumeOnly?: boolean;
  /**
   * Never resume an attempt whose metadata already holds policy reservations:
   * this claim would overwrite them with its own, leaving the earlier ones
   * counted forever. Such an attempt is reported `busy`; the caller's retry
   * reuses its reservations under `resumeOnly`.
   */
  keepHeldReservations?: boolean;
}

/** Which state a successful claim came from; only a first (`ready`) claim may be rolled back. */
export type BroadcastPriorState = 'ready' | 'resumed' | 'stalled';

export type BroadcastClaimResult =
  | { status: 'claimed'; record: TransactionSigningIntent; priorState: BroadcastPriorState }
  | { status: 'accepted' | 'complete' | 'busy' | 'conflict' };

/** Error messages `create` and `restorePayjoinOriginal` throw to roll their transaction back. */
export const SIGNING_INTENT_SUPERSESSION_CONFLICT = 'SIGNING_INTENT_SUPERSESSION_CONFLICT';
export const SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND = 'SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND';
export const PAYJOIN_ORIGINAL_RESTORE_CONFLICT = 'PAYJOIN_ORIGINAL_RESTORE_CONFLICT';

export type SigningIntentCreateDbClient = Pick<typeof prisma, 'transactionSigningIntent' | 'draftTransaction'>;

const persistSigningIntentRow = async (
  tx: SigningIntentCreateDbClient,
  data: CreateTransactionSigningIntentRecord,
): Promise<TransactionSigningIntent> => {
  const created = await tx.transactionSigningIntent.create({
    data: {
      walletId: data.walletId,
      createdByUserId: data.createdByUserId,
      network: data.network,
      source: data.source,
      snapshotVersion: data.snapshotVersion,
      snapshot: data.snapshot,
      signingContext: data.signingContext ?? Prisma.DbNull,
      snapshotDigest: data.snapshotDigest,
      unsignedPsbtBase64: data.unsignedPsbtBase64,
      unsignedPsbtSha256: data.unsignedPsbtSha256,
      parentIntentId: data.supersedesIntentId ?? null,
      expiresAt: data.expiresAt,
    },
  });

  if (data.supersedesIntentId) {
    const update = await tx.transactionSigningIntent.updateMany({
      where: {
        id: data.supersedesIntentId,
        walletId: data.walletId,
        supersededById: null,
        consumedAt: null,
        broadcastState: 'ready',
      },
      data: { supersededById: created.id },
    });
    if (update.count !== 1) {
      throw new Error(SIGNING_INTENT_SUPERSESSION_CONFLICT);
    }
    // C-D9: a draft-bound intent is never superseded. Callers check first. Draft
    // creation row-locks the same intent (lockDraftableIntent) in the
    // transaction that inserts the draft, so the update above waits for a
    // draft transaction that locked first, and this re-read (a fresh READ
    // COMMITTED snapshot) then sees its committed draft and rolls back. A
    // draft transaction that locks second finds supersededById set and aborts.
    const boundDraft = await tx.draftTransaction.findFirst({
      where: { walletId: data.walletId, signingIntentId: data.supersedesIntentId },
      select: { id: true },
    });
    if (boundDraft) throw new Error(SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND);
  }
  return created;
};

export const create = async (
  data: CreateTransactionSigningIntentRecord,
  client?: SigningIntentCreateDbClient,
): Promise<TransactionSigningIntent> => (
  client
    ? persistSigningIntentRow(client, data)
    : prisma.$transaction(tx => persistSigningIntentRow(tx, data))
);

export const findById = (
  id: string,
  client?: SigningIntentDraftLockDbClient,
): Promise<TransactionSigningIntent | null> =>
  (client ?? prisma).transactionSigningIntent.findUnique({ where: { id } });

/** The payjoin replacement minted from an original intent, if any (active or parked). */
export const findPayjoinReplacementFor = (
  walletId: string,
  intentId: string,
  client?: SigningIntentDraftLockDbClient,
) =>
  (client ?? prisma).transactionSigningIntent.findFirst({
    where: { walletId, parentIntentId: intentId, source: 'payjoin' },
    select: { id: true },
  });

/** Whether a non-payjoin intent has already been disclosed to a payjoin receiver. */
export const isPayjoinDisclosed = async (
  intentId: string,
  walletId: string,
  client?: SigningIntentDraftLockDbClient,
): Promise<boolean> => {
  const disclosed = await (client ?? prisma).transactionSigningIntent.findFirst({
    where: { id: intentId, walletId, payjoinDisclosedAt: { not: null } },
    select: { id: true },
  });
  return disclosed !== null;
};

/**
 * Durably record that a signed original is about to be posted to a payjoin
 * receiver. Serializes against concurrent `lockDraftableIntent` via the same
 * intent row lock and re-reads bound drafts after locking (C-D9), so a draft
 * cannot be bound during the receiver HTTP round-trip.
 */
export const markPayjoinDisclosed = async (
  intentId: string,
  walletId: string,
  digest: string,
  now = new Date(),
): Promise<void> => prisma.$transaction(async tx => {
  const updated = await tx.transactionSigningIntent.updateMany({
    where: {
      id: intentId,
      walletId,
      snapshotDigest: digest,
      supersededById: null,
      payjoinParkedAt: null,
      consumedAt: null,
      broadcastState: 'ready',
      source: { not: 'payjoin' },
    },
    data: { payjoinDisclosedAt: now },
  });
  if (updated.count !== 1) {
    throw new Error(SIGNING_INTENT_SUPERSESSION_CONFLICT);
  }
  const boundDraft = await tx.draftTransaction.findFirst({
    where: { walletId, signingIntentId: intentId },
    select: { id: true },
  });
  if (boundDraft) throw new Error(SIGNING_INTENT_SUPERSESSION_DRAFT_BOUND);
});

/** The transaction client lockDraftableIntent locks through (the draft insert's own). */
export type SigningIntentDraftLockDbClient = Pick<typeof prisma, 'transactionSigningIntent'>;

/** An intent nobody has claimed for broadcast or consumed yet. */
const BROADCAST_NOT_STARTED = { consumedAt: null, broadcastState: 'ready' } as const;

/**
 * Row-lock an intent a draft is about to bind, inside the transaction that
 * inserts the draft. Matches only a current (not superseded, not parked, not
 * payjoin-disclosed), non-payjoin intent of the wallet whose broadcast has not
 * started; the self-assignment of supersededById takes the row lock `create`,
 * `markPayjoinDisclosed`, and `claimBroadcast` take, so writers serialize
 * (C-D9). Also re-checks under the row lock that no payjoin replacement was
 * minted from this intent. Returns false when nothing matched or a payjoin
 * replacement exists.
 */
export const lockDraftableIntent = async (
  intentId: string,
  walletId: string,
  client: SigningIntentDraftLockDbClient,
): Promise<boolean> => {
  const locked = await client.transactionSigningIntent.updateMany({
    where: {
      id: intentId,
      walletId,
      supersededById: null,
      payjoinDisclosedAt: null,
      payjoinParkedAt: null,
      source: { not: 'payjoin' },
      ...BROADCAST_NOT_STARTED,
    },
    data: { supersededById: null },
  });
  if (locked.count !== 1) return false;
  const replacement = await findPayjoinReplacementFor(walletId, intentId, client);
  return replacement === null;
};

/** Whether a current intent's broadcast is claimed, uncertain, accepted or complete (why a draft lock failed). */
export const hasStartedBroadcast = async (
  intentId: string,
  walletId: string,
  client: SigningIntentDraftLockDbClient,
): Promise<boolean> => {
  const started = await client.transactionSigningIntent.findFirst({
    where: {
      id: intentId,
      walletId,
      supersededById: null,
      NOT: BROADCAST_NOT_STARTED,
    },
    select: { id: true },
  });
  return started !== null;
};

export type PayjoinOriginalRestoreResult =
  | 'restored'
  | 'not_superseded'
  | 'in_flight'
  | 'not_found'
  | 'not_payjoin';

/**
 * Make a signed original broadcastable again by parking its payjoin
 * replacement via `payjoinParkedAt` (keeping `supersededById` strictly forward
 * and lineage in `parentIntentId`). The replacement must still be an untouched
 * `ready` row: a claimed, unknown, accepted or consumed proposal is `in_flight`.
 * `claimBroadcast` and the park both condition on `payjoinParkedAt: null` and
 * `ready` state, so at most one of {proposal broadcast, original restoration}
 * wins.
 */
export const restorePayjoinOriginal = async (
  originalId: string,
  walletId: string,
  digest: string,
  now = new Date(),
): Promise<PayjoinOriginalRestoreResult> => prisma.$transaction(async tx => {
  const original = await tx.transactionSigningIntent.findFirst({
    where: { id: originalId, walletId, snapshotDigest: digest, consumedAt: null },
    select: { supersededById: true },
  });
  if (!original) return 'not_found';
  const replacementId = original.supersededById;
  if (!replacementId) return 'not_superseded';
  const replacement = await tx.transactionSigningIntent.findUnique({
    where: { id: replacementId },
    select: { source: true, walletId: true },
  });
  if (!replacement || replacement.source !== 'payjoin' || replacement.walletId !== walletId) return 'not_payjoin';
  const parked = await tx.transactionSigningIntent.updateMany({
    where: {
      id: replacementId,
      walletId,
      source: 'payjoin',
      supersededById: null,
      payjoinParkedAt: null,
      consumedAt: null,
      broadcastState: 'ready',
      broadcastTxid: null,
    },
    data: { payjoinParkedAt: now },
  });
  if (parked.count !== 1) {
    // A concurrent release that already parked the replacement is not a conflict.
    const current = await tx.transactionSigningIntent.findUnique({
      where: { id: replacementId },
      select: { payjoinParkedAt: true },
    });
    return current?.payjoinParkedAt ? 'not_superseded' : 'in_flight';
  }
  const restored = await tx.transactionSigningIntent.updateMany({
    where: { id: originalId, supersededById: replacementId, consumedAt: null },
    data: { supersededById: null },
  });
  if (restored.count !== 1) throw new Error(PAYJOIN_ORIGINAL_RESTORE_CONFLICT);
  return 'restored';
});

const claimStateConditions = (
  input: BroadcastClaimInput,
): Array<[BroadcastPriorState, Prisma.TransactionSigningIntentWhereInput]> => {
  const sameArtifact = { broadcastTxid: input.txid, broadcastRawTx: input.rawTx };
  const steps: Array<[BroadcastPriorState, Prisma.TransactionSigningIntentWhereInput]> = [];
  if (!input.resumeOnly) steps.push(['ready', { broadcastState: 'ready' }]);
  steps.push(['resumed', {
    OR: [
      {
        broadcastState: 'claimed',
        ...sameArtifact,
        broadcastLeaseExpiresAt: { lte: input.now },
      },
      { broadcastState: 'unknown', ...sameArtifact, broadcastHoldReason: null },
    ],
  }]);
  if (input.allowStalled) {
    steps.push(['stalled', {
      broadcastState: 'unknown', ...sameArtifact, broadcastHoldReason: { not: null },
    }]);
  }
  return steps;
};

/**
 * A no-external-output attempt (consolidation, CPFP child) persists
 * `policyReservations: []`: nothing is held, so nothing can be overwritten and
 * the attempt may be resumed like a legacy one.
 */
const holdsPolicyReservations = (metadata: Prisma.JsonValue | null | undefined): boolean =>
  typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
  && Array.isArray(metadata.policyReservations) && metadata.policyReservations.length > 0;

/**
 * Claim steps for a `keepHeldReservations` claim: an attempt holding
 * reservations may only be claimed from `ready`, and any other resume is a
 * compare-and-swap on the metadata just inspected, so reservations persisted
 * by a concurrent claim in between are never overwritten.
 */
const guardHeldReservations = async (
  tx: Pick<typeof prisma, 'transactionSigningIntent'>,
  input: BroadcastClaimInput,
  steps: Array<[BroadcastPriorState, Prisma.TransactionSigningIntentWhereInput]>,
): Promise<Array<[BroadcastPriorState, Prisma.TransactionSigningIntentWhereInput]>> => {
  if (!input.keepHeldReservations) return steps;
  const current = await tx.transactionSigningIntent.findUnique({
    where: { id: input.id },
    select: { broadcastMetadata: true },
  });
  const stored = current?.broadcastMetadata ?? null;
  if (holdsPolicyReservations(stored)) return steps.filter(([priorState]) => priorState === 'ready');
  const broadcastMetadata = stored === null
    ? { equals: Prisma.AnyNull }
    : { equals: stored as Prisma.InputJsonValue };
  return steps.map(([priorState, condition]) => (
    priorState === 'ready' ? [priorState, condition] : [priorState, { ...condition, broadcastMetadata }]
  ));
};

export const claimBroadcast = async (input: BroadcastClaimInput): Promise<BroadcastClaimResult> =>
  prisma.$transaction(async tx => {
    const data = {
      broadcastState: 'claimed',
      broadcastHoldReason: null,
      broadcastTxid: input.txid,
      broadcastRawTx: input.rawTx,
      broadcastMetadata: input.metadata,
      broadcastLeaseToken: input.leaseToken,
      broadcastLeaseExpiresAt: input.leaseExpiresAt,
      broadcastAttemptCount: { increment: 1 },
      broadcastLastAttemptAt: input.now,
      broadcastLastError: null,
    };
    for (const [priorState, condition] of await guardHeldReservations(tx, input, claimStateConditions(input))) {
      const updated = await tx.transactionSigningIntent.updateMany({
        where: {
          id: input.id,
          snapshotDigest: input.digest,
          supersededById: null,
          payjoinParkedAt: null,
          consumedAt: null,
          ...condition,
        },
        data,
      });
      if (updated.count === 1) {
        return {
          status: 'claimed',
          priorState,
          record: await tx.transactionSigningIntent.findUniqueOrThrow({ where: { id: input.id } }),
        };
      }
    }
    const current = await tx.transactionSigningIntent.findUnique({ where: { id: input.id } });
    if (!current
      || current.snapshotDigest !== input.digest
      || current.broadcastTxid !== input.txid
      || (current.broadcastRawTx !== null && current.broadcastRawTx !== input.rawTx)) {
      return { status: 'conflict' };
    }
    if (current.broadcastState === 'complete') return { status: 'complete' };
    if (current.broadcastState === 'accepted' || current.consumedAt) return { status: 'accepted' };
    return { status: 'busy' };
  });

const transitionClaim = async (
  id: string,
  leaseToken: string,
  data: Prisma.TransactionSigningIntentUpdateManyMutationInput,
  extraWhere: Prisma.TransactionSigningIntentWhereInput = {},
): Promise<boolean> => {
  const result = await prisma.transactionSigningIntent.updateMany({
    where: { id, broadcastState: 'claimed', broadcastLeaseToken: leaseToken, ...extraWhere },
    data,
  });
  return result.count === 1;
};

/** Releases a claim to `unknown` (lease dropped, hold cleared, error recorded). */
const releaseToUnknown = (error: string): Prisma.TransactionSigningIntentUpdateManyMutationInput => ({
  broadcastState: 'unknown',
  broadcastHoldReason: null,
  broadcastLeaseToken: null,
  broadcastLeaseExpiresAt: null,
  broadcastLastError: error,
});

export const markBroadcastUnknown = (
  id: string,
  leaseToken: string,
  error: string,
  options: { countAttempt?: boolean } = {},
): Promise<boolean> => transitionClaim(id, leaseToken, {
  ...releaseToUnknown(error),
  // Give back the claim's increment when the node never answered, so an outage cannot advance the cap.
  ...(options.countAttempt === false ? { broadcastAttemptCount: { decrement: 1 } } : {}),
});

/**
 * Stop rebroadcasting once an `unknown` intent reaches `MAX_RECONCILE_ATTEMPTS`.
 * Raw transaction and txid are kept for lookups and a user-initiated retry.
 * The cap guard keeps `stalled` well defined: below it the transition is refused
 * and the lease simply expires.
 */
export const markBroadcastStalled = (
  id: string,
  leaseToken: string,
  error: string,
): Promise<boolean> => transitionClaim(
  id,
  leaseToken,
  { ...releaseToUnknown(error), broadcastHoldReason: 'stalled' },
  { broadcastAttemptCount: { gte: MAX_RECONCILE_ATTEMPTS } },
);

/**
 * Stop rebroadcasting below the attempt cap without mutating
 * `broadcastAttemptCount`: records `broadcastHoldReason = 'withheld'` so the
 * intent joins the lookup-only set while preserving true attempt counts. For a
 * re-submission that must not happen at all (a CPFP child whose parent is
 * mined). A lookup that later finds the txid still accepts it, and a
 * user-initiated retry re-runs the broadcast route's pre-network checks.
 */
export const markBroadcastWithheld = (
  id: string,
  leaseToken: string,
  error: string,
): Promise<boolean> => transitionClaim(id, leaseToken, {
  ...releaseToUnknown(error),
  broadcastHoldReason: 'withheld',
});

export const releaseRejectedBroadcast = (
  id: string,
  leaseToken: string,
  error: string,
): Promise<boolean> => transitionClaim(id, leaseToken, {
  broadcastState: 'ready',
  broadcastHoldReason: null,
  broadcastTxid: null,
  broadcastRawTx: null,
  broadcastMetadata: Prisma.DbNull,
  broadcastLeaseToken: null,
  broadcastLeaseExpiresAt: null,
  broadcastLastError: error,
});

export const markBroadcastAccepted = (
  id: string,
  leaseToken: string,
  now = new Date(),
): Promise<boolean> => transitionClaim(id, leaseToken, {
  broadcastState: 'accepted',
  broadcastHoldReason: null,
  broadcastLeaseToken: null,
  broadcastLeaseExpiresAt: null,
  broadcastAcceptedAt: now,
  consumedAt: now,
  broadcastLastError: null,
});

export const markBroadcastComplete = async (id: string, txid: string): Promise<boolean> => {
  const result = await prisma.transactionSigningIntent.updateMany({
    where: { id, broadcastTxid: txid, broadcastState: 'accepted' },
    data: { broadcastState: 'complete', broadcastCompletedAt: new Date() },
  });
  return result.count === 1;
};

const STALLED_LOOKUP_INTERVAL_MS = 60 * 60 * 1000;

const stalledLookupCutoff = (now: Date): Date => new Date(now.getTime() - STALLED_LOOKUP_INTERVAL_MS);

const stalledWhere = { broadcastState: 'unknown', broadcastHoldReason: { not: null } } as const;

/** Stalled or withheld intents whose last attempt/lookup is at least an hour old. */
export const listStalledBroadcastsForLookup = (now: Date, limit = 50) =>
  prisma.transactionSigningIntent.findMany({
    where: {
      ...stalledWhere,
      broadcastRawTx: { not: null },
      broadcastMetadata: { not: Prisma.DbNull },
      broadcastLastAttemptAt: { lte: stalledLookupCutoff(now) },
    },
    orderBy: [{ broadcastLastAttemptAt: 'asc' }, { id: 'asc' }],
    take: limit,
  });

/** Record a lookup on a stalled/withheld intent; false when another worker already did within the interval. */
export const claimStalledBroadcastLookup = async (id: string, now: Date): Promise<boolean> => {
  const result = await prisma.transactionSigningIntent.updateMany({
    where: { id, ...stalledWhere, broadcastLastAttemptAt: { lte: stalledLookupCutoff(now) } },
    data: { broadcastLastAttemptAt: now },
  });
  return result.count === 1;
};

/** Lease-free stalled/withheld -> accepted transition (same fields as markBroadcastAccepted). */
export const markStalledBroadcastAccepted = async (
  id: string,
  txid: string,
  now = new Date(),
): Promise<boolean> => {
  const result = await prisma.transactionSigningIntent.updateMany({
    where: { id, ...stalledWhere, broadcastTxid: txid },
    data: {
      broadcastState: 'accepted',
      broadcastHoldReason: null,
      broadcastLeaseToken: null,
      broadcastLeaseExpiresAt: null,
      broadcastAcceptedAt: now,
      consumedAt: now,
      broadcastLastError: null,
    },
  });
  return result.count === 1;
};

export const listBroadcastsForReconciliation = (now: Date, limit = 50) =>
  prisma.transactionSigningIntent.findMany({
    where: {
      broadcastRawTx: { not: null },
      broadcastMetadata: { not: Prisma.DbNull },
      OR: [
        { broadcastState: 'unknown', broadcastHoldReason: null },
        { broadcastState: 'accepted' },
        { broadcastState: 'claimed', broadcastLeaseExpiresAt: { lte: now } },
      ],
    },
    orderBy: [{ broadcastLastAttemptAt: 'asc' }, { id: 'asc' }],
    take: limit,
  });

/**
 * Move an accepted intent whose persistence failed to the back of the
 * reconciliation order, so rows that keep failing cannot starve the batch.
 */
export const deferAcceptedReconciliation = (id: string, now: Date) =>
  prisma.transactionSigningIntent.updateMany({
    where: { id, broadcastState: 'accepted' },
    data: { broadcastLastAttemptAt: now },
  });

/** Read only the fields required for wallet recovery. Never return signing material. */
export const listUnresolvedBroadcasts = (walletId: string, take: number, before?: { createdAt: Date; id: string }) =>
  prisma.transactionSigningIntent.findMany({
    where: {
      walletId,
      ...(before && { OR: [
        { createdAt: { lt: before.createdAt } },
        { createdAt: before.createdAt, id: { lt: before.id } },
      ] }),
      broadcastState: { in: ['accepted', 'claimed', 'unknown'] },
      broadcastTxid: { not: null },
    },
    select: {
      id: true, createdAt: true, broadcastTxid: true, broadcastState: true, broadcastHoldReason: true,
      broadcastAttemptCount: true, broadcastLastAttemptAt: true, broadcastAcceptedAt: true,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
  });

/** Two bounded-field reads for a draft page. Never fetch PSBTs or raw transaction bytes. */
export async function readDraftBroadcasts(walletId: string, ids: string[]) {
  const intents = await prisma.transactionSigningIntent.findMany({
    where: { walletId, id: { in: ids }, broadcastState: { not: 'ready' } },
    select: {
      id: true, broadcastState: true, broadcastHoldReason: true, broadcastAttemptCount: true, broadcastTxid: true,
    },
  });
  const txids = intents.flatMap(intent =>
    intent.broadcastState === 'complete' && intent.broadcastTxid ? [intent.broadcastTxid] : []);
  const confirmed = txids.length ? await prisma.transaction.findMany({
    where: { walletId, txid: { in: txids }, confirmations: { gt: 0 } },
    select: { txid: true },
  }) : [];
  return { intents, confirmed: new Set(confirmed.map(row => row.txid)) };
}

export const transactionSigningIntentRepository = {
  create,
  findById,
  findPayjoinReplacementFor,
  isPayjoinDisclosed,
  markPayjoinDisclosed,
  lockDraftableIntent,
  hasStartedBroadcast,
  restorePayjoinOriginal,
  claimBroadcast,
  markBroadcastUnknown,
  markBroadcastStalled,
  markBroadcastWithheld,
  releaseRejectedBroadcast,
  markBroadcastAccepted,
  markBroadcastComplete,
  listBroadcastsForReconciliation,
  listStalledBroadcastsForLookup,
  claimStalledBroadcastLookup,
  markStalledBroadcastAccepted,
  deferAcceptedReconciliation,
};

export default transactionSigningIntentRepository;
