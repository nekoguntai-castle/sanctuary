/**
 * Lightweight environment checks for hardware wallet support.
 *
 * This module intentionally has no adapter/runtime imports so UI components can
 * safely use these checks without loading heavy hardware libraries.
 */

import type { DeviceType } from './types';

/**
 * Check if WebUSB is supported in this browser.
 */
export const isWebUSBSupported = (): boolean => {
  return typeof navigator !== 'undefined' && 'usb' in navigator;
};

/**
 * Check if WebHID is supported in this browser.
 */
export const isWebHIDSupported = (): boolean => {
  return typeof navigator !== 'undefined' && 'hid' in navigator;
};

/**
 * Check if WebSerial is supported in this browser.
 */
export const isWebSerialSupported = (): boolean => {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
};

/**
 * Check if we're in a secure context (HTTPS or localhost).
 */
export const isSecureContext = (): boolean => {
  return typeof window !== 'undefined' && window.isSecureContext;
};

/**
 * Static capability descriptor check for a hardware wallet adapter type without
 * requiring the lazy adapter chunk to have been loaded already.
 */
export const isDeviceTypeSupported = (type: DeviceType): boolean => {
  if (!isSecureContext()) return false;
  switch (type) {
    case 'ledger':
      return isWebUSBSupported();
    case 'bitbox':
      return isWebHIDSupported();
    case 'trezor':
      return true;
    case 'jade':
      return isWebSerialSupported();
    default:
      return false;
  }
};

/**
 * Check if hardware wallet integration is supported.
 */
export const isHardwareWalletSupported = (): boolean => {
  return isWebUSBSupported() && isSecureContext();
};
