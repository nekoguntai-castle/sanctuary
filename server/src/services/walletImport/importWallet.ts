import type { Network } from '../bitcoin/descriptorParser';
import { importFromParsedData } from './descriptorImport';
import { importFromJson } from './jsonImport';
import { prepareWalletImport } from './prepareImport';
import type { ImportWalletResult } from './types';

/**
 * Auto-detect format and import wallet
 */
export async function importWallet(
  userId: string,
  input: {
    data: string; // Either descriptor or JSON
    name: string;
    network?: Network;
    deviceLabels?: Record<string, string>;
  }
): Promise<ImportWalletResult> {
  const prepared = prepareWalletImport({ data: input.data, network: input.network });

  // For our custom JSON config format
  if (prepared.format === 'json') {
    return importFromJson(userId, {
      json: input.data.trim(),
      name: input.name,
      network: input.network,
    });
  }

  if (!prepared.descriptorPolicy && prepared.format !== 'bluewallet_text' && prepared.format !== 'coldcard') {
    throw new Error('Descriptor import did not produce a complete receive/change policy');
  }
  return importFromParsedData(userId, {
    parsed: prepared.parsed,
    name: input.name,
    network: prepared.network,
    deviceLabels: input.deviceLabels,
    descriptorPolicy: prepared.descriptorPolicy,
  });
}
