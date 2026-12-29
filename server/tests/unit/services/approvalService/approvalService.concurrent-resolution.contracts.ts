import { expect, it } from 'vitest';

import { mockTx, mockVoteRequestReads, makePendingRequest, mockDraftRepo, mockNotify, mockPolicyRepo, mockWalletSharingRepo, otherUserId, requestId, walletId } from './approvalServiceTestHarness';
import { approvalService } from '../../../../src/services/vaultPolicy/approvalService';

/**
 * Non-regression contracts for the concurrent-vote race.
 *
 * Two voters can reach resolution from disjoint vote snapshots: each re-reads
 * the request after its own vote commits, and neither necessarily sees the
 * other. Resolution therefore has to be conditional on the row still being
 * pending, and the loser has to stay out of the draft-status write — otherwise
 * a recorded rejection is silently converted into an approved draft, and the
 * draft is what gates broadcast.
 */
export function registerConcurrentResolutionContracts() {
  const pendingRequest = makePendingRequest();

  it('does not overwrite a concurrently committed rejection with an approval', async () => {
    // This voter approves and, from its own stale snapshot, believes quorum is met.
    const requestWithApprove = {
      ...pendingRequest,
      requiredApprovals: 1,
      quorumType: 'any_n',
      votes: [{ id: 'v-approve', userId: otherUserId, decision: 'approve' }],
    };

    mockVoteRequestReads(
      pendingRequest,
      requestWithApprove,
      'rejected',
    );
    mockPolicyRepo.findVoteByUserAndRequest.mockResolvedValue(null);
    mockDraftRepo.findById.mockResolvedValue({ userId: 'creator', walletId });
    mockPolicyRepo.createVote.mockResolvedValue({ id: 'v-approve', decision: 'approve' });
    mockWalletSharingRepo.findEffectiveApproverIds.mockResolvedValue([otherUserId]);

    // Meanwhile another resolver already settled the row as rejected, so the
    // conditional update matches nothing.
    mockPolicyRepo.resolveApprovalRequestIfPending.mockResolvedValue(null);

    await approvalService.castVote(requestId, otherUserId, 'approve');

    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith(requestId, 'approved', undefined, mockTx);
    // The loser must not re-derive the draft status off a resolution it did not perform.
    expect(mockPolicyRepo.findApprovalRequestsByDraftId).not.toHaveBeenCalled();
    expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalled();
  });

  it('writes the derived draft status only when it actually won the resolution', async () => {
    const requestWithReject = {
      ...pendingRequest,
      votes: [{ id: 'v-reject', userId: otherUserId, decision: 'reject' }],
    };

    mockVoteRequestReads(
      pendingRequest,
      requestWithReject,
      'rejected',
    );
    mockPolicyRepo.findVoteByUserAndRequest.mockResolvedValue(null);
    mockDraftRepo.findById.mockResolvedValue({ userId: 'creator', walletId });
    mockPolicyRepo.createVote.mockResolvedValue({ id: 'v-reject', decision: 'reject' });
    mockPolicyRepo.resolveApprovalRequestIfPending.mockResolvedValue({
      ...requestWithReject,
      status: 'rejected',
    });
    mockPolicyRepo.findApprovalRequestsByDraftId.mockResolvedValue([
      { ...requestWithReject, status: 'rejected' },
    ]);

    await approvalService.castVote(requestId, otherUserId, 'reject', 'Too risky');

    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith(requestId, 'rejected', undefined, mockTx);
    expect(mockPolicyRepo.findApprovalRequestsByDraftId).toHaveBeenCalled();
  });

  it.each([
    { decision: 'reject' as const, status: 'rejected' },
    { decision: 'veto' as const, status: 'vetoed' },
  ])(
    'skips the draft-status write when the $status resolution loses the race',
    async ({ decision, status }) => {
      const requestWithVote = {
        ...pendingRequest,
        votes: [{ id: 'v1', userId: otherUserId, decision }],
      };

      mockVoteRequestReads(pendingRequest, requestWithVote, 'approved');
      mockPolicyRepo.findVoteByUserAndRequest.mockResolvedValue(null);
      mockDraftRepo.findById.mockResolvedValue({ userId: 'creator', walletId });
      mockPolicyRepo.createVote.mockResolvedValue({ id: 'v1', decision });
      mockPolicyRepo.resolveApprovalRequestIfPending.mockResolvedValue(null);

      await approvalService.castVote(requestId, otherUserId, decision);

      expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith(requestId, status, undefined, mockTx);
      expect(mockPolicyRepo.findApprovalRequestsByDraftId).not.toHaveBeenCalled();
      expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalled();
    }
  );

  it('leaves an already-resolved request alone when the expiry sweep loses the race', async () => {
    const expiredRequest = {
      ...pendingRequest,
      expiresAt: new Date(Date.now() - 60_000),
    };

    mockPolicyRepo.findApprovalRequestById.mockResolvedValue(expiredRequest);
    mockPolicyRepo.resolveApprovalRequestIfPending.mockResolvedValue(null);

    await expect(approvalService.castVote(requestId, otherUserId, 'approve')).rejects.toThrow(
      'Approval request has expired'
    );

    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith(requestId, 'expired', undefined, mockTx);
    expect(mockPolicyRepo.createVote).not.toHaveBeenCalled();
  });

  it('owner override throws ConflictError without logging overridden events when a sibling was concurrently rejected', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      // First read: pending snapshot before overriding.
      .mockResolvedValueOnce([
        { id: 'r1', status: 'pending', policyId: 'p1' },
        { id: 'r2', status: 'pending', policyId: 'p2' },
      ])
      // Second read: the derive step, after r1 was overridden to 'approved'
      // and r2 turned out to already be 'rejected' by the concurrent resolver.
      .mockResolvedValueOnce([
        { id: 'r1', status: 'approved', policyId: 'p1' },
        { id: 'r2', status: 'rejected', policyId: 'p2' },
      ]);
    // r1 is still pending and is overridden; r2 was rejected in the meantime.
    mockPolicyRepo.resolveApprovalRequestIfPending
      .mockResolvedValueOnce({ id: 'r1', status: 'approved' })
      .mockResolvedValueOnce(null);

    await expect(
      approvalService.ownerOverride('draft-1', walletId, 'owner-1', 'operational override')
    ).rejects.toThrow('Draft is already rejected');

    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith('r1', 'approved', undefined, mockTx);
    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith('r2', 'approved', undefined, mockTx);
    // Because the draft did not transition to approved, no overridden event or notification is emitted.
    expect(mockPolicyRepo.createPolicyEvent).not.toHaveBeenCalled();
    expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalled();
    // The draft must be derived from ALL requests, not force-approved: r2's
    // concurrently-recorded rejection must win over r1's override.
    expect(mockDraftRepo.updateApprovalStatus).toHaveBeenCalledWith('draft-1', 'rejected', {
      allowedFrom: ['pending'],
      client: mockTx,
    });
    expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalledWith('draft-1', 'approved', expect.anything());
  });

  it('owner override derives the draft as rejected and throws when a settled request was concurrently rejected', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      .mockResolvedValueOnce([
        { id: 'r1', status: 'pending', policyId: 'p1' },
        { id: 'r2', status: 'pending', policyId: 'p2' },
      ])
      .mockResolvedValueOnce([
        { id: 'r1', status: 'approved', policyId: 'p1' },
        { id: 'r2', status: 'rejected', policyId: 'p2' },
      ]);
    mockPolicyRepo.resolveApprovalRequestIfPending
      .mockResolvedValueOnce({ id: 'r1', status: 'approved' })
      .mockResolvedValueOnce(null);

    await expect(
      approvalService.ownerOverride('draft-1', walletId, 'owner-1', 'operational override')
    ).rejects.toThrow('Draft is already rejected');

    expect(mockDraftRepo.updateApprovalStatus).toHaveBeenCalledWith('draft-1', 'rejected', {
      allowedFrom: ['pending'],
      client: mockTx,
    });
    expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalledWith('draft-1', 'approved', expect.anything());
    expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalled();
  });

  it('owner override derives the draft as vetoed and throws when a settled request was concurrently vetoed', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      .mockResolvedValueOnce([
        { id: 'r1', status: 'pending', policyId: 'p1' },
        { id: 'r2', status: 'pending', policyId: 'p2' },
      ])
      .mockResolvedValueOnce([
        { id: 'r1', status: 'approved', policyId: 'p1' },
        { id: 'r2', status: 'vetoed', policyId: 'p2' },
      ]);
    mockPolicyRepo.resolveApprovalRequestIfPending
      .mockResolvedValueOnce({ id: 'r1', status: 'approved' })
      .mockResolvedValueOnce(null);

    await expect(
      approvalService.ownerOverride('draft-1', walletId, 'owner-1', 'operational override')
    ).rejects.toThrow('Draft is already vetoed');

    expect(mockDraftRepo.updateApprovalStatus).toHaveBeenCalledWith('draft-1', 'vetoed', {
      allowedFrom: ['pending'],
      client: mockTx,
    });
    expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalledWith('draft-1', 'approved', expect.anything());
    expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalled();
  });

  it('owner override reports a conflict when every request was settled concurrently', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId.mockResolvedValue([
      { id: 'r1', status: 'pending', policyId: 'p1' },
    ]);
    mockPolicyRepo.resolveApprovalRequestIfPending.mockResolvedValue(null);

    await expect(
      approvalService.ownerOverride('draft-1', walletId, 'owner-1', 'operational override')
    ).rejects.toThrow('No pending approval requests to override');

    expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalled();
  });
}
