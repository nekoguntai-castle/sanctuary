import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { User } from '../types';
import {
  useAuthBootstrap,
  usePeerLoginSubscription,
  useTerminalLogoutSubscription,
} from './useUserAuthLifecycle';
import { useUserTwoFactorActions } from './useUserTwoFactorActions';
import { useUserAuthActions } from './useUserAuthActions';
import { useUserPreferenceMutation } from './useUserPreferenceMutation';
import { useUserTheme } from './useUserTheme';
import type {
  SessionProbe,
  TwoFactorPending,
  UserContextType,
} from './userContextTypes';
import { deriveAuthPhase, isSessionProbePhase } from './authPhase';
import { getUserPreferenceRecord } from './userModel';
import { clearQueryCacheForLogout } from '../providers/queryCacheReset';
import { websocketClient } from '../services/websocket';
import { disconnectHardwareWalletIfLoaded } from '../services/hardwareWallet/loader';
import { clearHardwareWalletAttestation } from '../services/hardwareWallet/operatorAttestation';
import { resetAIStatusForSessionEnd } from '../hooks/useAIStatus';
import { resetIntelligenceStatusForSessionEnd } from '../hooks/useIntelligenceStatus';

const UserContext = createContext<UserContextType | undefined>(undefined);

export const UserProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  // The session probe and the credential submit are separate facts. One flag
  // used to stand for both, so a submit replaced the login form with the boot
  // skeleton and the form lost its state. `authPhase` below combines them.
  const [sessionProbe, setSessionProbe] = useState<SessionProbe>('booting');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [signOutUnconfirmed, setSignOutUnconfirmed] = useState(false);
  const [twoFactorPending, setTwoFactorPending] = useState<TwoFactorPending | null>(null);
  // Bumped to re-run the /auth/me bootstrap when another tab replaces the session.
  const [bootstrapRun, setBootstrapRun] = useState(0);
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = user?.id ?? null;
  const peerLoginSeqRef = useRef(0);
  const authEpochRef = useRef(0);
  // Retires any in-flight session probe. Its result can no longer be applied,
  // so the caller's own state is now the answer and the probe is settled.
  const invalidateAuthBootstrap = useCallback(() => {
    authEpochRef.current += 1;
    setSessionProbe('settled');
  }, []);
  const { resetPreferenceTracking, updatePreferences, flushPreferenceWrites } = useUserPreferenceMutation({
    setError,
    setUser,
    user,
  });

  useAuthBootstrap({ authEpochRef, bootstrapRun, resetPreferenceTracking, setSessionProbe, setUser });

  const clearSessionState = useCallback(() => {
    invalidateAuthBootstrap();
    resetPreferenceTracking();
    clearHardwareWalletAttestation();
    disconnectHardwareWalletIfLoaded();
    setUser(null);
    setTwoFactorPending(null);
    setError(null);
    setNotice(null);
    // Whatever ended the session here (another tab's sign-out, a refused
    // refresh, a confirmed retry) also settles an unconfirmed sign-out.
    setSignOutUnconfirmed(false);
    // Every logout path (explicit, forced after a failed refresh, another tab)
    // runs this listener. Close the live-update socket and drop its
    // subscriptions, or it reconnect-loops while logged out and replays the
    // previous user's channels; the next login's pages connect a fresh one.
    websocketClient.disconnect();
    // Capability status is cached per tab; drop it so the next session probes
    // for itself instead of inheriting this one's answer.
    resetAIStatusForSessionEnd();
    resetIntelligenceStatusForSessionEnd();
    // Runs after the user state is cleared above, so no authenticated query
    // can remount against the React Query cache before it is wiped. Not
    // awaited: clearSessionState is a synchronous terminal-logout listener,
    // and the helper never throws.
    void clearQueryCacheForLogout();
  }, [invalidateAuthBootstrap, resetPreferenceTracking]);

  useTerminalLogoutSubscription(clearSessionState);

  // The shared cookie no longer matches this tab's view (another tab logged in).
  // Clear this tab exactly as a logout would (without broadcasting one), then
  // load the session the cookie now holds.
  const resyncSession = useCallback(() => {
    clearSessionState();
    setSessionProbe('resyncing');
    setBootstrapRun((run) => run + 1);
  }, [clearSessionState]);
  usePeerLoginSubscription(userIdRef, peerLoginSeqRef, resyncSession);
  useUserTheme(user);

  const {
    login,
    verify2FA,
    cancel2FA,
    register,
    logout,
    retryLogout,
  } = useUserAuthActions({
    invalidateAuthBootstrap,
    peerLoginSeqRef,
    resyncSession,
    resetPreferenceTracking,
    flushPreferenceWrites,
    setError,
    setIsSubmitting,
    setNotice,
    setSignOutUnconfirmed,
    setTwoFactorPending,
    setUser,
    twoFactorPending,
  });

  const { enableTwoFactor, disableTwoFactor } = useUserTwoFactorActions({ user, setUser, authEpochRef });

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const clearNotice = useCallback(() => {
    setNotice(null);
  }, []);

  const authPhase = deriveAuthPhase({ sessionProbe, user, isSubmitting, twoFactorPending });

  const value = useMemo<UserContextType>(() => ({
    user,
    isAuthenticated: !!user,
    authPhase,
    isLoading: isSessionProbePhase(authPhase),
    error,
    notice,
    signOutUnconfirmed,
    twoFactorPending,
    login,
    verify2FA,
    cancel2FA,
    register,
    logout,
    retryLogout,
    updatePreferences,
    enableTwoFactor,
    disableTwoFactor,
    clearError,
    clearNotice,
  }), [
    user,
    authPhase,
    error,
    notice,
    signOutUnconfirmed,
    twoFactorPending,
    login,
    verify2FA,
    cancel2FA,
    register,
    logout,
    retryLogout,
    updatePreferences,
    enableTwoFactor,
    disableTwoFactor,
    clearError,
    clearNotice,
  ]);

  return (
    <UserContext.Provider value={value}>
      {children}
    </UserContext.Provider>
  );
};

/**
 * The signed-in user's id, or null when logged out or rendered outside a
 * UserProvider. For providers that key per-session state on its owner.
 */
export const useOptionalUserId = (): string | null => useContext(UserContext)?.user?.id ?? null;

export const useUser = () => {
  const context = useContext(UserContext);
  if (!context) throw new Error('useUser must be used within UserProvider');
  return context;
};

/**
 * Hook for components that only need authentication status
 * Reduces re-renders when user preferences change
 */
export const useAuth = () => {
  const { isAuthenticated, isLoading, error, notice, login, logout, register, clearError, clearNotice } = useUser();
  return { isAuthenticated, isLoading, error, notice, login, logout, register, clearError, clearNotice };
};

/**
 * Hook for components that only need the current user object
 */
export const useCurrentUser = () => {
  const { user } = useUser();
  return user;
};

/**
 * Hook for components that need user preferences
 */
export const useUserPreferences = () => {
  const { user, updatePreferences } = useUser();
  return {
    preferences: user ? getUserPreferenceRecord(user) : null,
    updatePreferences,
  };
};

/**
 * Hook for two-factor authentication flow
 */
export const useTwoFactor = () => {
  const { twoFactorPending, verify2FA, cancel2FA } = useUser();
  return { twoFactorPending, verify2FA, cancel2FA };
};
