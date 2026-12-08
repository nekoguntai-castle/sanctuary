import { describe, expect, it } from 'vitest';
import {
  ACTIONABLE_DRAFT_STATUS_VALUES,
  BROADCAST_APPROVED_STATUS_VALUES,
  BROADCASTED_DRAFT_STATUS,
  DRAFT_APPROVAL_STATUS_VALUES,
  DRAFT_LIFECYCLE_STATUS_VALUES,
  isBroadcastApproved,
} from '../../shared/constants/drafts';
import { MOBILE_DRAFT_STATUS_VALUES } from '../../shared/schemas/mobileApiRequests';

describe('draft constants', () => {
  it('uses one actionable draft status tuple for shared and mobile schemas', () => {
    expect(ACTIONABLE_DRAFT_STATUS_VALUES).toEqual(['unsigned', 'partial', 'signed']);
    expect(MOBILE_DRAFT_STATUS_VALUES).toBe(ACTIONABLE_DRAFT_STATUS_VALUES);
  });

  it('keeps broadcasted as lifecycle state outside actionable updates', () => {
    expect(BROADCASTED_DRAFT_STATUS).toBe('broadcasted');
    expect(DRAFT_LIFECYCLE_STATUS_VALUES).toEqual([
      ...ACTIONABLE_DRAFT_STATUS_VALUES,
      BROADCASTED_DRAFT_STATUS,
    ]);
    expect(ACTIONABLE_DRAFT_STATUS_VALUES).not.toContain(BROADCASTED_DRAFT_STATUS);
  });

  it('permits broadcast only for not_required and approved drafts', () => {
    expect(DRAFT_APPROVAL_STATUS_VALUES).toEqual([
      'not_required', 'pending', 'approved', 'rejected', 'vetoed', 'expired',
    ]);
    expect(BROADCAST_APPROVED_STATUS_VALUES).toEqual(['not_required', 'approved']);
    for (const status of DRAFT_APPROVAL_STATUS_VALUES) {
      expect(isBroadcastApproved(status), status).toBe(status === 'not_required' || status === 'approved');
    }
  });

  it('fails closed on an absent or unknown approval status', () => {
    expect(isBroadcastApproved(undefined)).toBe(false);
    expect(isBroadcastApproved(null)).toBe(false);
    expect(isBroadcastApproved('')).toBe(false);
    expect(isBroadcastApproved('APPROVED')).toBe(false);
  });
});
