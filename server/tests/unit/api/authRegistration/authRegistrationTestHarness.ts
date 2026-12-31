import { beforeAll, beforeEach, vi } from 'vitest';
/**
 * Auth API Route Tests — Registration, Login, Password, Tokens
 *
 * Tests for profile, sessions, registration, login, password change,
 * token management (refresh/logout/logout-all) routes.
 */

import {
  resetPrismaMocks,
  mockIsVerificationRequired,
  mockIsSmtpConfigured,
  mockCreateVerificationToken,
  mockUpdateEmailWithVerification,
  createAuthTestApp,
} from '../auth.testHelpers';

// Mock Prisma BEFORE other imports
vi.mock('../../../../src/models/prisma', async () => {
  const { mockPrismaClient: prisma } = await import('../../../mocks/prisma');
  return {
    __esModule: true,
    default: prisma,
  };
});

// Mock config - use vi.hoisted to make mockConfig available at hoist time
const mockConfig = vi.hoisted(() => ({
  jwtSecret: 'test-jwt-secret-key-for-testing-only',
  jwtExpiresIn: '1h',
  jwtRefreshExpiresIn: '7d',
  gatewaySecret: '',
  corsAllowedOrigins: [],
  clientUrl: 'http://localhost:3000',
  nodeEnv: 'test',
  rateLimit: {
    enabled: false,
    windowMs: 60000,
    maxRequests: 100,
  },
}));

vi.mock('../../../../src/config', () => ({
  __esModule: true,
  default: mockConfig,
  getConfig: () => mockConfig,
}));

// Mock token revocation service to prevent database initialization
vi.mock('../../../../src/services/tokenRevocation', () => ({
  isTokenRevoked: vi.fn().mockResolvedValue(false),
  revokeToken: vi.fn().mockResolvedValue(undefined),
  revokeAllUserTokens: vi.fn().mockResolvedValue(5),
  initializeRevocationService: vi.fn(),
  shutdownRevocationService: vi.fn(),
}));

// Mock audit service
vi.mock('../../../../src/services/auditService', () => ({
  auditService: {
    log: vi.fn().mockResolvedValue(undefined),
    logFromRequest: vi.fn().mockResolvedValue(undefined),
  },
  AuditAction: {
    LOGIN: 'LOGIN',
    LOGIN_FAILED: 'LOGIN_FAILED',
    LOGOUT: 'LOGOUT',
    PASSWORD_CHANGE: 'PASSWORD_CHANGE',
    TWO_FACTOR_SETUP: 'TWO_FACTOR_SETUP',
    TWO_FACTOR_ENABLED: 'TWO_FACTOR_ENABLED',
    TWO_FACTOR_DISABLED: 'TWO_FACTOR_DISABLED',
    TWO_FACTOR_VERIFIED: 'TWO_FACTOR_VERIFIED',
    TWO_FACTOR_FAILED: 'TWO_FACTOR_FAILED',
    TWO_FACTOR_BACKUP_CODE_USED: 'TWO_FACTOR_BACKUP_CODE_USED',
    TWO_FACTOR_BACKUP_CODES_REGENERATED: 'TWO_FACTOR_BACKUP_CODES_REGENERATED',
  },
  AuditCategory: {
    AUTH: 'AUTH',
  },
  getClientInfo: vi.fn().mockReturnValue({ ipAddress: '127.0.0.1', userAgent: 'test' }),
}));

// Mock email service for verification functions
vi.mock('../../../../src/services/email', () => ({
  isVerificationRequired: () => mockIsVerificationRequired(),
  isSmtpConfigured: () => mockIsSmtpConfigured(),
  createVerificationToken: (...args: unknown[]) => mockCreateVerificationToken(...args),
  updateEmailWithVerification: (...args: unknown[]) => mockUpdateEmailWithVerification(...args),
}));

// Mock rate limiting middleware to allow requests through in tests
// The real barrel loads policies.ts, which reads config.mcp at import; this
// harness config has none. Default to an allowed consume; tests override it.
vi.mock('../../../../src/services/rateLimiting', () => ({
  rateLimitService: {
    consume: vi.fn().mockResolvedValue({ allowed: true, remaining: 9, limit: 10, resetAt: Date.now() + 900_000 }),
  },
}));

vi.mock('../../../../src/middleware/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  rateLimitByIpAndKey: (_key?: string, extractKey?: (req: any) => string | undefined) =>
    (req: unknown, _res: unknown, next: () => void) => {
      if (extractKey) {
        extractKey(req as any);
      }
      next();
    },
  rateLimitByUser: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// Mock auth middleware for route tests
vi.mock('../../../../src/middleware/auth', () => ({
  requireAuthenticatedUser: (req: any) => req.user ?? { userId: 'test-user-id', username: 'testuser', isAdmin: false },
  extractAccessToken: (req: any) => {
    const parts = req.headers.authorization?.split(' ');
    const headerToken = parts?.length === 2 && parts[0] === 'Bearer' ? parts[1] : null;
    if (headerToken) return headerToken;
    const cookieToken = req.cookies?.sanctuary_access;
    return typeof cookieToken === 'string' && cookieToken.length > 0 ? cookieToken : null;
  },
  authenticate: (req: any, _res: any, next: any) => {
    const omitUsername = req.headers['x-test-no-username'] === '1';
    req.user = omitUsername
      ? { userId: 'test-user-id', isAdmin: false, sessionVersion: 0 }
      : { userId: 'test-user-id', username: 'testuser', isAdmin: false, sessionVersion: 0 };
    next();
  },
  requireAdmin: (req: any, res: any, next: any) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!req.user.isAdmin) {
      return res.status(403).json({ error: 'Forbidden', message: 'Admin access required' });
    }
    next();
  },
  optionalAuth: (req: any, _res: any, next: any) => {
    // Optional auth doesn't fail - just continues without user
    next();
  },
}));

// Mock refresh token service
vi.mock('../../../../src/services/refreshTokenService', () => ({
  getUserSessions: vi.fn(),
  revokeSession: vi.fn(),
  createRefreshToken: vi.fn().mockResolvedValue('mock-refresh-token'),
  verifyRefreshTokenExists: vi.fn().mockResolvedValue(true),
  rotateRefreshToken: vi.fn().mockResolvedValue({
    status: 'rotated',
    refreshToken: 'new-refresh-token',
  }),
  revokeRefreshToken: vi.fn().mockResolvedValue(undefined),
  revokeLogoutCredentials: vi.fn().mockResolvedValue('not-supplied'),
  revokeAllUserRefreshTokens: vi.fn().mockResolvedValue(5),
}));

// Mock logger for route tests
vi.mock('../../../../src/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// Mock jwt utilities for route tests
vi.mock('../../../../src/utils/jwt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/utils/jwt')>();
  return {
    ...actual,
    hashToken: vi.fn().mockReturnValue('hashed-token'),
    verifyRefreshToken: vi.fn().mockResolvedValue({
      userId: 'test-user-id',
      username: 'testuser',
      sessionVersion: 0,
      sessionFamilyId: 'session-family-123',
    }),
    decodeToken: vi.fn(() => {
      const now = Math.floor(Date.now() / 1000);
      return {
        jti: 'token-jti',
        iat: now,
        exp: now + 3600,
        userId: 'test-user-id',
        sessionFamilyId: 'session-family-123',
      };
    }),
    getTokenLineage: vi.fn().mockReturnValue({
      jti: 'token-jti',
      expiresAt: new Date(Date.now() + 3600 * 1000),
    }),
    getRefreshSessionLineage: vi.fn().mockReturnValue({
      sessionFamilyId: 'session-family-123',
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    }),
    generate2FAToken: vi.fn().mockReturnValue('mock-2fa-token'),
    verify2FAToken: vi.fn().mockResolvedValue({ userId: 'test-user-id', username: 'testuser', isAdmin: false, sessionVersion: 0 }),
  };
});

// Mock password utilities for route tests
vi.mock('../../../../src/utils/password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/utils/password')>();
  return {
    ...actual,
    // Keep original implementations but we can override in specific tests
  };
});

// Mock twoFactorService for route tests
vi.mock('../../../../src/services/twoFactorService', () => ({
  generateSecret: vi.fn().mockResolvedValue({
    manualEntrySecret: 'JBSWY3DPEHPK3PXP',
    encryptedSecret: 'iv:tag:ct',
    qrCodeDataUrl: 'data:image/png;base64,...',
  }),
  verifyToken: vi.fn().mockReturnValue(true),
  generateBackupCodes: vi.fn().mockReturnValue(['code1', 'code2', 'code3', 'code4', 'code5', 'code6', 'code7', 'code8']),
  hashBackupCodes: vi.fn().mockResolvedValue('[{"hash":"hash1"},{"hash":"hash2"}]'),
  verifyBackupCode: vi.fn().mockResolvedValue({ valid: true, updatedCodesJson: '[]' }),
  getRemainingBackupCodeCount: vi.fn().mockReturnValue(8),
  isBackupCode: vi.fn().mockReturnValue(false),
}));

// Mock requestContext (needed by errorHandler and auth middleware)
vi.mock('../../../../src/utils/requestContext', () => ({
  requestContext: {
    getRequestId: () => 'test-request-id',
    setUser: vi.fn(),
    get: () => undefined,
    run: (_ctx: unknown, fn: () => unknown) => fn(),
    getUserId: () => undefined,
    getTraceId: () => undefined,
    setTraceId: vi.fn(),
    getDuration: () => 0,
    generateRequestId: () => 'test-request-id',
  },
}));

import type { Application } from 'express';
export let app: Application;

export function setupAuthRegistrationTestHooks(): void {
  beforeAll(async () => {
    app = await createAuthTestApp();
  });

  beforeEach(() => {
    resetPrismaMocks();
    vi.clearAllMocks();
    mockIsVerificationRequired.mockResolvedValue(true);
    mockIsSmtpConfigured.mockResolvedValue(false);
    mockCreateVerificationToken.mockResolvedValue({ success: false });
    mockUpdateEmailWithVerification.mockResolvedValue({
      verification: { success: false, error: 'SMTP not configured' },
    });
  });
}
