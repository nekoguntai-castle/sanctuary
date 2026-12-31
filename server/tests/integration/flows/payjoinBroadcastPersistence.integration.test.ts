/**
 * A payjoin broadcast persists against real PostgreSQL
 * (payjoin-broadcast--peer-input-persistence-fails-forever).
 *
 * The canonical broadcast metadata lists every input, including the receiver's
 * `payjoin_peer` input, which has no UTXO row in the sender's wallet. Marking
 * it spent used to throw P2025 and roll back the whole persistence
 * transaction, on the first attempt and on every reconciliation retry.
 */
import { vi } from 'vitest';
import * as bitcoin from 'bitcoinjs-lib';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { withTransaction } from '../../../src/models/prisma';
import { persistTransaction } from '../../../src/services/bitcoin/transactions/persistTransaction';
import { deliverBroadcastAlert, drainBroadcastAlerts } from '../../../src/services/notifications/broadcastOutbox';
import { claimBroadcastAlert, settleBroadcastAlert, stageBroadcastAlerts } from '../../../src/repositories/broadcastNotificationRepository';
import { broadcastAndSave } from '../../../src/services/bitcoin/transactions/broadcasting';
import { reconcileSigningIntentBroadcasts } from '../../../src/services/bitcoin/signingIntent/broadcastReconciliation';
import {
  deferAcceptedReconciliation,
  listBroadcastsForReconciliation,
} from '../../../src/repositories/transactionSigningIntentRepository';
import { createValidatedBroadcastArtifactFixture } from '../../helpers/validatedBroadcastArtifact';
import {
  canRunIntegrationTests,
  cleanupTestData,
  setupTestDatabase,
  teardownTestDatabase,
} from '../setup/testDatabase';

// Synthetic enabled signer; the fail-closed capability manifest has its own contract tests.
vi.mock('../../../src/services/hardwareWalletCapabilities', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/services/hardwareWalletCapabilities')>(),
  assertHardwareWalletCapability: vi.fn(),
  assertWalletHardwareCapability: vi.fn(),
  assertWalletHardwareCapabilityById: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  sent: vi.fn(),
  notify: vi.fn().mockResolvedValue(true),
  lookup: vi.fn(),
  submit: vi.fn(),
  broadcastTransaction: vi.fn(),
  recalculateWalletBalances: vi.fn(),
}));

vi.mock('../../../src/services/eventService', () => ({
  eventService: { emitTransactionSent: mocks.sent },
}));
vi.mock('../../../src/services/notifications/dispatch', () => ({
  handoffBroadcastAlert: mocks.notify,
}));

vi.mock('../../../src/services/bitcoin/blockchain', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/services/bitcoin/blockchain')>(),
  getTransactionDetails: mocks.lookup,
  broadcastAuthenticatedRawTransaction: mocks.submit,
  broadcastTransaction: mocks.broadcastTransaction,
  recalculateWalletBalances: mocks.recalculateWalletBalances,
}));

const describeWithDb = canRunIntegrationTests() ? describe : describe.skip;
const network = bitcoin.networks.testnet;
const walletAddress = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const peerAddress = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7';
const recipientAddress = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 7), network }).address!;
const walletInput = { txid: '1'.repeat(64), vout: 0, address: walletAddress, amount: 60_000 };
const peerInput = { txid: '2'.repeat(64), vout: 3, address: peerAddress, amount: 70_000 };

const buildPayjoinTx = () => {
  const transaction = new bitcoin.Transaction();
  transaction.version = 2;
  for (const input of [walletInput, peerInput]) {
    transaction.addInput(Buffer.from(input.txid, 'hex').reverse(), input.vout, 0xfffffffd);
  }
  const scriptHex = (address: string) => Buffer.from(bitcoin.address.toOutputScript(address, network));
  transaction.addOutput(scriptHex(recipientAddress), 128_000n);
  return { rawTx: transaction.toHex(), txid: transaction.getId(), recipientScript: scriptHex(recipientAddress) };
};

const payjoinMetadata = {
  recipient: recipientAddress,
  amount: 58_000,
  fee: 2_000,
  utxos: [walletInput, peerInput].map(({ txid, vout }) => ({ txid, vout })),
  inputs: [walletInput, peerInput],
  outputs: [{ address: recipientAddress, amount: 128_000, outputType: 'recipient' as const, isOurs: false }],
};

describeWithDb('Payjoin broadcast persistence integration', () => {
  let prisma: PrismaClient;
  let walletId: string;

  beforeAll(async () => {
    prisma = await setupTestDatabase();
  });

  afterAll(async () => {
    await cleanupTestData();
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await cleanupTestData();
    mocks.sent.mockClear();
    mocks.notify.mockReset().mockResolvedValue(true);
    mocks.broadcastTransaction.mockReset();
    mocks.broadcastTransaction.mockResolvedValue({ broadcasted: true });
    mocks.recalculateWalletBalances.mockReset();
    mocks.recalculateWalletBalances.mockResolvedValue(undefined);
    const wallet = await prisma.wallet.create({
      data: { name: 'Payjoin Sender', type: 'single_sig', scriptType: 'native_segwit', network: 'testnet3' },
    });
    walletId = wallet.id;
    await prisma.address.create({
      data: { walletId, address: walletAddress, derivationPath: "m/84'/1'/0'/0/0", index: 0 },
    });
    await prisma.uTXO.create({
      data: {
        walletId,
        txid: walletInput.txid,
        vout: walletInput.vout,
        address: walletAddress,
        amount: BigInt(walletInput.amount),
        scriptPubKey: '0014751e76e8199196d454941c45d1b3a323f1433bd6',
      },
    });
  });

  const createIntent = (id: string, data: Record<string, unknown> = {}) => prisma.transactionSigningIntent.create({
    data: {
      id,
      walletId,
      createdByUserId: 'integration-user',
      network: 'testnet3',
      source: 'payjoin',
      snapshotVersion: 1,
      snapshot: { version: 1 },
      snapshotDigest: 'a'.repeat(64),
      unsignedPsbtBase64: 'cHNidP8=',
      unsignedPsbtSha256: 'b'.repeat(64),
      expiresAt: new Date(Date.now() + 60_000),
      ...data,
    },
  });

  const expectOnlyWalletUtxoSpent = async (txid: string) => {
    expect(await prisma.uTXO.findMany({ where: { walletId }, select: { txid: true, spent: true } }))
      .toEqual([{ txid: walletInput.txid, spent: true }]);
    const record = await prisma.transaction.findUnique({
      where: { txid_walletId: { txid, walletId } },
      include: { inputs: { orderBy: { inputIndex: 'asc' } } },
    });
    expect(record).toMatchObject({ type: 'sent', amount: -60_000n, fee: 2_000n });
    expect(record!.inputs.map(input => input.txid)).toEqual([walletInput.txid, peerInput.txid]);
  };

  const expectPublishedOnce = async (txid: string) => {
    await vi.dynamicImportSettled();
    expect(mocks.sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      walletId, txid, amount: 58_000n, fee: 2_000n,
      recipients: [{ address: recipientAddress, amount: 128_000n }],
    }));
    await vi.waitFor(async () => {
      expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        walletId, txid, type: 'sent', amount: 58_000n, feeSats: 2_000n,
      }));
      expect(await prisma.broadcastNotification.count({ where: { transaction: { walletId, txid } } })).toBe(0);
    });
    expect(mocks.recalculateWalletBalances).toHaveBeenCalledWith(walletId);
  };

  it('persists a broadcast payjoin proposal and marks only the wallet UTXO spent', async () => {
    const { rawTx, txid, recipientScript } = buildPayjoinTx();
    const snapshot = {
      version: 1 as const,
      walletId,
      network: 'testnet3' as const,
      transaction: {
        version: 2,
        locktime: 0,
        inputs: [[walletInput, 'wallet'], [peerInput, 'payjoin_peer']].map(([input, role]) => {
          const { txid: inputTxid, vout, amount } = input as typeof walletInput;
          return {
            txid: inputTxid,
            vout,
            sequence: 0xfffffffd,
            prevout: { amountSats: String(amount), scriptPubKeyHex: '0014', role: role as 'wallet' | 'payjoin_peer' },
          };
        }),
        outputs: [{ amountSats: '128000', scriptPubKeyHex: recipientScript.toString('hex') }],
      },
    };
    await createIntent('payjoin-intent', { snapshot });

    const result = await broadcastAndSave(createValidatedBroadcastArtifactFixture({
      walletId, network: 'testnet3', rawTx, txid, intentId: 'payjoin-intent', snapshot,
    }), payjoinMetadata);

    expect(result).toMatchObject({ broadcasted: true, persistenceStatus: 'complete' });
    await expectOnlyWalletUtxoSpent(txid);
    await expectPublishedOnce(txid);
  });

  it('recovers an accepted payjoin row left stuck by the old persistence', async () => {
    const { rawTx, txid } = buildPayjoinTx();
    await createIntent('stuck-payjoin-intent', {
      broadcastState: 'accepted',
      broadcastTxid: txid,
      broadcastRawTx: rawTx,
      broadcastMetadata: payjoinMetadata,
      broadcastAcceptedAt: new Date(0),
      consumedAt: new Date(0),
      broadcastLastAttemptAt: new Date(0),
    });

    await expect(reconcileSigningIntentBroadcasts()).resolves.toEqual({ examined: 1, completed: 1 });

    await expectPublishedOnce(txid);
    // Simulate losing the completion write after local posting. A second worker
    // repairs balances without another submission, posting, or notification.
    await prisma.transactionSigningIntent.update({
      where: { id: 'stuck-payjoin-intent' },
      data: { broadcastState: 'accepted', broadcastCompletedAt: null },
    });
    await expect(reconcileSigningIntentBroadcasts()).resolves.toEqual({ examined: 1, completed: 1 });
    await expect(reconcileSigningIntentBroadcasts()).resolves.toEqual({ examined: 0, completed: 0 });
    expect(mocks.broadcastTransaction).not.toHaveBeenCalled();
    expect(mocks.recalculateWalletBalances).toHaveBeenCalledTimes(2);
    await expectPublishedOnce(txid);
    expect(await prisma.transaction.count({ where: { walletId, txid } })).toBe(1);

    expect(await prisma.transactionSigningIntent.findUnique({
      where: { id: 'stuck-payjoin-intent' },
      select: { broadcastState: true },
    })).toEqual({ broadcastState: 'complete' });
    await expectOnlyWalletUtxoSpent(txid);
  });

  it('recovers an expired claim behind an incomplete accepted row without resubmission', async () => {
    const { rawTx, txid } = buildPayjoinTx();
    const now = new Date();
    await createIntent('incomplete', {
      broadcastState: 'accepted', broadcastTxid: '3'.repeat(64), broadcastRawTx: '00',
      broadcastMetadata: {}, broadcastLastAttemptAt: new Date(1), broadcastAcceptedAt: new Date(1),
      consumedAt: new Date(1),
    });
    await createIntent('interrupted', {
      broadcastState: 'claimed', broadcastTxid: txid, broadcastRawTx: rawTx,
      broadcastMetadata: payjoinMetadata, broadcastLeaseToken: 'expired',
      broadcastLeaseExpiresAt: new Date(2), broadcastLastAttemptAt: new Date(2),
    });
    mocks.lookup.mockResolvedValueOnce({ txid, hex: rawTx });
    await expect(reconcileSigningIntentBroadcasts(now, 1)).resolves.toEqual({ examined: 1, completed: 0 });
    expect(mocks.lookup).not.toHaveBeenCalled();
    await expect(reconcileSigningIntentBroadcasts(now, 1)).resolves.toEqual({ examined: 1, completed: 1 });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(txid, 'testnet3');
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(await prisma.transactionSigningIntent.findUniqueOrThrow({ where: { id: 'interrupted' } }))
      .toMatchObject({ broadcastState: 'complete', broadcastLeaseToken: null });
    await expectOnlyWalletUtxoSpent(txid);
    await expectPublishedOnce(txid);
  });

  it('rolls back notifications together with their ledger transaction', async () => {
    const { txid } = buildPayjoinTx();
    await expect(withTransaction(async tx => {
      const row = await tx.transaction.create({ data: { walletId, txid, type: 'sent', amount: -60_000n } });
      await stageBroadcastAlerts(tx, [{ transactionId: row.id, type: 'sent', amount: 58_000n, feeSats: 2_000n }]);
      throw new Error('rollback after staging');
    })).rejects.toThrow('rollback after staging');
    expect(await prisma.transaction.count({ where: { walletId } })).toBe(0);
    expect(await prisma.broadcastNotification.count({ where: { transaction: { walletId } } })).toBe(0);
  });

  it('counts an abandoned lease as a failed handoff and exhausts it at the cap', async () => {
    const { txid, rawTx } = buildPayjoinTx();
    const key = { txid, walletId };
    const row = () => prisma.broadcastNotification.findFirstOrThrow({ where: { transaction: key } });
    await persistTransaction(walletId, txid, rawTx, payjoinMetadata);
    const abandoned = await claimBroadcastAlert(key, new Date());

    // A live lease is left alone.
    await drainBroadcastAlerts();
    expect(await row()).toMatchObject({ failures: 0, leaseToken: abandoned!.leaseToken });
    expect(mocks.notify).not.toHaveBeenCalled();

    // Once it expires the holder is presumed dead: one failure, then a retry in the same pass.
    await prisma.broadcastNotification.updateMany({ where: { transaction: key }, data: { leaseExpiresAt: new Date(0) } });
    mocks.notify.mockResolvedValueOnce(false);
    await expect(drainBroadcastAlerts()).resolves.toEqual({ due: 1, exhausted: 0 });
    expect(await row()).toMatchObject({ state: 'backed_off', failures: 2, leaseToken: null, leaseExpiresAt: null });

    // A holder that dies on its last allowed attempt leaves the row exhausted, not due.
    await prisma.broadcastNotification.updateMany({
      where: { transaction: key },
      data: { state: 'leased', leaseExpiresAt: new Date(0), leaseToken: 'dead-worker', failures: 11 },
    });
    await expect(drainBroadcastAlerts()).resolves.toEqual({ due: 0, exhausted: 1 });
    expect(await row()).toMatchObject({
      state: 'exhausted', failures: 12, leaseToken: null, leaseExpiresAt: null, availableAt: null,
    });
    expect(mocks.notify).toHaveBeenCalledOnce();
  });

  it('recovers a committed payment after a crash before dispatch and fences stale workers', async () => {
    const { txid, rawTx } = buildPayjoinTx();
    const key = { txid, walletId };
    await persistTransaction(walletId, txid, rawTx, payjoinMetadata);
    const abandoned = await claimBroadcastAlert(key, new Date());
    expect(abandoned).toMatchObject({ amount: 58_000n, feeSats: 2_000n });
    await deliverBroadcastAlert(key);
    expect(mocks.notify).not.toHaveBeenCalled();
    await prisma.broadcastNotification.updateMany({ where: { transaction: key }, data: { leaseExpiresAt: new Date(0) } });
    mocks.notify.mockResolvedValueOnce(false);
    await Promise.all([drainBroadcastAlerts(), deliverBroadcastAlert(key)]);
    expect(mocks.notify).toHaveBeenCalledOnce();
    // Claim requires state in [due, backed_off] and leaseToken null, so an expired lease
    // always passes through releaseExpiredBroadcastLeases (counting the abandoned holder as a failure).
    await expect(settleBroadcastAlert(abandoned!.transactionId, abandoned!.leaseToken, 0, true)).resolves.toBe(false);
    expect(await prisma.broadcastNotification.findFirst({ where: { transaction: key } }))
      .toMatchObject({ state: 'backed_off', failures: 2, leaseToken: null, leaseExpiresAt: null });
    await drainBroadcastAlerts();
    expect(mocks.notify).toHaveBeenCalledOnce();
    await prisma.broadcastNotification.updateMany({ where: { transaction: key }, data: { availableAt: new Date(0) } });
    await Promise.all([drainBroadcastAlerts(), drainBroadcastAlerts()]);
    expect(mocks.notify).toHaveBeenCalledTimes(2);
    await persistTransaction(walletId, txid, rawTx, payjoinMetadata);
    expect(await prisma.broadcastNotification.count({ where: { transaction: key } })).toBe(0);
    await expectOnlyWalletUtxoSpent(txid);
  });

  it('keeps independent sender and receiver alerts and cascades only the deleted posting', async () => {
    const { txid, rawTx } = buildPayjoinTx();
    const receiver = await prisma.wallet.create({
      data: { name: 'Receiver', type: 'single_sig', scriptType: 'native_segwit', network: 'testnet3' },
    });
    await prisma.address.create({
      data: { walletId: receiver.id, address: recipientAddress, derivationPath: "m/84'/1'/0'/0/0", index: 0 },
    });
    await persistTransaction(walletId, txid, rawTx, payjoinMetadata);
    const alerts = await prisma.broadcastNotification.findMany({ where: { transaction: { txid } } });
    expect(alerts).toHaveLength(2);
    expect(alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'sent', amount: 58_000n, feeSats: 2_000n }),
      expect.objectContaining({ type: 'received', amount: 128_000n, feeSats: null }),
    ]));
    await prisma.transaction.delete({ where: { txid_walletId: { txid, walletId: receiver.id } } });
    await drainBroadcastAlerts();
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ walletId, type: 'sent' }));
  });

  it('sorts a deferred accepted row after the other accepted rows', async () => {
    const accepted = {
      broadcastState: 'accepted',
      broadcastTxid: '3'.repeat(64),
      broadcastRawTx: '00',
      broadcastMetadata: payjoinMetadata,
      broadcastAcceptedAt: new Date(0),
      consumedAt: new Date(0),
    };
    await createIntent('a-failing', { ...accepted, broadcastLastAttemptAt: new Date(1_000) });
    await createIntent('b-waiting', { ...accepted, broadcastLastAttemptAt: new Date(2_000) });
    const now = new Date();

    await expect(deferAcceptedReconciliation('a-failing', now)).resolves.toEqual({ count: 1 });
    await expect(deferAcceptedReconciliation('missing', now)).resolves.toEqual({ count: 0 });

    const order = await listBroadcastsForReconciliation(now);
    expect(order.map(record => record.id)).toEqual(['b-waiting', 'a-failing']);
  });
});
