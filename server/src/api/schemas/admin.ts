/**
 * Admin Validation Schemas
 *
 * Zod schemas for admin panel endpoints.
 */

import { z } from 'zod';
import {
  AGENT_ALERT_STATUSES,
  AGENT_FUNDING_OVERRIDE_STATUSES,
  WALLET_AGENT_STATUSES,
} from '@sanctuary/shared/constants/adminAgents';
import { UuidSchema, UsernameSchema, EmailSchema, NetworkTypeSchema, PaginationSchema } from './common';
import { PasswordSchema } from './auth';
import { isKnownFeatureFlagKey, UNKNOWN_FEATURE_FLAG_KEY_MESSAGE } from '../../services/featureFlags/definitions';
import { ADMIN_GROUP_ROLE_VALUES } from '../admin/groupRoles';

// =============================================================================
// Electrum Server Configuration
// =============================================================================

const ElectrumServerUsageSchema = z.enum(['general', 'silent_payments', 'both']);

export const ElectrumServerSchema = z.object({
  type: z.enum(['public', 'custom']),
  host: z.string().min(1, 'Host is required'),
  port: z.coerce.number().int().min(1).max(65535),
  useSsl: z.boolean().default(true),
  user: z.string().optional(),
  password: z.string().optional(),
});

export const CreateElectrumServerSchema = z.object({
  label: z.string().min(1).max(100),
  host: z.string().min(1, 'Host is required'),
  port: z.coerce.number().int().min(1).max(65535),
  useSsl: z.boolean().default(true),
  priority: z.number().int().min(0).max(100).optional(),
  enabled: z.boolean().default(true),
  network: NetworkTypeSchema.default('mainnet'),
  serverUsage: ElectrumServerUsageSchema.default('general'),
});

export const UpdateElectrumServerSchema = z.object({
  label: z.string().min(1).max(100).optional(),
  host: z.string().min(1).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  useSsl: z.boolean().optional(),
  priority: z.number().int().min(0).max(100).optional(),
  enabled: z.boolean().optional(),
  network: NetworkTypeSchema.optional(),
  serverUsage: ElectrumServerUsageSchema.optional(),
});

export const TestElectrumServerSchema = z.object({
  host: z.string().min(1, 'Host is required'),
  port: z.coerce.number().int().min(1).max(65535),
  useSsl: z.boolean().default(false),
  network: NetworkTypeSchema.optional(),
});

export const ReorderElectrumServersSchema = z.object({
  serverIds: z.array(z.string().min(1)).min(1, 'At least one server ID is required'),
});

// =============================================================================
// Mempool API Configuration
// =============================================================================

export const MempoolConfigSchema = z.object({
  host: z.string().min(1, 'Host is required'),
  port: z.coerce.number().int().min(1).max(65535),
  username: z.string().optional(),
  password: z.string().optional(),
});

// =============================================================================
// User Management
// =============================================================================

export const CreateUserSchema = z.object({
  username: UsernameSchema,
  password: PasswordSchema,
  email: EmailSchema,
  isAdmin: z.boolean().default(false),
});

export const UpdateUserSchema = z.object({
  username: UsernameSchema.optional(),
  password: PasswordSchema.optional(),
  email: z.union([EmailSchema, z.literal('')]).optional(),
  isAdmin: z.boolean().optional(),
});

export const UserIdParamSchema = z.object({
  userId: UuidSchema,
});

// =============================================================================
// Group Management
// =============================================================================

export const CreateGroupSchema = z.object({
  name: z.string({ message: 'Group name is required' }).min(1, 'Group name is required').max(100),
  description: z.string().max(500).optional().nullable(),
  purpose: z.string().max(200).optional().nullable(),
  memberIds: z.array(z.string().min(1)).optional(),
});

export const UpdateGroupSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(500).optional().nullable(),
  purpose: z.string().max(200).optional().nullable(),
  memberIds: z.array(z.string().min(1)).optional(),
});

export const GroupIdParamSchema = z.object({
  groupId: UuidSchema,
});

export const AddGroupMemberSchema = z.object({
  userId: z.string({ message: 'User ID is required' }).min(1, 'User ID is required'),
  role: z
    .enum(ADMIN_GROUP_ROLE_VALUES, {
      message: 'Group member role must be member or admin',
    })
    .default('member'),
});

// =============================================================================
// System Settings
// =============================================================================

// Shape only. Keys and value types are validated against the settings registry
// (services/systemSettingsRegistry) by updateAdminSettings before any write.
export const SystemSettingsUpdateSchema = z.record(z.string(), z.unknown()).refine(obj => Object.keys(obj).length > 0, {
  message: 'At least one setting is required',
});

// =============================================================================
// Backup & Restore
// =============================================================================

export const CreateBackupSchema = z.object({
  includeCache: z.boolean().default(false),
  description: z.string().max(500).optional(),
});

export const EncryptionKeysRequestSchema = z.object({
  password: z.string().min(1, 'Password confirmation required to view encryption keys'),
});

const BackupPayloadSchema = z
  .object({
    meta: z.record(z.string(), z.unknown()),
    data: z.record(z.string(), z.unknown()),
  })
  .passthrough();

export const RestoreBackupSchema = z.object({
  backup: BackupPayloadSchema,
});

export const ConfirmRestoreSchema = z.object({
  backup: BackupPayloadSchema,
  confirmationCode: z.string().refine(code => code === 'CONFIRM_RESTORE', 'Confirmation code must be CONFIRM_RESTORE'),
});

// =============================================================================
// Audit Log Filters
// =============================================================================

export const AuditLogFilterSchema = PaginationSchema.extend({
  category: z.enum(['auth', 'user', 'wallet', 'device', 'admin', 'backup', 'mcp', 'system']).optional(),
  action: z.string().optional(),
  userId: UuidSchema.optional(),
  success: z.coerce.boolean().optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

// =============================================================================
// MCP API Keys
// =============================================================================

export const CreateMcpApiKeySchema = z.object({
  userId: UuidSchema,
  name: z.string().min(1, 'Key name is required').max(100),
  walletIds: z.array(UuidSchema).max(100).optional(),
  allowAuditLogs: z.boolean().default(false),
  expiresAt: z.coerce.date().optional(),
});

export const McpApiKeyIdParamSchema = z.object({
  keyId: UuidSchema,
});

// =============================================================================
// Wallet Agents
// =============================================================================

const AgentStatusSchema = z.enum(WALLET_AGENT_STATUSES);
const AgentSatsLimitSchema = z
  .union([z.string(), z.number(), z.bigint()])
  .refine(value => {
    /* v8 ignore start -- API inputs arrive as strings; number/bigint support is defensive for internal callers */
    if (typeof value === 'bigint') return value >= 0n;
    if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0;
    /* v8 ignore stop */
    return /^\d+$/.test(value.trim());
  }, 'Satoshi limits must be non-negative whole numbers')
  .transform(value => BigInt(value));
const NullableAgentSatsLimitSchema = z.union([AgentSatsLimitSchema, z.null()]);
const NullableAgentIntegerSchema = z.union([z.coerce.number().int().min(1).max(10080), z.null()]);
const AgentAlertStatusSchema = z.enum(AGENT_ALERT_STATUSES);
const AgentFundingOverrideStatusSchema = z.enum(AGENT_FUNDING_OVERRIDE_STATUSES);

export const CreateWalletAgentSchema = z.object({
  userId: UuidSchema,
  name: z.string().min(1, 'Agent name is required').max(100),
  fundingWalletId: UuidSchema,
  operationalWalletId: UuidSchema,
  signerDeviceId: UuidSchema.nullish(),
  status: AgentStatusSchema.default('active'),
  maxFundingAmountSats: AgentSatsLimitSchema.optional(),
  maxOperationalBalanceSats: AgentSatsLimitSchema.optional(),
  dailyFundingLimitSats: AgentSatsLimitSchema.optional(),
  weeklyFundingLimitSats: AgentSatsLimitSchema.optional(),
  cooldownMinutes: z.coerce.number().int().min(0).max(525600).optional(),
  minOperationalBalanceSats: AgentSatsLimitSchema.optional(),
  largeOperationalSpendSats: AgentSatsLimitSchema.optional(),
  largeOperationalFeeSats: AgentSatsLimitSchema.optional(),
  repeatedFailureThreshold: z.coerce.number().int().min(1).max(100).optional(),
  repeatedFailureLookbackMinutes: z.coerce.number().int().min(1).max(10080).optional(),
  alertDedupeMinutes: z.coerce.number().int().min(1).max(10080).optional(),
  requireHumanApproval: z.boolean().default(true),
  notifyOnOperationalSpend: z.boolean().default(true),
  pauseOnUnexpectedSpend: z.boolean().default(false),
});

export const UpdateWalletAgentSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  status: AgentStatusSchema.optional(),
  maxFundingAmountSats: NullableAgentSatsLimitSchema.optional(),
  maxOperationalBalanceSats: NullableAgentSatsLimitSchema.optional(),
  dailyFundingLimitSats: NullableAgentSatsLimitSchema.optional(),
  weeklyFundingLimitSats: NullableAgentSatsLimitSchema.optional(),
  cooldownMinutes: z.union([z.coerce.number().int().min(0).max(525600), z.null()]).optional(),
  minOperationalBalanceSats: NullableAgentSatsLimitSchema.optional(),
  largeOperationalSpendSats: NullableAgentSatsLimitSchema.optional(),
  largeOperationalFeeSats: NullableAgentSatsLimitSchema.optional(),
  repeatedFailureThreshold: NullableAgentIntegerSchema.optional(),
  repeatedFailureLookbackMinutes: NullableAgentIntegerSchema.optional(),
  alertDedupeMinutes: NullableAgentIntegerSchema.optional(),
  requireHumanApproval: z.boolean().optional(),
  notifyOnOperationalSpend: z.boolean().optional(),
  pauseOnUnexpectedSpend: z.boolean().optional(),
});

export const ListWalletAgentsQuerySchema = z.object({
  walletId: UuidSchema.optional(),
});

export const ListAgentAlertsQuerySchema = z.object({
  status: AgentAlertStatusSchema.optional(),
  type: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const ListAgentFundingOverridesQuerySchema = z.object({
  status: AgentFundingOverrideStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const CreateAgentFundingOverrideSchema = z.object({
  maxAmountSats: AgentSatsLimitSchema.refine(value => value > 0n, 'Override amount must be greater than zero'),
  expiresAt: z.coerce.date(),
  reason: z.string().trim().min(1, 'Override reason is required').max(500),
});

export const CreateAgentApiKeySchema = z.object({
  name: z.string().min(1, 'Key name is required').max(100),
  allowedActions: z.array(z.string().min(1)).max(20).optional(),
  expiresAt: z.coerce.date().optional(),
});

export const WalletAgentIdParamSchema = z.object({
  agentId: UuidSchema,
});

export const AgentApiKeyIdParamSchema = z.object({
  agentId: UuidSchema,
  keyId: UuidSchema,
});

export const AgentFundingOverrideIdParamSchema = z.object({
  agentId: UuidSchema,
  overrideId: UuidSchema,
});

export const AgentAlertIdParamSchema = z.object({
  agentId: UuidSchema,
  alertId: UuidSchema,
});

// =============================================================================
// Feature Flags
// =============================================================================

export const UpdateFeatureFlagSchema = z.object({
  enabled: z.boolean(),
  reason: z.string().max(500).optional(),
});

export const FeatureFlagKeyParamSchema = z.object({
  key: z.string().min(1).refine(isKnownFeatureFlagKey, {
    message: UNKNOWN_FEATURE_FLAG_KEY_MESSAGE,
  }),
});

export const FeatureFlagAuditQuerySchema = z.object({
  key: z
    .string()
    .min(1)
    .refine(isKnownFeatureFlagKey, {
      message: UNKNOWN_FEATURE_FLAG_KEY_MESSAGE,
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

// =============================================================================
// Type Exports
// =============================================================================

export type ElectrumServerInput = z.infer<typeof ElectrumServerSchema>;
export type CreateElectrumServerInput = z.infer<typeof CreateElectrumServerSchema>;
export type UpdateElectrumServerInput = z.infer<typeof UpdateElectrumServerSchema>;
export type CreateUserInput = z.infer<typeof CreateUserSchema>;
export type UpdateUserInput = z.infer<typeof UpdateUserSchema>;
export type CreateGroupInput = z.infer<typeof CreateGroupSchema>;
export type UpdateGroupInput = z.infer<typeof UpdateGroupSchema>;
export type AuditLogFilter = z.infer<typeof AuditLogFilterSchema>;
export type CreateMcpApiKeyInput = z.infer<typeof CreateMcpApiKeySchema>;
export type CreateWalletAgentInput = z.infer<typeof CreateWalletAgentSchema>;
export type UpdateWalletAgentInput = z.infer<typeof UpdateWalletAgentSchema>;
export type CreateAgentApiKeyInput = z.infer<typeof CreateAgentApiKeySchema>;
export type CreateAgentFundingOverrideInput = z.infer<typeof CreateAgentFundingOverrideSchema>;
export type UpdateFeatureFlagInput = z.infer<typeof UpdateFeatureFlagSchema>;
export type FeatureFlagAuditQuery = z.infer<typeof FeatureFlagAuditQuerySchema>;
