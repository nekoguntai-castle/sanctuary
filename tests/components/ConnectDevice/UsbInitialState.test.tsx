import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPERATOR_ATTESTED_EVIDENCE_LABEL } from '@sanctuary/shared/constants/hardwareWalletCapabilities';
import type { HardwareDeviceModel } from '../../../src/api/devices';
import { UsbInitialState } from '../../../src/components/ConnectDevice/UsbConnectionPanel/UsbInitialState';
import {
  clearHardwareWalletAttestation,
  setHardwareWalletAttestation,
  useAttestedHardwareWalletVendors,
  useOperatorAttestationLabel,
} from '../../../src/services/hardwareWallet/operatorAttestation';

const trezorModelT: HardwareDeviceModel = {
  id: 'trezor-t',
  slug: 'trezor-model-t',
  name: 'Trezor Model T',
  manufacturer: 'SatoshiLabs',
  connectivity: ['usb'],
  secureElement: false,
  openSource: true,
  airGapped: false,
  supportsBitcoinOnly: true,
  supportsMultisig: true,
  supportsTaproot: true,
  supportsPassphrase: true,
  scriptTypes: ['native_segwit'],
  hasScreen: true,
  screenType: 'touchscreen',
  integrationTested: true,
  discontinued: false,
};

describe('UsbInitialState operator attestation reactivity', () => {
  afterEach(() => {
    clearHardwareWalletAttestation();
  });

  it('re-renders automatically when operator attestation updates after mount', () => {
    render(
      <UsbInitialState
        visible={true}
        selectedModel={trezorModelT}
        deviceType="trezor"
        onConnect={vi.fn()}
      />
    );

    expect(screen.queryByText(OPERATOR_ATTESTED_EVIDENCE_LABEL)).not.toBeInTheDocument();

    act(() => {
      setHardwareWalletAttestation(['trezor']);
    });

    expect(screen.getByText(OPERATOR_ATTESTED_EVIDENCE_LABEL)).toBeInTheDocument();

    act(() => {
      clearHardwareWalletAttestation();
    });

    expect(screen.queryByText(OPERATOR_ATTESTED_EVIDENCE_LABEL)).not.toBeInTheDocument();
  });

  it('renders null when not visible while staying subscribed safely', () => {
    const { container } = render(
      <UsbInitialState
        visible={false}
        selectedModel={trezorModelT}
        deviceType="trezor"
        onConnect={vi.fn()}
      />
    );

    expect(container.firstChild).toBeNull();
  });

  it('shows Bitcoin app guidance for non-trezor devices', () => {
    render(
      <UsbInitialState
        visible={true}
        selectedModel={{ ...trezorModelT, id: 'ledger-x', slug: 'ledger-nano-x', name: 'Ledger Nano X', manufacturer: 'Ledger' }}
        deviceType="ledger"
        onConnect={vi.fn()}
      />
    );

    expect(screen.getByText('Make sure the Bitcoin app is open on your device.')).toBeInTheDocument();
  });

  it('updates useAttestedHardwareWalletVendors and useOperatorAttestationLabel reactively', () => {
    const vendorsHook = renderHook(() => useAttestedHardwareWalletVendors());
    const labelHook = renderHook(() =>
      useOperatorAttestationLabel({ type: 'trezor', model: 'Trezor Model T' }, 'import')
    );

    expect(vendorsHook.result.current).toEqual([]);
    expect(labelHook.result.current).toBeUndefined();

    act(() => {
      setHardwareWalletAttestation(['trezor']);
    });

    expect(vendorsHook.result.current).toEqual(['trezor']);
    expect(labelHook.result.current).toBe(OPERATOR_ATTESTED_EVIDENCE_LABEL);

    act(() => {
      clearHardwareWalletAttestation();
    });

    expect(vendorsHook.result.current).toEqual([]);
    expect(labelHook.result.current).toBeUndefined();
  });
});
