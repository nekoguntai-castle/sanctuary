import type { FormEvent } from 'react';
import type { ResendFeedback } from '../../VerifyEmail/useVerifyEmail';

export type LoginApiStatus = 'checking' | 'connected' | 'error';

export interface LoginFormProps {
  darkMode: boolean;
  isRegisterMode: boolean;
  username: string;
  password: string;
  email: string;
  apiStatus: LoginApiStatus;
  registrationEnabled: boolean;
  /** A sign-in or registration is in flight; the form is read-only. */
  isLoading: boolean;
  /** True while UserContext is reading the session from the server. The
   *  submit button is disabled but the label stays "Sign In". */
  isBootLoading: boolean;
  error: string | null;
  notice: string | null;
  /** The last sign-out was not confirmed by the server. */
  signOutUnconfirmed: boolean;
  isRetryingSignOut: boolean;
  onRetrySignOut: () => void;
  /** The last sign-in was refused because the email is unverified. */
  showResendVerification: boolean;
  isResendingVerification: boolean;
  resendFeedback: ResendFeedback | null;
  onResendVerification: () => void;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onEmailChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
  onToggleMode: () => void;
}
