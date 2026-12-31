import { memoizeUntilRejected } from '../../utils/memoizeUntilRejected';
import { createLogger } from '../../utils/logger';

const log = createLogger('HardwareWalletLoader');

type HardwareWalletRuntimeModule = typeof import('./runtime');

let loadedRuntime: HardwareWalletRuntimeModule | null = null;
let logoutEpoch = 0;

const disconnectRuntime = (runtime: HardwareWalletRuntimeModule): void => {
  void runtime.hardwareWalletService.disconnect({ dispose: true }).catch((error: unknown) => {
    log.warn('Failed to disconnect hardware wallet on session end', { error });
  });
};

const loadRuntimeOnce = memoizeUntilRejected(async () => {
  const runtime = await import('./runtime');
  loadedRuntime = runtime;
  return runtime;
});

export const loadHardwareWalletRuntime = async (): Promise<HardwareWalletRuntimeModule> => {
  const epoch = logoutEpoch;
  const runtime = await loadRuntimeOnce();
  if (epoch !== logoutEpoch) {
    disconnectRuntime(runtime);
  }
  return runtime;
};

/**
 * Disconnect any active hardware wallet transport (and dispose singleton
 * adapter state) when the runtime chunk has already been loaded in this tab.
 * Does not trigger a lazy import on logout for sessions that never used
 * hardware wallets; if a lazy import is in flight, it will disconnect once
 * resolved.
 */
export const disconnectHardwareWalletIfLoaded = (): void => {
  logoutEpoch += 1;
  if (!loadedRuntime) return;
  disconnectRuntime(loadedRuntime);
};
