/**
 * Phase 6 of the auth cache remediation plan: logout must clear the React
 * Query cache so a second user logging in within the same tab cannot see
 * the first user's cached wallet data. This covers the explicit-logout
 * path (useUserAuthActions.logout) and asserts the cache-clear helper runs
 * AFTER setUser(null), so no authenticated query can remount against the
 * cleared cache before the tree unmounts.
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useUserAuthActions } from '../../src/contexts/useUserAuthActions';
import * as authApi from '../../src/api/auth';
import * as twoFactorApi from '../../src/api/twoFactor';
import { ApiError } from '../../src/api/client';
import { triggerLogout } from '../../src/api/refresh';

vi.mock('../../src/api/auth', () => ({
  logout: vi.fn(async () => ({ confirmed: true })),
  login: vi.fn(),
  register: vi.fn(),
  requires2FA: vi.fn().mockReturnValue(false),
  isPendingEmailVerification: vi.fn().mockReturnValue(false),
}));
vi.mock('../../src/api/twoFactor', () => ({
  verify2FA: vi.fn(),
}));
vi.mock('../../src/api/refresh', () => ({
  triggerLogout: vi.fn(),
  announceLogin: vi.fn(),
}));
const mockClearQueryCacheForLogout = vi.fn().mockResolvedValue(undefined);
vi.mock('../../src/providers/queryCacheReset', () => ({
  clearQueryCacheForLogout: () => mockClearQueryCacheForLogout(),
}));

describe('useUserAuthActions logout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClearQueryCacheForLogout.mockResolvedValue(undefined);
  });

  function setup() {
    const setUser = vi.fn();
    const setSignOutUnconfirmed = vi.fn();
    const { result } = renderHook(() => useUserAuthActions({
      invalidateAuthBootstrap: vi.fn(),
      peerLoginSeqRef: { current: 0 },
      resyncSession: vi.fn(),
      resetPreferenceTracking: vi.fn(),
      flushPreferenceWrites: vi.fn().mockResolvedValue(undefined),
      setError: vi.fn(),
      setIsSubmitting: vi.fn(),
      setNotice: vi.fn(),
      setSignOutUnconfirmed,
      setTwoFactorPending: vi.fn(),
      setUser,
      twoFactorPending: null,
    }));
    return { result, setUser, setSignOutUnconfirmed };
  }

  // Audit 2026-12-08, finding 14.
  it.each([
    ['a confirmed sign-out', { confirmed: true } as const, false],
    ['an unconfirmed sign-out', { confirmed: false, reason: 'unreachable' } as const, true],
  ])('always clears the session and records %s', async (_name, outcome, unconfirmed) => {
    vi.mocked(authApi.logout).mockResolvedValueOnce(outcome);
    const { result, setUser, setSignOutUnconfirmed } = setup();

    await act(async () => {
      await result.current.logout();
    });

    expect(setUser).toHaveBeenCalledWith(null);
    expect(triggerLogout).toHaveBeenCalledTimes(1);
    expect(mockClearQueryCacheForLogout).toHaveBeenCalledTimes(1);
    expect(setSignOutUnconfirmed).toHaveBeenLastCalledWith(unconfirmed);
    // The tab's own terminal-logout listener resets the flag, so it must be
    // recorded after the broadcast.
    expect(vi.mocked(triggerLogout).mock.invocationCallOrder[0])
      .toBeLessThan(setSignOutUnconfirmed.mock.invocationCallOrder[0]);
  });

  it('retry ends the session everywhere only once the server confirms', async () => {
    const { result } = setup();

    vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: false, reason: 'rejected' });
    await act(async () => {
      await result.current.retryLogout();
    });
    expect(triggerLogout).not.toHaveBeenCalled();

    vi.mocked(authApi.logout).mockResolvedValueOnce({ confirmed: true });
    await act(async () => {
      await result.current.retryLogout();
    });
    expect(triggerLogout).toHaveBeenCalledTimes(1);
  });

  it('clears the query cache on logout', async () => {
    const { result } = setup();

    await act(async () => {
      await result.current.logout();
    });

    expect(mockClearQueryCacheForLogout).toHaveBeenCalledTimes(1);
  });

  it('clears the query cache AFTER setUser(null)', async () => {
    const { result, setUser } = setup();

    await act(async () => {
      await result.current.logout();
    });

    expect(setUser).toHaveBeenCalledWith(null);
    const setUserOrder = setUser.mock.invocationCallOrder[0];
    const clearCacheOrder = mockClearQueryCacheForLogout.mock.invocationCallOrder[0];
    expect(setUserOrder).toBeLessThan(clearCacheOrder);
  });
});

describe('useUserAuthActions login failures', () => {
  function setupLogin() {
    const setError = vi.fn();
    const { result } = renderHook(() => useUserAuthActions({
      invalidateAuthBootstrap: vi.fn(),
      peerLoginSeqRef: { current: 0 },
      resyncSession: vi.fn(),
      resetPreferenceTracking: vi.fn(),
      flushPreferenceWrites: vi.fn().mockResolvedValue(undefined),
      setError,
      setIsSubmitting: vi.fn(),
      setNotice: vi.fn(),
      setSignOutUnconfirmed: vi.fn(),
      setTwoFactorPending: vi.fn(),
      setUser: vi.fn(),
      twoFactorPending: null,
    }));
    return { result, setError };
  }

  it('surfaces emailVerificationRequired from a 403 login response', async () => {
    const { result, setError } = setupLogin();
    vi.mocked(authApi.login).mockRejectedValue(new ApiError(
      'Please verify your email address before logging in.',
      403,
      { emailVerificationRequired: true, canResend: true },
    ));

    let loginResult;
    await act(async () => {
      loginResult = await result.current.login('alice', 'pw');
    });

    expect(loginResult).toEqual({ success: false, emailVerificationRequired: true });
    expect(setError).toHaveBeenCalledWith('Please verify your email address before logging in.');
  });

  it.each([
    ['a 401 ApiError', new ApiError('Invalid username or password', 401, { error: 'Unauthorized' })],
    ['a 403 without the flag', new ApiError('Forbidden', 403, { error: 'Forbidden' })],
    ['a 403 with no body', new ApiError('Forbidden', 403)],
    ['a non-ApiError', new Error('network timeout')],
  ])('does not flag %s as email verification required', async (_name, error) => {
    const { result } = setupLogin();
    vi.mocked(authApi.login).mockRejectedValue(error);

    let loginResult;
    await act(async () => {
      loginResult = await result.current.login('alice', 'pw');
    });

    expect(loginResult).toEqual({ success: false, emailVerificationRequired: false });
  });

  // The submit flag no longer doubles as the resync flag: resyncSession owns
  // the skeleton (`resyncing`), so every submit path just ends its own submit.
  it('hands off to resyncSession and ends the submit on login, verify2FA, and register', async () => {
    const peerLoginSeqRef = { current: 0 };
    const setIsSubmitting = vi.fn();
    const setUser = vi.fn();
    const resyncSession = vi.fn();
    const { result } = renderHook(() => useUserAuthActions({
      invalidateAuthBootstrap: vi.fn(),
      peerLoginSeqRef,
      resyncSession,
      resetPreferenceTracking: vi.fn(),
      flushPreferenceWrites: vi.fn().mockResolvedValue(undefined),
      setError: vi.fn(),
      setIsSubmitting,
      setNotice: vi.fn(),
      setSignOutUnconfirmed: vi.fn(),
      setTwoFactorPending: vi.fn(),
      setUser,
      twoFactorPending: { tempToken: 'temp-1' },
    }));

    const apiUser = { id: 'user-1', username: 'alice' };
    const expectSubmitEnded = (resyncs: number) => {
      expect(resyncSession).toHaveBeenCalledTimes(resyncs);
      expect(setUser).not.toHaveBeenCalled();
      expect(setIsSubmitting.mock.calls).toEqual([[true], [false]]);
      setIsSubmitting.mockClear();
    };

    vi.mocked(authApi.login).mockImplementationOnce(async () => {
      peerLoginSeqRef.current += 1;
      return { user: apiUser } as never;
    });
    await act(async () => {
      await result.current.login('alice', 'pw');
    });
    expectSubmitEnded(1);

    vi.mocked(twoFactorApi.verify2FA).mockImplementationOnce(async () => {
      peerLoginSeqRef.current += 1;
      return { user: apiUser } as never;
    });
    await act(async () => {
      await result.current.verify2FA('123456');
    });
    expectSubmitEnded(2);

    vi.mocked(authApi.register).mockImplementationOnce(async () => {
      peerLoginSeqRef.current += 1;
      return { user: apiUser } as never;
    });
    await act(async () => {
      await result.current.register('alice', 'pw', 'alice@example.com');
    });
    expectSubmitEnded(3);
  });
});
