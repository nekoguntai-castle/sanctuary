/**
 * Trezor Device Adapter
 *
 * Implements DeviceAdapter interface for Trezor devices via Trezor Connect.
 * Supports Model One, Model T, Safe 3, Safe 5, and Safe 7.
 * Requires Trezor Suite desktop app to be running.
 */

import { createLogger } from '../../../../utils/logger';
import type {
  DeviceAdapter,
  DeviceType,
  HardwareWalletDevice,
  PSBTSignRequest,
  PSBTSignResponse,
  XpubResult,
} from '../../types';
import { normalizeMasterFingerprint } from '../../identity';
import { isTestnetPath } from '../../pathUtils';
import type {
  TrezorConnectClient,
  TrezorConnection,
  TrezorFeatures,
  TrezorNetwork,
  TrezorPublicKey,
} from './types';
import { TREZOR_CONNECT_VERSION, createConnectWebClient } from './connectClient';
import { signPsbtWithTrezor } from './signPsbt';
import { isCancellation } from './signPsbtErrors';
import { getTrezorScriptType } from './pathUtils';
import {
  assertSessionIdentity,
  connectDevice,
  connectSelectedDevice,
  requireResolvedSession,
  requireSelectedDevice,
} from './sessionIdentity';

export { TREZOR_CONNECT_VERSION };

const log = createLogger('TrezorAdapter');

const getTrezorModelName = (features: TrezorFeatures): string => {
  if (features.model === 'T') return 'Trezor Model T';
  if (features.model === '1') return 'Trezor Model One';
  if (features.internal_model === 'T2B1') return 'Trezor Safe 3';
  if (features.internal_model === 'T3T1') return 'Trezor Safe 5';
  if (features.internal_model === 'T3W1') return 'Trezor Safe 7';
  return 'Trezor';
};

const masterFingerprintFromDescriptor = (payload: TrezorPublicKey): string | undefined => {
  if (payload.depth !== 3 || payload.childNum !== 0x80000000) return undefined;
  if (!payload.xpub || !payload.descriptor) return undefined;
  const match = payload.descriptor.match(/^wpkh\(\[([0-9a-f]{8})\/84h\/0h\/0h\]/i);
  if (
    !match ||
    !payload.descriptor.startsWith(`wpkh([${match[1]}/84h/0h/0h]${payload.xpub}/<0;1>/*)`)
  )
    return undefined;
  const fingerprint = match[1].toLowerCase();
  log.info('Trezor fingerprint obtained', {
    hexFingerprint: fingerprint,
    xpubPrefix: payload.xpub?.substring(0, 20),
  });
  return fingerprint;
};

const requireMasterFingerprint = (fingerprint: unknown): string => {
  return normalizeMasterFingerprint(fingerprint, 'Trezor');
};

const createConnectError = (message: string): Error => {
  if (message.includes('Popup closed') || isCancellation(message)) {
    return new Error('Connection cancelled by user');
  }
  if (message.includes('Permissions not granted')) {
    return new Error('Sanctuary was not granted access in Trezor Suite. Approve the permission prompt and try again.');
  }
  if (message.includes('Device not found') || message.includes('no device')) {
    return new Error(
      'No Trezor device found. Please connect your device and ensure Trezor Suite is running.'
    );
  }
  if (message.includes('Bridge not running')) {
    return new Error('Trezor Suite bridge not running. Please open Trezor Suite desktop app.');
  }

  return new Error(`Failed to connect Trezor: ${message}`);
};

const getNetworkForPath = (path: string): TrezorNetwork => {
  return isTestnetPath(path) ? 'testnet' : 'mainnet';
};

const isUserRejectedAddressDisplay = (message: string): boolean => {
  return isCancellation(message) || /denied|rejected/i.test(message);
};

/**
 * Trezor Device Adapter
 */
export class TrezorAdapter implements DeviceAdapter {
  readonly type: DeviceType = 'trezor';
  readonly displayName = 'Trezor';

  private connection: TrezorConnection = {
    initialized: false,
    connected: false,
  };
  private connectedDevice: HardwareWalletDevice | null = null;
  // Bumped by disconnect() so a connect() attempt still in flight can detect
  // it was superseded and cancel instead of resurrecting a stale session.
  private connectGeneration = 0;

  constructor(private readonly client: TrezorConnectClient = createConnectWebClient()) {}

  private clearSelectedSession(): void {
    this.connection = {
      initialized: this.connection.initialized,
      connected: false,
    };
    this.connectedDevice = null;
  }

  private invalidateStaleSession(message: string): void {
    if (message.includes('Trezor selected session mismatch')) this.clearSelectedSession();
  }

  /**
   * Check if Trezor is supported in current environment.
   * Requires HTTPS for secure context (WebUSB requirement).
   */
  isSupported(): boolean {
    return typeof window !== 'undefined' && window.isSecureContext;
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.connection.connected;
  }

  /**
   * Get connected device
   */
  getDevice(): HardwareWalletDevice | null {
    return this.connectedDevice;
  }

  /**
   * Initialize Trezor Connect
   */
  private async initialize(): Promise<void> {
    if (this.connection.initialized) {
      return;
    }

    try {
      await this.client.init();

      this.connection.initialized = true;
      log.info('Trezor Connect initialized');
    } catch (error) {
      log.error('Failed to initialize Trezor Connect', { error });
      throw new Error('Failed to initialize Trezor. Please ensure Trezor Suite is running.');
    }
  }

  /**
   * Connect to a Trezor device
   */
  async connect(): Promise<HardwareWalletDevice> {
    // Increment before any await so an overlapping connect() or disconnect()
    // invalidates this attempt before the session is committed below, and clear
    // any stale connectedDevice immediately if the reconnect fails.
    const myGeneration = ++this.connectGeneration;
    this.clearSelectedSession();

    await this.ensureInitialized();

    try {
      log.info('Requesting Trezor device features...');

      const { features, session } = await this.getDeviceFeatures();
      const fingerprint = await this.getMasterFingerprint(session);

      if (this.connectGeneration !== myGeneration) {
        throw new Error('Trezor connect cancelled by a concurrent disconnect');
      }

      const modelName = getTrezorModelName(features);
      const device = this.setConnectedDevice(features, fingerprint, modelName, session);

      log.info('Trezor connected', {
        model: modelName,
        label: features.label,
        fingerprint,
      });

      return device;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      log.error('Failed to connect Trezor', { error: message });

      throw createConnectError(message);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.connection.initialized) {
      await this.initialize();
    }
  }

  private async getDeviceFeatures(): Promise<{
    features: TrezorFeatures;
    session: NonNullable<TrezorConnection['session']>;
  }> {
    const result = await this.client.getFeatures();

    if (!result.ok) {
      log.error('Trezor getFeatures failed', { error: result.error });
      throw new Error(result.error.message || 'Failed to connect to Trezor');
    }

    const selected = requireSelectedDevice(result.device);
    const stateResult = await this.client.getDeviceState({
      device: connectSelectedDevice(selected),
    });
    if (!stateResult.ok) {
      throw new Error(stateResult.error.message ?? 'Failed to resolve selected Trezor session');
    }
    return {
      features: result.value,
      session: requireResolvedSession(selected, stateResult.value.state, stateResult.device),
    };
  }

  private async getMasterFingerprint(
    session: NonNullable<TrezorConnection['session']>
  ): Promise<string> {
    try {
      const fpResult = await this.client.getPublicKey({
        path: "m/84'/0'/0'",
        network: 'mainnet',
        scriptType: 'SPENDWITNESS',
        showOnTrezor: false,
        device: connectDevice(session),
      });
      if (!fpResult.ok) {
        throw new Error('Trezor master fingerprint request failed');
      }
      assertSessionIdentity(fpResult.device, session);
      return requireMasterFingerprint(masterFingerprintFromDescriptor(fpResult.value));
    } catch (fpError) {
      log.warn('Could not get fingerprint from Trezor', { error: fpError });
      const message = fpError instanceof Error ? fpError.message : 'Unknown error';
      throw new Error(`Trezor master fingerprint unavailable: ${message}`);
    }
  }

  private setConnectedDevice(
    features: TrezorFeatures,
    fingerprint: string,
    modelName: string,
    session: NonNullable<TrezorConnection['session']>
  ): HardwareWalletDevice {
    const firmwareVersion = [
      features.major_version,
      features.minor_version,
      features.patch_version,
    ].every((value) => Number.isInteger(value))
      ? `${features.major_version}.${features.minor_version}.${features.patch_version}`
      : undefined;
    this.connection = {
      initialized: true,
      connected: true,
      session,
      deviceId: features.device_id || undefined,
      fingerprint,
      model: modelName,
      label: features.label || undefined,
      firmwareVersion,
      connectVersion: TREZOR_CONNECT_VERSION,
    };

    const device = {
      id: `trezor-${features.device_id || 'unknown'}`,
      type: 'trezor' as const,
      name: features.label || modelName,
      model: modelName,
      connected: true,
      fingerprint,
      needsPin: (features.pin_protection && !features.unlocked) ?? undefined,
      needsPassphrase: features.passphrase_protection ?? undefined,
      firmwareVersion,
      transportVersion: TREZOR_CONNECT_VERSION,
    };
    this.connectedDevice = device;

    return device;
  }

  /**
   * Disconnect from Trezor
   */
  async disconnect(): Promise<void> {
    this.connectGeneration++;
    this.clearSelectedSession();
    this.client.cancel?.();
    log.info('Trezor disconnected');
  }

  /**
   * Dispose Trezor Connect singleton state on terminal session logout.
   */
  async dispose(): Promise<void> {
    this.connectGeneration++;
    this.connection = {
      initialized: false,
      connected: false,
    };
    this.connectedDevice = null;
    this.client.cancel?.();
    await this.client.dispose?.();
    log.info('Trezor Connect disposed');
  }

  /**
   * Get extended public key
   */
  async getXpub(path: string): Promise<XpubResult> {
    if (!this.connection.connected) {
      throw new Error('Trezor not connected');
    }
    const masterFingerprint = requireMasterFingerprint(this.connection.fingerprint);
    const session = this.connection.session;
    if (!session) throw new Error('Trezor selected session is unavailable');

    try {
      const result = await this.client.getPublicKey({
        path,
        showOnTrezor: false,
        network: getNetworkForPath(path),
        device: connectDevice(session),
      });

      if (!result.ok) {
        throw new Error(result.error.message ?? 'Failed to get public key');
      }
      assertSessionIdentity(result.device, session);

      const { xpub, fingerprint: parentFingerprint } = result.value;
      if (typeof xpub !== 'string' || xpub.length === 0) {
        throw new Error(`Trezor returned an empty xpub for ${path}`);
      }

      // IMPORTANT: Trezor's getPublicKey returns the PARENT fingerprint of the requested path,
      // not the master fingerprint. For BIP-174 PSBTs and wallet descriptors, we need the
      // MASTER fingerprint. Use the origin embedded in the device-authored account descriptor.
      const parentFpHex = parentFingerprint?.toString(16).padStart(8, '0');

      log.info('Got Trezor xpub', {
        path,
        xpubPrefix: xpub.substring(0, 15),
        masterFingerprint,
        parentFingerprint: parentFpHex,
      });

      return {
        xpub,
        fingerprint: masterFingerprint,
        path,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.invalidateStaleSession(message);

      if (isCancellation(message)) {
        throw new Error('Request cancelled on device');
      }

      throw new Error(`Failed to get xpub from Trezor: ${message}`);
    }
  }

  /**
   * Verify an address on the Trezor display.
   */
  async verifyAddress(path: string, address: string): Promise<boolean> {
    if (!this.connection.connected) {
      throw new Error('Trezor not connected');
    }
    const session = this.connection.session;
    if (!session) throw new Error('Trezor selected session is unavailable');

    try {
      const result = await this.client.getAddress({
        path,
        address,
        showOnTrezor: true,
        network: getNetworkForPath(path),
        scriptType: getTrezorScriptType(path),
        device: connectDevice(session),
      });

      if (!result.ok) {
        throw new Error(result.error.message ?? 'Failed to verify address');
      }
      assertSessionIdentity(result.device, session);

      return result.value.address === address;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.invalidateStaleSession(message);

      if (isUserRejectedAddressDisplay(message)) {
        return false;
      }

      throw new Error(`Failed to verify address on Trezor: ${message}`);
    }
  }

  /**
   * Sign a PSBT with Trezor
   * Note: Trezor returns a fully signed raw transaction, not a PSBT
   */
  async signPSBT(request: PSBTSignRequest): Promise<PSBTSignResponse> {
    if (!this.connection.connected) {
      throw new Error('Trezor not connected');
    }

    try {
      return await signPsbtWithTrezor(request, this.connection, this.client);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.invalidateStaleSession(message);
      throw error;
    }
  }
}
