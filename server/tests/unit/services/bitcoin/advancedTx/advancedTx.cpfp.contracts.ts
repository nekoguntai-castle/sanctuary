import { describe, expect, it, beforeEach, vi } from 'vitest';
import * as bitcoin from 'bitcoinjs-lib';

import { mockPrismaClient } from '../../../../mocks/prisma';
import { mockElectrumClient } from '../../../../mocks/electrum';
import { sampleUtxos, testnetAddresses } from '../../../../fixtures/bitcoin';
import {
  calculateCPFPFee,
  createCPFPTransaction,
} from '../../../../../src/services/bitcoin/advancedTx';
import {
  rawTransactionWithOutput,
  resolveNextPsbtBindingNetwork,
  advancedSignableWallet,
} from './advancedTxTestHarness';
import * as psbtConstruction from '../../../../../src/services/bitcoin/transactions/psbtConstruction';
import { InvalidInputError, NotFoundError } from '../../../../../src/errors/ApiError';

export function registerCpfpContracts() {
  describe('CPFP Fee Calculation', () => {
    it('should calculate correct child fee for target package rate', () => {
      const parentTxSize = 200; // vBytes
      const parentFeeRate = 5; // sat/vB
      const childTxSize = 140; // vBytes (1 in, 1 out native segwit)
      const targetFeeRate = 20; // sat/vB

      const result = calculateCPFPFee(
        parentTxSize,
        parentFeeRate,
        childTxSize,
        targetFeeRate
      );

      // Parent fee = 200 * 5 = 1000 sats
      // Total needed = (200 + 140) * 20 = 6800 sats
      // Child fee = 6800 - 1000 = 5800 sats
      expect(result.childFee).toBe(5800);
      expect(result.totalFee).toBe(6800);
      expect(result.totalSize).toBe(340);
      expect(result.effectiveFeeRate).toBe(20);
    });

    it('should calculate correct child fee rate', () => {
      const parentTxSize = 150;
      const parentFeeRate = 2;
      const childTxSize = 100;
      const targetFeeRate = 10;

      const result = calculateCPFPFee(
        parentTxSize,
        parentFeeRate,
        childTxSize,
        targetFeeRate
      );

      expect(result.childFeeRate).toBe(22);
    });

    it('treats a zero-rate parent as an exact zero-fee package member', () => {
      const result = calculateCPFPFee(200, 0, 100, 10);
      expect(result.childFee).toBe(3_000);
      expect(result.childFeeRate).toBe(30);
    });

    it('uses the authenticated integer parent fee without a floating-point round trip', () => {
      const result = calculateCPFPFee(82, 91 / 82, 110, 10, 91);
      expect(result.totalFee).toBe(1_920);
      expect(result.childFee).toBe(1_829);
    });
  });

  describe('CPFP Transaction Creation', () => {
    const parentVout = 0;
    const walletId = 'test-wallet-id';
    const recipientAddress = testnetAddresses.nativeSegwit[0];
    const segwitScript = '0014' + 'a'.repeat(40);
    const cpfpChain = (parentScript = segwitScript) => {
      const funding = rawTransactionWithOutput('0014cc', 50_100).response;
      const parent = new bitcoin.Transaction();
      parent.version = 2;
      parent.addInput(Buffer.from(funding.txid, 'hex').reverse(), 0);
      parent.addOutput(Buffer.from(parentScript, 'hex'), 50_000n);
      return {
        funding,
        parent: {
          txid: parent.getId(),
          hex: parent.toHex(),
          vin: [],
          vout: [{
            value: 0.0005,
            n: 0,
            scriptPubKey: { hex: parentScript },
          }],
        },
      };
    };
    // The parent must be served under its real txid: lookups are authenticated by txid.
    const parentTxid = cpfpChain().parent.txid;

    beforeEach(() => {
      // Mock parent UTXO
      mockPrismaClient.uTXO.findUnique.mockResolvedValue({
        ...sampleUtxos[0],
        txid: parentTxid,
        vout: parentVout,
        walletId,
        spent: false,
      });
      const chain = cpfpChain();
      mockElectrumClient.getTransaction.mockImplementation(async (txid: string) =>
        [chain.parent, chain.funding].find(transaction => transaction.txid === txid));
    });

    it('returns the child input and output so callers can persist a draft', async () => {
      const result = await createCPFPTransaction(
        parentTxid, parentVout, 30, recipientAddress, walletId, 'testnet3'
      );

      expect(result.inputs).toEqual([
        { txid: parentTxid, vout: parentVout, value: Number(sampleUtxos[0].amount) },
      ]);
      expect(result.outputs).toEqual([
        {
          address: recipientAddress,
          value: Number(sampleUtxos[0].amount) - result.childFee,
          isChange: false,
        },
      ]);
    });

    it('should throw error if UTXO not found', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValue(null);

      const error: unknown = await createCPFPTransaction(
        parentTxid, parentVout, 30, recipientAddress, walletId, 'testnet3'
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe('UTXO not found');
    });

    it('resolves the wallet\'s largest spendable output when parentVout is omitted', async () => {
      mockPrismaClient.uTXO.findFirst.mockResolvedValueOnce({
        txid: parentTxid,
        vout: 3,
        amount: BigInt(50000),
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: false,
        frozen: false,
      });

      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = await createCPFPTransaction(
        parentTxid, undefined, 5, recipientAddress, walletId, 'testnet3'
      );

      expect(mockPrismaClient.uTXO.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          walletId, txid: parentTxid, spent: false, frozen: false, draftLock: null,
        }),
      }));
      expect(mockPrismaClient.uTXO.findUnique).not.toHaveBeenCalled();
      expect(result.psbt.txInputs[0].index).toBe(3);
    });

    it('returns 404 when no spendable output of the parent exists and parentVout is omitted', async () => {
      mockPrismaClient.uTXO.findFirst.mockResolvedValueOnce(null);

      const error: unknown = await createCPFPTransaction(
        parentTxid, undefined, 30, recipientAddress, walletId, 'testnet3'
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe('UTXO not found');
    });

    it('rejects a malformed recipientAddress with InvalidInputError instead of an unguarded parser crash', async () => {
      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const error: unknown = await createCPFPTransaction(
        parentTxid, parentVout, 5, 'not-a-real-address', walletId, 'testnet3',
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InvalidInputError);
      expect((error as Error).message).toContain('Invalid recipient address');
      expect((error as InvalidInputError).details?.field).toBe('recipientAddress');
    });

    it('derives a change/receive address when recipientAddress is omitted', async () => {
      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = await createCPFPTransaction(
        parentTxid, parentVout, 5, undefined, walletId, 'testnet3'
      );

      const derivedScript = Buffer.from(bitcoin.address.toOutputScript(
        testnetAddresses.nativeSegwit[1], bitcoin.networks.testnet,
      ));
      expect(Buffer.from(result.psbt.txOutputs[0].script)).toEqual(derivedScript);
    });

    it('resolves both the parent output and the destination when omitted together, matching the modal payload', async () => {
      mockPrismaClient.uTXO.findFirst.mockResolvedValueOnce({
        txid: parentTxid,
        vout: 2,
        amount: BigInt(50000),
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: false,
        frozen: false,
      });

      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = await createCPFPTransaction(
        parentTxid, undefined, 5, undefined, walletId, 'testnet3'
      );

      const derivedScript = Buffer.from(bitcoin.address.toOutputScript(
        testnetAddresses.nativeSegwit[1], bitcoin.networks.testnet,
      ));
      expect(mockPrismaClient.uTXO.findUnique).not.toHaveBeenCalled();
      expect(result.psbt.txInputs[0].index).toBe(2);
      expect(Buffer.from(result.psbt.txOutputs[0].script)).toEqual(derivedScript);
    });

    it('should throw error if UTXO already spent', async () => {
      // Mock UTXO that is already spent
      mockPrismaClient.uTXO.findUnique.mockResolvedValue({
        txid: parentTxid,
        vout: parentVout,
        amount: BigInt(50000),
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: true, // Already spent!
      });

      const error: unknown = await createCPFPTransaction(
        parentTxid, parentVout, 30, recipientAddress, walletId, 'testnet3'
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidInputError);
      expect((error as Error).message).toContain('already spent');
    });

    it('refuses a frozen parent output', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValueOnce({
        ...sampleUtxos[0],
        id: 'frozen-parent-utxo',
        txid: parentTxid,
        vout: parentVout,
        walletId,
        spent: false,
        frozen: true,
      });

      const error: unknown = await createCPFPTransaction(
        parentTxid, parentVout, 30, recipientAddress, walletId, 'testnet3'
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidInputError);
      expect((error as Error).message).toBe('UTXO is frozen');
    });

    it('refuses a parent output locked by a pending draft', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValueOnce({
        ...sampleUtxos[0],
        id: 'locked-parent-utxo',
        txid: parentTxid,
        vout: parentVout,
        walletId,
        spent: false,
        frozen: false,
      });
      mockPrismaClient.draftUtxoLock.findUnique.mockResolvedValueOnce({
        draftId: 'other-draft',
        utxoId: 'locked-parent-utxo',
        createdAt: new Date(),
      });

      const error: unknown = await createCPFPTransaction(
        parentTxid, parentVout, 30, recipientAddress, walletId, 'testnet3'
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidInputError);
      expect((error as Error).message).toBe('UTXO is locked by a pending draft');
    });

    it('fails closed when the CPFP wallet identity is unavailable', async () => {
      mockPrismaClient.wallet.findUnique.mockResolvedValueOnce(null);

      await expect(createCPFPTransaction(
        parentTxid,
        parentVout,
        5,
        recipientAddress,
        walletId,
        'testnet3',
      )).rejects.toThrow('Wallet script identity is unavailable');
    });

    it('fails closed when CPFP input script evidence is missing', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValueOnce({
        ...sampleUtxos[0],
        txid: parentTxid,
        vout: parentVout,
        walletId,
        spent: false,
        scriptPubKey: '',
      });

      await expect(createCPFPTransaction(
        parentTxid, parentVout, 5, recipientAddress, walletId, 'testnet3',
      )).rejects.toThrow('UTXO is missing scriptPubKey evidence');
    });

    it('fails closed when CPFP derivation-path evidence is missing', async () => {
      mockPrismaClient.address.findMany.mockResolvedValueOnce([]);

      await expect(createCPFPTransaction(
        parentTxid, parentVout, 5, recipientAddress, walletId, 'testnet3',
      )).rejects.toThrow('CPFP input spend evidence is missing');
    });

    it('rejects a target rate that does not require a positive child fee', async () => {
      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = createCPFPTransaction(
        parentTxid, parentVout, 0.1, recipientAddress, walletId, 'testnet3',
      );
      await expect(result).rejects.toThrow('does not require a positive CPFP child fee');
      await expect(result).rejects.toBeInstanceOf(InvalidInputError);
    });

    it('fails closed when single-sig CPFP account-node evidence is unavailable', async () => {
      const wallet = advancedSignableWallet(walletId);
      const signingInfo = psbtConstruction.resolveWalletSigningInfo(wallet as any, '[TEST] ');
      const resolverSpy = vi.spyOn(psbtConstruction, 'resolveWalletSigningInfo').mockReturnValueOnce({
        ...signingInfo,
        accountXpub: undefined,
      });
      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      try {
        await expect(createCPFPTransaction(
          parentTxid, parentVout, 5, recipientAddress, walletId, 'testnet3',
        )).rejects.toThrow('missing BIP32 derivation metadata');
      } finally {
        resolverSpy.mockRestore();
      }
    });

    it('should throw error if UTXO value insufficient for fee', async () => {
      // UTXO with very small value
      mockPrismaClient.uTXO.findUnique.mockResolvedValue({
        txid: parentTxid,
        vout: parentVout,
        amount: BigInt(100), // Only 100 sats
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: false,
      });

      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = createCPFPTransaction(parentTxid, parentVout, 100, recipientAddress, walletId, 'testnet3');
      await expect(result).rejects.toThrow('insufficient');
      await expect(result).rejects.toBeInstanceOf(InvalidInputError);
    });

    it('should create CPFP PSBT for a spendable parent output', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValue({
        txid: parentTxid,
        vout: parentVout,
        amount: BigInt(50000),
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: false,
      });

      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = await createCPFPTransaction(
        parentTxid,
        parentVout,
        5,
        recipientAddress,
        walletId,
        'testnet3'
      );

      expect(result.psbt).toBeDefined();
      expect(result.childFee).toBeGreaterThan(0);
      expect(result.effectiveFeeRate).toBeGreaterThanOrEqual(5);
      expect(result.psbt.data.inputs[0].witnessUtxo).toEqual({
        script: Buffer.from(segwitScript, 'hex'),
        value: 50_000n,
      });
      expect(result.psbt.data.inputs[0].nonWitnessUtxo).toBeUndefined();
    });

    it('authorizes a child fee whose float rate over-rounds at the child size', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValue({
        txid: parentTxid,
        vout: parentVout,
        amount: BigInt(50000),
        scriptPubKey: segwitScript,
        walletId,
        spent: false,
      });
      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      // 82 vB parent paying 100 sats plus a 110 vB child at 1.13 sat/vB
      // leaves a 117-sat child fee; Math.ceil((117 / 110) * 110) is 118.
      const result = await createCPFPTransaction(parentTxid, parentVout, 1.13, recipientAddress, walletId, 'testnet3');

      expect(result.childFee).toBe(117);
      expect(Math.ceil((117 / 110) * 110)).toBe(118);
      expect(result.feePolicy.expectedFeeSats).toBe(117);
      expect(result.feePolicy.requestedFeeRateSatsPerVbyte).toBeLessThanOrEqual(117 / 110);
    });

    it('authenticates a legacy CPFP input with the complete parent transaction', async () => {
      const legacyScript = Buffer.from(bitcoin.address.toOutputScript(
        testnetAddresses.legacy[0],
        bitcoin.networks.testnet,
      )).toString('hex');
      const chain = cpfpChain(legacyScript);
      mockPrismaClient.uTXO.findUnique.mockResolvedValueOnce({
        txid: chain.parent.txid,
        vout: 0,
        amount: 50_000n,
        scriptPubKey: legacyScript,
        walletId,
        spent: false,
      });
      mockPrismaClient.wallet.findUnique.mockResolvedValueOnce(advancedSignableWallet(walletId, 'legacy'));
      mockPrismaClient.address.findMany.mockImplementation((query: any) => {
        const addresses: string[] = query?.where?.address?.in ?? [];
        return Promise.resolve(addresses.map((address, index) => ({
          address,
          derivationPath: `m/44'/1'/0'/0/${index}`,
        })));
      });
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      const result = await createCPFPTransaction(
        chain.parent.txid,
        0,
        5,
        testnetAddresses.legacy[1],
        walletId,
        'testnet3',
      );
      const input = result.psbt.data.inputs[0];

      expect(input.witnessUtxo).toBeUndefined();
      expect(input.nonWitnessUtxo).toEqual(Buffer.from(chain.parent.hex, 'hex'));
      expect(bitcoin.Transaction.fromBuffer(input.nonWitnessUtxo!).getId()).toBe(chain.parent.txid);
    });

    it('rejects a CPFP PSBT when account binding reports another network', async () => {
      mockPrismaClient.uTXO.findUnique.mockResolvedValue({
        txid: parentTxid,
        vout: parentVout,
        amount: BigInt(50000),
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: false,
      });
      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);
      resolveNextPsbtBindingNetwork('mainnet');

      await expect(createCPFPTransaction(
        parentTxid,
        parentVout,
        5,
        recipientAddress,
        walletId,
        'testnet3',
      )).rejects.toThrow('CPFP network does not match wallet');
    });

    it('should throw when resulting child output would be dust', async () => {
      // 10,000 sats is the largest dust threshold the settings registry accepts.
      mockPrismaClient.systemSetting.findUnique.mockResolvedValueOnce({
        key: 'dustThreshold',
        value: '10000',
      });
      mockPrismaClient.uTXO.findUnique.mockResolvedValueOnce({
        txid: parentTxid,
        vout: parentVout,
        amount: BigInt(50000),
        scriptPubKey: '0014' + 'a'.repeat(40),
        walletId,
        spent: false,
      });

      const chain = cpfpChain();
      mockElectrumClient.getTransaction
        .mockResolvedValueOnce(chain.parent)
        .mockResolvedValueOnce(chain.funding);

      // The fee rate leaves a child output below that threshold but above zero.
      const result = createCPFPTransaction(parentTxid, parentVout, 220, recipientAddress, walletId, 'testnet3');
      await expect(result).rejects.toThrow('Output would be dust');
      await expect(result).rejects.toBeInstanceOf(InvalidInputError);
    });
  });
}
