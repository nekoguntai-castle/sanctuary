/**
 * Transactions - UTXO Router
 *
 * Endpoints for listing and managing UTXOs
 */

import { Router } from 'express';
import { z } from 'zod';
import { requireWalletAccess } from '../../middleware/walletAccess';
import { validate } from '../../middleware/validate';
import { systemSettingRepository, utxoRepository, transactionRepository, isSpendableUtxo } from '../../repositories';
import { checkWalletAccess } from '../../services/accessControl';
import { SystemSettingSchemas } from '../../utils/safeJson';
import { DEFAULT_CONFIRMATION_THRESHOLD } from '../../constants';
import { bigIntToNumberOrZero } from '../../utils/errors';
import { extractPagination, setTruncationHeaders } from '../../utils/pagination';
import { asyncHandler } from '../../errors/errorHandler';
import { ConflictError, NotFoundError, ForbiddenError } from '../../errors/ApiError';
import { requireAuthenticatedUser } from '../../middleware/auth';

const router = Router();

const FreezeUtxoBodySchema = z.object({
  frozen: z.boolean(),
});

/**
 * GET /api/v1/wallets/:walletId/utxos
 * Get all UTXOs for a wallet
 */
router.get('/wallets/:walletId/utxos', requireWalletAccess('view'), asyncHandler(async (req, res) => {
  const walletId = req.walletId!;
  const pagination = extractPagination(req.query as { limit?: string; offset?: string });
  const { effectiveLimit, effectiveOffset } = pagination;

  // Get confirmation threshold setting
  const confirmationThreshold = await systemSettingRepository.getParsed('confirmationThreshold', SystemSettingSchemas.number, DEFAULT_CONFIRMATION_THRESHOLD);

  const [summary, utxos] = await Promise.all([
    utxoRepository.aggregateUnspent(walletId),
    utxoRepository.findUnspentWithDraftLocks(walletId, {
      take: effectiveLimit,
      skip: effectiveOffset,
    }),
  ]);

  // Get associated transactions to find blockTime for each UTXO
  const txids = [...new Set(utxos.map(u => u.txid))];
  const txBlockTimes = await transactionRepository.findBlockTimesByTxids(walletId, txids);

  // Convert BigInt amounts to numbers for JSON serialization
  // Use transaction blockTime for the UTXO date (when it was created on blockchain)
  const serializedUtxos = utxos.map(utxo => {
    const blockTime = txBlockTimes.get(utxo.txid);
    return {
      ...utxo,
      amount: Number(utxo.amount),
      blockHeight: utxo.blockHeight ? Number(utxo.blockHeight) : null,
      // Same definition transaction building uses (unspent, unfrozen, deep
      // enough, not draft-locked); the listing only loads unspent rows.
      spendable: isSpendableUtxo(utxo, { threshold: confirmationThreshold, excludeLocked: true }),
      // Display-only: blockTime ?? createdAt. Tax/age (utxoRepository.aggregateUnspentByConfirmationTime)
      // instead treats a missing block time as age 0 (short-term).
      createdAt: blockTime ? blockTime.toISOString() : utxo.createdAt.toISOString(),
      // Draft lock info (if locked)
      lockedByDraftId: utxo.draftLock?.draftId,
      lockedByDraftLabel: utxo.draftLock?.draft?.label,
      draftLock: undefined, // Remove the raw relation data
    };
  });

  // Total balance/count across all unspent UTXOs (independent of pagination)
  const totalBalance = bigIntToNumberOrZero(summary._sum.amount);
  const totalCount = summary._count._all;

  setTruncationHeaders(res, utxos.length, pagination);

  res.json({
    utxos: serializedUtxos,
    count: totalCount,
    totalBalance,
  });
}));

/**
 * PATCH /api/v1/utxos/:utxoId/freeze
 * Toggle the frozen status of a UTXO (requires edit access: owner or signer)
 */
router.patch('/utxos/:utxoId/freeze', validate(
  { body: FreezeUtxoBodySchema },
  { message: 'frozen must be a boolean' }
), asyncHandler(async (req, res) => {
  const userId = requireAuthenticatedUser(req).userId;
  const { utxoId } = req.params;
  const { frozen } = req.body;

  // Find the UTXO and verify user has access to the wallet
  const utxo = await utxoRepository.findByIdWithWalletAccess(utxoId, userId);

  if (!utxo) {
    throw new NotFoundError('UTXO not found');
  }

  // Check if user has edit access (owner or signer)
  const access = await checkWalletAccess(utxo.walletId, userId);
  if (!access.canEdit) {
    throw new ForbiddenError('You do not have permission to modify UTXOs in this wallet');
  }

  // Update the frozen status; refuse freezing a spent or draft-locked UTXO atomically
  const updatedUtxo = await (frozen
    ? utxoRepository.freezeIfUnspentAndUnlocked(utxoId)
    : utxoRepository.updateById(utxoId, { frozen: false }));

  if (!updatedUtxo) {
    throw new ConflictError('Cannot freeze a spent or draft-locked UTXO');
  }

  res.json({
    id: updatedUtxo.id,
    txid: updatedUtxo.txid,
    vout: updatedUtxo.vout,
    frozen: updatedUtxo.frozen,
    message: frozen ? 'UTXO frozen successfully' : 'UTXO unfrozen successfully',
  });
}));

export default router;
