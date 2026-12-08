/**
 * Authentication API
 *
 * API calls for user authentication and profile management
 */

import apiClient, { ApiError } from './client';
import type {
  AuthResponse,
  AuthUser,
  LoginRequest,
  LoginResponse,
  PendingEmailVerificationResponse,
  RegisterRequest,
  RegisterResponse,
  ResendPendingVerificationRequest,
  ResendPendingVerificationResponse,
  TwoFactorRequiredResponse,
  VerifyEmailResponse,
} from '@sanctuary/shared/types/api';
import type { TelegramConfig, WalletTelegramSettings } from '../types';
import type { UserPreferencesPatch } from '../types/user';
import { createLogger } from '../utils/logger';

const log = createLogger('AuthApi');

/** Per-instance operator attestation (plan §9c); absent means none (fail-closed). */
export interface HardwareWalletAttestation {
  vendors: string[];
  label: string;
}

export type User = AuthUser & {
  hardwareWalletAttestation?: HardwareWalletAttestation;
};
export type AuthUserPreferences = NonNullable<AuthUser['preferences']>;

export type {
  AuthResponse,
  LoginRequest,
  LoginResponse,
  PendingEmailVerificationResponse,
  RegisterRequest,
  RegisterResponse,
  ResendPendingVerificationRequest,
  ResendPendingVerificationResponse,
  TelegramConfig,
  TwoFactorRequiredResponse,
  VerifyEmailResponse,
  WalletTelegramSettings,
};

/**
 * Check if a login response requires 2FA
 */
export function requires2FA(response: LoginResponse): response is TwoFactorRequiredResponse {
  return 'requires2FA' in response && response.requires2FA === true;
}

/**
 * Registration returns this shape when email verification is required. The
 * backend has created the account but deliberately did not issue auth cookies.
 */
export function isPendingEmailVerification(
  response: RegisterResponse,
): response is PendingEmailVerificationResponse {
  return 'emailVerificationRequired' in response && response.emailVerificationRequired === true;
}

/**
 * Register a new user.
 *
 * ADR 0001 / 0002: the browser no longer stores or sends a JSON access
 * token. The backend sets the sanctuary_access / _refresh /
 * _csrf cookies on this response, and the ApiClient reads the
 * X-Access-Expires-At header to schedule the next refresh. The caller
 * receives the user object for context hydration only.
 */
export async function register(data: RegisterRequest): Promise<RegisterResponse> {
  return apiClient.post<RegisterResponse>('/auth/register', data);
}

/**
 * Login user
 * Returns either a full auth response or a 2FA required response.
 *
 * Cookie-auth path: no token persistence on the browser side.
 */
export async function login(data: LoginRequest): Promise<LoginResponse> {
  // Mutations are transport-single-shot; this also avoids amplifying login
  // attempts against the server-side rate limiter.
  return apiClient.post<LoginResponse>('/auth/login', data);
}

/**
 * Complete email verification with the token from the emailed link.
 * Public: unverified users have no session.
 */
export async function verifyEmail(token: string): Promise<VerifyEmailResponse> {
  return apiClient.post<VerifyEmailResponse>('/auth/email/verify', { token });
}

/**
 * Ask for a new verification email with credentials, for users who cannot log
 * in yet. The server's response is the same whether or not mail was sent.
 */
export async function resendPendingVerification(
  data: ResendPendingVerificationRequest,
): Promise<ResendPendingVerificationResponse> {
  return apiClient.post<ResendPendingVerificationResponse>('/auth/email/resend-pending', data);
}

/**
 * Whether the server confirmed a sign-out.
 *
 * `rejected`: the server answered but refused the request.
 * `unreachable`: no answer arrived (offline, aborted, or timed out: status 0 or 408).
 */
export type LogoutOutcome =
  | { confirmed: true }
  | { confirmed: false; reason: 'rejected' | 'unreachable' };

/**
 * Logout user.
 *
 * Asks the backend to revoke the session and clear the browser cookies, and
 * reports whether it did. It never throws: the caller always runs its local
 * cleanup (UserContext + refresh.triggerLogout), and uses the outcome only to
 * tell the user when the session cookies may have survived.
 *
 * A 401 counts as confirmed. The client has already tried a refresh and a
 * replay by then (ADR 0002), so normally no session is left to revoke. One
 * case is reported as confirmed without being so: the refresh itself failed
 * for a transient reason, which the client does not pass on (see ADR 0002,
 * 2026-12-08).
 */
export async function logout(): Promise<LogoutOutcome> {
  try {
    await apiClient.post('/auth/logout', {});
    return { confirmed: true };
  } catch (error) {
    // The client reports a network failure or its own timeout as status 0.
    const status = error instanceof ApiError ? error.status : 0;
    if (status === 401) return { confirmed: true };
    const reason = status === 0 || status === 408 ? 'unreachable' : 'rejected';
    log.warn('Logout was not confirmed by the server', { reason, error });
    return { confirmed: false, reason };
  }
}

/**
 * Get current user profile
 */
export async function getCurrentUser(): Promise<User> {
  return apiClient.get<User>('/auth/me');
}

/**
 * Update user preferences
 */
export async function updatePreferences(preferences: UserPreferencesPatch): Promise<User> {
  return apiClient.patch<User>('/auth/me/preferences', preferences);
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/**
 * Change user password
 */
export async function changePassword(data: ChangePasswordRequest): Promise<{ message: string }> {
  return apiClient.post<{ message: string }>('/auth/me/change-password', data);
}

export interface UserGroup {
  id: string;
  name: string;
  description?: string;
  memberCount: number;
  memberIds: string[];
}

/**
 * Get groups the current user is a member of
 */
export async function getUserGroups(): Promise<UserGroup[]> {
  return apiClient.get<UserGroup[]>('/auth/me/groups');
}

export interface SearchUser {
  id: string;
  username: string;
}

/**
 * Search users by username
 */
export async function searchUsers(query: string): Promise<SearchUser[]> {
  return apiClient.get<SearchUser[]>('/auth/users/search', { q: query });
}

/**
 * Check if public registration is enabled
 */
export async function getRegistrationStatus(): Promise<{ enabled: boolean }> {
  return apiClient.get<{ enabled: boolean }>('/auth/registration-status');
}

/**
 * Fetch Telegram chat ID from bot's recent messages
 */
export async function fetchTelegramChatId(
  botToken: string
): Promise<{ success: boolean; chatId?: string; username?: string; error?: string }> {
  return apiClient.post<{ success: boolean; chatId?: string; username?: string; error?: string }>(
    '/auth/telegram/chat-id',
    { botToken }
  );
}

/**
 * Test Telegram configuration by sending a test message
 */
export async function testTelegramConfig(
  botToken: string,
  chatId: string
): Promise<{ success: boolean; error?: string }> {
  return apiClient.post<{ success: boolean; error?: string }>('/auth/telegram/test', {
    botToken,
    chatId,
  });
}
