/**
 * useLoginFlow - State management hook for the login/register/2FA flow
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { useUser } from '../../contexts/UserContext';
import { getRegistrationStatus, resendPendingVerification } from '../../api/auth';
import { ApiError } from '../../api/client';
import type { ResendFeedback } from '../VerifyEmail/useVerifyEmail';
import { checkApiHealth } from '../../api/health';

export function useLoginFlow() {
  const {
    login,
    register,
    verify2FA,
    cancel2FA,
    twoFactorPending,
    authPhase,
    isLoading: isBootLoading,
    error,
    notice,
    signOutUnconfirmed,
    retryLogout,
    clearError,
    clearNotice,
  } = useUser();
  const [isRegisterMode, setIsRegisterMode] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [apiStatus, setApiStatus] = useState<'checking' | 'connected' | 'error'>('checking');
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const twoFactorInputRef = useRef<HTMLInputElement>(null);
  const apiCheckGenerationRef = useRef(0);
  const [darkMode, setDarkMode] = useState(false);
  // Two flags from UserContext, kept apart on purpose:
  //
  //   - `isBootLoading` is true only while the session is being read from the
  //     server (boot `/auth/me`, or the re-read after another tab logs in).
  //     AppRoutes shows the skeleton then, so this form is normally not even
  //     mounted. The flag still disables the submit button and the handlers,
  //     so a login can never race the probe, and the label stays "Sign In".
  //
  //   - A submit (`authPhase === 'submitting'`) does NOT unmount this form.
  //     The fields, the error and the "resend verification email" offer below
  //     all rely on that. While it runs, the button shows "Signing in..." and
  //     the form is read-only.
  //
  // `isSubmitting` is this form's own submit. The context phase is also read
  // so a form mounted while a submit is still in flight shows it as busy.
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const isSubmitting = localSubmitting || authPhase === 'submitting';
  const [isRetryingSignOut, setIsRetryingSignOut] = useState(false);

  // Set when the last sign-in was refused because the email is unverified;
  // offers a credentialed resend (the user has no session to resend with).
  const [emailVerificationRequired, setEmailVerificationRequired] = useState(false);
  const [isResendingVerification, setIsResendingVerification] = useState(false);
  const [resendFeedback, setResendFeedback] = useState<ResendFeedback | null>(null);

  // Track system color scheme preference for Login visual props (DOM .dark class
  // and :root theme variables are owned exclusively by useUserTheme).
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    setDarkMode(mediaQuery.matches);

    const handler = (e: MediaQueryListEvent) => setDarkMode(e.matches);
    mediaQuery.addEventListener('change', handler);

    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  // Check API status and registration status on mount
  useEffect(() => {
    const abortController = new AbortController();
    const checkGeneration = apiCheckGenerationRef.current + 1;
    apiCheckGenerationRef.current = checkGeneration;
    const isCurrentCheck = () => (
      apiCheckGenerationRef.current === checkGeneration &&
      !abortController.signal.aborted
    );

    const checkApi = async () => {
      try {
        const connected = await checkApiHealth({ signal: abortController.signal });
        if (!isCurrentCheck()) return;

        if (connected) {
          setApiStatus('connected');

          try {
            const regStatus = await getRegistrationStatus();
            if (isCurrentCheck()) {
              setRegistrationEnabled(regStatus.enabled);
            }
          } catch {
            if (isCurrentCheck()) {
              setRegistrationEnabled(false);
            }
          }
        } else {
          setApiStatus('error');
        }
      } catch {
        if (isCurrentCheck()) {
          setApiStatus('error');
        }
      }
    };

    void checkApi();

    return () => {
      apiCheckGenerationRef.current += 1;
      abortController.abort();
    };
  }, []);

  // Focus 2FA input when it appears
  useEffect(() => {
    if (twoFactorPending && twoFactorInputRef.current) {
      twoFactorInputRef.current.focus();
    }
  }, [twoFactorPending]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Belt-and-suspenders: the submit button is already disabled via
    // the Button `disabled` prop, but refuse to fire the login/register
    // API call here too so an Enter keypress on the form cannot sneak past
    // the button state and race the /auth/me probe, a second submit, or a
    // sign-out retry (whose response would clear the new session's cookies).
    if (isBootLoading || isSubmitting || isRetryingSignOut) return;
    clearError();
    clearNotice();
    setEmailVerificationRequired(false);
    setResendFeedback(null);
    setLocalSubmitting(true);
    try {
      if (isRegisterMode) {
        const result = await register(username, password, email);
        if (result.pendingVerification) {
          // The account exists but cannot sign in until the email is
          // verified. Return to sign-in with the username kept, so the form
          // does not invite registering the same account twice.
          setIsRegisterMode(false);
          setPassword('');
          setEmail('');
        }
      } else {
        const result = await login(username, password);
        setEmailVerificationRequired(result.emailVerificationRequired === true);
        // The form stays mounted behind the second-factor step, and the
        // password is not needed again once it has been accepted.
        if (result.requires2FA) setPassword('');
      }
    } finally {
      setLocalSubmitting(false);
    }
  };

  const handle2FASubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isBootLoading || isSubmitting) return;
    clearError();
    clearNotice();
    setLocalSubmitting(true);
    try {
      const verified = await verify2FA(twoFactorCode);
      if (!verified) {
        // A refused code is never worth editing: start the next one clean.
        setTwoFactorCode('');
        twoFactorInputRef.current?.focus();
      }
    } finally {
      setLocalSubmitting(false);
    }
  };

  const handleResendVerification = async () => {
    setIsResendingVerification(true);
    setResendFeedback(null);
    try {
      const response = await resendPendingVerification({ username, password });
      setResendFeedback({ kind: 'success', message: response.message });
    } catch (err) {
      setResendFeedback({
        kind: 'error',
        message: err instanceof ApiError ? err.message : 'Could not request a new verification email',
      });
    } finally {
      setIsResendingVerification(false);
    }
  };

  const handleRetrySignOut = async () => {
    setIsRetryingSignOut(true);
    try {
      await retryLogout();
    } finally {
      setIsRetryingSignOut(false);
    }
  };

  const handleCancel2FA = () => {
    setTwoFactorCode('');
    cancel2FA();
    clearNotice();
  };

  const toggleMode = useCallback(() => {
    setIsRegisterMode(prev => !prev);
    setEmailVerificationRequired(false);
    setResendFeedback(null);
    clearError();
    clearNotice();
    setUsername('');
    setPassword('');
    setEmail('');
  }, [clearError, clearNotice]);

  return {
    // State
    isRegisterMode,
    username,
    password,
    email,
    apiStatus,
    registrationEnabled,
    twoFactorCode,
    twoFactorInputRef,
    darkMode,
    twoFactorPending,
    isLoading: isSubmitting,
    isBootLoading,
    error,
    notice,
    signOutUnconfirmed,
    isRetryingSignOut,
    emailVerificationRequired,
    isResendingVerification,
    resendFeedback,

    // Setters
    setUsername,
    setPassword,
    setEmail,
    setTwoFactorCode,

    // Actions
    handleSubmit,
    handle2FASubmit,
    handleCancel2FA,
    handleResendVerification,
    handleRetrySignOut,
    toggleMode,
  };
}
