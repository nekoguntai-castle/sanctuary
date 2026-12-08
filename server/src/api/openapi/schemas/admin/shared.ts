/**
 * Admin OpenAPI Schemas
 *
 * Schema definitions for administrative endpoints.
 */

import {
  DEFAULT_AI_ENABLED,
  DEFAULT_AI_ENDPOINT,
  DEFAULT_AI_MODEL,
  DEFAULT_CONFIRMATION_THRESHOLD,
  DEFAULT_DEEP_CONFIRMATION_THRESHOLD,
  DEFAULT_DRAFT_EXPIRATION_DAYS,
  DEFAULT_DUST_THRESHOLD,
  DEFAULT_EMAIL_TOKEN_EXPIRY_HOURS,
  DEFAULT_EMAIL_VERIFICATION_REQUIRED,
  DEFAULT_SMTP_FROM_NAME,
  DEFAULT_SMTP_PORT,
} from '../../../../constants';
import {
  AI_PROVIDER_TYPES,
  DEFAULT_AI_PROVIDER_CAPABILITIES,
  DEFAULT_AI_PROVIDER_PROFILE_ID,
} from '../../../../services/ai/providerProfile';
import {
  AI_PROVIDER_CREDENTIAL_DISABLED_REASONS,
  AI_PROVIDER_CREDENTIAL_TYPES,
} from '../../../../services/ai/providerCredentials';
import { MONITORING_SERVICE_IDS } from '@sanctuary/shared/constants/adminMonitoring';
import { BITCOIN_NETWORKS } from '@sanctuary/shared/constants/bitcoin';
import {
  DEFAULT_NODE_MEMPOOL_ESTIMATOR,
  NODE_CONNECTION_MODE_VALUES,
  NODE_MEMPOOL_ESTIMATOR_VALUES,
  NODE_POOL_LOAD_BALANCING_VALUES,
} from '@sanctuary/shared/constants/nodeConfig';
import { FEATURE_FLAG_KEYS } from '../../../../services/featureFlags/definitions';
import {
  MAX_CONFIRMATION_THRESHOLD,
  MAX_DRAFT_EXPIRATION_DAYS,
  MAX_DUST_THRESHOLD,
  MAX_EMAIL_TOKEN_EXPIRY_HOURS,
  MAX_PORT,
} from '../../../../services/systemSettingsRegistry';
import { ADMIN_GROUP_ROLE_VALUES } from '../../../admin/groupRoles';

const aiProviderCapabilitiesSchema = {
  type: 'object',
  properties: {
    chat: { type: 'boolean', default: DEFAULT_AI_PROVIDER_CAPABILITIES.chat },
    toolCalls: {
      type: 'boolean',
      default: DEFAULT_AI_PROVIDER_CAPABILITIES.toolCalls,
    },
    strictJson: {
      type: 'boolean',
      default: DEFAULT_AI_PROVIDER_CAPABILITIES.strictJson,
    },
  },
  required: ['chat', 'toolCalls', 'strictJson'],
  additionalProperties: false,
} as const;

const aiProviderCredentialStateSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['none', ...AI_PROVIDER_CREDENTIAL_TYPES] },
    configured: { type: 'boolean' },
    needsReview: { type: 'boolean' },
    configuredAt: { type: 'string', format: 'date-time' },
    disabledReason: { type: 'string', enum: [...AI_PROVIDER_CREDENTIAL_DISABLED_REASONS] },
  },
  required: ['type', 'configured', 'needsReview'],
  additionalProperties: false,
} as const;

const aiProviderProfileSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    providerType: { type: 'string', enum: [...AI_PROVIDER_TYPES] },
    endpoint: { type: 'string' },
    model: { type: 'string' },
    capabilities: aiProviderCapabilitiesSchema,
    credentialState: aiProviderCredentialStateSchema,
  },
  required: ['id', 'name', 'providerType', 'endpoint', 'model', 'capabilities'],
  additionalProperties: false,
} as const;

const aiProviderCredentialUpdateSchema = {
  type: 'object',
  properties: {
    profileId: { type: 'string' },
    type: { type: 'string', enum: [...AI_PROVIDER_CREDENTIAL_TYPES], default: 'api-key' },
    apiKey: { type: 'string', writeOnly: true },
    clear: { type: 'boolean', default: false },
  },
  required: ['profileId'],
  additionalProperties: false,
} as const;

export const baseSettingsProperties = {
  registrationEnabled: { type: 'boolean', default: false },
  confirmationThreshold: { type: 'integer', minimum: 1, maximum: MAX_CONFIRMATION_THRESHOLD, default: DEFAULT_CONFIRMATION_THRESHOLD },
  deepConfirmationThreshold: { type: 'integer', minimum: 1, maximum: MAX_CONFIRMATION_THRESHOLD, default: DEFAULT_DEEP_CONFIRMATION_THRESHOLD },
  dustThreshold: { type: 'integer', minimum: 1, maximum: MAX_DUST_THRESHOLD, default: DEFAULT_DUST_THRESHOLD },
  draftExpirationDays: { type: 'integer', minimum: 1, maximum: MAX_DRAFT_EXPIRATION_DAYS, default: DEFAULT_DRAFT_EXPIRATION_DAYS },
  aiEnabled: { type: 'boolean', default: DEFAULT_AI_ENABLED },
  aiEndpoint: { type: 'string', default: DEFAULT_AI_ENDPOINT },
  aiModel: { type: 'string', default: DEFAULT_AI_MODEL },
  aiProviderProfiles: {
    type: 'array',
    items: aiProviderProfileSchema,
    default: [],
  },
  aiActiveProviderProfileId: {
    type: 'string',
    default: DEFAULT_AI_PROVIDER_PROFILE_ID,
  },
  aiActiveProviderProfile: aiProviderProfileSchema,
  'email.verificationRequired': { type: 'boolean', default: DEFAULT_EMAIL_VERIFICATION_REQUIRED },
  'email.tokenExpiryHours': { type: 'integer', minimum: 1, maximum: MAX_EMAIL_TOKEN_EXPIRY_HOURS, default: DEFAULT_EMAIL_TOKEN_EXPIRY_HOURS },
  'server.name': { type: 'string', maxLength: 100 },
  'smtp.host': { type: 'string', default: '' },
  'smtp.port': { type: 'integer', minimum: 1, maximum: MAX_PORT, default: DEFAULT_SMTP_PORT },
  'smtp.secure': { type: 'boolean', default: false },
  'smtp.user': { type: 'string', default: '' },
  'smtp.fromAddress': { type: 'string', default: '' },
  'smtp.fromName': { type: 'string', default: DEFAULT_SMTP_FROM_NAME },
  'smtp.configured': { type: 'boolean', default: false },
} as const;

// Derived response fields are not settable.
const RESPONSE_ONLY_SETTINGS = new Set(['aiActiveProviderProfile', 'smtp.configured']);

const baseAdminSettingsUpdateProperties = Object.fromEntries(
  Object.entries(baseSettingsProperties).filter(([key]) => !RESPONSE_ONLY_SETTINGS.has(key)),
) as Record<string, unknown>;

export const adminSettingsUpdateProperties = {
  ...baseAdminSettingsUpdateProperties,
  aiProviderCredentialUpdates: {
    type: 'array',
    items: aiProviderCredentialUpdateSchema,
    writeOnly: true,
  },
} as const;

export const NODE_CONFIG_TYPE_VALUES = ['electrum'] as const;
export { NODE_CONNECTION_MODE_VALUES };
export const NODE_LOAD_BALANCING_VALUES = NODE_POOL_LOAD_BALANCING_VALUES;
export const ELECTRUM_NETWORK_VALUES = BITCOIN_NETWORKS;
export const DEAD_LETTER_CATEGORY_VALUES = ['sync', 'push', 'telegram', 'notification', 'electrum', 'transaction', 'other'] as const;
export const MONITORING_SERVICE_VALUES = MONITORING_SERVICE_IDS;

export const nodeConfigPortInputSchema = {
  oneOf: [
    { type: 'string', pattern: '^\\d+$' },
    { type: 'integer', minimum: 1, maximum: 65535 },
  ],
} as const;

export const nodeConfigCountInputSchema = {
  oneOf: [
    { type: 'string', pattern: '^\\d+$' },
    { type: 'integer', minimum: 0 },
  ],
} as const;

export const nodeConfigNullablePortInputSchema = { ...nodeConfigPortInputSchema, nullable: true } as const;
export const nodeConfigNullableCountInputSchema = { ...nodeConfigCountInputSchema, nullable: true } as const;
export const nodeConnectionModeSchema = { type: 'string', enum: [...NODE_CONNECTION_MODE_VALUES] } as const;
export const nodeLoadBalancingSchema = { type: 'string', enum: [...NODE_LOAD_BALANCING_VALUES] } as const;
export const nodeMempoolEstimatorSchema = {
  type: 'string',
  enum: [...NODE_MEMPOOL_ESTIMATOR_VALUES],
  default: DEFAULT_NODE_MEMPOOL_ESTIMATOR,
} as const;

export const electrumServerMutableProperties = {
  label: { type: 'string', minLength: 1 },
  host: { type: 'string', minLength: 1 },
  port: nodeConfigPortInputSchema,
  useSsl: { type: 'boolean', default: true },
  priority: { type: 'integer', minimum: 0 },
  enabled: { type: 'boolean', default: true },
  network: { type: 'string', enum: [...ELECTRUM_NETWORK_VALUES], default: 'mainnet' },
} as const;

export const adminSuccessResponseSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
  },
  required: ['success'],
} as const;

const FEE_ESTIMATOR_URL_DESCRIPTION =
  "Mempool API fee estimator URL. An empty string means fees come from the Electrum server (also returned when unset).";

export const nodeConfigResponseProperties = {
  type: { type: 'string', enum: [...NODE_CONFIG_TYPE_VALUES] },
  host: { type: 'string' },
  port: { type: 'string' },
  useSsl: { type: 'boolean' },
  allowSelfSignedCert: { type: 'boolean' },
  user: { type: 'string', nullable: true },
  hasPassword: { type: 'boolean' },
  explorerUrl: { type: 'string', nullable: true },
  feeEstimatorUrl: { type: 'string', nullable: true, description: FEE_ESTIMATOR_URL_DESCRIPTION },
  testnet3ExplorerUrl: { type: 'string', nullable: true },
  testnet3FeeEstimatorUrl: { type: 'string', nullable: true, description: FEE_ESTIMATOR_URL_DESCRIPTION },
  testnet4ExplorerUrl: { type: 'string', nullable: true },
  testnet4FeeEstimatorUrl: { type: 'string', nullable: true, description: FEE_ESTIMATOR_URL_DESCRIPTION },
  signetExplorerUrl: { type: 'string', nullable: true },
  signetFeeEstimatorUrl: { type: 'string', nullable: true, description: FEE_ESTIMATOR_URL_DESCRIPTION },
  mempoolEstimator: nodeMempoolEstimatorSchema,
  poolEnabled: { type: 'boolean' },
  poolMinConnections: { type: 'integer', minimum: 0 },
  poolMaxConnections: { type: 'integer', minimum: 0 },
  poolLoadBalancing: nodeLoadBalancingSchema,
  mainnetMode: nodeConnectionModeSchema,
  mainnetSingletonHost: { type: 'string', nullable: true },
  mainnetSingletonPort: { type: 'integer', nullable: true, minimum: 1, maximum: 65535 },
  mainnetSingletonSsl: { type: 'boolean', nullable: true },
  mainnetPoolMin: { type: 'integer', nullable: true, minimum: 0 },
  mainnetPoolMax: { type: 'integer', nullable: true, minimum: 0 },
  mainnetPoolLoadBalancing: nodeLoadBalancingSchema,
  testnet3Enabled: { type: 'boolean' },
  testnet3Mode: nodeConnectionModeSchema,
  testnet3SingletonHost: { type: 'string', nullable: true },
  testnet3SingletonPort: { type: 'integer', nullable: true, minimum: 1, maximum: 65535 },
  testnet3SingletonSsl: { type: 'boolean', nullable: true },
  testnet3PoolMin: { type: 'integer', nullable: true, minimum: 0 },
  testnet3PoolMax: { type: 'integer', nullable: true, minimum: 0 },
  testnet3PoolLoadBalancing: nodeLoadBalancingSchema,
  testnet4Enabled: { type: 'boolean' },
  testnet4Mode: nodeConnectionModeSchema,
  testnet4SingletonHost: { type: 'string', nullable: true },
  testnet4SingletonPort: { type: 'integer', nullable: true, minimum: 1, maximum: 65535 },
  testnet4SingletonSsl: { type: 'boolean', nullable: true },
  testnet4PoolMin: { type: 'integer', nullable: true, minimum: 0 },
  testnet4PoolMax: { type: 'integer', nullable: true, minimum: 0 },
  testnet4PoolLoadBalancing: nodeLoadBalancingSchema,
  testnetEnabled: { type: 'boolean' },
  testnetMode: nodeConnectionModeSchema,
  testnetSingletonHost: { type: 'string', nullable: true },
  testnetSingletonPort: { type: 'integer', nullable: true, minimum: 1, maximum: 65535 },
  testnetSingletonSsl: { type: 'boolean', nullable: true },
  testnetPoolMin: { type: 'integer', nullable: true, minimum: 0 },
  testnetPoolMax: { type: 'integer', nullable: true, minimum: 0 },
  testnetPoolLoadBalancing: nodeLoadBalancingSchema,
  signetEnabled: { type: 'boolean' },
  signetMode: nodeConnectionModeSchema,
  signetSingletonHost: { type: 'string', nullable: true },
  signetSingletonPort: { type: 'integer', nullable: true, minimum: 1, maximum: 65535 },
  signetSingletonSsl: { type: 'boolean', nullable: true },
  signetPoolMin: { type: 'integer', nullable: true, minimum: 0 },
  signetPoolMax: { type: 'integer', nullable: true, minimum: 0 },
  signetPoolLoadBalancing: nodeLoadBalancingSchema,
  proxyEnabled: { type: 'boolean' },
  proxyHost: { type: 'string', nullable: true },
  proxyPort: { type: 'integer', nullable: true, minimum: 1, maximum: 65535 },
  proxyUsername: { type: 'string', nullable: true },
  proxyPassword: {
    type: 'string',
    nullable: true,
    description: 'Masked as ******** when a proxy password is configured.',
  },
  servers: {
    type: 'array',
    items: { $ref: '#/components/schemas/AdminElectrumServer' },
  },
} as const;

export const nodeConfigUpdateRequestProperties = {
  ...nodeConfigResponseProperties,
  port: nodeConfigPortInputSchema,
  user: { type: 'string', nullable: true },
  password: { type: 'string', format: 'password' },
  proxyPort: nodeConfigNullablePortInputSchema,
  proxyPassword: { type: 'string', format: 'password' },
  mainnetSingletonPort: nodeConfigNullablePortInputSchema,
  mainnetPoolMin: nodeConfigNullableCountInputSchema,
  mainnetPoolMax: nodeConfigNullableCountInputSchema,
  testnet3SingletonPort: nodeConfigNullablePortInputSchema,
  testnet3PoolMin: nodeConfigNullableCountInputSchema,
  testnet3PoolMax: nodeConfigNullableCountInputSchema,
  testnet4SingletonPort: nodeConfigNullablePortInputSchema,
  testnet4PoolMin: nodeConfigNullableCountInputSchema,
  testnet4PoolMax: nodeConfigNullableCountInputSchema,
  testnetSingletonPort: nodeConfigNullablePortInputSchema,
  testnetPoolMin: nodeConfigNullableCountInputSchema,
  testnetPoolMax: nodeConfigNullableCountInputSchema,
  signetSingletonPort: nodeConfigNullablePortInputSchema,
  signetPoolMin: nodeConfigNullableCountInputSchema,
  signetPoolMax: nodeConfigNullableCountInputSchema,
} as const;

export { FEATURE_FLAG_KEYS, ADMIN_GROUP_ROLE_VALUES };
