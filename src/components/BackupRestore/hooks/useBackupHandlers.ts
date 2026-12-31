/**
 * Backup Handlers Hook
 *
 * Extracts all backup/restore handler callbacks and related state management.
 */

import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import * as adminApi from '../../../api/admin';
import type { SanctuaryBackup, ValidationResult, EncryptionKeysResponse } from '../../../api/admin';
import { createLogger } from '../../../utils/logger';
import { useAppNotifications } from '../../../contexts/AppNotificationContext';
import { downloadText, downloadBlob } from '../../../utils/download';
import { safeJsonParse } from '../../../utils/safeJson';
import { useLatestRequest } from '../../../hooks/useLatestRequest';
import { useUserPreference } from '../../../hooks/useUserPreference';
import type { FetchToken } from '../../../hooks/requestOwnership';
import { isRestoreOutcomeUnknown, RESTORE_OUTCOME_UNKNOWN_MESSAGE } from './restoreOutcome';
import { restoreWarningNotification, stashRestoreWarnings } from './restoreWarningsHandoff';

const log = createLogger('BackupRestore');

// "Don't show again" for the backup-complete modal, per account (server-side
// preferences), not shared browser storage.
const BACKUP_MODAL_DISMISSED_PREFERENCE = 'viewSettings.backup.completeModalDismissed';
// Where the choice used to live; carried over once, then removed.
const LEGACY_BACKUP_MODAL_DISMISSED_KEY = 'sanctuary_backup_modal_dismissed';

function hasLegacyBackupModalDismissal(): boolean {
  try {
    return localStorage.getItem(LEGACY_BACKUP_MODAL_DISMISSED_KEY) === 'true';
  } catch (error) {
    log.debug('Legacy backup modal preference unavailable', { error });
    return false;
  }
}

function removeLegacyBackupModalDismissal(): void {
  try {
    localStorage.removeItem(LEGACY_BACKUP_MODAL_DISMISSED_KEY);
  } catch (error) {
    log.debug('Could not remove legacy backup modal preference', { error });
  }
}

type TimeoutHandle = ReturnType<typeof setTimeout>;

function clearPendingTimeout(timeoutRef: MutableRefObject<TimeoutHandle | null>) {
  if (timeoutRef.current) {
    clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  }
}

export function useBackupHandlers(encryptionKeys: EncryptionKeysResponse | null) {
  const { addNotification } = useAppNotifications();
  const uploadRequest = useLatestRequest();

  // Backup state
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [includeCache, setIncludeCache] = useState(false);
  const [description, setDescription] = useState('');
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupSuccess, setBackupSuccess] = useState(false);

  // Restore state
  const [uploadedBackup, setUploadedBackup] = useState<SanctuaryBackup | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [validationResult, setValidationResult] = useState<ValidationResult | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreSuccess, setRestoreSuccess] = useState(false);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [confirmText, setConfirmText] = useState('');

  // Post-backup modal state
  const [showBackupCompleteModal, setShowBackupCompleteModal] = useState(false);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [backupModalDismissed, setBackupModalDismissed] = useUserPreference(
    BACKUP_MODAL_DISMISSED_PREFERENCE,
    false,
  );
  // Carry an old browser-wide dismissal over, and remove the browser key once
  // the preference reads back as set. Preference writes apply optimistically,
  // so that is the next render; a save that later rolls back shows the modal
  // once more, as if the dismissal had never been carried over.
  useEffect(() => {
    if (!hasLegacyBackupModalDismissal()) return;
    if (backupModalDismissed) {
      removeLegacyBackupModalDismissal();
    } else {
      setBackupModalDismissed(true);
    }
  }, [backupModalDismissed, setBackupModalDismissed]);

  // Clipboard state
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const copiedKeyResetTimeoutRef = useRef<TimeoutHandle | null>(null);
  const backupSuccessTimeoutRef = useRef<TimeoutHandle | null>(null);
  const restoreReloadTimeoutRef = useRef<TimeoutHandle | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPendingTimeout(copiedKeyResetTimeoutRef);
      clearPendingTimeout(backupSuccessTimeoutRef);
      clearPendingTimeout(restoreReloadTimeoutRef);
    };
  }, []);

  /**
   * Copy text to clipboard
   */
  const copyToClipboard = async (text: string, keyName: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(keyName);
      clearPendingTimeout(copiedKeyResetTimeoutRef);
      copiedKeyResetTimeoutRef.current = setTimeout(() => {
        setCopiedKey(null);
        copiedKeyResetTimeoutRef.current = null;
      }, 2000);
    } catch (error) {
      log.error('Failed to copy to clipboard', { error });
    }
  };

  /**
   * Download encryption keys as a text file
   */
  const downloadEncryptionKeys = () => {
    if (!encryptionKeys) return;

    const content = `# Sanctuary Encryption Keys
# Generated: ${new Date().toISOString()}
#
# IMPORTANT: Keep this file secure! These keys are required to restore
# encrypted data (node passwords, 2FA secrets) on a new Sanctuary instance.
#
# To use these keys on a new instance:
# 1. Add these lines to your .env file BEFORE restoring from backup
# 2. Restart Sanctuary
# 3. Then restore your backup
#

ENCRYPTION_KEY=${encryptionKeys.encryptionKey}
ENCRYPTION_SALT=${encryptionKeys.encryptionSalt}
`;

    const filename = `sanctuary-encryption-keys-${new Date().toISOString().slice(0, 10)}.txt`;
    downloadText(content, filename);
  };

  /**
   * Create and download a backup
   */
  const handleCreateBackup = async () => {
    setIsCreatingBackup(true);
    setBackupError(null);
    setBackupSuccess(false);

    try {
      const blob = await adminApi.createBackup({
        includeCache,
        description: description.trim() || undefined,
      });

      // Create download link
      const timestamp = new Date().toISOString()
        .slice(0, 19)
        .replace(/[T:]/g, '-');
      const filename = `sanctuary-backup-${timestamp}.json`;
      downloadBlob(blob, filename);

      setBackupSuccess(true);
      setDescription('');

      // Show backup complete modal if not dismissed
      if (!backupModalDismissed) {
        setShowBackupCompleteModal(true);
      }

      clearPendingTimeout(backupSuccessTimeoutRef);
      backupSuccessTimeoutRef.current = setTimeout(() => {
        setBackupSuccess(false);
        backupSuccessTimeoutRef.current = null;
      }, 5000);
    } catch (error) {
      log.error('Backup failed', { error });
      setBackupError(error instanceof Error ? error.message : 'Failed to create backup');
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const clearUploadedBackup = () => {
    setUploadedBackup(null);
    setUploadedFileName(null);
    setValidationResult(null);
  };

  const resetUploadState = () => {
    clearUploadedBackup();
    setRestoreError(null);
    setRestoreSuccess(false);
    setIsValidating(false);
    setShowConfirmModal(false);
    setConfirmText('');
  };

  /** Validate only for the file that still owns the upload workflow. */
  const validateBackup = async (backup: SanctuaryBackup, token: FetchToken) => {
    try {
      const result = await adminApi.validateBackup(backup);
      if (uploadRequest.isCurrent(token)) setValidationResult(result);
    } catch (error) {
      if (!uploadRequest.isCurrent(token)) return;
      log.error('Validation failed', { error });
      setRestoreError('Failed to validate backup file');
    }
  };

  /** Read, parse and validate one file under the same request owner. */
  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const token = uploadRequest.begin();
    resetUploadState();
    setIsValidating(true);

    try {
      const text = await file.text();
      if (!uploadRequest.isCurrent(token)) return;
      const parsed = safeJsonParse(text);
      if (!parsed.success) throw new Error('Invalid backup JSON');
      // The API remains authoritative for backup shape and compatibility.
      const backup = parsed.data as SanctuaryBackup;
      setUploadedBackup(backup);
      setUploadedFileName(file.name);
      await validateBackup(backup, token);
    } catch {
      if (!uploadRequest.isCurrent(token)) return;
      // Syntax and read errors may contain sensitive backup fragments.
      log.error('Failed to parse backup file');
      setRestoreError('Invalid backup file format. Please select a valid Sanctuary backup JSON file.');
    } finally {
      if (uploadRequest.isCurrent(token)) {
        setIsValidating(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  };

  /**
   * Perform the restore
   */
  const handleRestore = async () => {
    if (!uploadedBackup || confirmText !== 'RESTORE') return;

    setIsRestoring(true);
    setRestoreError(null);
    setShowConfirmModal(false);
    setConfirmText('');

    try {
      const result = await adminApi.restoreBackup(uploadedBackup);
      if (!mountedRef.current) return;

      if (result.success) {
        setRestoreSuccess(true);
        clearUploadedBackup();

        // Show warnings as notifications (e.g., node passwords that couldn't be restored)
        // and stash them for the next admin login: the restore invalidates every
        // session, and the forced logout wipes notifications.
        if (result.warnings && result.warnings.length > 0) {
          const handoff = stashRestoreWarnings(result.warnings);
          result.warnings.forEach((warning, index) => {
            addNotification(restoreWarningNotification(handoff, warning, index));
          });
        }

        // Reload the page after successful restore to refresh all data
        clearPendingTimeout(restoreReloadTimeoutRef);
        restoreReloadTimeoutRef.current = setTimeout(() => {
          window.location.reload();
          restoreReloadTimeoutRef.current = null;
        }, 3000);
      } else {
        setRestoreError(result.error || 'Restore failed');
      }
    } catch (error) {
      if (!mountedRef.current) return;
      log.error('Restore failed', { error });
      if (isRestoreOutcomeUnknown(error)) {
        // The server may still be restoring: drop the upload so the Restore button cannot re-run it.
        clearUploadedBackup();
        setRestoreError(RESTORE_OUTCOME_UNKNOWN_MESSAGE);
        return;
      }
      setRestoreError(error instanceof Error ? error.message : 'Restore failed');
    } finally {
      if (mountedRef.current) setIsRestoring(false);
    }
  };

  /**
   * Clear uploaded backup
   */
  const handleClearUpload = () => {
    uploadRequest.invalidate();
    resetUploadState();
  };

  /**
   * Dismiss backup complete modal
   */
  const dismissBackupCompleteModal = () => {
    if (dontShowAgain) {
      setBackupModalDismissed(true);
    }
    setShowBackupCompleteModal(false);
    setDontShowAgain(false);
  };

  return {
    // Backup state
    isCreatingBackup,
    includeCache,
    setIncludeCache,
    description,
    setDescription,
    backupError,
    backupSuccess,
    // Restore state
    uploadedBackup,
    uploadedFileName,
    validationResult,
    isValidating,
    isRestoring,
    restoreError,
    restoreSuccess,
    showConfirmModal,
    confirmText,
    setShowConfirmModal,
    setConfirmText,
    fileInputRef,
    // Post-backup modal state
    showBackupCompleteModal,
    dontShowAgain,
    setDontShowAgain,
    // Clipboard state
    copiedKey,
    // Handlers
    handleCreateBackup,
    handleFileUpload,
    handleRestore,
    handleClearUpload,
    copyToClipboard,
    downloadEncryptionKeys,
    dismissBackupCompleteModal,
  };
}
