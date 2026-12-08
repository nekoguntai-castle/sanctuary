import type { TwoFactorDisableRequest, TwoFactorEnableResponse } from '../api/twoFactor';
import type { User } from '../types';
import type { UserPreferencesPatch } from '../types/user';
import type { PreferenceSaveResult } from './useUserPreferenceMutation';

export interface TwoFactorPending {
  tempToken: string;
}

/**
 * Whether this tab's view of the session has been read from the server.
 * `booting` is the first `/auth/me` probe; `resyncing` is the re-read after
 * another tab replaced the shared session cookie.
 */
export type SessionProbe = 'booting' | 'resyncing' | 'settled';

/**
 * What the tab is doing about authentication, as one value.
 *
 * - `booting`, `resyncing`: the session is being read; nothing can be shown yet.
 * - `anonymous`: no session; the login form is idle.
 * - `submitting`: a login, registration or 2FA verification is in flight.
 * - `pending2FA`: the password was accepted and the second factor is awaited.
 * - `authenticated`: a user is signed in.
 */
export type AuthPhase =
  | 'booting'
  | 'resyncing'
  | 'anonymous'
  | 'submitting'
  | 'pending2FA'
  | 'authenticated';

export interface LoginResult {
  success: boolean;
  requires2FA?: boolean;
  tempToken?: string;
  /** Login was refused with 403 because the account's email is unverified. */
  emailVerificationRequired?: boolean;
}

/**
 * Result of submitting the registration form. When `pendingVerification` is
 * true, the account was created but no authenticated session was started.
 */
export interface RegistrationResult {
  success: boolean;
  pendingVerification?: boolean;
  message?: string;
}

export interface UserContextType {
  user: User | null;
  isAuthenticated: boolean;
  authPhase: AuthPhase;
  /**
   * True only while the session is being read from the server (`booting` or
   * `resyncing`). A credential submit never sets it; see `authPhase`.
   */
  isLoading: boolean;
  error: string | null;
  notice: string | null;
  /**
   * The last sign-out cleared this tab, but the server did not confirm it, so
   * the session cookies may still be valid.
   */
  signOutUnconfirmed: boolean;
  twoFactorPending: TwoFactorPending | null;
  login: (username: string, password: string) => Promise<LoginResult>;
  verify2FA: (code: string) => Promise<boolean>;
  cancel2FA: () => void;
  register: (username: string, password: string, email: string) => Promise<RegistrationResult>;
  logout: () => void;
  /** Send the sign-out request again; clears `signOutUnconfirmed` once confirmed. */
  retryLogout: () => Promise<void>;
  updatePreferences: (prefs: UserPreferencesPatch) => Promise<PreferenceSaveResult>;
  /** Returns null for duplicate, retired or unauthenticated calls; current-session errors reject. */
  enableTwoFactor: (code: string) => Promise<TwoFactorEnableResponse | null>;
  /** Returns null for duplicate, retired or unauthenticated calls; current-session errors reject. */
  disableTwoFactor: (data: TwoFactorDisableRequest) => Promise<{ success: boolean } | null>;
  clearError: () => void;
  clearNotice: () => void;
}
