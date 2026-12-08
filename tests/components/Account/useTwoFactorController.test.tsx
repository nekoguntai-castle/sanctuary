import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as twoFactorApi from '../../../src/api/twoFactor';
import { useTwoFactorController } from '../../../src/components/Account/Account/useTwoFactorController';

const context = vi.hoisted(() => ({ enable: vi.fn(), disable: vi.fn(), user: {twoFactorEnabled:true} as {twoFactorEnabled:boolean} | null }));
vi.mock('../../../src/contexts/UserContext', () => ({ useUser: () => ({ user: context.user, enableTwoFactor: context.enable, disableTwoFactor: context.disable }) }));

vi.mock('../../../src/api/twoFactor', () => ({
  setup2FA: vi.fn(),
  enable2FA: vi.fn(),
  disable2FA: vi.fn(),
  regenerateBackupCodes: vi.fn(),
}));

describe('useTwoFactorController - sensitive field reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    context.user = {twoFactorEnabled:true};
  });

  it('clears the shared password and regenerate token when the backup-codes modal is completed', async () => {
    const { result } = renderHook(() => useTwoFactorController());

    act(() => {
      result.current.setDisablePassword('super-secret');
      result.current.setRegenerateToken('123456');
    });

    await waitFor(() => expect(result.current.disablePassword).toBe('super-secret'));
    expect(result.current.regenerateToken).toBe('123456');

    act(() => {
      result.current.completeBackupCodes();
    });

    expect(result.current.disablePassword).toBe('');
    expect(result.current.regenerateToken).toBe('');
    expect(result.current.showBackupCodesModal).toBe(false);
    expect(result.current.backupCodes).toEqual([]);
  });
  it('reports disabled for a missing user at the controller boundary', () => {
    context.user = null;
    const { result } = renderHook(() => useTwoFactorController());
    expect(result.current.twoFactorEnabled).toBe(false);
  });

  it('retains one disable operation through duplicate admission and releases it for retry', async () => {
    let reject!: (error: Error) => void;
    context.disable.mockReturnValueOnce(new Promise((_resolve, no) => { reject = no; }));
    const { result } = renderHook(() => useTwoFactorController());
    act(() => {
      result.current.setDisablePassword('password');
      result.current.setDisableToken('123456');
    });
    let first!: Promise<void>;
    act(() => { first = result.current.disableTwoFactor(); });
    await act(async () => { await result.current.disableTwoFactor(); });
    expect(context.disable).toHaveBeenCalledTimes(1);
    expect(result.current.is2FALoading).toBe(true);
    await act(async () => { reject(new Error('current failure')); await first; });
    expect(result.current.is2FALoading).toBe(false);
    expect(result.current.twoFactorError).toBe('Failed to disable 2FA');
    context.disable.mockResolvedValueOnce({ success: true });
    await act(async () => { await result.current.disableTwoFactor(); });
    expect(context.disable).toHaveBeenCalledTimes(2);
    expect(result.current.disablePassword).toBe('');
  });

  it('guards startSetup and invalidates it when closeSetup is called in flight', async () => {
    let resolveSetup!: (value: { secret: string; qrCodeDataUrl: string }) => void;
    vi.mocked(twoFactorApi.setup2FA).mockReturnValueOnce(
      new Promise((resolve) => { resolveSetup = resolve; }),
    );
    const { result } = renderHook(() => useTwoFactorController());

    let firstSetup!: Promise<void>;
    act(() => { firstSetup = result.current.startSetup(); });
    // Duplicate startSetup while pending is ignored
    await act(async () => { await result.current.startSetup(); });
    expect(twoFactorApi.setup2FA).toHaveBeenCalledTimes(1);

    // Closing the setup modal invalidates the in-flight request
    act(() => { result.current.closeSetup(); });
    await act(async () => {
      resolveSetup({ secret: 'stale-secret', qrCodeDataUrl: 'data:image/png;base64,abc' });
      await firstSetup;
    });

    expect(result.current.showSetupModal).toBe(false);
    expect(result.current.setupData).toBeNull();

    // Also ignores a late startSetup rejection after closeSetup
    let rejectSetup!: (err: Error) => void;
    vi.mocked(twoFactorApi.setup2FA).mockReturnValueOnce(
      new Promise((_, reject) => { rejectSetup = reject; }),
    );
    let secondSetup!: Promise<void>;
    act(() => { secondSetup = result.current.startSetup(); });
    act(() => { result.current.closeSetup(); });
    await act(async () => {
      rejectSetup(new Error('late setup error'));
      await secondSetup;
    });
    expect(result.current.twoFactorError).toBeNull();
  });

  // Audit 2026-12-08, finding 15, same hazard on the regenerate path: the
  // server has already replaced the codes, so the reply must reach the user.
  it('guards regenerateBackupCodes and refuses to close while it is in flight', async () => {
    let resolveRegen!: (value: { success: boolean; backupCodes: string[] }) => void;
    vi.mocked(twoFactorApi.regenerateBackupCodes).mockReturnValueOnce(
      new Promise((resolve) => { resolveRegen = resolve; }),
    );
    const { result } = renderHook(() => useTwoFactorController());
    act(() => {
      result.current.showBackupCodes();
      result.current.setDisablePassword('password');
      result.current.setRegenerateToken('123456');
    });

    let firstRegen!: Promise<void>;
    act(() => { firstRegen = result.current.regenerateBackupCodes(); });
    // Duplicate regenerate while pending is ignored
    await act(async () => { await result.current.regenerateBackupCodes(); });
    expect(twoFactorApi.regenerateBackupCodes).toHaveBeenCalledTimes(1);

    act(() => { result.current.closeBackupCodes(); });
    expect(result.current.showBackupCodesModal).toBe(true);
    expect(result.current.is2FALoading).toBe(true);

    await act(async () => {
      resolveRegen({ success: true, backupCodes: ['fresh-code'] });
      await firstRegen;
    });

    expect(result.current.backupCodes).toEqual(['fresh-code']);
    expect(result.current.is2FALoading).toBe(false);

    // Once the reply has landed the modal closes as before.
    act(() => { result.current.closeBackupCodes(); });
    expect(result.current.showBackupCodesModal).toBe(false);
    expect(result.current.backupCodes).toEqual([]);
  });

  it('reports a failed regenerate in the modal and lets it close afterwards', async () => {
    let rejectRegen!: (err: Error) => void;
    vi.mocked(twoFactorApi.regenerateBackupCodes).mockReturnValueOnce(
      new Promise((_, reject) => { rejectRegen = reject; }),
    );
    const { result } = renderHook(() => useTwoFactorController());
    act(() => {
      result.current.showBackupCodes();
      result.current.setDisablePassword('password');
      result.current.setRegenerateToken('123456');
    });
    let regen!: Promise<void>;
    act(() => { regen = result.current.regenerateBackupCodes(); });
    act(() => { result.current.closeBackupCodes(); });
    await act(async () => {
      rejectRegen(new Error('regen error'));
      await regen;
    });
    expect(result.current.showBackupCodesModal).toBe(true);
    expect(result.current.twoFactorError).toBe('Failed to regenerate backup codes');

    act(() => { result.current.closeBackupCodes(); });
    expect(result.current.showBackupCodesModal).toBe(false);
    expect(result.current.twoFactorError).toBeNull();
  });

  it('invalidates an in-flight disable request when closeDisable is called', async () => {
    let rejectDisable!: (error: Error) => void;
    context.disable.mockReturnValueOnce(
      new Promise((_resolve, reject) => { rejectDisable = reject; }),
    );
    const { result } = renderHook(() => useTwoFactorController());
    act(() => {
      result.current.setDisablePassword('password');
      result.current.setDisableToken('123456');
    });

    let pendingDisable!: Promise<void>;
    act(() => { pendingDisable = result.current.disableTwoFactor(); });
    act(() => { result.current.closeDisable(); });

    await act(async () => {
      rejectDisable(new Error('late error'));
      await pendingDisable;
    });

    expect(result.current.twoFactorError).toBeNull();
    expect(result.current.is2FALoading).toBe(false);
  });

  // Audit 2026-12-08, finding 15: closing the setup modal while the verify
  // request was in flight dropped the reply, so 2FA was enabled on the server
  // and the backup codes were never shown.
  describe('setup step', () => {
    const openSetup = async (result: { current: ReturnType<typeof useTwoFactorController> }) => {
      vi.mocked(twoFactorApi.setup2FA).mockResolvedValueOnce({ secret: 'secret', qrCodeDataUrl: 'data:image/png;base64,abc' });
      await act(async () => { await result.current.startSetup(); });
      act(() => { result.current.setSetupVerifyCode('123456'); });
    };

    it('walks idle, scanning, verifying, showingCodes and back to idle', async () => {
      context.user = { twoFactorEnabled: false };
      const { result } = renderHook(() => useTwoFactorController());
      expect(result.current.setupStep).toBe('idle');
      expect(result.current.showSetupModal).toBe(false);

      await openSetup(result);
      expect(result.current.setupStep).toBe('scanning');
      expect(result.current.showSetupModal).toBe(true);

      let resolveEnable!: (value: { success: boolean; backupCodes: string[] }) => void;
      context.enable.mockReturnValueOnce(new Promise((resolve) => { resolveEnable = resolve; }));
      let verify!: Promise<void>;
      act(() => { verify = result.current.verifyAndEnable(); });
      expect(result.current.setupStep).toBe('verifying');

      await act(async () => { resolveEnable({ success: true, backupCodes: ['code-1'] }); await verify; });
      expect(result.current.setupStep).toBe('showingCodes');
      expect(result.current.backupCodes).toEqual(['code-1']);
      expect(result.current.setupData).toBeNull();

      act(() => { result.current.closeSetup(); });
      expect(result.current.setupStep).toBe('idle');
      expect(result.current.backupCodes).toEqual([]);
    });

    it('refuses to close while verifying and still lands the backup codes', async () => {
      context.user = { twoFactorEnabled: false };
      const { result } = renderHook(() => useTwoFactorController());
      await openSetup(result);

      let resolveEnable!: (value: { success: boolean; backupCodes: string[] }) => void;
      context.enable.mockReturnValueOnce(new Promise((resolve) => { resolveEnable = resolve; }));
      let verify!: Promise<void>;
      act(() => { verify = result.current.verifyAndEnable(); });

      act(() => { result.current.closeSetup(); });
      expect(result.current.showSetupModal).toBe(true);
      expect(result.current.setupStep).toBe('verifying');

      await act(async () => { resolveEnable({ success: true, backupCodes: ['code-1', 'code-2'] }); await verify; });
      expect(result.current.showSetupModal).toBe(true);
      expect(result.current.setupStep).toBe('showingCodes');
      expect(result.current.backupCodes).toEqual(['code-1', 'code-2']);
      expect(result.current.is2FALoading).toBe(false);
    });

    it('returns to scanning with the error when the code is refused', async () => {
      context.user = { twoFactorEnabled: false };
      const { result } = renderHook(() => useTwoFactorController());
      await openSetup(result);
      context.enable.mockRejectedValueOnce(new Error('nope'));

      await act(async () => { await result.current.verifyAndEnable(); });

      expect(result.current.setupStep).toBe('scanning');
      expect(result.current.twoFactorError).toBe('Invalid verification code');
      expect(result.current.setupData).not.toBeNull();
      act(() => { result.current.closeSetup(); });
      expect(result.current.setupStep).toBe('idle');
    });

    it('returns to scanning when the session layer declines the request', async () => {
      context.user = { twoFactorEnabled: false };
      const { result } = renderHook(() => useTwoFactorController());
      await openSetup(result);
      context.enable.mockResolvedValueOnce(null);

      await act(async () => { await result.current.verifyAndEnable(); });

      expect(result.current.setupStep).toBe('scanning');
      expect(result.current.backupCodes).toEqual([]);
      expect(result.current.twoFactorError).toBeNull();
    });
  });
});
