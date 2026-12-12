/**
 * Non-regression tests for dispatch.ts — the unified entry point that callers
 * use instead of choosing between queued and inline notifications themselves.
 *
 * The dual-path bug (some callers retry, others don't, depending on which
 * function they imported) is fixed by routing every caller through this
 * helper. These tests pin down the contract:
 *
 *   1. When the BullMQ queue is healthy, the helper enqueues and never
 *      falls back to the inline path.
 *   2. When the queue rejects (Redis unavailable), the helper falls back
 *      to inline so notifications still go out — best-effort instead of
 *      silently dropped.
 *   3. Empty inputs are no-ops; neither path is invoked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockDispatcher,
  mockNotificationService,
  mockLogger,
  mockRecordTelemetry,
  mockRecordCaptureTerminal,
} = vi.hoisted(() => ({
  mockDispatcher: {
    queueTransactionNotification: vi.fn(),
    queueDraftNotification: vi.fn(),
  },
  mockNotificationService: {
    notifyNewTransactions: vi.fn(),
    notifyNewDraft: vi.fn(),
  },
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  mockRecordTelemetry: vi.fn(),
  mockRecordCaptureTerminal: vi.fn(),
}));

vi.mock('../../../../src/infrastructure', () => mockDispatcher);
vi.mock('../../../../src/services/notifications/notificationService', () => mockNotificationService);
vi.mock('../../../../src/services/notifications/telemetry', () => ({
  recordNotificationTelemetry: mockRecordTelemetry,
}));
vi.mock('../../../../src/utils/logger', () => ({
  createLogger: vi.fn(() => mockLogger),
}));
vi.mock('../../../../src/services/supportPackage/capture', () => ({
  controlledCaptureObservations: { recordTerminal: mockRecordCaptureTerminal },
}));

import {
  handoffBroadcastAlert,
  dispatchTransactionNotifications,
  dispatchDraftNotification,
} from '../../../../src/services/notifications/dispatch';

const transactionFixture = {
  txid: 'tx-1',
  type: 'received' as const,
  amount: 1000n,
  feeSats: 250n,
};

// Deliberately leave agent fields unset on the base fixture so the helper's
// `?? null` / `?? false` branches fire when the test passes the fixture
// straight through (covers the "agent fields absent" branch — the agent
// metadata test below covers the "agent fields present" branch).
const draftFixture = {
  id: 'draft-1',
  amount: 1500n,
  recipient: 'bc1qexample',
  feeRate: 10,
  label: 'rent',
};

describe('handoffBroadcastAlert', () => {
  const alert = { ...transactionFixture, walletId: 'wallet' };
  beforeEach(() => vi.clearAllMocks());

  it('hands off string amounts to the queue without inline duplication', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValueOnce({ outcome: 'resolved' });
    expect(await handoffBroadcastAlert(alert)).toBe(true);
    expect(mockDispatcher.queueTransactionNotification).toHaveBeenCalledWith({
      ...alert, amount: '1000', feeSats: '250',
    });
    expect(mockNotificationService.notifyNewTransactions).not.toHaveBeenCalled();
  });

  it('does not race an uncertain add against inline dispatch', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValueOnce({ outcome: 'failed', failureClass: 'queue_add_failed' });
    expect(await handoffBroadcastAlert({ ...alert, feeSats: null })).toBe(false);
    expect(mockDispatcher.queueTransactionNotification).toHaveBeenCalledWith(expect.objectContaining({ feeSats: null }));
    expect(mockNotificationService.notifyNewTransactions).not.toHaveBeenCalled();
  });

  it.each([
    ['accepted', true], ['partial', true], ['no_recipients', true],
    ['ambiguous', false], ['rejected', false], ['not_registered', false],
  ])('handles inline %s when Redis is offline', async (outcome, resolved) => {
    mockDispatcher.queueTransactionNotification.mockResolvedValueOnce({ outcome: 'failed', failureClass: 'redis_unavailable' });
    mockNotificationService.notifyNewTransactions.mockResolvedValueOnce([{ outcome, success: resolved, usersNotified: 0 }]);
    expect(await handoffBroadcastAlert(alert)).toBe(resolved);
    expect(mockNotificationService.notifyNewTransactions).toHaveBeenCalledWith('wallet', [transactionFixture]);
  });
});

describe('dispatchTransactionNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNotificationService.notifyNewTransactions.mockResolvedValue([]);
  });

  it('queues every transaction when Redis is healthy and never falls back to inline', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValue(true);

    await dispatchTransactionNotifications('wallet-1', [transactionFixture, { ...transactionFixture, txid: 'tx-2' }]);

    expect(mockDispatcher.queueTransactionNotification).toHaveBeenCalledTimes(2);
    expect(mockDispatcher.queueTransactionNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      walletId: 'wallet-1',
      txid: 'tx-1',
      type: 'received',
      amount: '1000',
      feeSats: '250',
    }));
    expect(mockNotificationService.notifyNewTransactions).not.toHaveBeenCalled();
  });

  it('falls back to inline delivery when the first queue attempt fails (Redis down)', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValue(false);

    await dispatchTransactionNotifications('wallet-1', [transactionFixture, { ...transactionFixture, txid: 'tx-2' }]);

    expect(mockDispatcher.queueTransactionNotification).toHaveBeenCalledTimes(1);
    expect(mockNotificationService.notifyNewTransactions).toHaveBeenCalledWith('wallet-1', expect.arrayContaining([
      expect.objectContaining({ txid: 'tx-1' }),
      expect.objectContaining({ txid: 'tx-2' }),
    ]));
    expect(mockRecordTelemetry).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'inline_fallback_attempted',
      path: 'inline',
    }));
    expect(mockRecordTelemetry).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'inline_terminal_outcome',
      outcome: 'not_registered',
    }));
  });

  it('falls back inline for later queue failures instead of silently dropping them', async () => {
    mockDispatcher.queueTransactionNotification
      .mockResolvedValueOnce({
        outcome: 'resolved',
        failureClass: 'none',
        deduplication: 'unknown',
      })
      .mockResolvedValueOnce({
        outcome: 'failed',
        failureClass: 'queue_add_failed',
        deduplication: 'unknown',
      });
    mockNotificationService.notifyNewTransactions.mockResolvedValueOnce([]);

    await dispatchTransactionNotifications('wallet-1', [
      transactionFixture,
      { ...transactionFixture, txid: 'tx-2' },
    ]);

    expect(mockNotificationService.notifyNewTransactions).toHaveBeenCalledTimes(1);
    expect(mockNotificationService.notifyNewTransactions).toHaveBeenCalledWith(
      'wallet-1',
      [expect.objectContaining({ txid: 'tx-2' })],
    );
  });

  it('records the matched Telegram category for each inline transaction', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValue(false);
    mockNotificationService.notifyNewTransactions.mockResolvedValueOnce([{
      channelId: 'telegram',
      success: true,
      usersNotified: 1,
      outcome: 'accepted',
      failureClass: 'none',
    }]);
    await dispatchTransactionNotifications('wallet-1', [transactionFixture]);
    expect(mockRecordCaptureTerminal).toHaveBeenCalledWith({
      walletId: 'wallet-1',
      txid: 'tx-1',
      outcome: 'accepted',
      failureClass: 'none',
      telegramOutcome: 'accepted',
      telegramFailureClass: 'none',
      terminalState: 'completed',
      path: 'inline',
    });
  });

  it('records and contains a later inline fallback failure', async () => {
    mockDispatcher.queueTransactionNotification
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    mockNotificationService.notifyNewTransactions.mockRejectedValueOnce(
      new Error('later inline broke'),
    );

    await expect(dispatchTransactionNotifications('wallet-1', [
      transactionFixture,
      { ...transactionFixture, txid: 'tx-2', feeSats: null },
    ])).resolves.toBeUndefined();

    expect(mockDispatcher.queueTransactionNotification).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ txid: 'tx-2', feeSats: null }),
    );
    expect(mockRecordTelemetry).toHaveBeenLastCalledWith(expect.objectContaining({
      stage: 'inline_terminal_outcome',
      outcome: 'ambiguous',
      failureClass: 'internal',
    }));
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Inline transaction notification failed',
      expect.objectContaining({ error: 'later inline broke', walletId: 'wallet-1' }),
    );
  });

  it('returns early on empty input without touching either path', async () => {
    await dispatchTransactionNotifications('wallet-1', []);

    expect(mockDispatcher.queueTransactionNotification).not.toHaveBeenCalled();
    expect(mockNotificationService.notifyNewTransactions).not.toHaveBeenCalled();
  });

  it('serializes BigInt fee fields, including null when fee is missing', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValue(true);

    await dispatchTransactionNotifications('wallet-1', [{ ...transactionFixture, feeSats: null }]);

    expect(mockDispatcher.queueTransactionNotification).toHaveBeenCalledWith(expect.objectContaining({
      feeSats: null,
    }));
  });

  it('logs and swallows when the inline fallback also throws (best-effort delivery)', async () => {
    mockDispatcher.queueTransactionNotification.mockResolvedValue(false);
    mockNotificationService.notifyNewTransactions.mockRejectedValueOnce(new Error('inline broke'));

    await expect(dispatchTransactionNotifications('wallet-1', [transactionFixture])).resolves.toBeUndefined();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Inline transaction notification failed',
      expect.objectContaining({ error: 'inline broke', walletId: 'wallet-1' }),
    );
  });
});

describe('dispatchDraftNotification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queues the draft and never falls back to inline when the queue accepts it', async () => {
    mockDispatcher.queueDraftNotification.mockResolvedValue(true);

    await dispatchDraftNotification('wallet-1', draftFixture, 'user-1', undefined);

    expect(mockDispatcher.queueDraftNotification).toHaveBeenCalledWith(expect.objectContaining({
      walletId: 'wallet-1',
      draftId: 'draft-1',
      creatorUserId: 'user-1',
    }));
    expect(mockNotificationService.notifyNewDraft).not.toHaveBeenCalled();
  });

  it('falls back to inline delivery when the queue is unavailable', async () => {
    mockDispatcher.queueDraftNotification.mockResolvedValue(false);

    await dispatchDraftNotification('wallet-1', draftFixture, 'user-1', 'fallback-label');

    expect(mockNotificationService.notifyNewDraft).toHaveBeenCalledWith(
      'wallet-1',
      draftFixture,
      'user-1',
      'fallback-label',
    );
  });

  it('logs and swallows when the inline draft fallback also throws', async () => {
    mockDispatcher.queueDraftNotification.mockResolvedValue(false);
    mockNotificationService.notifyNewDraft.mockRejectedValueOnce(new Error('inline draft broke'));

    await expect(dispatchDraftNotification('wallet-1', draftFixture, 'user-1')).resolves.toBeUndefined();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Inline draft notification failed',
      expect.objectContaining({ error: 'inline draft broke', walletId: 'wallet-1', draftId: 'draft-1' }),
    );
  });

  it('passes agent metadata through to the queued payload so the worker can format it correctly', async () => {
    mockDispatcher.queueDraftNotification.mockResolvedValue(true);

    await dispatchDraftNotification(
      'wallet-1',
      {
        ...draftFixture,
        agentId: 'agent-7',
        agentName: 'Autopilot',
        agentSigned: true,
        agentOperationalWalletId: 'op-wallet-9',
        dedupeKey: 'dedupe-abc',
      },
      null,
      'Autopilot',
    );

    expect(mockDispatcher.queueDraftNotification).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-7',
      agentName: 'Autopilot',
      agentSigned: true,
      agentOperationalWalletId: 'op-wallet-9',
      dedupeKey: 'dedupe-abc',
      creatorLabel: 'Autopilot',
    }));
  });
});
