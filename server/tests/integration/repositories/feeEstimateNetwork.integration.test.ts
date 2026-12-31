import { afterEach, describe, expect, it } from 'vitest';
import { priceDataRepository } from '../../../src/repositories/priceDataRepository';
import { getLatestFeeEstimate } from '../../../src/repositories/assistantRead/publicReads';
import { canRunIntegrationTests, getTestPrisma } from './setup/database';

const describeWithDb = canRunIntegrationTests() ? describe : describe.skip;

describeWithDb('FeeEstimate network scoping integration', () => {
  const insertedIds: string[] = [];

  afterEach(async () => {
    if (insertedIds.length === 0) return;
    const prisma = await getTestPrisma();
    await prisma.feeEstimate.deleteMany({ where: { id: { in: insertedIds } } });
    insertedIds.splice(0);
  });

  it('stores and reads latest fee estimates independently per Bitcoin network', async () => {
    const mainnet = await priceDataRepository.insertFeeEstimate({
      network: 'mainnet',
      fastest: 25,
      halfHour: 15,
      hour: 8,
    });
    const testnet = await priceDataRepository.insertFeeEstimate({
      network: 'testnet',
      fastest: 2,
      halfHour: 1,
      hour: 1,
    });
    const signet = await priceDataRepository.insertFeeEstimate({
      network: 'signet',
      fastest: 5,
      halfHour: 3,
      hour: 2,
    });
    insertedIds.push(mainnet.id, testnet.id, signet.id);

    expect(testnet.network).toBe('testnet3');

    await expect(getLatestFeeEstimate('mainnet')).resolves.toMatchObject({
      id: mainnet.id,
      network: 'mainnet',
      fastest: 25,
    });
    await expect(getLatestFeeEstimate('testnet3')).resolves.toMatchObject({
      id: testnet.id,
      network: 'testnet3',
      fastest: 2,
    });
    await expect(getLatestFeeEstimate('signet')).resolves.toMatchObject({
      id: signet.id,
      network: 'signet',
      fastest: 5,
    });
  });

  it('enforces the fee_estimates_network_check constraint in PostgreSQL', async () => {
    const prisma = await getTestPrisma();
    await expect(prisma.feeEstimate.create({
      data: {
        network: 'invalid-net',
        fastest: 1,
        halfHour: 1,
        hour: 1,
      },
    })).rejects.toThrow();
  });
});
