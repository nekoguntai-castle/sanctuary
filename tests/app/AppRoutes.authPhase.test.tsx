/**
 * Auth phase regressions (implicit-state audit 2026-12-08, findings 13 and 14).
 *
 * Renders the real UserProvider, AppRoutes and Login together, because the
 * faults were in how they compose: a credential submit used to raise the same
 * flag as the boot probe, so AppRoutes swapped the login form for the skeleton
 * and the form lost its fields and its "resend verification email" offer.
 */

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../../src/app/AppRoutes/index';
import { UserProvider } from '../../src/contexts/UserContext';
import * as authApi from '../../src/api/auth';
import { ApiError } from '../../src/api/client';
import * as twoFactorApi from '../../src/api/twoFactor';

vi.mock('../../src/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../src/api/auth', () => ({
  getCurrentUser: vi.fn(),
  logout: vi.fn(),
  login: vi.fn(),
  register: vi.fn(),
  requires2FA: vi.fn((response) => response?.requires2FA === true),
  isPendingEmailVerification: vi.fn(() => false),
  getRegistrationStatus: vi.fn().mockResolvedValue({ enabled: false }),
  resendPendingVerification: vi.fn(),
}));

vi.mock('../../src/api/twoFactor', () => ({ verify2FA: vi.fn() }));
vi.mock('../../src/api/health', () => ({ checkApiHealth: vi.fn().mockResolvedValue(true) }));

const refreshMock = vi.hoisted(() => ({
  terminalLogoutListeners: new Set<() => void>(),
  peerLoginListeners: new Set<(userId: string) => void>(),
}));
vi.mock('../../src/api/refresh', () => ({
  onTerminalLogout: (listener: () => void) => {
    refreshMock.terminalLogoutListeners.add(listener);
    return () => refreshMock.terminalLogoutListeners.delete(listener);
  },
  // Like the real module, an explicit logout also runs this tab's listeners.
  triggerLogout: () => refreshMock.terminalLogoutListeners.forEach((listener) => listener()),
  onPeerLogin: (listener: (userId: string) => void) => {
    refreshMock.peerLoginListeners.add(listener);
    return () => refreshMock.peerLoginListeners.delete(listener);
  },
  announceLogin: vi.fn(),
}));

vi.mock('../../src/services/websocket', () => ({
  websocketClient: { connect: vi.fn(), disconnect: vi.fn() },
}));
vi.mock('../../src/providers/queryCacheReset', () => ({
  clearQueryCacheForLogout: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/themes', () => ({
  themeRegistry: {
    applyTheme: vi.fn(),
    applyPattern: vi.fn(),
    applyPatternOpacity: vi.fn(),
    applyFlyoutOpacity: vi.fn(),
    applyNoiseOpacity: vi.fn(),
  },
}));
vi.mock('../../src/contexts/NotificationContext', () => ({
  useNotifications: () => ({ notifications: [], removeNotification: vi.fn() }),
}));
vi.mock('../../src/app/AppRoutes/AuthenticatedAppShell', () => ({
  AuthenticatedAppShell: ({ controller }: { controller: { logout: () => void } }) => (
    <div data-testid="app-shell">
      <button onClick={controller.logout}>Logout</button>
    </div>
  ),
}));

const apiUser = { id: 'user-1', username: 'alice', isAdmin: false, preferences: {} };
const unauthenticated = () => new ApiError('Unauthorized', 401);
const SIGN_OUT_NOTICE = /sign-out could not be confirmed/i;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderApp() {
  return render(
    <MemoryRouter>
      <UserProvider>
        <AppRoutes />
      </UserProvider>
    </MemoryRouter>,
  );
}

/** Boot as a logged-out visitor and wait for the login form. */
async function renderLoggedOut() {
  vi.mocked(authApi.getCurrentUser).mockRejectedValueOnce(unauthenticated());
  renderApp();
  await screen.findByLabelText(/username/i);
}

async function typeCredentials(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/username/i), 'alice');
  await user.type(screen.getByLabelText(/password/i), 'correct-horse');
}

describe('AppRoutes auth phases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refreshMock.terminalLogoutListeners.clear();
    refreshMock.peerLoginListeners.clear();
    vi.mocked(authApi.getRegistrationStatus).mockResolvedValue({ enabled: false });
    vi.mocked(authApi.logout).mockResolvedValue({ confirmed: true });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  it('shows the skeleton, not the login form, while the boot probe is in flight', async () => {
    const probe = deferred<never>();
    vi.mocked(authApi.getCurrentUser).mockReturnValueOnce(probe.promise);
    renderApp();

    expect(screen.getByTestId('auth-bootstrap-loading')).toBeInTheDocument();
    expect(screen.queryByLabelText(/username/i)).not.toBeInTheDocument();

    await act(async () => { probe.reject(unauthenticated()); });

    expect(await screen.findByLabelText(/username/i)).toBeInTheDocument();
    expect(screen.queryByTestId('auth-bootstrap-loading')).not.toBeInTheDocument();
  });

  it('keeps the login form mounted, read-only and busy while a sign-in is in flight', async () => {
    const user = userEvent.setup();
    await renderLoggedOut();
    const login = deferred<{ user: typeof apiUser }>();
    vi.mocked(authApi.login).mockReturnValueOnce(login.promise as never);

    await typeCredentials(user);
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    expect(screen.queryByTestId('auth-bootstrap-loading')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /signing in/i })).toBeDisabled();
    expect(screen.getByLabelText(/username/i)).toHaveValue('alice');
    expect(screen.getByLabelText(/username/i)).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/password/i)).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/username/i).closest('form')).toHaveAttribute('aria-busy', 'true');

    await act(async () => { login.resolve({ user: apiUser }); });

    expect(await screen.findByTestId('app-shell')).toBeInTheDocument();
  });

  it('keeps the typed credentials and offers a resend when sign-in is refused for an unverified email', async () => {
    const user = userEvent.setup();
    await renderLoggedOut();
    vi.mocked(authApi.login).mockRejectedValueOnce(new ApiError(
      'Please verify your email address before logging in.',
      403,
      { emailVerificationRequired: true, canResend: true },
    ));
    vi.mocked(authApi.resendPendingVerification).mockResolvedValueOnce({ message: 'Verification email sent.' } as never);

    await typeCredentials(user);
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    expect(await screen.findByText('Please verify your email address before logging in.')).toBeInTheDocument();
    expect(screen.getByLabelText(/username/i)).toHaveValue('alice');
    expect(screen.getByLabelText(/password/i)).toHaveValue('correct-horse');
    expect(screen.getByLabelText(/username/i)).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: /resend verification email/i }));

    expect(authApi.resendPendingVerification).toHaveBeenCalledWith({ username: 'alice', password: 'correct-horse' });
    expect(await screen.findByText('Verification email sent.')).toBeInTheDocument();
  });

  it('keeps the two-factor step mounted during verify and clears a rejected code', async () => {
    const user = userEvent.setup();
    await renderLoggedOut();
    vi.mocked(authApi.login).mockResolvedValueOnce({ requires2FA: true, tempToken: 'temp-1' } as never);

    await typeCredentials(user);
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const codeInput = await screen.findByLabelText(/verification code/i);
    await waitFor(() => expect(codeInput).toHaveFocus());

    const rejected = deferred<never>();
    vi.mocked(twoFactorApi.verify2FA).mockReturnValueOnce(rejected.promise);
    await user.type(codeInput, '111111');
    await user.click(screen.getByRole('button', { name: /^verify$/i }));

    expect(screen.queryByTestId('auth-bootstrap-loading')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /verifying/i })).toBeDisabled();
    expect(screen.getByLabelText(/verification code/i)).toHaveAttribute('readonly');

    await act(async () => { rejected.reject(new ApiError('Invalid verification code', 401)); });

    expect(await screen.findByText('Invalid verification code')).toBeInTheDocument();
    expect(screen.getByLabelText(/verification code/i)).toHaveValue('');
    expect(screen.getByLabelText(/verification code/i)).toHaveFocus();

    vi.mocked(twoFactorApi.verify2FA).mockResolvedValueOnce({ user: apiUser } as never);
    await user.type(screen.getByLabelText(/verification code/i), '222222');
    await user.click(screen.getByRole('button', { name: /^verify$/i }));

    expect(await screen.findByTestId('app-shell')).toBeInTheDocument();
  });

  it('does not keep the password once the two-factor step is reached', async () => {
    const user = userEvent.setup();
    await renderLoggedOut();
    vi.mocked(authApi.login).mockResolvedValueOnce({ requires2FA: true, tempToken: 'temp-1' } as never);

    await typeCredentials(user);
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    await screen.findByLabelText(/verification code/i);
    await user.click(screen.getByRole('button', { name: /back to login/i }));

    expect(screen.getByLabelText(/username/i)).toHaveValue('alice');
    expect(screen.getByLabelText(/password/i)).toHaveValue('');
  });

  it('shows the skeleton while a login from another tab is resynced', async () => {
    await renderLoggedOut();
    const resync = deferred<typeof apiUser>();
    vi.mocked(authApi.getCurrentUser).mockReturnValueOnce(resync.promise as never);

    act(() => { refreshMock.peerLoginListeners.forEach((listener) => listener('user-2')); });

    expect(screen.getByTestId('auth-bootstrap-loading')).toBeInTheDocument();
    expect(screen.queryByLabelText(/username/i)).not.toBeInTheDocument();

    await act(async () => { resync.resolve({ ...apiUser, id: 'user-2' }); });

    expect(await screen.findByTestId('app-shell')).toBeInTheDocument();
  });

  describe('sign-out outcome', () => {
    async function renderLoggedIn() {
      vi.mocked(authApi.getCurrentUser).mockResolvedValueOnce(apiUser as never);
      renderApp();
      await screen.findByTestId('app-shell');
    }

    it('shows no notice when the server confirmed the sign-out', async () => {
      const user = userEvent.setup();
      await renderLoggedIn();

      await user.click(screen.getByRole('button', { name: 'Logout' }));

      expect(await screen.findByLabelText(/username/i)).toBeInTheDocument();
      expect(screen.queryByText(SIGN_OUT_NOTICE)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /try signing out again/i })).not.toBeInTheDocument();
    });

    it('still signs out locally and says so when the server did not confirm', async () => {
      const user = userEvent.setup();
      await renderLoggedIn();
      vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: false, reason: 'unreachable' });

      await user.click(screen.getByRole('button', { name: 'Logout' }));

      expect(await screen.findByLabelText(/username/i)).toBeInTheDocument();
      expect(screen.queryByTestId('app-shell')).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent(SIGN_OUT_NOTICE);
      expect(screen.getByRole('status')).toHaveTextContent(/may still be active on this device/i);
    });

    it('clears the notice when a retry is confirmed, and keeps it when the retry fails', async () => {
      const user = userEvent.setup();
      await renderLoggedIn();
      vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: false, reason: 'unreachable' });
      await user.click(screen.getByRole('button', { name: 'Logout' }));
      await screen.findByText(SIGN_OUT_NOTICE);

      const failedRetry = deferred<authApi.LogoutOutcome>();
      vi.mocked(authApi.logout).mockReturnValueOnce(failedRetry.promise);
      await user.click(screen.getByRole('button', { name: /try signing out again/i }));

      // A sign-in must not race the sign-out request that is on the wire.
      expect(screen.getByRole('button', { name: /sign in/i })).toBeDisabled();
      await act(async () => { failedRetry.resolve({ confirmed: false, reason: 'rejected' }); });

      expect(screen.getByText(SIGN_OUT_NOTICE)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();

      vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: true });
      await user.click(screen.getByRole('button', { name: /try signing out again/i }));

      await waitFor(() => expect(screen.queryByText(SIGN_OUT_NOTICE)).not.toBeInTheDocument());
      expect(screen.queryByRole('button', { name: /try signing out again/i })).not.toBeInTheDocument();
      expect(authApi.logout).toHaveBeenCalledTimes(3);
    });

    it('drops the notice when another tab ends the session or a new sign-in succeeds', async () => {
      const user = userEvent.setup();
      await renderLoggedIn();
      vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: false, reason: 'unreachable' });
      await user.click(screen.getByRole('button', { name: 'Logout' }));
      await screen.findByText(SIGN_OUT_NOTICE);

      act(() => { refreshMock.terminalLogoutListeners.forEach((listener) => listener()); });
      expect(screen.queryByText(SIGN_OUT_NOTICE)).not.toBeInTheDocument();

      vi.mocked(authApi.login).mockResolvedValueOnce({ user: apiUser } as never);
      await typeCredentials(user);
      await user.click(screen.getByRole('button', { name: /sign in/i }));
      await screen.findByTestId('app-shell');
      vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: false, reason: 'unreachable' });
      await user.click(screen.getByRole('button', { name: 'Logout' }));
      await screen.findByText(SIGN_OUT_NOTICE);

      // A failed sign-in keeps the notice: the old session may still be live.
      vi.mocked(authApi.login).mockRejectedValueOnce(new ApiError('Invalid username or password', 401));
      await typeCredentials(user);
      await user.click(screen.getByRole('button', { name: /sign in/i }));
      expect(await screen.findByText('Invalid username or password')).toBeInTheDocument();
      expect(screen.getByText(SIGN_OUT_NOTICE)).toBeInTheDocument();

      vi.mocked(authApi.login).mockResolvedValueOnce({ user: apiUser } as never);
      await user.click(screen.getByRole('button', { name: /sign in/i }));
      await screen.findByTestId('app-shell');
      vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: true });
      await user.click(screen.getByRole('button', { name: 'Logout' }));

      expect(await screen.findByLabelText(/username/i)).toBeInTheDocument();
      expect(screen.queryByText(SIGN_OUT_NOTICE)).not.toBeInTheDocument();
    });
  });
});
