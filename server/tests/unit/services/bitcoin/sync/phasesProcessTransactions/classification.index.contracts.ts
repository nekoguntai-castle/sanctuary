import { describe, expect, it } from 'vitest';
import './processTransactionsTestHarness';
import { createMockTransaction } from '../../../../../mocks/electrum';
import { createTestContext } from '../../../../../../src/services/bitcoin/sync';
import {
  classifyTransactions,
  locallyClassifiableTransactionIds,
} from '../../../../../../src/services/bitcoin/sync/phases/processTransactions/classification';

export function registerProcessTransactionClassificationIndexTests(walletId: string): void {
  describe('history index lookup', () => {
    it('preserves first-address insertion order and rebuilds index when historyResults size changes', async () => {
      const txA = 'order_tx_a'.padEnd(64, 'a');
      const txB = 'order_tx_b'.padEnd(64, 'b');
      const txC = 'order_tx_c'.padEnd(64, 'c');
      const addr1 = 'tb1q_order_addr_1';
      const addr2 = 'tb1q_order_addr_2';
      const addr3 = 'tb1q_order_addr_3';
      const extAddr = 'tb1q_order_external';

      const makeReceive = (txid: string, toAddr: string) => ({
        ...createMockTransaction({
          txid,
          inputs: [{ txid: 'prev'.padEnd(64, '9'), vout: 0, value: 0.002, address: extAddr }],
          outputs: [{ value: 0.001, address: toAddr }],
        }),
        time: 1_700_000_000,
      });

      const ctx = createTestContext({
        walletId,
        historyResults: new Map([
          [addr1, [{ tx_hash: txA, height: 800000 }, { tx_hash: txB, height: 800001 }]],
          [addr2, [{ tx_hash: txB, height: 800001 }]],
        ]),
        walletAddressSet: new Set([addr1, addr2, addr3]),
        addressMap: new Map([
          [addr1, { id: 'id-addr-1', address: addr1 } as any],
          [addr2, { id: 'id-addr-2', address: addr2 } as any],
          [addr3, { id: 'id-addr-3', address: addr3 } as any],
        ]),
        txDetailsCache: new Map([
          [txA, makeReceive(txA, addr1)],
          [txB, makeReceive(txB, addr2)],
          [txC, makeReceive(txC, addr3)],
        ]) as any,
      });

      const first = await classifyTransactions(ctx, new Set([txB, txA, 'missing'.padEnd(64, '0')]));
      expect(first.map((t) => ({ txid: t.txid, addressId: t.addressId }))).toEqual([
        { txid: txA, addressId: 'id-addr-1' },
        { txid: txB, addressId: 'id-addr-2' },
      ]);

      expect(locallyClassifiableTransactionIds(ctx, new Set([txA, txB]))).toEqual(new Set([txA, txB]));

      ctx.historyResults.set(addr3, [{ tx_hash: txC, height: 800002 }]);
      const second = await classifyTransactions(ctx, new Set([txC]));
      expect(second.map((t) => ({ txid: t.txid, addressId: t.addressId }))).toEqual([
        { txid: txC, addressId: 'id-addr-3' },
      ]);
    });
  });
}
