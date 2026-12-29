import React from 'react';
import type { HardwareDeviceModel } from '../../../api/devices';
import type { DeviceType } from '../../../services/hardwareWallet/types';
import { useOperatorAttestationLabel } from '../../../services/hardwareWallet/operatorAttestation';
import { Button } from '../../ui/Button';
import { EvidenceNote } from '../../ui/EvidenceNote';
import { getDeviceIcon } from '../../ui/CustomIcons';

interface UsbInitialStateProps {
  visible: boolean;
  selectedModel: HardwareDeviceModel;
  deviceType: DeviceType;
  onConnect: () => void;
}

export const UsbInitialState: React.FC<UsbInitialStateProps> = ({
  visible,
  selectedModel,
  deviceType,
  onConnect,
}) => {
  const evidenceLabel = useOperatorAttestationLabel(
    { type: deviceType, model: selectedModel.name },
    'import',
  );

  if (!visible) {
    return null;
  }

  return (
    <>
      <div className="mx-auto text-sanctuary-400 mb-3 flex justify-center">
        {getDeviceIcon(selectedModel.name, 'w-12 h-12')}
      </div>
      <p className="text-sm text-sanctuary-600 dark:text-sanctuary-300 mb-2">
        Connect your {selectedModel.name} via USB and unlock it.
      </p>
      {deviceType === 'trezor' ? (
        <p className="text-xs text-sanctuary-400 mb-4">
          Requires <span className="font-medium">Trezor Suite</span> 26.7.2 or newer on this
          computer. Without the desktop app running, approve the request in the Trezor Suite Web
          window that opens.
        </p>
      ) : (
        <p className="text-xs text-sanctuary-400 mb-4">Make sure the Bitcoin app is open on your device.</p>
      )}
      {evidenceLabel && (
        <EvidenceNote className="mb-4">{evidenceLabel}</EvidenceNote>
      )}
      <Button onClick={onConnect}>Connect Device</Button>
    </>
  );
};
