/**
 * Draft Service
 *
 * Stable facade for draft transaction management. Creation and update workflows
 * live in focused modules because they each own separate validation and side
 * effect boundaries.
 */

import { withPaymentStages, type DraftWithPaymentStage } from './bitcoin/signingIntent/broadcastStatus';
import { draftRepository } from '../repositories';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors';
import { createLogger } from '../utils/logger';
import { createDraft, dispatchDraftCreatedPostCommitNotifications, runDraftCreatedSideEffects } from './draftCreate';
import { updateDraft } from './draftUpdate';

export type { CreateDraftInput, UpdateDraftInput } from './draftTypes';
export { createDraft, dispatchDraftCreatedPostCommitNotifications, runDraftCreatedSideEffects, updateDraft };

const log = createLogger('DRAFT:SVC');

/**
 * Get all drafts for a wallet.
 *
 * Access control: handled by requireWalletAccess('view') middleware at route level.
 */
export async function getDraftsForWallet(
  walletId: string
): Promise<DraftWithPaymentStage[]> {
  return withPaymentStages(walletId, await draftRepository.findByWalletId(walletId));
}

/**
 * Get a specific draft.
 *
 * Access control: handled by requireWalletAccess('view') middleware at route level.
 */
export async function getDraft(
  walletId: string,
  draftId: string
): Promise<DraftWithPaymentStage> {
  const draft = await draftRepository.findByIdInWallet(draftId, walletId);
  if (!draft) {
    throw new NotFoundError('Draft not found');
  }

  const [result] = await withPaymentStages(walletId, [draft]);
  return result;
}

/** A broadcasted draft is a retained record: its approval history and signing-intent replay read it. */
const retainedDraftConflict = (): ConflictError =>
  new ConflictError('Broadcasted drafts are retained and cannot be deleted', undefined, {
    reason: 'draft_retained',
  });

/**
 * Delete an actionable draft transaction.
 *
 * Access control: wallet-level view access handled by requireWalletAccess('view') middleware.
 * Additional authorization (creator or owner only) checked here as business logic.
 *
 * @param walletRole - caller's role from middleware (req.walletRole)
 */
export async function deleteDraft(
  walletId: string,
  draftId: string,
  userId: string,
  walletRole: string | null | undefined
): Promise<void> {
  const existingDraft = await draftRepository.findByIdInWallet(draftId, walletId);
  if (!existingDraft) {
    throw new NotFoundError('Draft not found');
  }

  if (existingDraft.userId !== userId && walletRole !== 'owner') {
    throw new ForbiddenError('Only the creator or wallet owner can delete drafts');
  }

  // The status guard is inside the DELETE, so a broadcast that archives the
  // draft after the read above still keeps it. Nothing deleted and no row left
  // means a concurrent delete won: that is a 404, not a retained draft.
  if (!await draftRepository.removeActionable(draftId, walletId)) {
    if (!await draftRepository.findByIdInWallet(draftId, walletId)) {
      throw new NotFoundError('Draft not found');
    }
    throw retainedDraftConflict();
  }

  log.info('Deleted draft', { draftId, walletId, userId });
}

/**
 * Delete expired drafts (called by maintenance service).
 */
export async function deleteExpiredDrafts(): Promise<number> {
  const count = await draftRepository.deleteExpired();
  if (count > 0) {
    log.info('Deleted expired drafts', { count });
  }
  return count;
}

export const draftService = {
  getDraftsForWallet,
  getDraft,
  createDraft,
  dispatchDraftCreatedPostCommitNotifications,
  runDraftCreatedSideEffects,
  updateDraft,
  deleteDraft,
  deleteExpiredDrafts,
};

export default draftService;
