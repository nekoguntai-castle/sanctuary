/**
 * Mobile Permission Repository
 *
 * Abstracts database operations for mobile permissions.
 * Mobile permissions act as additional restrictions on top of wallet roles.
 */

import prisma from '../models/prisma';
import { Prisma, type MobilePermission } from '../generated/prisma/client';

function toNullableJsonInput(
  value: Record<string, boolean> | null | undefined
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined {
  if (value === null) return Prisma.DbNull;
  return value;
}

/**
 * Mobile permission capability fields (boolean flags)
 */
export type MobilePermissionCapability =
  | 'canViewBalance'
  | 'canViewTransactions'
  | 'canViewUtxos'
  | 'canCreateTransaction'
  | 'canBroadcast'
  | 'canSignPsbt'
  | 'canGenerateAddress'
  | 'canManageLabels'
  | 'canManageDevices'
  | 'canShareWallet'
  | 'canDeleteWallet'
  | 'canApproveTransaction'
  | 'canManagePolicies';

/**
 * Create mobile permission input
 */
export interface CreateMobilePermissionInput {
  walletId: string;
  userId: string;
  canViewBalance?: boolean;
  canViewTransactions?: boolean;
  canViewUtxos?: boolean;
  canCreateTransaction?: boolean;
  canBroadcast?: boolean;
  canSignPsbt?: boolean;
  canGenerateAddress?: boolean;
  canManageLabels?: boolean;
  canManageDevices?: boolean;
  canShareWallet?: boolean;
  canDeleteWallet?: boolean;
  canApproveTransaction?: boolean;
  canManagePolicies?: boolean;
  ownerMaxPermissions?: Record<string, boolean> | null;
  lastModifiedBy?: string;
}

/**
 * Update mobile permission input
 */
export interface UpdateMobilePermissionInput {
  canViewBalance?: boolean;
  canViewTransactions?: boolean;
  canViewUtxos?: boolean;
  canCreateTransaction?: boolean;
  canBroadcast?: boolean;
  canSignPsbt?: boolean;
  canGenerateAddress?: boolean;
  canManageLabels?: boolean;
  canManageDevices?: boolean;
  canShareWallet?: boolean;
  canDeleteWallet?: boolean;
  canApproveTransaction?: boolean;
  canManagePolicies?: boolean;
  ownerMaxPermissions?: Record<string, boolean> | null;
  lastModifiedBy?: string;
}

/**
 * Find mobile permission by ID
 */
export async function findById(id: string): Promise<MobilePermission | null> {
  return prisma.mobilePermission.findUnique({
    where: { id },
  });
}

/**
 * Find mobile permission for a specific user and wallet
 */
export async function findByWalletAndUser(
  walletId: string,
  userId: string
): Promise<MobilePermission | null> {
  return prisma.mobilePermission.findUnique({
    where: {
      walletId_userId: { walletId, userId },
    },
  });
}

/**
 * Find all mobile permissions for a user
 */
export async function findByUserId(userId: string): Promise<MobilePermission[]> {
  return prisma.mobilePermission.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Find all mobile permissions for a wallet
 */
export async function findByWalletId(walletId: string): Promise<MobilePermission[]> {
  return prisma.mobilePermission.findMany({
    where: { walletId },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Find saved mobile permissions with direct and group access relationships.
 */
export async function findByUserIdWithWallet(userId: string) {
  return prisma.mobilePermission.findMany({
    where: { userId },
    include: {
      wallet: {
        select: {
          id: true,
          name: true,
          type: true,
          network: true,
          groupRole: true,
          users: {
            where: { userId },
            select: { role: true },
            take: 1,
          },
          group: {
            select: { members: { where: { userId }, select: { userId: true }, take: 1 } },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
}

/** List the wallet's effective members, giving direct grants precedence. */
export async function findWalletAccessUsers(walletId: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { id: walletId },
    select: {
      groupRole: true,
      users: { select: { userId: true, role: true, user: { select: { username: true } } } },
      group: {
        select: {
          members: { select: { userId: true, user: { select: { username: true } } } },
        },
      },
    },
  });
  if (!wallet) return [];

  const users = new Map(wallet.users.map((member) => [member.userId, member]));
  for (const member of wallet.group?.members ?? []) {
    if (!users.has(member.userId)) {
      users.set(member.userId, { userId: member.userId, role: wallet.groupRole, user: member.user });
    }
  }
  return [...users.values()];
}

/**
 * Find mobile permissions for multiple users in a wallet (batch query)
 * Used by getWalletPermissions to avoid N+1 queries
 */
export async function findByWalletIdAndUserIds(
  walletId: string,
  userIds: string[]
): Promise<Map<string, MobilePermission>> {
  const permissions = await prisma.mobilePermission.findMany({
    where: {
      walletId,
      userId: { in: userIds },
    },
  });

  // Return as a Map for O(1) lookup
  return new Map(permissions.map((p) => [p.userId, p]));
}

/**
 * Create a new mobile permission
 */
export async function create(input: CreateMobilePermissionInput): Promise<MobilePermission> {
  return prisma.mobilePermission.create({
    data: {
      walletId: input.walletId,
      userId: input.userId,
      canViewBalance: input.canViewBalance,
      canViewTransactions: input.canViewTransactions,
      canViewUtxos: input.canViewUtxos,
      canCreateTransaction: input.canCreateTransaction,
      canBroadcast: input.canBroadcast,
      canSignPsbt: input.canSignPsbt,
      canGenerateAddress: input.canGenerateAddress,
      canManageLabels: input.canManageLabels,
      canManageDevices: input.canManageDevices,
      canShareWallet: input.canShareWallet,
      canDeleteWallet: input.canDeleteWallet,
      canApproveTransaction: input.canApproveTransaction ?? true,
      canManagePolicies: input.canManagePolicies ?? true,
      ownerMaxPermissions: toNullableJsonInput(input.ownerMaxPermissions),
      lastModifiedBy: input.lastModifiedBy,
    },
  });
}

/**
 * Reset only the user's mobile capability choices, preserving owner-set caps.
 * A missing permission row is a successful no-op; reset must never create one.
 */
export async function resetCapabilitiesByWalletAndUser(
  walletId: string,
  userId: string,
  modifiedBy: string
): Promise<number> {
  const result = await prisma.mobilePermission.updateMany({
    where: { walletId, userId },
    data: {
      canViewBalance: true,
      canViewTransactions: true,
      canViewUtxos: true,
      canCreateTransaction: true,
      canBroadcast: true,
      canSignPsbt: true,
      canGenerateAddress: true,
      canManageLabels: true,
      canManageDevices: true,
      canShareWallet: true,
      canDeleteWallet: true,
      canApproveTransaction: true,
      canManagePolicies: true,
      lastModifiedBy: modifiedBy,
    },
  });
  return result.count;
}

/**
 * Create or update a mobile permission (upsert)
 */
export async function upsert(
  walletId: string,
  userId: string,
  input: UpdateMobilePermissionInput
): Promise<MobilePermission> {
  return prisma.mobilePermission.upsert({
    where: {
      walletId_userId: { walletId, userId },
    },
    update: {
      ...input,
      ownerMaxPermissions: toNullableJsonInput(input.ownerMaxPermissions),
    },
    create: {
      walletId,
      userId,
      // The schema defaults these two to false while every other capability
      // defaults to true; match resetCapabilitiesByWalletAndUser so creating a
      // row never revokes what the role grants. Explicit input still wins.
      canApproveTransaction: true,
      canManagePolicies: true,
      ...input,
      ownerMaxPermissions: toNullableJsonInput(input.ownerMaxPermissions),
    },
  });
}

/**
 * Update a mobile permission by ID
 */
export async function updateById(
  id: string,
  input: UpdateMobilePermissionInput
): Promise<MobilePermission> {
  return prisma.mobilePermission.update({
    where: { id },
    data: {
      ...input,
      ownerMaxPermissions: toNullableJsonInput(input.ownerMaxPermissions),
    },
  });
}

/**
 * Update a mobile permission by wallet and user
 */
export async function updateByWalletAndUser(
  walletId: string,
  userId: string,
  input: UpdateMobilePermissionInput
): Promise<MobilePermission> {
  return prisma.mobilePermission.update({
    where: {
      walletId_userId: { walletId, userId },
    },
    data: {
      ...input,
      ownerMaxPermissions: toNullableJsonInput(input.ownerMaxPermissions),
    },
  });
}

/**
 * Delete a mobile permission by ID
 */
export async function deleteById(id: string): Promise<void> {
  await prisma.mobilePermission.delete({
    where: { id },
  });
}

/**
 * Delete a mobile permission by wallet and user
 */
export async function deleteByWalletAndUser(walletId: string, userId: string): Promise<void> {
  await prisma.mobilePermission.delete({
    where: {
      walletId_userId: { walletId, userId },
    },
  });
}

/**
 * Delete all mobile permissions for a user
 */
export async function deleteByUserId(userId: string): Promise<number> {
  const result = await prisma.mobilePermission.deleteMany({
    where: { userId },
  });
  return result.count;
}

/**
 * Delete all mobile permissions for a wallet
 */
export async function deleteByWalletId(walletId: string): Promise<number> {
  const result = await prisma.mobilePermission.deleteMany({
    where: { walletId },
  });
  return result.count;
}

/**
 * Count mobile permissions for a wallet
 */
export async function countByWalletId(walletId: string): Promise<number> {
  return prisma.mobilePermission.count({
    where: { walletId },
  });
}

/**
 * Aggregate capability stats for the support package. Counts how many
 * permission rows enable each capability so a support engineer can tell
 * "is the mobile app restricted" at a glance.
 */
export interface MobilePermissionSupportStats {
  totalRows: number;
  distinctWallets: number;
  distinctUsers: number;
  capabilityEnabledCounts: Record<MobilePermissionCapability | string, number>;
}

export async function getSupportStats(): Promise<MobilePermissionSupportStats> {
  const [total, wallets, users, capabilityRows] = await Promise.all([
    prisma.mobilePermission.count(),
    prisma.mobilePermission.groupBy({ by: ['walletId'] }),
    prisma.mobilePermission.groupBy({ by: ['userId'] }),
    prisma.mobilePermission.findMany({
      select: {
        canViewBalance: true,
        canViewTransactions: true,
        canViewUtxos: true,
        canCreateTransaction: true,
        canBroadcast: true,
        canSignPsbt: true,
        canGenerateAddress: true,
        canManageLabels: true,
        canManageDevices: true,
        canShareWallet: true,
        canDeleteWallet: true,
        canApproveTransaction: true,
        canManagePolicies: true,
      },
    }),
  ]);

  const capabilityEnabledCounts: Record<string, number> = {};
  for (const row of capabilityRows) {
    for (const [k, v] of Object.entries(row)) {
      if (v === true) {
        capabilityEnabledCounts[k] = (capabilityEnabledCounts[k] ?? 0) + 1;
      }
    }
  }

  return {
    totalRows: total,
    distinctWallets: wallets.length,
    distinctUsers: users.length,
    capabilityEnabledCounts,
  };
}

// Export as namespace
export const mobilePermissionRepository = {
  findById,
  findByWalletAndUser,
  findByUserId,
  findByWalletId,
  findByUserIdWithWallet,
  findWalletAccessUsers,
  findByWalletIdAndUserIds,
  create,
  resetCapabilitiesByWalletAndUser,
  upsert,
  updateById,
  updateByWalletAndUser,
  deleteById,
  deleteByWalletAndUser,
  deleteByUserId,
  deleteByWalletId,
  countByWalletId,
  getSupportStats,
};

export default mobilePermissionRepository;
