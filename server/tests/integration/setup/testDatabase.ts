/**
 * Integration Test Database Setup
 *
 * Uses a separate PostgreSQL test database within the existing Docker container.
 * Requires TEST_DATABASE_URL to be set, or falls back to using the main DATABASE_URL
 * with a test schema.
 */

import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { resolvePrismaTransactionTimeoutOptions } from '../../../src/models/prismaTransactionOptions';
import { assertAllowedIntegrationDbTarget } from '../../../../scripts/ci/integration-db-guard.mjs';

let prisma: PrismaClient | null = null;
let isSetup = false;

/**
 * Check if database is available for integration tests
 */
export function canRunIntegrationTests(): boolean {
  return !!(process.env.DATABASE_URL || process.env.TEST_DATABASE_URL);
}

/**
 * Set up the test database connection
 */
export async function setupTestDatabase(): Promise<PrismaClient> {
  if (prisma && isSetup) {
    return prisma;
  }

  const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error(
      'No database URL available. Set DATABASE_URL or TEST_DATABASE_URL to run integration tests.'
    );
  }

  // P2 `prepare-integration-db-no-production-guard`: refuse to migrate/connect
  // against anything but a loopback host, the compose/CI `postgres` service,
  // or an explicit, already-proven opt-in. See integration-db-guard.mjs.
  assertAllowedIntegrationDbTarget(databaseUrl);

  // Create Prisma client for test database
  const adapter = new PrismaPg({ connectionString: databaseUrl });
  const transactionOptions = resolvePrismaTransactionTimeoutOptions(process.env);
  prisma = new PrismaClient({
    adapter,
    ...(transactionOptions === undefined ? {} : { transactionOptions }),
  });

  try {
    await prisma.$connect();
    isSetup = true;

    // Seed with minimal required data
    await seedTestData(prisma);

    return prisma;
  } catch (error) {
    console.error('Failed to connect to test database:', error);
    throw error;
  }
}

/**
 * Seed minimal required data for tests
 */
async function seedTestData(client: PrismaClient): Promise<void> {
  // Create default system settings if they don't exist
  const defaultSettings = [
    { key: 'confirmationThreshold', value: '3' },
    { key: 'deepConfirmationThreshold', value: '100' },
    { key: 'dustThreshold', value: '546' },
  ];

  for (const setting of defaultSettings) {
    await client.systemSetting.upsert({
      where: { key: setting.key },
      update: { value: setting.value },
      create: setting,
    });
  }
}

/**
 * Tables cleared by cleanupTestData(). Preserves system_settings and
 * feature_flags so baseline configuration survives between tests.
 */
const CLEANUP_TABLES_SQL = [
  '"transaction_labels"',
  '"address_labels"',
  '"labels"',
  '"transaction_signing_intents"',
  '"transaction_inputs"',
  '"transaction_outputs"',
  '"draft_utxo_locks"',
  '"draft_transactions"',
  '"transactions"',
  '"utxos"',
  '"addresses"',
  '"network_subscription_coverage_state"',
  '"network_header_reconciliation_headers"',
  '"network_header_reconciliations"',
  '"network_header_history"',
  '"network_header_checkpoints"',
  '"wallet_devices"',
  '"mobile_permissions"',
  '"wallet_users"',
  '"wallets"',
  '"device_accounts"',
  '"device_users"',
  '"devices"',
  '"hardware_device_models"',
  '"email_verification_tokens"',
  '"refresh_tokens"',
  '"revoked_tokens"',
  '"push_devices"',
  '"ownership_transfers"',
  '"group_members"',
  '"groups"',
  '"users"',
  '"audit_logs"',
  '"price_data"',
  '"fee_estimates"',
  '"electrum_servers"',
  '"node_configs"',
].join(', ');

/**
 * Truncate all test data tables in a single statement while preserving
 * system_settings and feature_flags (neither has FKs into these tables).
 */
export async function truncateTestTables(client: PrismaClient): Promise<void> {
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${CLEANUP_TABLES_SQL} RESTART IDENTITY CASCADE`);
}

/**
 * Clean all test data between tests
 * Only cleans data created during tests, preserves system settings
 */
export async function cleanupTestData(): Promise<void> {
  if (!prisma) return;

  await truncateTestTables(prisma);
}

/**
 * Tear down test database connection
 */
export async function teardownTestDatabase(): Promise<void> {
  if (prisma) {
    await prisma.$disconnect();
    prisma = null;
    isSetup = false;
  }
}

/**
 * Get the test Prisma client
 */
export function getTestPrisma(): PrismaClient {
  if (!prisma) {
    throw new Error('Test database not initialized. Call setupTestDatabase() first.');
  }
  return prisma;
}
