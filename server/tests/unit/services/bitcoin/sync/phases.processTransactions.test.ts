import { beforeEach, describe, vi } from 'vitest';
/**
 * Sync Phase Tests — processTransactionsPhase
 *
 * Unit tests for the processTransactionsPhase sync pipeline phase.
 */

import { resetPrismaMocks } from '../../../../mocks/prisma';
import { mockPrismaClient } from '../../../../mocks/prisma';
import { resetElectrumMocks } from '../../../../mocks/electrum';
import { registerProcessTransactionBatchIoTests } from './phasesProcessTransactions/batch-io.contracts';
import { registerProcessTransactionClassificationTests } from './phasesProcessTransactions/classification.contracts';
import { registerProcessTransactionClassificationIndexTests } from './phasesProcessTransactions/classification.index.contracts';
import { registerProcessTransactionLabelsDedupeEdgeTests } from './phasesProcessTransactions/labels-dedupe-edge.contracts';
import { registerProcessTransactionNotificationsRbfTests } from './phasesProcessTransactions/notifications-rbf.contracts';
import { registerProcessTransactionStoreIoEdgeTests } from './phasesProcessTransactions/store-io-edge.contracts';
import { registerProcessTransactionStoreIoPrimaryTests } from './phasesProcessTransactions/store-io-primary.contracts';
import { registerProcessTransactionProgressTimestampTests } from './phasesProcessTransactions/progress-timestamps.contracts';
import { registerProcessTransactionIncompleteReceiveNotificationTests } from './phasesProcessTransactions/incomplete-receive-notifications.contracts';
import { getBlockTimestamp } from '../../../../../src/services/bitcoin/utils/blockHeight';

describe('Sync Phases', () => {
  beforeEach(() => {
    resetPrismaMocks();
    resetElectrumMocks();
  });

  describe('processTransactionsPhase', () => {
    const walletId = 'test-wallet';

    beforeEach(() => {
      vi.clearAllMocks();
      mockPrismaClient.transaction.findMany.mockResolvedValue([]);
      mockPrismaClient.transaction.createManyAndReturn.mockImplementation(async (args: any) => args.data);
      mockPrismaClient.transactionInput.createMany.mockResolvedValue({ count: 0 });
      mockPrismaClient.transactionOutput.createMany.mockResolvedValue({ count: 0 });
      mockPrismaClient.addressLabel.findMany.mockResolvedValue([]);
      vi.mocked(getBlockTimestamp).mockResolvedValue(new Date('2024-01-15T12:00:00Z'));
    });

    registerProcessTransactionClassificationTests(walletId);
    registerProcessTransactionClassificationIndexTests(walletId);
    registerProcessTransactionBatchIoTests(walletId);
    registerProcessTransactionNotificationsRbfTests(walletId);
    registerProcessTransactionStoreIoPrimaryTests(walletId);
    registerProcessTransactionStoreIoEdgeTests(walletId);
    registerProcessTransactionLabelsDedupeEdgeTests(walletId);
    registerProcessTransactionProgressTimestampTests(walletId);
    registerProcessTransactionIncompleteReceiveNotificationTests(walletId);
  });
});
