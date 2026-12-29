import { expect, it, vi } from 'vitest';

import { draftId, mockDraftRepo, mockLog, mockNotify, mockPolicyRepo, mockTx, policyId, userId, walletId } from './approvalServiceTestHarness';
import { approvalService } from '../../../../src/services/vaultPolicy/approvalService';

export function registerOwnerOverrideContracts() {
  it('force-approves all pending requests and logs events', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      // First read: which requests are pending, before overriding.
      .mockResolvedValueOnce([
        { id: 'r1', status: 'pending', policyId },
        { id: 'r2', status: 'pending', policyId },
        { id: 'r3', status: 'approved', policyId }, // already approved, not overridden
      ])
      // Second read: the derive step inside updateDraftApprovalFromRequests,
      // after r1/r2 were resolved to 'approved'.
      .mockResolvedValueOnce([
        { id: 'r1', status: 'approved', policyId },
        { id: 'r2', status: 'approved', policyId },
        { id: 'r3', status: 'approved', policyId },
      ]);

    await approvalService.ownerOverride(draftId, walletId, userId, 'Emergency');

    // Locks requests for the draft inside a transaction
    expect(mockPolicyRepo.lockApprovalRequestsForDraftForUpdate).toHaveBeenCalledWith(draftId, mockTx);

    // Only pending requests get overridden
    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledTimes(2);
    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith('r1', 'approved', undefined, mockTx);
    expect(mockPolicyRepo.resolveApprovalRequestIfPending).toHaveBeenCalledWith('r2', 'approved', undefined, mockTx);

    // Draft status updated to approved
    expect(mockDraftRepo.updateApprovalStatus).toHaveBeenCalledWith(draftId, 'approved', {
      allowedFrom: ['pending'],
      approvedBy: userId,
      client: mockTx,
    });

    // Policy events logged for each pending request
    expect(mockPolicyRepo.createPolicyEvent).toHaveBeenCalledTimes(2);
    expect(mockPolicyRepo.createPolicyEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        policyId,
        walletId,
        draftTransactionId: draftId,
        userId,
        eventType: 'overridden',
        details: expect.objectContaining({
          requestId: 'r1',
          reason: 'Emergency',
          overriddenBy: userId,
        }),
      })
    );

    // Log warning about override
    expect(mockLog.warn).toHaveBeenCalledWith('Owner override on approval requests', expect.objectContaining({
      draftId,
      walletId,
      ownerId: userId,
      overriddenCount: 2,
      reason: 'Emergency',
    }));

    // Notification sent
    expect(mockNotify.notifyApprovalResolved).toHaveBeenCalledWith(walletId, draftId, 'overridden', userId);
  });

  it('throws ConflictError when no pending requests exist', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId.mockResolvedValue([
      { id: 'r1', status: 'approved', policyId },
    ]);

    await expect(
      approvalService.ownerOverride(draftId, walletId, userId, 'reason')
    ).rejects.toThrow('No pending approval requests to override');
  });

  it('throws ConflictError when requests list is empty', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId.mockResolvedValue([]);

    await expect(
      approvalService.ownerOverride(draftId, walletId, userId, 'reason')
    ).rejects.toThrow('No pending approval requests to override');
  });

  it('derives the draft status as approved when every request was still pending', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      .mockResolvedValueOnce([
        { id: 'r1', status: 'pending', policyId },
        { id: 'r2', status: 'pending', policyId },
      ])
      .mockResolvedValueOnce([
        { id: 'r1', status: 'approved', policyId },
        { id: 'r2', status: 'approved', policyId },
      ]);

    await approvalService.ownerOverride(draftId, walletId, userId, 'Emergency');

    expect(mockDraftRepo.updateApprovalStatus).toHaveBeenCalledWith(draftId, 'approved', {
      allowedFrom: ['pending'],
      approvedBy: userId,
      client: mockTx,
    });
  });

  it('sends exactly one notification (overridden, never approved) on the all-approved override path', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      .mockResolvedValueOnce([
        { id: 'r1', status: 'pending', policyId },
      ])
      .mockResolvedValueOnce([
        { id: 'r1', status: 'approved', policyId },
      ]);

    await approvalService.ownerOverride(draftId, walletId, userId, 'Emergency');

    expect(mockNotify.notifyApprovalResolved).toHaveBeenCalledTimes(1);
    expect(mockNotify.notifyApprovalResolved).toHaveBeenCalledWith(walletId, draftId, 'overridden', userId);
    expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalledWith(
      walletId,
      draftId,
      'approved',
      expect.anything()
    );
  });

  it('logs warning when override notification fails', async () => {
    mockPolicyRepo.findApprovalRequestsByDraftId
      .mockResolvedValueOnce([{ id: 'r1', status: 'pending', policyId }])
      .mockResolvedValueOnce([{ id: 'r1', status: 'approved', policyId }]);
    mockNotify.notifyApprovalResolved.mockRejectedValue(new Error('Override notify failed'));

    await approvalService.ownerOverride(draftId, walletId, userId, 'reason');

    await vi.waitFor(() => {
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Failed to send override notification',
        expect.objectContaining({ error: 'Override notify failed' })
      );
    });
  });

  it('refuses ownerOverride on a non-actionable (broadcasted) draft', async () => {
    mockDraftRepo.findById.mockResolvedValueOnce({
      id: draftId,
      walletId,
      status: 'broadcasted',
      approvalStatus: 'pending',
    });

    await expect(
      approvalService.ownerOverride(draftId, walletId, userId, 'Emergency')
    ).rejects.toThrow('Draft is no longer actionable');

    expect(mockPolicyRepo.resolveApprovalRequestIfPending).not.toHaveBeenCalled();
    expect(mockDraftRepo.updateApprovalStatus).not.toHaveBeenCalled();
    expect(mockPolicyRepo.createPolicyEvent).not.toHaveBeenCalled();
    expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'vetoed', 'expired'] as const)(
    'refuses ownerOverride before resolving pending siblings when a sibling request is already %s',
    async (siblingStatus) => {
      mockDraftRepo.findById.mockResolvedValueOnce({
        id: draftId,
        walletId,
        status: 'unsigned',
        approvalStatus: 'pending',
      });
      mockPolicyRepo.findApprovalRequestsByDraftId.mockResolvedValue([
        { id: 'r1', status: 'pending', policyId },
        { id: 'r2', status: siblingStatus, policyId },
      ]);

      await expect(
        approvalService.ownerOverride(draftId, walletId, userId, 'Emergency')
      ).rejects.toThrow(`Draft is already ${siblingStatus}`);

      expect(mockPolicyRepo.resolveApprovalRequestIfPending).not.toHaveBeenCalled();
      expect(mockDraftRepo.updateApprovalStatus).toHaveBeenCalledWith(draftId, siblingStatus, {
        allowedFrom: ['pending'],
        client: mockTx,
      });
      expect(mockPolicyRepo.createPolicyEvent).not.toHaveBeenCalled();
      expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalled();
    }
  );

  it('throws ConflictError without logging events or notifying when draft fails to transition to approved', async () => {
    mockDraftRepo.findById.mockResolvedValueOnce({
      id: draftId,
      walletId,
      status: 'unsigned',
      approvalStatus: 'pending',
    });
    mockPolicyRepo.findApprovalRequestsByDraftId
      .mockResolvedValueOnce([{ id: 'r1', status: 'pending', policyId }])
      .mockResolvedValueOnce([{ id: 'r1', status: 'approved', policyId }]);
    mockDraftRepo.updateApprovalStatus.mockResolvedValueOnce(false);

    await expect(
      approvalService.ownerOverride(draftId, walletId, userId, 'Emergency')
    ).rejects.toThrow('Draft approval status could not be overridden');

    expect(mockPolicyRepo.createPolicyEvent).not.toHaveBeenCalled();
    expect(mockNotify.notifyApprovalResolved).not.toHaveBeenCalled();
  });
}
