import { useRef, useState } from 'react';
import { useUser } from '../../../contexts/UserContext';
import { useLatestRequest } from '../../../hooks/useLatestRequest';
import * as twoFactorApi from '../../../api/twoFactor';
import { copyToClipboard as clipboardCopy } from '../../../utils/clipboard';
import {
  canDisableTwoFactor,
  canRegenerateBackupCodes,
  canVerifySetupCode,
  getTwoFactorErrorMessage,
} from './twoFactorHelpers';
import type { TwoFactorSetupStep } from '../types';
import type { TwoFactorController } from './types';

export const useTwoFactorController = (): TwoFactorController => {
  const { user, enableTwoFactor, disableTwoFactor: disableForSession } = useUser();
  const twoFactorEnabled = user?.twoFactorEnabled ?? false;
  const managementRequests = useLatestRequest();
  const managementPending = useRef(false);
  // True from the regenerate request until its reply. The server swaps the
  // codes as soon as it accepts the request, so the modal must stay to show them.
  const regenerating = useRef(false);
  const [setupStep, setSetupStep] = useState<TwoFactorSetupStep>('idle');
  const [showDisableModal, setShowDisableModal] = useState(false);
  const [showBackupCodesModal, setShowBackupCodesModal] = useState(false);
  const [setupData, setSetupData] = useState<{ secret: string; qrCodeDataUrl: string } | null>(null);
  const [setupVerifyCode, setSetupVerifyCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableToken, setDisableToken] = useState('');
  const [regenerateToken, setRegenerateToken] = useState('');
  const [is2FALoading, setIs2FALoading] = useState(false);
  const [twoFactorError, setTwoFactorError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const startSetup = async () => {
    if (managementPending.current) return;
    managementPending.current = true;
    const owner = managementRequests.begin();
    setIs2FALoading(true);
    setTwoFactorError(null);

    try {
      const data = await twoFactorApi.setup2FA();
      if (!managementRequests.isCurrent(owner)) return;
      setSetupData(data);
      setSetupStep('scanning');
    } catch (error) {
      if (managementRequests.isCurrent(owner)) {
        setTwoFactorError(getTwoFactorErrorMessage(error, 'Failed to start 2FA setup'));
      }
    } finally {
      managementPending.current = false;
      if (managementRequests.isCurrent(owner)) setIs2FALoading(false);
    }
  };

  const verifyAndEnable = async () => {
    if (!canVerifySetupCode(setupVerifyCode) || managementPending.current) return;
    managementPending.current = true;
    managementRequests.begin();
    setIs2FALoading(true);
    setTwoFactorError(null);
    setSetupStep('verifying');

    // The reply is applied without an ownership check. `closeSetup` refuses to
    // run while verifying, so nothing here can retire the request; if it were
    // dropped, 2FA would be on with backup codes nobody has seen.
    try {
      const result = await enableTwoFactor(setupVerifyCode);
      if (result === null) {
        // The session layer declined (duplicate or retired session): nothing changed.
        setSetupStep('scanning');
        return;
      }
      setBackupCodes(result.backupCodes);
      setSetupVerifyCode('');
      setSetupData(null);
      setSetupStep('showingCodes');
    } catch (error) {
      setTwoFactorError(getTwoFactorErrorMessage(error, 'Invalid verification code'));
      setSetupStep('scanning');
    } finally {
      // Only the admitted operation reaches finally; duplicates cannot release it.
      managementPending.current = false;
      setIs2FALoading(false);
    }
  };

  const disableTwoFactor = async () => {
    if (!canDisableTwoFactor(disablePassword, disableToken) || managementPending.current) return;
    managementPending.current = true;
    const owner = managementRequests.begin();
    setIs2FALoading(true);
    setTwoFactorError(null);

    try {
      const result = await disableForSession({ password: disablePassword, token: disableToken });
      if (!managementRequests.isCurrent(owner) || result === null) return;
      setShowDisableModal(false);
      setDisablePassword('');
      setDisableToken('');
    } catch (error) {
      if (managementRequests.isCurrent(owner)) setTwoFactorError(getTwoFactorErrorMessage(error, 'Failed to disable 2FA'));
    } finally {
      // Only the admitted operation reaches finally; duplicates cannot release it.
      managementPending.current = false;
      if (managementRequests.isCurrent(owner)) setIs2FALoading(false);
    }
  };

  const regenerateBackupCodes = async () => {
    if (!canRegenerateBackupCodes(disablePassword, regenerateToken) || managementPending.current) return;
    managementPending.current = true;
    managementRequests.begin();
    regenerating.current = true;
    setIs2FALoading(true);
    setTwoFactorError(null);

    // As in verifyAndEnable: `closeBackupCodes` refuses to run while this is
    // in flight, and the reply is applied without an ownership check.
    try {
      const result = await twoFactorApi.regenerateBackupCodes({
        password: disablePassword,
        token: regenerateToken,
      });
      setBackupCodes(result.backupCodes);
      setDisablePassword('');
      setRegenerateToken('');
    } catch (error) {
      setTwoFactorError(getTwoFactorErrorMessage(error, 'Failed to regenerate backup codes'));
    } finally {
      regenerating.current = false;
      managementPending.current = false;
      setIs2FALoading(false);
    }
  };

  const copyToClipboard = async (text: string, codeId: string) => {
    const success = await clipboardCopy(text);
    if (success) {
      setCopiedCode(codeId);
      setTimeout(() => setCopiedCode(null), 2000);
    }
  };

  const copyAllBackupCodes = async () => {
    const success = await clipboardCopy(backupCodes.join('\n'));
    if (success) {
      setCopiedCode('all');
      setTimeout(() => setCopiedCode(null), 2000);
    }
  };

  const closeSetup = () => {
    if (setupStep === 'verifying') return;
    managementPending.current = false;
    managementRequests.invalidate();
    setIs2FALoading(false);
    setSetupStep('idle');
    setSetupData(null);
    setSetupVerifyCode('');
    setBackupCodes([]);
    setTwoFactorError(null);
  };

  const resetSensitiveFields = () => {
    setDisablePassword('');
    setDisableToken('');
    setRegenerateToken('');
    setTwoFactorError(null);
  };

  const closeDisable = () => {
    managementPending.current = false;
    managementRequests.invalidate();
    setIs2FALoading(false);
    setShowDisableModal(false);
    resetSensitiveFields();
  };

  const closeBackupCodes = () => {
    if (regenerating.current) return;
    managementPending.current = false;
    managementRequests.invalidate();
    setIs2FALoading(false);
    setShowBackupCodesModal(false);
    setBackupCodes([]);
    resetSensitiveFields();
  };

  const completeBackupCodes = () => {
    setShowBackupCodesModal(false);
    setBackupCodes([]);
    resetSensitiveFields();
  };

  return {
    twoFactorEnabled,
    setupStep,
    showSetupModal: setupStep !== 'idle',
    showDisableModal,
    showBackupCodesModal,
    setupData,
    setupVerifyCode,
    backupCodes,
    disablePassword,
    disableToken,
    regenerateToken,
    is2FALoading,
    twoFactorError,
    copiedCode,
    setSetupVerifyCode,
    setDisablePassword,
    setDisableToken,
    setRegenerateToken,
    startSetup,
    verifyAndEnable,
    disableTwoFactor,
    regenerateBackupCodes,
    copyToClipboard,
    copyAllBackupCodes,
    showDisable: () => setShowDisableModal(true),
    showBackupCodes: () => setShowBackupCodesModal(true),
    closeSetup,
    closeDisable,
    closeBackupCodes,
    completeBackupCodes,
  };
};
