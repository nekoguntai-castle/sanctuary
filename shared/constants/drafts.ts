export const ACTIONABLE_DRAFT_STATUS_VALUES = ['unsigned', 'partial', 'signed'] as const;
export const BROADCASTED_DRAFT_STATUS = 'broadcasted';
export const DRAFT_LIFECYCLE_STATUS_VALUES = [
  ...ACTIONABLE_DRAFT_STATUS_VALUES,
  BROADCASTED_DRAFT_STATUS,
] as const;

/** Read-only payment progress. Signature and approval status remain independent. */
export const PENDING_PAYMENT_STAGES = ['checking', 'stalled', 'accepted'] as const;
export const DRAFT_PAYMENT_STAGES = [...PENDING_PAYMENT_STAGES, 'recorded', 'confirmed'] as const;
export const PENDING_PAYMENT_PAGE_SIZE = 20;
export type DraftPaymentStage = (typeof DRAFT_PAYMENT_STAGES)[number];

export type DraftStatus = typeof ACTIONABLE_DRAFT_STATUS_VALUES[number];
export type DraftLifecycleStatus = typeof DRAFT_LIFECYCLE_STATUS_VALUES[number];

/** A retained record may predate signing intents and have no payment stage. */
export function isSubmittedDraft(draft: { status: DraftLifecycleStatus; paymentStage?: DraftPaymentStage }): boolean {
  return draft.status === BROADCASTED_DRAFT_STATUS || draft.paymentStage !== undefined;
}

/**
 * Vault approval state of a draft (`draft_transactions.approvalStatus`).
 * `not_required` and `approved` permit broadcast; `pending` is waiting on
 * votes; `rejected`, `vetoed` and `expired` are terminal refusals.
 */
export const DRAFT_APPROVAL_STATUS_VALUES = [
  'not_required',
  'pending',
  'approved',
  'rejected',
  'vetoed',
  'expired',
] as const;

export type ApprovalStatus = typeof DRAFT_APPROVAL_STATUS_VALUES[number];

/** The approval states the broadcast route accepts. */
export const BROADCAST_APPROVED_STATUS_VALUES = [
  'not_required',
  'approved',
] as const satisfies readonly ApprovalStatus[];

/**
 * Whether a draft's approval state permits broadcast. This is the server's
 * broadcast gate and the client's "ready to broadcast" test. An absent or
 * unrecognised status is not approved; a caller that wants to treat a missing
 * status as `not_required` must say so at the call site.
 */
export function isBroadcastApproved(status: string | null | undefined): boolean {
  return (BROADCAST_APPROVED_STATUS_VALUES as readonly string[]).includes(status as string);
}

/**
 * Whether a draft is past its expiry. The boundary is inclusive: a draft is
 * expired from the exact instant of `expiresAt`, so spending and editing fail
 * closed at that instant. A draft without an expiry never expires. The server's
 * `liveDraftWhere` / `expiredDraftWhere` (draftRepository) are the query forms.
 */
export function isDraftExpired(
  draft: { expiresAt?: Date | null },
  now: Date = new Date(),
): boolean {
  return draft.expiresAt != null && draft.expiresAt.getTime() <= now.getTime();
}
