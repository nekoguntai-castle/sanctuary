import { PrismaClient } from '../../../../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { resolvePrismaTransactionTimeoutOptions } from '../../../../src/models/prismaTransactionOptions';
import { assertAllowedIntegrationDbTarget } from '../../../../../scripts/ci/integration-db-guard.mjs';

let prisma: PrismaClient | null = null;
let isSetup = false;

export function canRunIntegrationTests(): boolean {
  return !!(process.env.DATABASE_URL || process.env.TEST_DATABASE_URL);
}

export async function getTestPrisma(): Promise<PrismaClient> {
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

  const adapter = new PrismaPg({ connectionString: databaseUrl });
  const transactionOptions = resolvePrismaTransactionTimeoutOptions(process.env);
  prisma = new PrismaClient({
    adapter,
    ...(transactionOptions === undefined ? {} : { transactionOptions }),
  });

  await prisma.$connect();
  isSetup = true;

  return prisma;
}

export async function disconnectTestDatabase(): Promise<void> {
  if (prisma) {
    await prisma.$disconnect();
    prisma = null;
    isSetup = false;
  }
}

export async function withTestTransaction<T>(
  fn: (tx: PrismaClient) => Promise<T>
): Promise<T> {
  const client = await getTestPrisma();

  try {
    return await client.$transaction(async (tx) => {
      const result = await fn(tx as unknown as PrismaClient);
      throw new RollbackError(result);
    });
  } catch (error) {
    if (error instanceof RollbackError) {
      return error.result as T;
    }
    throw error;
  }
}

class RollbackError extends Error {
  constructor(public result: unknown) {
    super('Rollback');
    this.name = 'RollbackError';
  }
}

export async function cleanupTestData(): Promise<void> {
  const client = await getTestPrisma();

  // Execute all table clears in one batched transaction (1 commit round-trip
  // instead of 40 sequential auto-commit statements) while keeping DELETE
  // semantics (no relfilenode fsyncs or ACCESS EXCLUSIVE TRUNCATE locks).
  await client.$transaction([
    client.transactionLabel.deleteMany(),
    client.addressLabel.deleteMany(),
    client.label.deleteMany(),

    client.transactionSigningIntent.deleteMany(),
    client.transactionInput.deleteMany(),
    client.transactionOutput.deleteMany(),
    client.draftUtxoLock.deleteMany(),
    client.draftTransaction.deleteMany(),
    client.transaction.deleteMany(),
    client.uTXO.deleteMany(),
    client.address.deleteMany(),
    client.networkSubscriptionCoverageState.deleteMany(),
    client.networkHeaderReconciliationHeader.deleteMany(),
    client.networkHeaderReconciliation.deleteMany(),
    client.networkHeaderHistory.deleteMany(),
    client.networkHeaderCheckpoint.deleteMany(),
    client.walletDevice.deleteMany(),
    client.mobilePermission.deleteMany(),
    client.walletUser.deleteMany(),
    client.wallet.deleteMany(),

    client.deviceAccount.deleteMany(),
    client.deviceUser.deleteMany(),
    client.device.deleteMany(),
    client.hardwareDeviceModel.deleteMany(),

    client.emailVerificationToken.deleteMany(),
    client.refreshToken.deleteMany(),
    client.consumedTotpStep.deleteMany(),
    client.revokedToken.deleteMany(),
    client.pushDevice.deleteMany(),
    client.ownershipTransfer.deleteMany(),
    client.groupMember.deleteMany(),
    client.group.deleteMany(),
    client.user.deleteMany(),

    client.auditLog.deleteMany(),
    client.priceData.deleteMany(),
    client.feeEstimate.deleteMany(),
    client.electrumServer.deleteMany(),
    client.nodeConfig.deleteMany(),
  ]);
}
