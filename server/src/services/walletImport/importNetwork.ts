import type { DetectedNetwork, Network } from '../bitcoin/descriptorParser';
import { resolveDetectedBitcoinNetwork, type BitcoinNetwork } from '../bitcoin/networks';

export function resolveImportNetwork(
  detected: DetectedNetwork | undefined,
  requested?: Network,
): Network {
  return resolveDetectedBitcoinNetwork(
    detected,
    requested as BitcoinNetwork | undefined,
  ) as Network;
}
