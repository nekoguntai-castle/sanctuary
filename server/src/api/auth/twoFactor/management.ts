/**
 * Auth - Two-Factor Authentication Management Routes
 *
 * Endpoints for disabling 2FA and managing backup codes
 */

import { Router } from 'express';
import { userRepository } from '../../../repositories';
import { verifyPassword } from '../../../utils/password';
import * as twoFactorService from '../../../services/twoFactorService';
import { hasActiveTwoFactor, isTwoFactorSwitchedOn } from '../../../services/twoFactorState';
import { verifyAndConsumeTotp } from './consumeVerifiedTotp';
import { auditService, AuditAction, AuditCategory } from '../../../services/auditService';
import { authenticate, requireAuthenticatedUser } from '../../../middleware/auth';
import { rateLimitByUser } from '../../../middleware/rateLimit';
import { validate } from '../../../middleware/validate';
import { asyncHandler } from '../../../errors/errorHandler';
import { ConflictError, NotFoundError, InvalidInputError, StepUpCredentialInvalidError } from '../../../errors/ApiError';
import {
  BackupCodesRegenerateSchema,
  BackupCodesRequestSchema,
  TwoFactorDisableSchema,
} from '../../schemas/auth';

/**
 * Create the 2FA management router
 */
export function createManagementRouter(): Router {
  const router = Router();
  // One per-user budget for every route that re-verifies the account password.
  const stepUpPasswordLimiter = rateLimitByUser('auth:step-up-password');

  /**
   * POST /api/v1/auth/2fa/disable
   * Disable 2FA (requires password and current 2FA token)
   */
  router.post('/2fa/disable', authenticate, stepUpPasswordLimiter, validate({ body: TwoFactorDisableSchema }, { message: 'Password and 2FA token are required' }), asyncHandler(async (req, res) => {
    const { password, token } = req.body;

    const user = await userRepository.findById(requireAuthenticatedUser(req).userId);

    if (!user) {
      throw new NotFoundError('User not found');
    }

    if (!isTwoFactorSwitchedOn(user)) {
      throw new InvalidInputError('2FA is not enabled');
    }

    // Verify password
    const passwordValid = await verifyPassword(password, user.password);
    if (!passwordValid) {
      throw new StepUpCredentialInvalidError();
    }

    // Verify 2FA token (allow backup code too). A code whose time step was
    // already consumed is rejected even if cryptographically valid, so the
    // same code cannot be replayed.
    let tokenValid = false;
    if (user.twoFactorSecret) {
      tokenValid = await verifyAndConsumeTotp(user.id, user.twoFactorSecret, token);
    }

    if (!tokenValid && user.twoFactorBackupCodes) {
      const backupResult = await twoFactorService.verifyBackupCode(user.twoFactorBackupCodes, token);
      tokenValid = backupResult.valid;
    }

    if (!tokenValid) {
      throw new StepUpCredentialInvalidError('Invalid 2FA code');
    }

    // Disable 2FA atomically only if enabled with the same secret that was verified
    const disabled = await userRepository.disableTwoFactorIfSecretMatches(user.id, user.twoFactorSecret);
    if (!disabled) {
      throw new ConflictError('2FA state changed concurrently; please retry');
    }

    // Audit 2FA disabled
    await auditService.logFromRequest(req, AuditAction.TWO_FACTOR_DISABLED, AuditCategory.AUTH, {
      details: { userId: user.id },
    });

    res.json({ success: true });
  }));

  /**
   * POST /api/v1/auth/2fa/backup-codes
   * Get remaining backup codes count (requires password verification)
   * Changed from GET to POST to prevent password exposure in URL/logs
   */
  router.post('/2fa/backup-codes', authenticate, stepUpPasswordLimiter, validate({ body: BackupCodesRequestSchema }, { message: 'Password is required' }), asyncHandler(async (req, res) => {
    const { password } = req.body;

    const user = await userRepository.findById(requireAuthenticatedUser(req).userId);

    if (!user) {
      throw new NotFoundError('User not found');
    }

    // Verify password
    const passwordValid = await verifyPassword(password, user.password);
    if (!passwordValid) {
      throw new StepUpCredentialInvalidError();
    }

    if (!isTwoFactorSwitchedOn(user)) {
      throw new InvalidInputError('2FA is not enabled');
    }

    const remaining = twoFactorService.getRemainingBackupCodeCount(user.twoFactorBackupCodes);

    res.json({ remaining });
  }));

  /**
   * POST /api/v1/auth/2fa/backup-codes/regenerate
   * Generate new backup codes (requires password and 2FA token)
   */
  router.post('/2fa/backup-codes/regenerate', authenticate, stepUpPasswordLimiter, validate({ body: BackupCodesRegenerateSchema }, { message: 'Password and 2FA token are required' }), asyncHandler(async (req, res) => {
    const { password, token } = req.body;

    const user = await userRepository.findById(requireAuthenticatedUser(req).userId);

    if (!user) {
      throw new NotFoundError('User not found');
    }

    if (!hasActiveTwoFactor(user)) {
      throw new InvalidInputError('2FA is not enabled');
    }

    // Verify password
    const passwordValid = await verifyPassword(password, user.password);
    if (!passwordValid) {
      throw new StepUpCredentialInvalidError();
    }

    // Verify 2FA token. A code whose time step was already consumed is
    // rejected even if cryptographically valid, so the same code cannot be
    // replayed to regenerate backup codes repeatedly.
    const tokenValid = await verifyAndConsumeTotp(user.id, user.twoFactorSecret, token);
    if (!tokenValid) {
      throw new StepUpCredentialInvalidError('Invalid 2FA code');
    }

    // Generate new backup codes
    const backupCodes = twoFactorService.generateBackupCodes();
    const hashedBackupCodes = await twoFactorService.hashBackupCodes(backupCodes);

    const updated = await userRepository.updateBackupCodesIfEnabled(
      user.id,
      user.twoFactorSecret,
      hashedBackupCodes
    );
    if (!updated) {
      throw new ConflictError('2FA state changed concurrently; please retry');
    }

    // Audit backup codes regenerated
    await auditService.logFromRequest(
      req,
      AuditAction.TWO_FACTOR_BACKUP_CODES_REGENERATED,
      AuditCategory.AUTH,
      { details: { userId: user.id } }
    );

    res.json({
      success: true,
      backupCodes,
    });
  }));

  return router;
}
