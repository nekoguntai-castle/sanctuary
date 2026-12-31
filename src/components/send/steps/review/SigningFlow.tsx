import { getAttributedSignerCount } from './reviewStepData';
import { SigningDeviceRow } from './SigningFlow/SigningDeviceRow';
import { SigningFlowHeader } from './SigningFlow/SigningFlowHeader';
import type { SigningFlowProps } from './SigningFlow/types';

export function SigningFlow({
  devices,
  signedDevices,
  requiredSignatures,
  isDraftSigned = false,
  unsignedPsbt,
  signingDeviceId,
  uploadingDeviceId,
  signing,
  onSignWithDevice,
  onMarkDeviceSigned,
  onDownloadPsbt,
  onDeviceFileUpload,
  setSigningDeviceId,
  setQrSigningDevice,
  deviceFileInputRefs,
}: SigningFlowProps) {
  const attributedCount = getAttributedSignerCount(signedDevices);
  const displayedSignedCount = isDraftSigned
    ? Math.max(attributedCount, requiredSignatures)
    : attributedCount;

  return (
    <div className="space-y-3">
      <SigningFlowHeader
        requiredSignatures={requiredSignatures}
        signedCount={displayedSignedCount}
      />

      {devices.map(device => (
        <SigningDeviceRow
          key={device.id}
          device={device}
          deviceFileInputRefs={deviceFileInputRefs}
          hasSigned={signedDevices.has(device.id)}
          isSigningDevice={signingDeviceId === device.id}
          isUploading={uploadingDeviceId === device.id}
          onDeviceFileUpload={onDeviceFileUpload}
          onDownloadPsbt={onDownloadPsbt}
          onMarkDeviceSigned={onMarkDeviceSigned}
          onSignWithDevice={onSignWithDevice}
          setQrSigningDevice={setQrSigningDevice}
          setSigningDeviceId={setSigningDeviceId}
          signing={signing}
          unsignedPsbt={unsignedPsbt}
        />
      ))}
    </div>
  );
}

export type { SigningFlowProps } from './SigningFlow/types';
