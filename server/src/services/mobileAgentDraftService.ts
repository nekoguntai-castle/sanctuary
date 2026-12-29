/**
 * Mobile Agent Draft Service
 *
 * Mobile review foundation for agent-submitted funding drafts. This service
 * does not introduce an automatic approval path: human approval is represented
 * by either an audited review decision or a signed PSBT submitted through the
 * same draft update path used by web signing.
 */

import { draftLockRepository, draftRepository, type MobileAgentDraftRecord } from '../repositories';
import { draftService } from './draftService';
import { mobilePermissionService } from './mobilePermissions';
import { approvalService } from './vaultPolicy/approvalService';
import { hasUserVoted, isSelfApprovalBlocked } from './vaultPolicy/approvalVoteGuards';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors';
import type { DraftStatus } from '../repositories/draftRepository';
import type { MobileAction } from './mobilePermissions';

type MobilePermissionMap = Record<MobileAction, boolean>;
type DraftApprovalRequest = Awaited<ReturnType<typeof approvalService.getApprovalsForDraft>>[number];
type VoteRefusal = 'self_approval' | 'not_eligible' | 'expired' | 'none_pending';

export interface MobileAgentDraftReview {
  id: string;
  walletId: string;
  wallet: {
    id: string;
    name: string;
    type: string;
    network: string;
  };
  agentId: string;
  agentOperationalWalletId: string | null;
  recipient: string;
  amountSats: string;
  feeSats: string;
  feeRate: number;
  status: string;
  approvalStatus: string;
  label: string | null;
  memo: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  summary: {
    inputs: unknown;
    outputs: unknown;
    selectedUtxoIds: string[];
    totalInputSats: string;
    totalOutputSats: string;
    changeAmountSats: string;
    changeAddress: string | null;
    effectiveAmountSats: string;
    inputPaths: string[];
  };
  signing: {
    canSign: boolean;
    signedDeviceIds: string[];
    signatureEndpoint: string;
    signedPsbtUploadSupported: boolean;
    supportedSignerRequired: boolean;
  };
  review: {
    canApprove: boolean;
    canReject: boolean;
    canComment: boolean;
    approveEndpoint: string;
    rejectEndpoint: string;
    commentEndpoint: string;
  };
  deepLink: {
    scheme: string;
    webPath: string;
    apiPath: string;
    notificationPayload: {
      type: 'agent_funding_draft';
      walletId: string;
      draftId: string;
      agentId: string;
    };
  };
}

export interface MobileAgentDraftDecisionResponse {
  draft: MobileAgentDraftReview;
  decision: 'approve' | 'comment' | 'reject';
  comment: string | null;
  nextAction: 'sign' | 'none';
}

export interface MobileAgentDraftSignatureInput {
  signedPsbtBase64: string;
  signedDeviceId: string;
  /** @deprecated Ignored: the server derives draft status from the verified signatures. */
  status?: DraftStatus;
}

interface ReviewContext {
  draft: MobileAgentDraftRecord;
  permissions: MobilePermissionMap;
  review: MobileAgentDraftReview;
}

function toSatsString(value: bigint | number): string {
  return value.toString();
}

function normalizeJson(value: unknown): unknown {
  return value ?? null;
}

function buildEndpoint(draftId: string, suffix = ''): string {
  return `/api/v1/mobile/agent-funding-drafts/${draftId}${suffix}`;
}

function canReview(permissions: MobilePermissionMap): boolean {
  return permissions.approveTransaction || permissions.signPsbt;
}

function buildReview(
  draft: MobileAgentDraftRecord,
  permissions: MobilePermissionMap
): MobileAgentDraftReview {
  const agentId = draft.agentId;
  if (!agentId) {
    throw new NotFoundError('Agent funding draft not found');
  }

  const canSign = permissions.signPsbt;
  const canApproveOrReject = canReview(permissions);

  return {
    id: draft.id,
    walletId: draft.walletId,
    wallet: {
      id: draft.wallet.id,
      name: draft.wallet.name,
      type: draft.wallet.type,
      network: draft.wallet.network,
    },
    agentId,
    agentOperationalWalletId: draft.agentOperationalWalletId,
    recipient: draft.recipient,
    amountSats: toSatsString(draft.amount),
    feeSats: toSatsString(draft.fee),
    feeRate: draft.feeRate,
    status: draft.status,
    approvalStatus: draft.approvalStatus,
    label: draft.label,
    memo: draft.memo,
    createdAt: draft.createdAt.toISOString(),
    updatedAt: draft.updatedAt.toISOString(),
    expiresAt: draft.expiresAt?.toISOString() ?? null,
    summary: {
      inputs: normalizeJson(draft.inputs),
      outputs: normalizeJson(draft.outputs),
      selectedUtxoIds: draft.selectedUtxoIds,
      totalInputSats: toSatsString(draft.totalInput),
      totalOutputSats: toSatsString(draft.totalOutput),
      changeAmountSats: toSatsString(draft.changeAmount),
      changeAddress: draft.changeAddress,
      effectiveAmountSats: toSatsString(draft.effectiveAmount),
      inputPaths: draft.inputPaths,
    },
    signing: {
      canSign,
      signedDeviceIds: draft.signedDeviceIds,
      signatureEndpoint: buildEndpoint(draft.id, '/signature'),
      signedPsbtUploadSupported: canSign,
      supportedSignerRequired: true,
    },
    review: {
      canApprove: canApproveOrReject,
      // Rejecting casts a vote in the approval workflow, which needs the
      // approve capability; signing alone does not grant a veto.
      canReject: permissions.approveTransaction,
      canComment: canApproveOrReject,
      approveEndpoint: buildEndpoint(draft.id, '/approve'),
      rejectEndpoint: buildEndpoint(draft.id, '/reject'),
      commentEndpoint: buildEndpoint(draft.id, '/comment'),
    },
    deepLink: {
      scheme: `sanctuary://agent-funding-drafts/${draft.id}`,
      webPath: `/wallets/${draft.walletId}/drafts/${draft.id}?source=agent-funding`,
      apiPath: buildEndpoint(draft.id),
      notificationPayload: {
        type: 'agent_funding_draft',
        walletId: draft.walletId,
        draftId: draft.id,
        agentId,
      },
    },
  };
}

async function buildReviewContext(
  userId: string,
  draft: MobileAgentDraftRecord
): Promise<ReviewContext> {
  const effective = await mobilePermissionService.getEffectivePermissions(draft.walletId, userId);
  const permissions = effective.permissions;
  const review = buildReview(draft, permissions);
  return { draft, permissions, review };
}

function assertCanView(permissions: MobilePermissionMap): void {
  if (!permissions.viewTransactions) {
    throw new ForbiddenError('Mobile access denied for agent funding drafts');
  }
}

function assertCanReview(permissions: MobilePermissionMap): void {
  if (!canReview(permissions)) {
    throw new ForbiddenError('Mobile access denied for agent funding draft review');
  }
}

function assertCanReject(permissions: MobilePermissionMap): void {
  if (!permissions.approveTransaction) {
    throw new ForbiddenError('Mobile access denied for agent funding draft rejection');
  }
}

function assertCanSign(permissions: MobilePermissionMap): void {
  if (!permissions.signPsbt) {
    throw new ForbiddenError('Mobile access denied for agent funding draft signing');
  }
}

async function getPendingReviewContext(userId: string, draftId: string): Promise<ReviewContext> {
  const draft = await draftRepository.findPendingAgentDraftByIdForUser(userId, draftId);
  if (!draft) {
    throw new NotFoundError('Agent funding draft not found');
  }

  const context = await buildReviewContext(userId, draft);
  assertCanView(context.permissions);
  return context;
}

async function getReviewContext(userId: string, draftId: string): Promise<ReviewContext> {
  const draft = await draftRepository.findAgentDraftByIdForUser(userId, draftId);
  if (!draft) {
    throw new NotFoundError('Agent funding draft not found');
  }

  const context = await buildReviewContext(userId, draft);
  assertCanView(context.permissions);
  return context;
}

export async function listPendingAgentFundingDrafts(
  userId: string,
  limit: number
): Promise<MobileAgentDraftReview[]> {
  const drafts = await draftRepository.findPendingAgentDraftsForUser(userId, limit);
  const permissionsByWalletId = new Map<string, Promise<MobilePermissionMap | null>>();

  const getWalletPermissions = (walletId: string): Promise<MobilePermissionMap | null> => {
    const cached = permissionsByWalletId.get(walletId);
    if (cached) return cached;
    const promise = mobilePermissionService
      .getEffectivePermissions(walletId, userId)
      .then((effective) => effective.permissions)
      .catch((error) => {
        if (error instanceof ForbiddenError) {
          return null;
        }
        throw error;
      });
    permissionsByWalletId.set(walletId, promise);
    return promise;
  };

  const reviews = await Promise.all(
    drafts.map(async (draft) => {
      const permissions = await getWalletPermissions(draft.walletId);
      if (!permissions || !permissions.viewTransactions) {
        return null;
      }
      return buildReview(draft, permissions);
    })
  );

  return reviews.filter((review): review is MobileAgentDraftReview => review !== null);
}

export async function getAgentFundingDraftForReview(
  userId: string,
  draftId: string
): Promise<MobileAgentDraftReview> {
  const context = await getPendingReviewContext(userId, draftId);
  return context.review;
}

export async function approveAgentFundingDraft(
  userId: string,
  draftId: string,
  comment?: string
): Promise<MobileAgentDraftDecisionResponse> {
  const context = await getPendingReviewContext(userId, draftId);
  assertCanReview(context.permissions);

  return {
    draft: context.review,
    decision: 'approve',
    comment: comment ?? null,
    nextAction: context.review.signing.canSign ? 'sign' : 'none',
  };
}

export async function commentOnAgentFundingDraft(
  userId: string,
  draftId: string,
  comment: string
): Promise<MobileAgentDraftDecisionResponse> {
  const context = await getPendingReviewContext(userId, draftId);
  assertCanReview(context.permissions);

  return {
    draft: context.review,
    decision: 'comment',
    comment,
    nextAction: context.review.signing.canSign ? 'sign' : 'none',
  };
}

/** Why the caller cannot vote on this pending request (mirrors castVote's guards), or null if they can. */
async function getVoteRefusal(
  request: DraftApprovalRequest,
  draft: MobileAgentDraftRecord,
  userId: string
): Promise<VoteRefusal | null> {
  if (hasUserVoted(request, userId)) {
    return 'not_eligible';
  }
  if (!(await approvalService.isEligibleSpecificApprover(request, userId))) {
    return 'not_eligible';
  }
  if (isSelfApprovalBlocked(request, draft.userId, userId)) {
    return 'self_approval';
  }
  return null;
}

/**
 * First pending, unexpired request the caller can vote on; otherwise the refusal
 * ('self_approval' only when that is the reason on every live request).
 */
async function selectVotableRequest(
  requests: DraftApprovalRequest[],
  draft: MobileAgentDraftRecord,
  userId: string,
  now: Date
): Promise<DraftApprovalRequest | VoteRefusal> {
  const pending = requests.filter((request) => request.status === 'pending');
  if (pending.length === 0) {
    return 'none_pending';
  }

  const live = pending.filter((request) => request.expiresAt === null || now <= request.expiresAt);
  if (live.length === 0) {
    return 'expired';
  }

  let onlySelfApproval = true;
  for (const request of live) {
    const refusal = await getVoteRefusal(request, draft, userId);
    if (refusal === null) {
      return request;
    }
    onlySelfApproval &&= refusal === 'self_approval';
  }
  return onlySelfApproval ? 'self_approval' : 'not_eligible';
}

function voteRefusalError(refusal: VoteRefusal): Error {
  switch (refusal) {
    case 'self_approval':
      return new ForbiddenError('Self-approval is not allowed for this policy');
    case 'not_eligible':
      return new ForbiddenError('You are not an eligible approver for this draft');
    case 'expired':
      return new ConflictError('Approval request has expired');
    case 'none_pending':
      return new ConflictError('Draft has no pending approval request to vote on');
  }
}

/** No approval request rows: a `not_required` draft is declined directly; any other status has nothing to vote on. */
async function rejectWithoutRequests(draft: MobileAgentDraftRecord): Promise<void> {
  if (draft.approvalStatus !== 'not_required') {
    throw new ConflictError('Draft has no approval request to vote on');
  }
  const transitioned = await draftRepository.updateApprovalStatus(draft.id, 'rejected', {
    allowedFrom: ['not_required'],
  });
  if (!transitioned) {
    throw new ConflictError('Draft can no longer be rejected');
  }
  // A rejected draft can never broadcast; release its UTXOs like any other refusal.
  await draftLockRepository.deleteByDraftId(draft.id);
}

export async function rejectAgentFundingDraft(
  userId: string,
  draftId: string,
  reason: string
): Promise<MobileAgentDraftDecisionResponse> {
  const { draft, permissions } = await getPendingReviewContext(userId, draftId);
  assertCanReject(permissions);

  // The pending-review query already 404s rejected/vetoed/expired drafts.
  if (draft.approvalStatus === 'approved') {
    throw new ConflictError('Draft is already approved');
  }

  // The reject is a recorded vote, so a later vote or override cannot re-derive approved.
  const requests = await approvalService.getApprovalsForDraft(draftId);
  if (requests.length === 0) {
    await rejectWithoutRequests(draft);
  } else {
    const selected = await selectVotableRequest(requests, draft, userId, new Date());
    if (typeof selected === 'string') {
      throw voteRefusalError(selected);
    }
    await approvalService.castVote(selected.id, userId, 'reject', reason);
  }

  const rejected = await getReviewContext(userId, draftId);

  return {
    draft: rejected.review,
    decision: 'reject',
    comment: reason,
    nextAction: 'none',
  };
}

export async function submitAgentFundingDraftSignature(
  userId: string,
  draftId: string,
  input: MobileAgentDraftSignatureInput
): Promise<MobileAgentDraftReview> {
  const context = await getPendingReviewContext(userId, draftId);
  assertCanSign(context.permissions);

  await draftService.updateDraft(context.draft.walletId, draftId, {
    signedPsbtBase64: input.signedPsbtBase64,
    signedDeviceId: input.signedDeviceId,
  });

  const updated = await getReviewContext(userId, draftId);
  return updated.review;
}

export const mobileAgentDraftService = {
  listPendingAgentFundingDrafts,
  getAgentFundingDraftForReview,
  approveAgentFundingDraft,
  commentOnAgentFundingDraft,
  rejectAgentFundingDraft,
  submitAgentFundingDraftSignature,
};

export default mobileAgentDraftService;
