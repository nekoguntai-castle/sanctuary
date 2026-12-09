import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LoginForm } from '../../../src/components/Login/LoginForm';

vi.mock('../../../src/components/Login/LoginBackground', () => ({
  LoginBackground: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="login-bg">{children}</div>
  ),
}));

vi.mock('../../../src/components/Login/LoginLogoContainer', () => ({
  LoginLogoContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="login-logo-container">{children}</div>
  ),
}));

vi.mock('../../../src/components/ui/CustomIcons', () => ({
  SanctuaryLogo: ({ className }: { className: string }) => (
    <svg data-testid="sanctuary-logo" className={className} />
  ),
  SanctuarySpinner: () => <span data-testid="spinner" />,
}));

const defaultProps = {
  darkMode: false,
  isRegisterMode: false,
  username: '',
  password: '',
  email: '',
  apiStatus: 'connected' as const,
  registrationEnabled: true,
  isLoading: false,
  isBootLoading: false,
  error: null as string | null,
  notice: null as string | null,
  signOutUnconfirmed: false,
  isRetryingSignOut: false,
  onRetrySignOut: vi.fn(),
  showResendVerification: false,
  isResendingVerification: false,
  resendFeedback: null as { kind: 'success' | 'error'; message: string } | null,
  onResendVerification: vi.fn(),
  onUsernameChange: vi.fn(),
  onPasswordChange: vi.fn(),
  onEmailChange: vi.fn(),
  onSubmit: vi.fn(),
  onToggleMode: vi.fn(),
};

const renderForm = (overrides: Partial<typeof defaultProps> = {}) =>
  render(<LoginForm {...defaultProps} {...overrides} />);

describe('LoginForm', () => {
  it('renders login mode with correct title and button', () => {
    renderForm();

    expect(screen.getByText('Sanctuary')).toBeInTheDocument();
    expect(screen.getByText('Sign in to access your digital sanctuary')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign In' })).toBeInTheDocument();
  });

  it('renders register mode with correct title and button', () => {
    renderForm({ isRegisterMode: true });

    expect(screen.getByText('Create your digital sanctuary')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create Account' })).toBeInTheDocument();
  });

  it('shows loading text when isLoading', () => {
    renderForm({ isLoading: true });
    expect(screen.getByRole('button', { name: /Signing in/i })).toBeInTheDocument();
  });

  it('shows register loading text when isLoading in register mode', () => {
    renderForm({ isLoading: true, isRegisterMode: true });
    expect(screen.getByRole('button', { name: /Creating account/i })).toBeInTheDocument();
  });

  it('disables submit during boot loading without changing the login label', () => {
    renderForm({ isBootLoading: true });
    expect(screen.getByRole('button', { name: 'Sign In' })).toBeDisabled();
  });

  it('calls onUsernameChange when username input changes', () => {
    const onUsernameChange = vi.fn();
    renderForm({ onUsernameChange });

    fireEvent.change(screen.getByPlaceholderText('Enter username'), {
      target: { value: 'alice' },
    });
    expect(onUsernameChange).toHaveBeenCalledWith('alice');
  });

  it('calls onPasswordChange when password input changes', () => {
    const onPasswordChange = vi.fn();
    renderForm({ onPasswordChange });

    fireEvent.change(screen.getByPlaceholderText(/••••/), {
      target: { value: 'secret123' },
    });
    expect(onPasswordChange).toHaveBeenCalledWith('secret123');
  });

  it('calls onEmailChange when email input changes in register mode', () => {
    const onEmailChange = vi.fn();
    renderForm({ isRegisterMode: true, onEmailChange });

    fireEvent.change(screen.getByPlaceholderText('your@email.com'), {
      target: { value: 'alice@example.com' },
    });
    expect(onEmailChange).toHaveBeenCalledWith('alice@example.com');
  });

  it('calls onSubmit when form is submitted', () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    renderForm({ onSubmit });

    fireEvent.submit(screen.getByRole('button', { name: 'Sign In' }).closest('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('calls onToggleMode when toggle button is clicked', () => {
    const onToggleMode = vi.fn();
    renderForm({ onToggleMode });

    fireEvent.click(screen.getByText(/Don't have an account/));
    expect(onToggleMode).toHaveBeenCalledTimes(1);
  });

  it('shows "Already have an account" in register mode', () => {
    renderForm({ isRegisterMode: true });
    expect(screen.getByText(/Already have an account/)).toBeInTheDocument();
  });

  it('shows API status indicators', () => {
    const { rerender } = renderForm({ apiStatus: 'connected' });
    expect(screen.getByText(/Connected/)).toBeInTheDocument();

    rerender(<LoginForm {...defaultProps} apiStatus="checking" />);
    expect(screen.getByText(/Connecting/)).toBeInTheDocument();

    rerender(<LoginForm {...defaultProps} apiStatus="error" />);
    expect(screen.getByText(/Error/)).toBeInTheDocument();
  });

  it('shows error alert when error is provided', () => {
    renderForm({ error: 'Invalid credentials' });
    expect(screen.getByText('Invalid credentials')).toBeInTheDocument();
  });

  it('shows notice alert when notice is provided', () => {
    renderForm({ notice: 'Please check your email to verify your account.' });
    expect(screen.getByText('Please check your email to verify your account.')).toBeInTheDocument();
  });

  it('hides toggle button when registration is disabled and in login mode', () => {
    renderForm({ registrationEnabled: false, isRegisterMode: false });
    expect(screen.queryByText(/Don't have an account/)).not.toBeInTheDocument();
  });

  it('shows toggle button in register mode even when registration disabled', () => {
    renderForm({ registrationEnabled: false, isRegisterMode: true });
    expect(screen.getByText(/Already have an account/)).toBeInTheDocument();
  });

  it('shows footer text for login mode with registration enabled', () => {
    renderForm();
    expect(screen.getByText('Use existing credentials to sign in')).toBeInTheDocument();
  });

  it('shows footer text for login mode with registration disabled', () => {
    renderForm({ registrationEnabled: false });
    expect(screen.getByText('Contact administrator for account access')).toBeInTheDocument();
  });

  it('shows footer text for register mode', () => {
    renderForm({ isRegisterMode: true });
    expect(screen.getByText('Create a new account to get started')).toBeInTheDocument();
  });

  it('shows password minimum hint in register mode', () => {
    renderForm({ isRegisterMode: true });
    expect(screen.getByText('Minimum 8 characters')).toBeInTheDocument();
  });

  describe('resend verification action', () => {
    it('is hidden unless the last sign-in was refused for an unverified email', () => {
      renderForm();
      expect(screen.queryByRole('button', { name: 'Resend verification email' })).not.toBeInTheDocument();
    });

    it('calls onResendVerification when clicked', () => {
      const onResendVerification = vi.fn();
      renderForm({ showResendVerification: true, onResendVerification });

      fireEvent.click(screen.getByRole('button', { name: 'Resend verification email' }));

      expect(onResendVerification).toHaveBeenCalledTimes(1);
    });

    it('renders success and error feedback separately', () => {
      const { rerender } = renderForm({
        showResendVerification: true,
        resendFeedback: { kind: 'success', message: 'A new email has been sent.' },
      });
      expect(screen.getByText('A new email has been sent.')).toBeInTheDocument();

      rerender(<LoginForm {...defaultProps} showResendVerification resendFeedback={{ kind: 'error', message: 'Too many requests.' }} />);
      expect(screen.getByText('Too many requests.')).toBeInTheDocument();
      expect(screen.queryByText('A new email has been sent.')).not.toBeInTheDocument();
    });
  });

  describe('unconfirmed sign-out notice', () => {
    it('is hidden after an ordinary sign-out', () => {
      renderForm();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Try signing out again' })).not.toBeInTheDocument();
    });

    it('says the session may still be active and offers a retry', () => {
      const onRetrySignOut = vi.fn();
      renderForm({ signOutUnconfirmed: true, onRetrySignOut });

      expect(screen.getByRole('status')).toHaveTextContent(
        'You are signed out here, but sign-out could not be confirmed with the server. Your session may still be active on this device.',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Try signing out again' }));
      expect(onRetrySignOut).toHaveBeenCalledTimes(1);
    });

    it('blocks sign-in while the retry is on the wire, and the retry while a sign-in is', () => {
      const { rerender } = renderForm({ signOutUnconfirmed: true, isRetryingSignOut: true });
      expect(screen.getByRole('button', { name: 'Sign In' })).toBeDisabled();

      rerender(<LoginForm {...defaultProps} signOutUnconfirmed isLoading />);
      expect(screen.getByRole('button', { name: 'Try signing out again' })).toBeDisabled();
    });
  });

  it('is read-only and busy while a submit is in flight', () => {
    renderForm({ isLoading: true, isRegisterMode: true });

    expect(screen.getByLabelText('Username')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Email')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Password')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Username').closest('form')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Already have an account? Sign in' })).toBeDisabled();
  });
});
