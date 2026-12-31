/**
 * useDeviceForm Hook
 *
 * Manages all form state and business logic handlers for the ConnectDevice flow:
 * - Form data (label, xpub, fingerprint, derivation path, accounts)
 * - QR extraction tracking and warnings
 * - Applying parsed results from QR scan, USB connection, and file upload
 * - Save/merge handlers that build device account payloads
 *
 * Extracted from ConnectDevice.tsx for better separation of concerns.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { HardwareDeviceModel, CreateDeviceRequest, DeviceAccountInput } from '../../../api/devices';
import { DeviceAccount, parseDeviceJson } from '../../../services/deviceParsers';
import { QrScanResult } from '../../../hooks/qr/useQrScanner';
import { DeviceIdentityEvidenceSchema } from '@sanctuary/shared/schemas/deviceIdentity';
import type { ConnectionMethod, DeviceFormData } from '../types';

const IMPORT_IDENTITY_WARNING = 'Imported file is missing valid device identity evidence.';
const QR_IDENTITY_WARNING = 'QR import is missing valid device identity evidence.';
const USB_IDENTITY_WARNING = 'Connected device is missing valid device identity evidence.';
const FORM_IDENTITY_WARNING = 'Device identity requires a non-zero 8-character master fingerprint and complete derivation path/xpub evidence.';

interface IdentityBearingResult {
  xpub?: string;
  fingerprint?: string;
  derivationPath?: string;
  accounts?: DeviceAccount[];
}

const hasValidIdentityEvidence = (
  fingerprint: string | undefined,
  derivationPath: string | undefined,
  xpub: string | undefined,
): boolean => DeviceIdentityEvidenceSchema.safeParse({
  masterFingerprint: fingerprint,
  derivationPath,
  xpub,
}).success;

const hasValidImportIdentity = (
  result: IdentityBearingResult,
): result is IdentityBearingResult & { fingerprint: string } => {
  // Every successful path below calls hasValidIdentityEvidence, whose shared
  // schema requires a non-sentinel master fingerprint alongside path/xpub.
  const accounts = result.accounts ?? [];
  const hasTopLevelXpub = Boolean(result.xpub);
  const hasTopLevelPath = Boolean(result.derivationPath);

  if (hasTopLevelXpub !== hasTopLevelPath) return false;
  if (hasTopLevelXpub && !hasValidIdentityEvidence(
    result.fingerprint,
    result.derivationPath,
    result.xpub,
  )) return false;

  if (accounts.length > 0) {
    return accounts.every(account => hasValidIdentityEvidence(
      result.fingerprint,
      account.derivationPath,
      account.xpub,
    ));
  }

  return hasTopLevelXpub;
};

/** QR extraction tracking for which fields came from QR scan */
export interface QrExtractedFields {
  xpub: boolean;
  fingerprint: boolean;
  derivationPath: boolean;
  label: boolean;
}

/** Result from a USB device connection */
export interface ConnectionResult {
  modelId: string;
  fingerprint: string;
  accounts: DeviceAccount[];
  warning?: string | null;
}

/** Dependencies injected into the hook */
export interface UseDeviceFormDeps {
  selectedModel: HardwareDeviceModel | null;
  scanResult: QrScanResult | null;
  connectionResult: ConnectionResult | null;
  saveDevice: (data: CreateDeviceRequest) => Promise<void>;
  mergeDevice: (data: CreateDeviceRequest) => Promise<void>;
  resetQr: () => void;
  resetUsb: () => void;
  resetSave: () => void;
}

/** Return type of useDeviceForm */
export interface UseDeviceFormReturn {
  formData: DeviceFormData;
  scanned: boolean;
  fileScanning: boolean;
  warning: string | null;
  qrExtractedFields: QrExtractedFields | null;
  showQrDetails: boolean;
  method: ConnectionMethod | null;
  handleFormDataChange: (updates: Partial<DeviceFormData>) => void;
  handleToggleAccount: (index: number) => void;
  handleFileUpload: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleSelectMethod: (method: ConnectionMethod) => void;
  handleSave: () => Promise<void>;
  handleMerge: () => Promise<void>;
  setShowQrDetails: (show: boolean) => void;
}

const IMPORTED_IDENTITY_DEFAULTS = {
  xpub: '',
  fingerprint: '',
  derivationPath: "m/84'/0'/0'",
} as const;

function createInitialFormData(modelName?: string): DeviceFormData {
  return {
    label: modelName ? `My ${modelName}` : '',
    ...IMPORTED_IDENTITY_DEFAULTS,
    parsedAccounts: [],
    selectedAccounts: new Set(),
  };
}

/**
 * Clear every field an import supplies so a later import cannot inherit part of
 * an earlier device's identity (e.g. A's accounts saved under B's fingerprint).
 * The label is user-editable and is kept.
 */
function resetImportedIdentity(prev: DeviceFormData): DeviceFormData {
  return {
    ...prev,
    ...IMPORTED_IDENTITY_DEFAULTS,
    parsedAccounts: [],
    selectedAccounts: new Set(),
  };
}

export function useDeviceForm(deps: UseDeviceFormDeps): UseDeviceFormReturn {
  const {
    selectedModel,
    scanResult,
    connectionResult,
    saveDevice,
    mergeDevice,
    resetQr,
    resetUsb,
    resetSave,
  } = deps;

  // Local form state
  const [method, setMethod] = useState<ConnectionMethod | null>(null);
  const [scanned, setScanned] = useState(false);
  const [fileScanning, setFileScanning] = useState(false);
  const [formData, setFormData] = useState<DeviceFormData>(
    createInitialFormData(selectedModel?.name),
  );
  const [qrExtractedFields, setQrExtractedFields] = useState<QrExtractedFields | null>(null);
  const [showQrDetails, setShowQrDetails] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const fileUploadGenerationRef = useRef(0);

  useEffect(() => {
    return () => {
      fileUploadGenerationRef.current += 1;
    };
  }, []);

  const rejectImport = useCallback((message: string) => {
    setFormData(prev => ({
      ...prev,
      xpub: '',
      fingerprint: '',
      derivationPath: '',
      parsedAccounts: [],
      selectedAccounts: new Set(),
    }));
    setQrExtractedFields(null);
    setScanned(false);
    setWarning(message);
  }, []);

  // Reset state when model changes
  useEffect(() => {
    fileUploadGenerationRef.current += 1;
    setMethod(null);
    setScanned(false);
    setFileScanning(false);
    resetQr();
    resetUsb();
    resetSave();
    setQrExtractedFields(null);
    setWarning(null);
    setFormData(createInitialFormData(selectedModel?.name));
  }, [selectedModel, resetQr, resetUsb, resetSave]);

  /**
   * Apply parsed device data to form
   */
  const applyParseResult = useCallback((result: (QrScanResult | {
    xpub?: string;
    fingerprint?: string;
    derivationPath?: string;
    label?: string;
    accounts?: DeviceAccount[];
  }) & { fingerprint: string }) => {
    setFormData(prev => {
      const base = resetImportedIdentity(prev);
      const updates: Partial<DeviceFormData> = { fingerprint: result.fingerprint };

      if (result.xpub) updates.xpub = result.xpub;
      if (result.derivationPath) updates.derivationPath = result.derivationPath;
      if (result.label && !prev.label.startsWith('My ')) {
        updates.label = result.label;
      }
      if (result.accounts && result.accounts.length > 0) {
        updates.parsedAccounts = result.accounts;
        updates.selectedAccounts = new Set(result.accounts.map((_, i) => i));
      }

      return { ...base, ...updates };
    });

    if ('extractedFields' in result) {
      setQrExtractedFields(result.extractedFields);
      setWarning(result.warning);
    } else {
      setQrExtractedFields(null);
    }
  }, []);

  // Apply QR scan result to form
  useEffect(() => {
    if (scanResult) {
      if (hasValidImportIdentity(scanResult)) {
        applyParseResult(scanResult);
        setScanned(true);
      } else {
        rejectImport(QR_IDENTITY_WARNING);
      }
    }
  }, [scanResult, applyParseResult, rejectImport]);

  // Apply USB connection result to form
  useEffect(() => {
    if (connectionResult && connectionResult.modelId === selectedModel?.id) {
      if (hasValidImportIdentity(connectionResult)) {
        setFormData(prev => ({
          ...resetImportedIdentity(prev),
          fingerprint: connectionResult.fingerprint,
          parsedAccounts: connectionResult.accounts,
          selectedAccounts: new Set(connectionResult.accounts.map((_, i) => i)),
        }));
        setWarning(connectionResult.warning ?? null);
        setScanned(true);
      } else {
        rejectImport(USB_IDENTITY_WARNING);
      }
    }
  }, [connectionResult, selectedModel?.id, rejectImport]);

  /**
   * Handle file upload for SD card / QR file mode
   */
  const handleFileUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const uploadGeneration = ++fileUploadGenerationRef.current;
    setFileScanning(true);
    setWarning(null);

    const reader = new FileReader();
    reader.onload = (event) => {
      if (fileUploadGenerationRef.current !== uploadGeneration) return;
      const content = event.target?.result as string;
      const result = parseDeviceJson(content);

      if (result && hasValidImportIdentity(result)) {
        applyParseResult(result);
        setScanned(true);
      } else {
        rejectImport(result ? IMPORT_IDENTITY_WARNING : 'Could not parse file. Please check the format.');
      }
      setFileScanning(false);
    };
    reader.onerror = () => {
      if (fileUploadGenerationRef.current !== uploadGeneration) return;
      setWarning('Failed to read file.');
      setFileScanning(false);
    };
    reader.readAsText(file);
  }, [applyParseResult, rejectImport]);

  /** Update form data */
  const handleFormDataChange = useCallback((updates: Partial<DeviceFormData>) => {
    setFormData(prev => ({ ...prev, ...updates }));
  }, []);

  /** Toggle account selection */
  const handleToggleAccount = useCallback((index: number) => {
    setFormData(prev => {
      const newSelected = new Set(prev.selectedAccounts);
      if (newSelected.has(index)) {
        newSelected.delete(index);
      } else {
        newSelected.add(index);
      }
      return { ...prev, selectedAccounts: newSelected };
    });
  }, []);

  /** Handle method selection */
  const handleSelectMethod = useCallback((newMethod: ConnectionMethod) => {
    fileUploadGenerationRef.current += 1;
    setMethod(newMethod);
    setScanned(false);
    setFileScanning(false);
    setWarning(null);
    setQrExtractedFields(null);
    setFormData(resetImportedIdentity);
    resetQr();
    resetUsb();
    resetSave();
  }, [resetQr, resetSave, resetUsb]);

  /** Build accounts array from selected parsed accounts */
  const buildAccountsPayload = useCallback((): DeviceAccountInput[] => {
    const accounts: DeviceAccountInput[] = [];
    if (formData.parsedAccounts.length > 0 && formData.selectedAccounts.size > 0) {
      formData.parsedAccounts.forEach((account, index) => {
        if (formData.selectedAccounts.has(index)) {
          accounts.push({
            purpose: account.purpose,
            scriptType: account.scriptType,
            derivationPath: account.derivationPath,
            xpub: account.xpub,
          });
        }
      });
    }
    return accounts;
  }, [formData.parsedAccounts, formData.selectedAccounts]);

  /** Build the save/merge payload */
  const buildPayload = useCallback((): CreateDeviceRequest | null => {
    if (!selectedModel || !scanned) {
      if (selectedModel) setWarning(FORM_IDENTITY_WARNING);
      return null;
    }
    const accounts = buildAccountsPayload();
    const identityEvidence = accounts.length > 0
      ? accounts
      : [{ xpub: formData.xpub, derivationPath: formData.derivationPath }];
    if (!identityEvidence.every(account => hasValidIdentityEvidence(
      formData.fingerprint,
      account.derivationPath,
      account.xpub,
    ))) {
      setWarning(FORM_IDENTITY_WARNING);
      return null;
    }

    return {
      type: selectedModel.name,
      label: formData.label || `${selectedModel.name} ${formData.fingerprint}`,
      fingerprint: formData.fingerprint.toLowerCase(),
      ...(accounts.length > 0
        ? { accounts }
        : { xpub: formData.xpub, derivationPath: formData.derivationPath }
      ),
      modelSlug: selectedModel.slug,
    };
  }, [selectedModel, scanned, formData, buildAccountsPayload]);

  /** Handle save */
  const handleSave = useCallback(async () => {
    const payload = buildPayload();
    if (payload) await saveDevice(payload);
  }, [buildPayload, saveDevice]);

  /** Handle merge */
  const handleMerge = useCallback(async () => {
    const payload = buildPayload();
    if (payload) await mergeDevice(payload);
  }, [buildPayload, mergeDevice]);

  return {
    formData,
    scanned,
    fileScanning,
    warning,
    qrExtractedFields,
    showQrDetails,
    method,
    handleFormDataChange,
    handleToggleAccount,
    handleFileUpload,
    handleSelectMethod,
    handleSave,
    handleMerge,
    setShowQrDetails,
  };
}
