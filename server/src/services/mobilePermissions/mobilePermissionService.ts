/**
 * Mobile Permission Service
 *
 * Manages mobile permissions for wallet access.
 * Mobile permissions act as ADDITIONAL RESTRICTIONS on top of wallet roles.
 *
 * ## Permission Resolution Logic
 *
 * Effective permission = MIN(walletRole, mobilePermission, ownerMax)
 *
 * 1. If the wallet role doesn't allow the action, deny.
 * 2. If no mobile permission record exists, use role maximum.
 * 3. If owner has set a maximum, apply it.
 * 4. Apply user's self-set restrictions.
 *
 * ## Usage
 *
 * ```typescript
 * const service = mobilePermissionService;
 *
 * // Check if action is allowed
 * const allowed = await service.canPerformAction(walletId, userId, 'createTransaction');
 *
 * // Get effective permissions
 * const permissions = await service.getEffectivePermissions(walletId, userId);
 *
 * // Update own permissions
 * await service.updateOwnPermissions(walletId, userId, { createTransaction: false });
 *
 * // Set max permissions for a user (owner only)
 * await service.setMaxPermissions(walletId, targetUserId, ownerId, { broadcast: false });
 * ```
 */

import { createLogger } from '../../utils/logger';
import { getErrorMessage } from '../../utils/errors';
import { ForbiddenError, NotFoundError } from '../../errors';
import { mobilePermissionRepository } from '../../repositories';
import type { MobilePermission } from '../../generated/prisma/client';
import { parseWalletRole } from '@sanctuary/shared/constants/walletRoles';
import { getUserWalletRoleUncached } from '../accessControl';
import {
  type MobileAction,
  type WalletRole,
  type EffectivePermissions,
  type UpdatePermissionsInput,
  type OwnerMaxPermissionsInput,
  ROLE_CAPABILITIES,
  ACTION_TO_FIELD,
  ALL_MOBILE_ACTIONS,
} from './types';

const log = createLogger('MOBILE_PERM:SVC');

/**
 * True when an owner's max-permission cap object actually restricts at least
 * one capability (has any entry set to `false`). An empty `{}` or all-`true`
 * cap imposes no owner restriction.
 */
export function hasAnyOwnerRestriction(ownerMaxPermissions: unknown): boolean {
  if (!ownerMaxPermissions || typeof ownerMaxPermissions !== 'object' || Array.isArray(ownerMaxPermissions)) {
    return false;
  }
  return Object.values(ownerMaxPermissions as Record<string, unknown>).some((value) => value === false);
}

/** Any role grants the view actions, so batch helpers resolve them with this one. */
const VIEW_ACTION_ROLE: WalletRole = 'viewer';

// =============================================================================
// Permission Resolution
// =============================================================================

/**
 * Get the field value from a mobile permission record
 */
function getPermissionField(
  permission: MobilePermission,
  action: MobileAction
): boolean {
  const field = ACTION_TO_FIELD[action] as keyof MobilePermission;
  return permission[field] as boolean;
}

/** Whether a saved row disables any capability the user can self-configure. */
function hasSelfRestrictions(permission: MobilePermission | null): boolean {
  return permission !== null && ALL_MOBILE_ACTIONS.some(
    (action) => getPermissionField(permission, action) !== true
  );
}

/**
 * Get owner max permission for an action
 */
function getOwnerMax(
  permission: MobilePermission | null,
  action: MobileAction
): boolean {
  if (!permission?.ownerMaxPermissions) return true;

  const maxPermissions = permission.ownerMaxPermissions as Record<string, boolean>;
  return maxPermissions[action] ?? true;
}

/**
 * Calculate effective permission for a single action
 *
 * @param role - User's wallet role
 * @param permission - Mobile permission record (if exists)
 * @param action - Action to check
 * @returns Whether the action is allowed
 */
function calculateEffectivePermission(
  role: WalletRole | null,
  permission: MobilePermission | null,
  action: MobileAction
): boolean {
  if (role === null) return false;

  // 1. Check role capability (hard limit)
  const roleMax = ROLE_CAPABILITIES[role][action];
  if (!roleMax) return false;

  // 2. No permission record = use role maximum
  if (!permission) return roleMax;

  // 3. Check owner-set maximum
  const ownerMax = getOwnerMax(permission, action);
  if (!ownerMax) return false;

  // 4. Check user's self-set permission
  const userPermission = getPermissionField(permission, action);
  return userPermission && ownerMax;
}

/**
 * Calculate all effective permissions for a user on a wallet
 */
function calculateAllEffectivePermissions(
  role: WalletRole | null,
  permission: MobilePermission | null
): Record<MobileAction, boolean> {
  const result: Record<MobileAction, boolean> = {} as Record<MobileAction, boolean>;

  for (const action of ALL_MOBILE_ACTIONS) {
    result[action] = calculateEffectivePermission(role, permission, action);
  }

  return result;
}

// =============================================================================
// Service Class
// =============================================================================

class MobilePermissionService {
  /**
   * Check if a user can perform a specific action on a wallet via mobile
   */
  async canPerformAction(
    walletId: string,
    userId: string,
    action: MobileAction
  ): Promise<boolean> {
    // Get user's wallet role
    const role = await this.getWalletRole(walletId, userId);
    if (!role) return false;

    // Get mobile permission record
    const permission = await mobilePermissionRepository.findByWalletAndUser(walletId, userId);

    return calculateEffectivePermission(role, permission, action);
  }

  /**
   * Check action and throw if denied
   */
  async assertCanPerformAction(
    walletId: string,
    userId: string,
    action: MobileAction
  ): Promise<void> {
    const allowed = await this.canPerformAction(walletId, userId, action);
    if (!allowed) {
      throw new ForbiddenError(`Mobile access denied for action: ${action}`, undefined, {
        walletId,
        userId,
        action,
      });
    }
  }

  /**
   * Get effective permissions for a user on a wallet
   */
  async getEffectivePermissions(walletId: string, userId: string): Promise<EffectivePermissions> {
    // Get user's wallet role
    const role = await this.getWalletRole(walletId, userId);
    if (!role) {
      throw new ForbiddenError('User does not have access to this wallet', undefined, {
        walletId,
        userId,
      });
    }

    // Get mobile permission record
    const permission = await mobilePermissionRepository.findByWalletAndUser(walletId, userId);

    // Calculate effective permissions
    const permissions = calculateAllEffectivePermissions(role, permission);

    // Owner caps are separate from restrictions set by the user.
    const hasCustomRestrictions = hasSelfRestrictions(permission);
    const hasOwnerRestrictions = hasAnyOwnerRestriction(permission?.ownerMaxPermissions);

    return {
      walletId,
      userId,
      role,
      permissions,
      hasCustomRestrictions,
      hasOwnerRestrictions,
    };
  }

  /**
   * Get all mobile permissions for a user with wallet details
   * Includes direct and group membership in the initial query.
   */
  async getUserMobilePermissions(userId: string) {
    const permissions = await mobilePermissionRepository.findByUserIdWithWallet(userId);

    const results = permissions.flatMap((perm) => {
      const role = parseWalletRole(
        perm.wallet.users[0]?.role ??
        (perm.wallet.group?.members.length ? perm.wallet.groupRole : null)
      );
      // A saved restriction cannot restore access after the grant was revoked.
      if (!role) return [];
      const effectivePermissions = calculateAllEffectivePermissions(
        role,
        perm
      );

      const { users, group, groupRole, ...walletData } = perm.wallet;

      return [{
        ...perm,
        wallet: walletData,
        role,
        effectivePermissions,
      }];
    });

    return results;
  }

  /**
   * Update a user's own mobile permissions
   * Users can only restrict their own permissions, not grant more than role allows
   */
  async updateOwnPermissions(
    walletId: string,
    userId: string,
    input: UpdatePermissionsInput,
    modifiedBy?: string
  ): Promise<EffectivePermissions> {
    // Verify user has access to wallet
    const role = await this.getWalletRole(walletId, userId);
    if (!role) {
      throw new ForbiddenError('User does not have access to this wallet');
    }

    // Get existing permission record
    const existing = await mobilePermissionRepository.findByWalletAndUser(walletId, userId);

    // Build update data
    const updateData: Record<string, boolean | string | null> = {};
    for (const [action, value] of Object.entries(input)) {
      if (value !== undefined) {
        const field = ACTION_TO_FIELD[action as MobileAction];
        updateData[field] = value;
      }
    }

    // If there's owner max permissions, validate we're not exceeding them
    if (existing?.ownerMaxPermissions) {
      const maxPerms = existing.ownerMaxPermissions as Record<string, boolean>;
      for (const [action, value] of Object.entries(input)) {
        if (value === true && maxPerms[action] === false) {
          throw new ForbiddenError(
            `Cannot enable ${action}: owner has restricted this permission`,
            undefined,
            { action }
          );
        }
      }
    }

    // Upsert permission record
    await mobilePermissionRepository.upsert(walletId, userId, {
      ...updateData,
      lastModifiedBy: modifiedBy || userId,
    });

    log.info('Updated mobile permissions', { walletId, userId, changes: Object.keys(input) });

    return this.getEffectivePermissions(walletId, userId);
  }

  /**
   * Set maximum permissions for a user (owner only)
   * Only the named caps change; omitted caps keep their current value.
   * This restricts what actions a user can perform even if they try to enable them
   */
  async setMaxPermissions(
    walletId: string,
    targetUserId: string,
    ownerUserId: string,
    maxPermissions: OwnerMaxPermissionsInput
  ): Promise<EffectivePermissions> {
    // Verify caller is owner
    const ownerRole = await this.getWalletRole(walletId, ownerUserId);
    if (ownerRole !== 'owner') {
      throw new ForbiddenError('Only wallet owners can set permission caps');
    }

    // Verify target user has access to wallet
    const targetRole = await this.getWalletRole(walletId, targetUserId);
    if (!targetRole) {
      throw new ForbiddenError('Target user does not have access to this wallet');
    }

    // Cannot set restrictions on owner
    if (targetRole === 'owner') {
      throw new ForbiddenError('Cannot set permission restrictions on wallet owners');
    }

    // Merge into the stored caps so a partial body only changes the named caps
    // (DELETE .../caps is the full clear). Read-then-write can race between two
    // concurrent owner PATCHes; acceptable for a low-frequency owner-only action.
    const existing = await mobilePermissionRepository.findByWalletAndUser(walletId, targetUserId);
    const stored = existing?.ownerMaxPermissions;
    const merged: Record<string, boolean> =
      stored && typeof stored === 'object' && !Array.isArray(stored)
        ? { ...(stored as Record<string, boolean>) }
        : {};
    for (const [action, value] of Object.entries(maxPermissions)) {
      if (value !== undefined) {
        merged[action] = value;
      }
    }

    // Upsert permission record with owner max
    await mobilePermissionRepository.upsert(walletId, targetUserId, {
      ownerMaxPermissions: merged,
      lastModifiedBy: ownerUserId,
    });

    log.info('Set mobile permission caps', {
      walletId,
      targetUserId,
      ownerUserId,
      caps: Object.keys(maxPermissions),
    });

    return this.getEffectivePermissions(walletId, targetUserId);
  }

  /**
   * Clear owner-set maximum permissions
   */
  async clearMaxPermissions(
    walletId: string,
    targetUserId: string,
    ownerUserId: string
  ): Promise<EffectivePermissions> {
    // Verify caller is owner
    const ownerRole = await this.getWalletRole(walletId, ownerUserId);
    if (ownerRole !== 'owner') {
      throw new ForbiddenError('Only wallet owners can clear permission caps');
    }

    const existing = await mobilePermissionRepository.findByWalletAndUser(walletId, targetUserId);
    if (!existing) {
      throw new NotFoundError('No mobile permission record found for user');
    }

    await mobilePermissionRepository.updateByWalletAndUser(walletId, targetUserId, {
      ownerMaxPermissions: null,
      lastModifiedBy: ownerUserId,
    });

    log.info('Cleared mobile permission caps', { walletId, targetUserId, ownerUserId });

    return this.getEffectivePermissions(walletId, targetUserId);
  }

  /**
   * Reset the user's self-controlled capabilities to enabled defaults.
   * Requires wallet access and preserves any owner-set capability caps.
   */
  async resetPermissions(walletId: string, userId: string): Promise<void> {
    const role = await this.getWalletRole(walletId, userId);
    if (!role) {
      throw new ForbiddenError('User does not have access to this wallet');
    }

    await mobilePermissionRepository.resetCapabilitiesByWalletAndUser(walletId, userId, userId);
    log.info('Reset mobile permissions to defaults', { walletId, userId });
  }

  /**
   * Get wallet permissions for all users in a wallet
   * Optimized: batch fetches all permissions to avoid N+1 queries
   */
  async getWalletPermissions(walletId: string, requesterId: string) {
    // Verify requester has access
    const requesterRole = await this.getWalletRole(walletId, requesterId);
    if (!requesterRole) {
      throw new ForbiddenError('User does not have access to this wallet');
    }

    const walletUsers = await mobilePermissionRepository.findWalletAccessUsers(walletId);

    // Batch fetch all mobile permissions for this wallet's users
    const userIds = walletUsers.map((wu) => wu.userId);
    const permissionsMap = await mobilePermissionRepository.findByWalletIdAndUserIds(
      walletId,
      userIds
    );

    // Map results using the pre-fetched permissions
    const results = walletUsers.map((wu) => {
      const permission = permissionsMap.get(wu.userId) || null;
      const role = parseWalletRole(wu.role);
      const effectivePermissions = calculateAllEffectivePermissions(
        role,
        permission
      );

      return {
        userId: wu.userId,
        username: wu.user.username,
        role,
        effectivePermissions,
        hasCustomRestrictions: hasSelfRestrictions(permission),
        hasOwnerRestrictions: hasAnyOwnerRestriction(permission?.ownerMaxPermissions),
      };
    });

    return results;
  }

  /**
   * Batch-filter wallets by a mobile action for one user.
   *
   * Intended for the view actions on cross-wallet routes whose callers already
   * hold access to every wallet passed in: every role grants those actions, so
   * only the user's saved permission row decides. A role already at hand may be
   * supplied per wallet; otherwise any granting role is used.
   */
  async filterWalletIdsByMobileAction(
    userId: string,
    wallets: ReadonlyArray<{ walletId: string; role?: WalletRole | null }>,
    action: MobileAction
  ): Promise<string[]> {
    if (wallets.length === 0) return [];

    const walletIds = new Set(wallets.map((wallet) => wallet.walletId));
    const rows = await mobilePermissionRepository.findByUserId(userId);
    const permissions = new Map(
      rows.filter((row) => walletIds.has(row.walletId)).map((row) => [row.walletId, row])
    );

    return wallets
      .filter(({ walletId, role }) =>
        calculateEffectivePermission(role ?? VIEW_ACTION_ROLE, permissions.get(walletId) ?? null, action)
      )
      .map(({ walletId }) => walletId);
  }

  /**
   * Batch-filter a wallet's members by a mobile action (see
   * {@link filterWalletIdsByMobileAction} for the view-action assumption).
   */
  async filterUserIdsByMobileAction(
    walletId: string,
    userIds: readonly string[],
    action: MobileAction
  ): Promise<string[]> {
    if (userIds.length === 0) return [];

    const permissions = await mobilePermissionRepository.findByWalletIdAndUserIds(
      walletId,
      [...userIds]
    );

    return userIds.filter((userId) =>
      calculateEffectivePermission(VIEW_ACTION_ROLE, permissions.get(userId) ?? null, action)
    );
  }

  // =============================================================================
  // Internal API for Gateway
  // =============================================================================

  /**
   * Check permission for gateway (returns simple boolean response)
   * Used by gateway to validate mobile requests
   */
  async checkForGateway(
    walletId: string,
    userId: string,
    action: MobileAction
  ): Promise<{ allowed: boolean; reason?: string }> {
    try {
      const allowed = await this.canPerformAction(walletId, userId, action);
      return {
        allowed,
        reason: allowed ? undefined : `Mobile access denied for action: ${action}`,
      };
    } catch (error) {
      log.error('Error checking mobile permission', { walletId, userId, action, error: getErrorMessage(error) });
      return { allowed: false, reason: 'Permission check failed' };
    }
  }

  // =============================================================================
  // Helper Methods
  // =============================================================================

  /**
   * Resolve the current direct-first wallet role, including group-only access.
   * Mobile actions must read durable grants rather than a cached role.
   */
  private async getWalletRole(walletId: string, userId: string): Promise<WalletRole | null> {
    return getUserWalletRoleUncached(walletId, userId);
  }
}

/**
 * Singleton service instance
 */
export const mobilePermissionService = new MobilePermissionService();

export default mobilePermissionService;
