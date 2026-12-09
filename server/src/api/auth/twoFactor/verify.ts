/**
 * Auth - Two-Factor Authentication Verification Route
 *
 * Endpoint for verifying 2FA code during login
 */

import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import { userRepository } from '../../../repositories';
import { createLogger } from '../../../utils/logger';
import { verify2FAToken } from '../../../utils/jwt';
import * as twoFactorService from '../../../services/twoFactorService';
import { hasActiveTwoFactor } from '../../../services/twoFactorState';
import { verifyAndConsumeTotp } from './consumeVerifiedTotp';
import { auditService, AuditAction, AuditCategory, getClientInfo } from '../../../services/auditService';
import { validate } from '../../../middleware/validate';
import { asyncHandler } from '../../../errors/errorHandler';
import { RateLimitError, ServiceUnavailableError, UnauthorizedError } from '../../../errors/ApiError';
import { TwoFactorVerifySchema } from '../../schemas/auth';
import { rateLimitService } from '../../../services/rateLimiting';
import { TWO_FA_ACCOUNT_RATE_LIMIT_MESSAGE } from '../../../services/rateLimiting/policyMessages';
import { getErrorMessage } from '../../../utils/errors';
import { prepareAuthSession, sendAuthSessionResponse } from '../sessionResponse';

const log = createLogger('AUTH_2FA:ROUTE');

/**
 * Per-account cap on 2FA attempts, across every source IP. Consumed per
 * attempt (not per failure) so concurrent guesses cannot race past the cap.
 * Fails closed with 503 when the limiter is unavailable, and never lets the
 * caller reach the code check once the bucket is exhausted.
 */
async function enforceTwoFactorAccountLimit(
  req: Request,
  res: Response,
  user: { id: string; username: string }
): Promise<void> {
  let result;
  try {
    result = await rateLimitService.consume('auth:2fa-account', `user:${user.id}`);
  } catch (err) {
    log.error('2FA account rate limiter unavailable', { error: getErrorMessage(err) });
    throw new ServiceUnavailableError('Rate limiter unavailable. Please try again later.');
  }
  if (result.allowed) return;

  if (result.retryAfter !== undefined) {
    res.setHeader('Retry-After', String(result.retryAfter));
  }
  const { ipAddress, userAgent } = getClientInfo(req);
  await auditService.log({
    userId: user.id,
    username: user.username,
    action: AuditAction.TWO_FACTOR_FAILED,
    category: AuditCategory.AUTH,
    ipAddress,
    userAgent,
    success: false,
    errorMsg: 'Too many 2FA attempts for this account',
    details: { reason: 'account_rate_limited' },
  });
  throw new RateLimitError(TWO_FA_ACCOUNT_RATE_LIMIT_MESSAGE, result.retryAfter);
}

/**
 * Create the 2FA verification router
 * Rate limiter is passed from the parent auth.ts to centralize configuration
 */
export function createVerifyRouter(twoFactorLimiter: RequestHandler): Router {
  const router = Router();

  /**
   * POST /api/v1/auth/2fa/verify
   * Verify 2FA code during login (uses temporary token)
   */
  router.post('/2fa/verify', twoFactorLimiter, validate({ body: TwoFactorVerifySchema }, { message: 'Temporary token and verification code are required' }), asyncHandler(async (req, res) => {
    const { tempToken, code } = req.body;

    // SEC-006: Verify temp token with audience claim
    let decoded;
    try {
      decoded = await verify2FAToken(tempToken);
    } catch (err) {
      log.debug('2FA token verification failed', { error: (err as Error).message });
      throw new UnauthorizedError('Invalid or expired temporary token');
    }

    const user = await userRepository.findById(decoded.userId);

    if (!user || !hasActiveTwoFactor(user)) {
      throw new UnauthorizedError('Invalid authentication state');
    }

    // Password, role, or logout-all changes invalidate pending 2FA login tokens too.
    if (decoded.sessionVersion !== user.sessionVersion) {
      throw new UnauthorizedError('Invalid or expired temporary token');
    }

    await enforceTwoFactorAccountLimit(req, res, user);

    // Check if it's a TOTP code or backup code
    let codeValid = false;
    let usedBackupCode = false;

    if (twoFactorService.isBackupCode(code)) {
      // Try backup code
      const backupResult = await twoFactorService.verifyBackupCode(user.twoFactorBackupCodes, code);
      if (backupResult.valid) {
        // Bcrypt verification is intentionally before the write; the exact JSON
        // compare-and-swap below is the one-time-use boundary. Missing updated
        // JSON or a lost CAS race fails closed before session issuance/auditing.
        codeValid = backupResult.updatedCodesJson && user.twoFactorBackupCodes
          ? await userRepository.consumeBackupCodesIfUnchanged(
            user.id,
            user.twoFactorBackupCodes,
            backupResult.updatedCodesJson,
          )
          : false;
        usedBackupCode = codeValid;
      }
    } else {
      // Try TOTP code. A code whose time step was already consumed is
      // rejected even if cryptographically valid, so the same code cannot be
      // replayed to log in twice. The consume write below is the one-time-use
      // boundary, mirroring the backup-code path above: two concurrent
      // submissions of the same code race to insert the same marker row, and
      // only one insert can win.
      codeValid = await verifyAndConsumeTotp(user.id, user.twoFactorSecret, code);
    }

    if (!codeValid) {
      // Audit failed 2FA
      const { ipAddress, userAgent } = getClientInfo(req);
      await auditService.log({
        userId: user.id,
        username: user.username,
        action: AuditAction.TWO_FACTOR_FAILED,
        category: AuditCategory.AUTH,
        ipAddress,
        userAgent,
        success: false,
        errorMsg: 'Invalid 2FA code',
      });

      throw new UnauthorizedError('Invalid verification code');
    }

    const { ipAddress, userAgent } = getClientInfo(req);
    const authSession = await prepareAuthSession(user, {
      clientInfo: { ipAddress, userAgent },
      usingDefaultPassword: decoded.usingDefaultPassword || false,
    });

    // Audit successful login with 2FA
    await auditService.log({
      userId: user.id,
      username: user.username,
      action: usedBackupCode ? AuditAction.TWO_FACTOR_BACKUP_CODE_USED : AuditAction.TWO_FACTOR_VERIFIED,
      category: AuditCategory.AUTH,
      ipAddress,
      userAgent,
      success: true,
    });

    // Also audit the login itself
    await auditService.log({
      userId: user.id,
      username: user.username,
      action: AuditAction.LOGIN,
      category: AuditCategory.AUTH,
      ipAddress,
      userAgent,
      success: true,
      details: { via2FA: true, usedBackupCode },
    });

    // ADR 0001 / 0002 — Phase 6: browser auth is cookie-only. Tokens are
    // delivered via HttpOnly cookies; the JSON body no longer carries them.
    sendAuthSessionResponse(req, res, authSession);
  }));

  return router;
}
