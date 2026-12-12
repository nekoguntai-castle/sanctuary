import { vi, Mock } from 'vitest';
/**
 * Draft Service Tests
 *
 * Tests for draft transaction management including CRUD operations
 * and UTXO locking.
 */

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// Mock dependencies before imports
vi.mock('../../../src/models/prisma', () => ({
  __esModule: true,
  default: {
    transactionSigningIntent: { findMany: vi.fn().mockResolvedValue([]) },
    transaction: { findMany: vi.fn().mockResolvedValue([]) },
    systemSetting: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('../../../src/repositories', () => ({
  draftRepository: {
    findByWalletId: vi.fn(),
    findByIdInWallet: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    removeActionable: vi.fn(),
    deleteExpired: vi.fn(),
    withTransaction: (fn: (tx: unknown) => Promise<unknown>) => fn({}),
  },
  systemSettingRepository: {
    getParsed: vi.fn(),
  },
  transactionSigningIntentRepository: {
    lockDraftableIntent: vi.fn().mockResolvedValue(true),
  },
  walletRepository: {
    findByIdWithSigningDevices: vi.fn(),
  },
  DraftStatus: {
    UNSIGNED: 'unsigned',
    PARTIAL: 'partial',
    SIGNED: 'signed',
  },
}));

vi.mock('../../../src/services/draftLockService', () => ({
  lockUtxosForDraft: vi.fn(),
  resolveUtxoIds: vi.fn(),
}));

vi.mock('../../../src/services/notifications/dispatch', () => ({
  dispatchDraftNotification: vi.fn(),
}));

// walletService no longer used — access control handled by route middleware

vi.mock('../../../src/services/vaultPolicy/approvalService', () => ({
  approvalService: {
    createApprovalRequestsForDraft: vi.fn().mockResolvedValue([]),
    dispatchApprovalRequestedNotification: vi.fn(),
  },
}));

vi.mock('../../../src/services/bitcoin/signingIntent', () => ({
  loadSigningIntent: vi.fn().mockResolvedValue({
    unsignedPsbtSha256: 'psbt-hash',
    signingContext: { version: 1 },
    snapshot: { version: 2, network: 'testnet', transaction: { inputs: [], outputs: [] } },
  }),
  unsignedPsbtSha256: vi.fn().mockReturnValue('psbt-hash'),
  validatePartialSignedPsbt: vi.fn().mockResolvedValue(undefined),
  // Server-side policy evaluation is covered in draftCreate.test.ts; these
  // drafts pay nothing outside the wallet, so none is evaluated here.
  deriveIntentSpend: vi.fn().mockResolvedValue({ inputs: [], outputs: [], externalOutputs: [], amount: 0 }),
  hasPayjoinReplacement: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../../src/utils/logger', () => ({
  createLogger: () => loggerMocks,
}));

import prisma from '../../../src/models/prisma';
import { draftRepository, systemSettingRepository, walletRepository } from '../../../src/repositories';
import { lockUtxosForDraft, resolveUtxoIds } from '../../../src/services/draftLockService';
import { dispatchDraftNotification } from '../../../src/services/notifications/dispatch';
import { deriveIntentSpend, loadSigningIntent, unsignedPsbtSha256 } from '../../../src/services/bitcoin/signingIntent';
import * as bitcoin from 'bitcoinjs-lib';
import { NotFoundError, InvalidInputError, ConflictError } from '../../../src/errors';
import {
  getDraftsForWallet,
  getDraft,
  createDraft,
  updateDraft,
  deleteDraft,
  deleteExpiredDrafts,
} from '../../../src/services/draftService';
import { registerPaymentStageTests } from './draftService.paymentStages.contracts';
import { registerDraftDeletionTests } from './draftService.delete.contracts';
import { buildMultisigPsbt } from './draftSignerPsbtFixture';

describe('DraftService', () => {
  const AGENT_FP = 'a1a1a1a1';
  const HUMAN_FP = 'b2b2b2b2';
  const agentSignedPsbt = buildMultisigPsbt([AGENT_FP, HUMAN_FP], [AGENT_FP]);
  const userId = 'user-123';
  const walletId = 'wallet-456';
  const draftId = 'draft-789';

  const mockDraft = {
    id: draftId,
    walletId,
    userId,
    recipient: 'tb1qtest...',
    amount: BigInt(100000),
    feeRate: 5,
    psbtBase64: 'cHNidP8...',
    signingIntentId: 'intent-1',
    signingIntentDigest: 'a'.repeat(64),
    status: 'unsigned',
    signedDeviceIds: [],
    selectedUtxoIds: ['utxo-1', 'utxo-2'],
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (dispatchDraftNotification as Mock).mockResolvedValue(undefined);
  });

  describe('getDraftsForWallet', () => {
    registerPaymentStageTests(mockDraft);

    it('should return drafts for a wallet', async () => {
      const mockDrafts = [mockDraft, { ...mockDraft, id: 'draft-2' }];
      (draftRepository.findByWalletId as Mock).mockResolvedValue(mockDrafts);

      const result = await getDraftsForWallet(walletId);

      expect(draftRepository.findByWalletId).toHaveBeenCalledWith(walletId);
      expect(result).toEqual(mockDrafts);
    });
  });

  describe('getDraft', () => {
    it('should return a specific draft', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue(mockDraft);

      const result = await getDraft(walletId, draftId);

      expect(result).toEqual(mockDraft);
    });

    it('should throw NotFoundError if draft not found', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue(null);

      await expect(getDraft(walletId, draftId)).rejects.toThrow(NotFoundError);
    });
  });

  describe('createDraft', () => {
    const validInput = {
      recipient: 'tb1qtest...',
      amount: 100000,
      feeRate: 5,
      psbtBase64: 'cHNidP8...',
      intentId: 'intent-1',
      intentDigest: 'a'.repeat(64),
      selectedUtxoIds: ['a'.repeat(64) + ':1'],
    };
    // The intent spend validInput describes: one input, no fee (fee omitted), nothing external.
    const canonicalSpend = {
      inputs: [{ txid: 'a'.repeat(64), vout: 1, address: 'tb1qwallet', amount: 1000 }],
      outputs: [{ address: 'tb1qtest...', amount: 1000, isOurs: true }],
      externalOutputs: [],
      amount: 0,
    };
    // The intent behind the JSON-metadata cases: the inputs, outputs and decoys they display.
    const metadataSpend = (txid: string) => ({
      inputs: [{ txid, vout: 0, address: 'tb1qinput', amount: 100000 }],
      outputs: [
        { address: 'tb1qtest...', amount: 70000, isOurs: true },
        { address: 'tb1qoutput', amount: 25000, isOurs: true },
        { address: 'tb1qdecoy', amount: 5000, isOurs: true },
      ],
      externalOutputs: [],
      amount: 0,
    });

    beforeEach(() => {
      (deriveIntentSpend as Mock).mockResolvedValue(canonicalSpend);
      (draftRepository.create as Mock).mockResolvedValue(mockDraft);
      (resolveUtxoIds as Mock).mockResolvedValue({ found: ['utxo-id-1'], notFound: [] });
      (lockUtxosForDraft as Mock).mockResolvedValue({ success: true, lockedCount: 1 });
      (systemSettingRepository.getParsed as Mock).mockResolvedValue(7);
    });

    it('should create a draft with valid input', async () => {
      const result = await createDraft(walletId, userId, validInput);

      expect(draftRepository.create).toHaveBeenCalled();
      expect(result).toEqual(mockDraft);
    });

    it('rejects a draft PSBT that differs from its server-issued intent', async () => {
      vi.mocked(unsignedPsbtSha256).mockReturnValueOnce('different-hash');
      await expect(createDraft(walletId, userId, validInput)).rejects.toThrow(
        'Draft PSBT does not match the server-issued signing intent',
      );
      expect(draftRepository.create).not.toHaveBeenCalled();
    });

    it('rejects a draft when its authenticated intent has no account binding', async () => {
      vi.mocked(loadSigningIntent).mockResolvedValueOnce({
        unsignedPsbtSha256: 'psbt-hash',
        signingContext: undefined,
      } as never);

      await expect(createDraft(walletId, userId, validInput)).rejects.toThrow(
        'Draft signing intent has no authenticated account binding',
      );
      expect(draftRepository.create).not.toHaveBeenCalled();
    });

    it('normalizes string fee rates and rejects invalid direct create payloads', async () => {
      (deriveIntentSpend as Mock).mockResolvedValueOnce(metadataSpend('a'.repeat(64)));
      await createDraft(walletId, userId, {
        ...validInput,
        selectedUtxoIds: ['a'.repeat(64) + ':0'],
        amount: '100000',
        feeRate: '5.5',
        outputs: [{ address: 'tb1qoutput', amount: '25000' }],
        inputs: [{ txid: 'a'.repeat(64), vout: 0, address: 'tb1qinput', amount: '100000' }],
        decoyOutputs: [{ address: 'tb1qdecoy', amount: '5000' }],
      });

      expect(draftRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        amount: BigInt(100000),
        feeRate: 5.5,
        outputs: [{ address: 'tb1qoutput', amount: 25000 }],
        inputs: [{ txid: 'a'.repeat(64), vout: 0, address: 'tb1qinput', amount: 100000 }],
        decoyOutputs: [{ address: 'tb1qdecoy', amount: 5000 }],
      }), expect.anything());

      await expect(createDraft(walletId, userId, {
        ...validInput,
        feeRate: '0',
      })).rejects.toThrow(InvalidInputError);

      await expect(createDraft(walletId, userId, {
        ...validInput,
        outputs: [{ address: 'tb1qoutput', amount: { sats: 1 } }],
      })).rejects.toThrow(InvalidInputError);
    });

    it('keeps numeric nested amount metadata and accepts null JSON metadata fields', async () => {
      (deriveIntentSpend as Mock).mockResolvedValueOnce(metadataSpend('b'.repeat(64)));
      await createDraft(walletId, userId, {
        ...validInput,
        selectedUtxoIds: ['b'.repeat(64) + ':0'],
        outputs: [{ address: 'tb1qoutput', amount: 25000 }],
        inputs: [{ txid: 'b'.repeat(64), vout: 0, address: 'tb1qinput', amount: 100000 }],
        decoyOutputs: null,
      });

      expect(draftRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        outputs: [{ address: 'tb1qoutput', amount: 25000 }],
        inputs: [{ txid: 'b'.repeat(64), vout: 0, address: 'tb1qinput', amount: 100000 }],
        decoyOutputs: null,
      }), expect.anything());
    });

    it('creates a partial draft when initial signed PSBT and signer device are provided', async () => {
      (walletRepository.findByIdWithSigningDevices as Mock).mockResolvedValue({
        id: walletId,
        devices: [
          { deviceId: 'device-agent', signerFingerprint: AGENT_FP },
          { deviceId: 'device-human', signerFingerprint: HUMAN_FP },
        ],
      });

      await createDraft(walletId, userId, {
        ...validInput,
        signedPsbtBase64: agentSignedPsbt,
        signedDeviceId: 'device-agent',
      });

      expect(walletRepository.findByIdWithSigningDevices).toHaveBeenCalledWith(walletId);
      expect(draftRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          signedPsbtBase64: agentSignedPsbt,
          signedDeviceIds: ['device-agent'],
          status: 'partial',
        }),
        expect.anything()
      );
    });

    it('rejects initial signed PSBT creation when signer metadata is incomplete', async () => {
      await expect(
        createDraft(walletId, userId, {
          ...validInput,
          signedPsbtBase64: agentSignedPsbt,
        })
      ).rejects.toThrow(InvalidInputError);

      await expect(
        createDraft(walletId, userId, {
          ...validInput,
          signedPsbtBase64: '   ',
          signedDeviceId: 'device-agent',
        })
      ).rejects.toThrow(InvalidInputError);

      expect(walletRepository.findByIdWithSigningDevices).not.toHaveBeenCalled();
      expect(draftRepository.create).not.toHaveBeenCalled();
    });

    it('rejects initial signed PSBT creation when signedDeviceId is not linked to the wallet', async () => {
      (walletRepository.findByIdWithSigningDevices as Mock).mockResolvedValue({
        id: walletId,
        devices: [{ deviceId: 'device-human', signerFingerprint: HUMAN_FP }],
      });

      await expect(
        createDraft(walletId, userId, {
          ...validInput,
          signedPsbtBase64: agentSignedPsbt,
          signedDeviceId: 'device-agent',
        })
      ).rejects.toThrow(InvalidInputError);

      expect(draftRepository.create).not.toHaveBeenCalled();
    });

    it('should lock UTXOs when selectedUtxoIds provided', async () => {
      await createDraft(walletId, userId, validInput);

      expect(resolveUtxoIds).toHaveBeenCalledWith(walletId, validInput.selectedUtxoIds, expect.anything());
      expect(lockUtxosForDraft).toHaveBeenCalled();
    });

    it('passes a transaction client through draft creation and UTXO locking', async () => {
      const client = {
        draftTransaction: {},
        draftUtxoLock: {},
        uTXO: {},
      };

      await createDraft(walletId, userId, validInput, {
        client: client as never,
        runSideEffects: false,
      });

      expect(draftRepository.create).toHaveBeenCalledWith(expect.any(Object), client);
      expect(resolveUtxoIds).toHaveBeenCalledWith(walletId, validInput.selectedUtxoIds, client);
      expect(lockUtxosForDraft).toHaveBeenCalledWith(mockDraft.id, ['utxo-id-1'], {
        isRBF: false,
        client,
      });
      expect(dispatchDraftNotification).not.toHaveBeenCalled();
    });

    it('uses empty selectedUtxoIds default when none are provided', async () => {
      (deriveIntentSpend as Mock).mockResolvedValueOnce({ ...canonicalSpend, inputs: [], outputs: [{ address: 'tb1qtest...', amount: 0, isOurs: true }] });
      await createDraft(walletId, userId, {
        recipient: validInput.recipient,
        amount: validInput.amount,
        feeRate: validInput.feeRate,
        psbtBase64: validInput.psbtBase64,
        intentId: validInput.intentId,
        intentDigest: validInput.intentDigest,
      });

      expect(draftRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedUtxoIds: [],
        }),
        expect.anything()
      );
      expect(resolveUtxoIds).not.toHaveBeenCalled();
      expect(lockUtxosForDraft).not.toHaveBeenCalled();
    });

    it('should not lock UTXOs for RBF transactions', async () => {
      (deriveIntentSpend as Mock).mockResolvedValueOnce({ ...canonicalSpend, replacementTxid: 'b'.repeat(64) });
      await createDraft(walletId, userId, { ...validInput, isRBF: true });

      expect(lockUtxosForDraft).not.toHaveBeenCalled();
    });

    it('treats omitted selectedUtxoIds as [] and refuses them against the intent inputs', async () => {
      const { selectedUtxoIds: _omitted, ...withoutIds } = validInput;

      await expect(createDraft(walletId, userId, withoutIds)).rejects.toMatchObject({
        details: expect.objectContaining({ field: 'selectedUtxoIds', reason: 'metadata_mismatch' }),
      });
      expect(draftRepository.create).not.toHaveBeenCalled();
    });

    it('should throw InvalidInputError for missing required fields', async () => {
      await expect(createDraft(walletId, userId, { ...validInput, recipient: '' })).rejects.toThrow(InvalidInputError);
      await expect(createDraft(walletId, userId, { ...validInput, psbtBase64: '' })).rejects.toThrow(InvalidInputError);
    });

    it('should throw ConflictError when UTXOs are already locked', async () => {
      (lockUtxosForDraft as Mock).mockResolvedValue({ success: false });

      await expect(createDraft(walletId, userId, validInput)).rejects.toThrow(ConflictError);
      // The draft's own transaction rolls the insert back; nothing is deleted.
      expect(draftRepository.removeActionable).not.toHaveBeenCalled();
    });

    it('leaves transaction-scoped drafts for rollback when UTXO locking fails', async () => {
      const client = {
        draftTransaction: {},
        draftUtxoLock: {},
        uTXO: {},
      };
      (lockUtxosForDraft as Mock).mockResolvedValue({ success: false });

      await expect(
        createDraft(walletId, userId, validInput, {
          client: client as never,
          runSideEffects: false,
        })
      ).rejects.toThrow(ConflictError);

      expect(lockUtxosForDraft).toHaveBeenCalledWith(mockDraft.id, ['utxo-id-1'], {
        isRBF: false,
        client,
      });
      expect(draftRepository.removeActionable).not.toHaveBeenCalled();
    });

    it('rejects draft creation with ConflictError when any selected UTXO is spent, frozen, or missing', async () => {
      (resolveUtxoIds as Mock).mockResolvedValue({
        found: ['utxo-id-1'],
        notFound: ['missing-utxo'],
      });

      await expect(createDraft(walletId, userId, validInput)).rejects.toThrow(ConflictError);
      expect(lockUtxosForDraft).not.toHaveBeenCalled();
    });

    it('rejects draft creation with ConflictError when no selected UTXOs are spendable', async () => {
      (resolveUtxoIds as Mock).mockResolvedValue({
        found: [],
        notFound: ['missing-utxo'],
      });

      await expect(createDraft(walletId, userId, validInput)).rejects.toThrow(ConflictError);
      expect(lockUtxosForDraft).not.toHaveBeenCalled();
    });

    it('should send notification after creating draft', async () => {
      await createDraft(walletId, userId, validInput);

      expect(dispatchDraftNotification).toHaveBeenCalledWith(
        walletId,
        expect.objectContaining({ id: mockDraft.id }),
        userId,
        undefined
      );
    });

    it('passes agent funding metadata and explicit notification actor through draft notifications', async () => {
      (walletRepository.findByIdWithSigningDevices as Mock).mockResolvedValue({
        id: walletId,
        devices: [{ deviceId: 'device-agent', signerFingerprint: AGENT_FP }],
      });

      await createDraft(walletId, userId, {
        ...validInput,
        signedPsbtBase64: agentSignedPsbt,
        signedDeviceId: 'device-agent',
        agentId: 'agent-1',
        agentOperationalWalletId: 'operational-wallet',
        notificationCreatedByUserId: null,
        notificationCreatedByLabel: 'Treasury Agent',
      });

      expect(dispatchDraftNotification).toHaveBeenCalledWith(
        walletId,
        expect.objectContaining({
          id: mockDraft.id,
          agentId: 'agent-1',
          agentName: 'Treasury Agent',
          agentOperationalWalletId: 'operational-wallet',
          agentSigned: true,
          dedupeKey: `agent:agent-1:${walletId}:operational-wallet:${mockDraft.recipient}:${mockDraft.amount.toString()}`,
        }),
        null,
        'Treasury Agent'
      );
    });

    it('swallows notification errors and still returns draft', async () => {
      (dispatchDraftNotification as Mock).mockRejectedValueOnce(new Error('notify failed'));

      const result = await createDraft(walletId, userId, validInput);
      await Promise.resolve();

      expect(result).toEqual(mockDraft);
      expect(dispatchDraftNotification).toHaveBeenCalled();
    });

    it('should use custom expiration days from settings', async () => {
      (systemSettingRepository.getParsed as Mock).mockResolvedValue(14);

      await createDraft(walletId, userId, validInput);

      expect(draftRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          expiresAt: expect.any(Date),
        }),
        expect.anything()
      );
    });

    it('creates approval requests when policy evaluation has approval_required triggers', async () => {
      const { approvalService } = await import('../../../src/services/vaultPolicy/approvalService');

      const policyEvaluation = {
        allowed: true,
        triggered: [
          { policyId: 'p1', policyName: 'Large TX', type: 'spending_limit' as const, action: 'approval_required' as const, reason: 'Over threshold' },
        ],
      };

      const result = await createDraft(walletId, userId, { ...validInput, policyEvaluation });

      expect(draftRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ approvalStatus: 'pending' }),
        expect.any(Object)
      );
      expect(approvalService.createApprovalRequestsForDraft).toHaveBeenCalledWith(
        mockDraft.id,
        walletId,
        userId,
        policyEvaluation.triggered,
        expect.any(Object)
      );
      expect(result).toEqual(mockDraft);
    });

    it('propagates approval request creation errors and rolls back the draft', async () => {
      const { approvalService } = await import('../../../src/services/vaultPolicy/approvalService');
      (approvalService.createApprovalRequestsForDraft as Mock).mockRejectedValueOnce(
        new Error('approval service down')
      );

      const policyEvaluation = {
        allowed: true,
        triggered: [
          { policyId: 'p1', policyName: 'Limit', type: 'spending_limit' as const, action: 'approval_required' as const, reason: 'Exceeded' },
        ],
      };

      await expect(createDraft(walletId, userId, { ...validInput, policyEvaluation }))
        .rejects.toThrow('approval service down');

      expect(approvalService.createApprovalRequestsForDraft).toHaveBeenCalled();
    });

    it('does not create approval requests when no triggers have approval_required action', async () => {
      const { approvalService } = await import('../../../src/services/vaultPolicy/approvalService');

      const policyEvaluation = {
        allowed: true,
        triggered: [
          { policyId: 'p1', policyName: 'Alert', type: 'spending_limit' as const, action: 'blocked' as const, reason: 'Info only' },
        ],
      };

      await createDraft(walletId, userId, { ...validInput, policyEvaluation });

      expect(approvalService.createApprovalRequestsForDraft).not.toHaveBeenCalled();
    });
  });

  describe('updateDraft', () => {
    // Every fixture device signs with COSIGNER_FP, which signed the stored PSBT.
    const COSIGNER_FP = 'c3c3c3c3';
    const signedDraft = {
      ...mockDraft,
      status: 'partial',
      signedPsbtBase64: buildMultisigPsbt([COSIGNER_FP, HUMAN_FP], [COSIGNER_FP]),
    };

    beforeEach(() => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue(signedDraft);
      (draftRepository.update as Mock).mockResolvedValue({ ...mockDraft, status: 'partial' });
      (walletRepository.findByIdWithSigningDevices as Mock).mockResolvedValue({
        id: walletId,
        devices: [
          ...['device-1', 'device-first', 'device-retry', 'device-fail', 'device-missing', 'device-err']
            .map(deviceId => ({ deviceId, signerFingerprint: COSIGNER_FP })),
        ],
      });
    });

    it('ignores a client-supplied signing status', async () => {
      await updateDraft(walletId, draftId, { status: 'signed' });

      // Status is derived from verified signatures; a bare claim changes nothing.
      expect(draftRepository.update).toHaveBeenCalledWith(draftId, {});
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        'Ignoring client-supplied draft status',
        expect.objectContaining({ draftId, status: 'signed' }),
      );
    });

    it('should add signed device ID', async () => {
      await updateDraft(walletId, draftId,{ signedDeviceId: 'device-1' });

      expect(walletRepository.findByIdWithSigningDevices).toHaveBeenCalledWith(walletId);
      expect(draftRepository.update).toHaveBeenCalledWith(draftId, expect.objectContaining({
        signedDeviceIds: ['device-1'],
      }));
    });

    it('trims valid signed device IDs before updating', async () => {
      await updateDraft(walletId, draftId,{ signedDeviceId: '  device-1  ' });

      expect(draftRepository.update).toHaveBeenCalledWith(draftId, expect.objectContaining({
        signedDeviceIds: ['device-1'],
      }));
    });

    it('rejects signed device updates for devices outside the wallet', async () => {
      await expect(
        updateDraft(walletId, draftId,{ signedDeviceId: 'device-other' })
      ).rejects.toThrow(InvalidInputError);

      expect(draftRepository.update).not.toHaveBeenCalled();
    });

    it('rejects blank signed device updates', async () => {
      await expect(
        updateDraft(walletId, draftId,{ signedDeviceId: '   ' })
      ).rejects.toThrow(InvalidInputError);

      expect(walletRepository.findByIdWithSigningDevices).not.toHaveBeenCalled();
      expect(draftRepository.update).not.toHaveBeenCalled();
    });

    it('throws NotFoundError when signer validation cannot load the wallet', async () => {
      (walletRepository.findByIdWithSigningDevices as Mock).mockResolvedValue(null);

      await expect(
        updateDraft(walletId, draftId,{ signedDeviceId: 'device-1' })
      ).rejects.toThrow(NotFoundError);

      expect(draftRepository.update).not.toHaveBeenCalled();
    });

    it('uses empty signed-device list when draft has no signedDeviceIds yet', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue({
        ...signedDraft,
        signedDeviceIds: undefined,
      });

      await updateDraft(walletId, draftId,{ signedDeviceId: 'device-first' });

      expect(draftRepository.update).toHaveBeenCalledWith(
        draftId,
        expect.objectContaining({
          signedDeviceIds: ['device-first'],
        })
      );
    });

    it('should not duplicate signed device IDs', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue({
        ...mockDraft,
        signedDeviceIds: ['device-1'],
      });

      await updateDraft(walletId, draftId,{ signedDeviceId: 'device-1' });

      expect(draftRepository.update).toHaveBeenCalledWith(draftId, expect.not.objectContaining({
        signedDeviceIds: expect.anything(),
      }));
    });

    it('should throw NotFoundError if draft not found', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue(null);

      await expect(updateDraft(walletId, draftId,{})).rejects.toThrow(NotFoundError);
    });

    it('should throw InvalidInputError for invalid status', async () => {
      await expect(updateDraft(walletId, draftId,{ status: 'invalid' as any })).rejects.toThrow(InvalidInputError);
    });

    it('rejects signed data when a legacy draft has no signing-intent handle', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValueOnce({
        ...mockDraft, signingIntentId: null, signingIntentDigest: null,
      });
      await expect(updateDraft(walletId, draftId, { signedPsbtBase64: 'new-psbt' }))
        .rejects.toThrow('Draft has no authenticated signing intent');
      expect(draftRepository.update).not.toHaveBeenCalled();
    });

    it('should update label and memo', async () => {
      await updateDraft(walletId, draftId,{ label: 'Test', memo: 'Note' });

      expect(draftRepository.update).toHaveBeenCalledWith(draftId, expect.objectContaining({
        label: 'Test',
        memo: 'Note',
      }));
    });

    it('throws ConflictError immediately for non-signature update conflicts', async () => {
      (draftRepository.update as Mock).mockRejectedValueOnce(new Error('DRAFT_UPDATE_CONFLICT'));

      await expect(
        updateDraft(walletId, draftId, { label: 'conflicting label' })
      ).rejects.toThrow(ConflictError);

      expect(draftRepository.findByIdInWallet).toHaveBeenCalledTimes(1);
      expect(draftRepository.update).toHaveBeenCalledTimes(1);
    });

    it('combines existing and new PSBT signatures when signedPsbtBase64 is provided', async () => {
      const existingPsbtObj = {
        data: {
          inputs: [
            {
              partialSig: [
                { pubkey: Buffer.from('aa'.repeat(16), 'hex') },
              ],
            },
          ],
        },
        combine: vi.fn(),
        toBase64: vi.fn().mockReturnValue('combined-psbt'),
      };
      const newPsbtObj = {
        data: {
          inputs: [
            {
              partialSig: [
                { pubkey: Buffer.from('bb'.repeat(16), 'hex') },
              ],
            },
          ],
        },
      };

      const fromBase64Spy = vi.spyOn(bitcoin.Psbt, 'fromBase64');
      fromBase64Spy
        .mockReturnValueOnce(existingPsbtObj as any)
        .mockReturnValueOnce(newPsbtObj as any)
        // deriveDraftSigningStatus reads the combined PSBT
        .mockReturnValueOnce(existingPsbtObj as any);

      await updateDraft(walletId, draftId,{ signedPsbtBase64: 'new-psbt' });

      expect(existingPsbtObj.combine).toHaveBeenCalledWith(newPsbtObj);
      expect(draftRepository.update).toHaveBeenCalledWith(
        draftId,
        expect.objectContaining({
          signedPsbtBase64: 'combined-psbt',
          expectedUpdatedAt: mockDraft.updatedAt,
        })
      );
      fromBase64Spy.mockRestore();
    });

    it('summarizes Taproot key-path signatures by their internal x-only key', async () => {
      const existingPsbtObj = {
        data: {
          inputs: [{
            tapKeySig: Buffer.alloc(64, 1),
            tapInternalKey: Buffer.alloc(32, 0xaa),
          }],
        },
        combine: vi.fn(),
        toBase64: vi.fn().mockReturnValue('combined-taproot-psbt'),
      };
      const newPsbtObj = {
        data: {
          inputs: [{
            tapKeySig: Buffer.alloc(64, 2),
            tapInternalKey: Buffer.alloc(32, 0xbb),
          }],
        },
      };
      const fromBase64Spy = vi.spyOn(bitcoin.Psbt, 'fromBase64');
      fromBase64Spy
        .mockReturnValueOnce(existingPsbtObj as any)
        .mockReturnValueOnce(newPsbtObj as any)
        // deriveDraftSigningStatus reads the combined PSBT
        .mockReturnValueOnce(existingPsbtObj as any);

      await updateDraft(walletId, draftId, { signedPsbtBase64: 'new-taproot-psbt' });

      expect(loggerMocks.info).toHaveBeenCalledWith('PSBT combine - before', expect.objectContaining({
        existingSigCount: 1,
        existingSigPubkeys: ['aaaaaaaaaaaaaaaa'],
        newSigCount: 1,
        newSigPubkeys: ['bbbbbbbbbbbbbbbb'],
      }));
      expect(loggerMocks.info).toHaveBeenCalledWith('PSBT combine - after', expect.objectContaining({
        totalSignatures: 1,
        combinedSigPubkeys: ['aaaaaaaaaaaaaaaa'],
      }));
      fromBase64Spy.mockRestore();
    });

    it('handles signed PSBT sources and inputs without partial signatures', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue({
        ...mockDraft,
        signedPsbtBase64: 'existing-signed-psbt',
      });
      const existingPsbtObj = {
        data: {
          inputs: [{}],
        },
        combine: vi.fn(),
        toBase64: vi.fn().mockReturnValue('combined-no-partials'),
      };
      const newPsbtObj = {
        data: {
          inputs: [{}],
        },
      };

      const fromBase64Spy = vi.spyOn(bitcoin.Psbt, 'fromBase64');
      fromBase64Spy
        .mockReturnValueOnce(existingPsbtObj as any)
        .mockReturnValueOnce(newPsbtObj as any)
        // deriveDraftSigningStatus reads the combined PSBT
        .mockReturnValueOnce(existingPsbtObj as any);

      await updateDraft(walletId, draftId,{ signedPsbtBase64: 'new-psbt-no-partials' });

      expect(draftRepository.update).toHaveBeenCalledWith(
        draftId,
        expect.objectContaining({
          signedPsbtBase64: 'combined-no-partials',
        })
      );
      fromBase64Spy.mockRestore();
    });

    it('rejects a signed PSBT when combination fails', async () => {
      const existingPsbtObj = {
        data: { inputs: [] },
        combine: vi.fn(() => {
          throw new Error('combine failed');
        }),
      };
      const newPsbtObj = {
        data: { inputs: [] },
      };
      const fromBase64Spy = vi.spyOn(bitcoin.Psbt, 'fromBase64');
      fromBase64Spy
        .mockReturnValueOnce(existingPsbtObj as any)
        .mockReturnValueOnce(newPsbtObj as any)
        // deriveDraftSigningStatus reads the combined PSBT
        .mockReturnValueOnce(existingPsbtObj as any);

      await expect(updateDraft(walletId, draftId, { signedPsbtBase64: 'fallback-psbt' }))
        .rejects.toThrow('cannot be combined');
      expect(draftRepository.update).not.toHaveBeenCalled();
      fromBase64Spy.mockRestore();
    });

    it('retries on optimistic conflict and succeeds with refreshed draft', async () => {
      const refreshedDraft = {
        ...signedDraft,
        updatedAt: new Date(mockDraft.updatedAt.getTime() + 1000),
      };
      (draftRepository.update as Mock)
        .mockRejectedValueOnce(new Error('DRAFT_UPDATE_CONFLICT'))
        .mockResolvedValueOnce({ ...mockDraft, status: 'partial' });
      (draftRepository.findByIdInWallet as Mock)
        .mockResolvedValueOnce(signedDraft)
        .mockResolvedValueOnce(refreshedDraft);

      const result = await updateDraft(walletId, draftId,{
        signedDeviceId: 'device-retry',
      });

      expect(result.status).toBe('partial');
      expect(draftRepository.update).toHaveBeenNthCalledWith(
        1,
        draftId,
        expect.objectContaining({
          signedDeviceIds: ['device-retry'],
          expectedUpdatedAt: signedDraft.updatedAt,
        })
      );
      expect(draftRepository.update).toHaveBeenNthCalledWith(
        2,
        draftId,
        expect.objectContaining({
          signedDeviceIds: ['device-retry'],
          expectedUpdatedAt: refreshedDraft.updatedAt,
        })
      );
    });

    it('throws ConflictError after exhausting optimistic retries', async () => {
      (draftRepository.update as Mock).mockRejectedValue(new Error('DRAFT_UPDATE_CONFLICT'));
      (draftRepository.findByIdInWallet as Mock).mockResolvedValue(signedDraft);

      await expect(
        updateDraft(walletId, draftId,{ signedDeviceId: 'device-fail' })
      ).rejects.toThrow(ConflictError);
    });

    it('throws NotFoundError if draft disappears during conflict retry', async () => {
      (draftRepository.update as Mock).mockRejectedValueOnce(new Error('DRAFT_UPDATE_CONFLICT'));
      (draftRepository.findByIdInWallet as Mock)
        .mockResolvedValueOnce(signedDraft)
        .mockResolvedValueOnce(null);

      await expect(
        updateDraft(walletId, draftId,{ signedDeviceId: 'device-missing' })
      ).rejects.toThrow(NotFoundError);
    });

    it('rethrows non-conflict update errors without retry', async () => {
      (draftRepository.update as Mock).mockRejectedValueOnce(new Error('db down'));
      await expect(
        updateDraft(walletId, draftId,{ signedDeviceId: 'device-err' })
      ).rejects.toThrow('db down');
    });

    it.each(['rejected', 'vetoed', 'expired'])('refuses updating a %s draft with ConflictError', async (approvalStatus) => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValueOnce({
        ...mockDraft,
        approvalStatus,
      });

      await expect(
        updateDraft(walletId, draftId, { label: 'cannot edit' })
      ).rejects.toThrow(ConflictError);
      expect(draftRepository.update).not.toHaveBeenCalled();
    });

    it('rejects edits to a draft that has already been broadcast', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValueOnce({
        ...mockDraft,
        status: 'broadcasted',
      });

      await expect(updateDraft(walletId, draftId, { label: 'late edit' })).rejects.toThrow(ConflictError);
      expect(draftRepository.update).not.toHaveBeenCalled();
    });

    it('refuses updating an expired draft with ConflictError', async () => {
      (draftRepository.findByIdInWallet as Mock).mockResolvedValueOnce({
        ...mockDraft,
        expiresAt: new Date(Date.now() - 60_000),
      });

      await expect(
        updateDraft(walletId, draftId, { label: 'expired edit' })
      ).rejects.toThrow(ConflictError);
      expect(draftRepository.update).not.toHaveBeenCalled();
    });
  });

  registerDraftDeletionTests({
    deleteDraft,
    deleteExpiredDrafts,
    draftId,
    draftRepository: {
      deleteExpired: draftRepository.deleteExpired as Mock,
      findByIdInWallet: draftRepository.findByIdInWallet as Mock,
      removeActionable: draftRepository.removeActionable as Mock,
    },
    mockDraft,
    userId,
    walletId,
  });
});
