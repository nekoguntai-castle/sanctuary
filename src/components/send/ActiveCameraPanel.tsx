import { Scanner, type IDetectedBarcode } from '@yudiel/react-qr-scanner';
import { X } from 'lucide-react';

export interface ActiveCameraPanelProps {
  onQrScan: (detectedCodes: IDetectedBarcode[]) => void;
  onCameraError: (error: unknown) => void;
  onStopCamera: () => void;
}

export default function ActiveCameraPanel({
  onQrScan,
  onCameraError,
  onStopCamera,
}: ActiveCameraPanelProps) {
  return (
    <div className="relative">
      <div className="aspect-square max-w-xs mx-auto">
        <Scanner
          onScan={onQrScan}
          onError={onCameraError}
          constraints={{ facingMode: 'environment' }}
          scanDelay={100}
          styles={{
            container: { width: '100%', height: '100%' },
            video: { width: '100%', height: '100%', objectFit: 'cover' },
          }}
        />
      </div>
      <button
        type="button"
        onClick={onStopCamera}
        className="absolute top-2 right-2 p-2 bg-black/50 rounded-full text-white hover:bg-black/70 transition-colors z-10"
      >
        <X className="w-4 h-4" />
      </button>
      <p className="text-xs text-center text-sanctuary-500 py-2">
        Position the QR code within the frame
      </p>
    </div>
  );
}
