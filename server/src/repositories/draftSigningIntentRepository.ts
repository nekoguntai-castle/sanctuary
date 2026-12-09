/**
 * Draft Signing Intent Repository
 *
 * Resolves the draft linked to a server-issued signing intent within a wallet.
 * Applies no status filter on purpose: terminal (e.g., broadcasted) drafts must
 * remain resolvable for authenticated replay, and approval gating is the
 * caller's responsibility.
 */

import { ACTIONABLE_DRAFT_STATUS_VALUES, BROADCASTED_DRAFT_STATUS } from '@sanctuary/shared/constants/drafts';
import prisma from '../models/prisma';
import { RESOLVED_APPROVAL_STATUSES } from './approvalStatuses';
import type { DraftTransaction } from '../generated/prisma/client';

/**
 * Find the draft linked to a signing intent within a wallet.
 *
 * Deterministic: orders by createdAt then id so duplicate or parallel draft
 * creation for the same intent always resolves to the same row.
 */
export async function findDraftByWalletAndSigningIntent(
  walletId: string,
  signingIntentId: string
): Promise<DraftTransaction | null> {
  return prisma.draftTransaction.findFirst({
    where: { walletId, signingIntentId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

/**
 * Whether an actionable draft in the wallet still references the signing
 * intent at `now`: not terminal, not rejected/vetoed/approval-expired, and not
 * past its own expiry. A draft without an expiry (legacy) does not count.
 */
export async function hasLiveDraftForSigningIntent(
  walletId: string,
  signingIntentId: string,
  now: Date
): Promise<boolean> {
  const draft = await prisma.draftTransaction.findFirst({
    where: {
      walletId,
      signingIntentId,
      status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] },
      approvalStatus: { notIn: [...RESOLVED_APPROVAL_STATUSES] },
      // Same boundary as liveDraftWhere (draftRepository) but stricter on
      // purpose: a draft without an expiry does not hold a signing intent live.
      expiresAt: { gt: now },
    },
    select: { id: true },
  });
  return draft !== null;
}

/** The transaction client archiveDraftsForSigningIntent writes through. */
export type DraftArchiveDbClient = Pick<typeof prisma, 'draftTransaction' | 'draftUtxoLock'>;

/**
 * Archive every actionable draft bound to a signing intent whose broadcast the
 * node accepted, and release their UTXO locks. Looked up by intent, not by the
 * broadcast's draftId: a draft saved while the broadcast was in flight is not
 * named in the broadcast's metadata. Without a client the two writes run in
 * their own transaction. Returns the number of drafts archived.
 */
export async function archiveDraftsForSigningIntent(
  walletId: string,
  signingIntentId: string,
  client?: DraftArchiveDbClient
): Promise<number> {
  if (!client) {
    return prisma.$transaction(tx => archiveDraftsForSigningIntent(walletId, signingIntentId, tx));
  }
  await client.draftUtxoLock.deleteMany({ where: { draft: { walletId, signingIntentId } } });
  const archived = await client.draftTransaction.updateMany({
    where: { walletId, signingIntentId, status: { in: [...ACTIONABLE_DRAFT_STATUS_VALUES] } },
    data: { status: BROADCASTED_DRAFT_STATUS, updatedAt: new Date() },
  });
  return archived.count;
}

export const draftSigningIntentRepository = {
  findDraftByWalletAndSigningIntent,
  hasLiveDraftForSigningIntent,
  archiveDraftsForSigningIntent,
};

export default draftSigningIntentRepository;
