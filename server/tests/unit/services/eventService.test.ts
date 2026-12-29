import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockEventBus,
  mockBroadcastTransaction,
  mockBroadcastConfirmation,
} = vi.hoisted(() => ({
  mockEventBus: {
    emit: vi.fn(),
  },
  mockBroadcastTransaction: vi.fn(),
  mockBroadcastConfirmation: vi.fn(),
}));

vi.mock('../../../src/events/eventBus', () => ({
  eventBus: mockEventBus,
}));

vi.mock('../../../src/websocket/broadcast', () => ({
  broadcastTransaction: mockBroadcastTransaction,
  broadcastConfirmation: mockBroadcastConfirmation,
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { eventService } from '../../../src/services/eventService';

describe('eventService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('emits transaction events and websocket notifications', () => {
    eventService.emitTransactionSent({
      walletId: 'wallet-1',
      txid: 'a'.repeat(64),
      amount: 10000n,
      fee: 100n,
      recipients: [{ address: 'tb1qabc', amount: 10000n }],
      rawTx: '02000000',
    });
    eventService.emitTransactionReceived({
      walletId: 'wallet-1',
      txid: 'b'.repeat(64),
      amount: 5000n,
      address: 'tb1qdef',
      confirmations: 1,
    });
    eventService.emitTransactionConfirmed({
      walletId: 'wallet-1',
      txid: 'c'.repeat(64),
      confirmations: 3,
      blockHeight: 900000,
      previousConfirmations: 2,
    });

    expect(mockEventBus.emit).toHaveBeenCalledWith('transaction:sent', expect.any(Object));
    expect(mockEventBus.emit).toHaveBeenCalledWith('transaction:broadcast', expect.objectContaining({ rawTx: '02000000' }));
    expect(mockEventBus.emit).toHaveBeenCalledWith('transaction:received', expect.objectContaining({ txid: 'b'.repeat(64) }));
    expect(mockEventBus.emit).toHaveBeenCalledWith('transaction:confirmed', expect.objectContaining({ txid: 'c'.repeat(64) }));
    expect(mockBroadcastTransaction).toHaveBeenCalled();
    expect(mockBroadcastConfirmation).toHaveBeenCalled();
  });

  it('reports the wallet spend and the real recipient outputs of a peer-funded payment', () => {
    const recipients = [{ address: 'A', amount: 128000n }];
    eventService.emitTransactionSent({
      walletId: 'wallet-1', txid: 'a'.repeat(64), amount: 58000n, fee: 2000n, recipients,
    });
    expect(mockEventBus.emit).toHaveBeenCalledWith('transaction:sent', expect.objectContaining({
      amount: 58000n, fee: 2000n, recipients,
    }));
    expect(mockEventBus.emit.mock.calls.at(-1)?.[1]).not.toHaveProperty('accounting');
    expect(mockBroadcastTransaction).toHaveBeenCalledWith('wallet-1', expect.objectContaining({ amount: -58000 }));
  });

  it('broadcasts the transaction type it is given, and sent by default', () => {
    const base = { walletId: 'wallet-1', amount: 10000n, fee: 100n, recipients: [] };

    eventService.emitTransactionSent({ ...base, txid: '1'.repeat(64), type: 'consolidation' });
    eventService.emitTransactionSent({ ...base, txid: '2'.repeat(64) });

    // A consolidation costs the wallet only its fee, which is also the amount
    // persisted for it and the one a sync-detected consolidation announces.
    expect(mockBroadcastTransaction).toHaveBeenNthCalledWith(1, 'wallet-1', expect.objectContaining({
      txid: '1'.repeat(64), type: 'consolidation', amount: -100,
    }));
    expect(mockBroadcastTransaction).toHaveBeenNthCalledWith(2, 'wallet-1', expect.objectContaining({
      txid: '2'.repeat(64), type: 'sent', amount: -10000,
    }));
  });

  it('omits transaction:broadcast when rawTx is not provided', () => {
    eventService.emitTransactionSent({
      walletId: 'wallet-2',
      txid: 'f'.repeat(64),
      amount: 2000n,
      fee: 50n,
      recipients: [{ address: 'tb1qxyz', amount: 2000n }],
    });

    expect(mockEventBus.emit).toHaveBeenCalledWith('transaction:sent', expect.objectContaining({
      txid: 'f'.repeat(64),
    }));
    expect(mockEventBus.emit).not.toHaveBeenCalledWith(
      'transaction:broadcast',
      expect.objectContaining({ txid: 'f'.repeat(64) })
    );
  });
});
