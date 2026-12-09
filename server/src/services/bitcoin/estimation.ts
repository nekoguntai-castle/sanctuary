/**
 * Transaction Estimation Module
 *
 * Fee and transaction size estimation utilities.
 */

import { walletRepository } from '../../repositories';
import { getSetting } from '../systemSettingsRegistry';
import { getErrorMessage } from '../../utils/errors';
import { selectUTXOsExact } from './utxoSelection';
import { addressToOutputScript, getNetwork } from './utils';
import { normalizeLegacyBitcoinNetwork } from './networks';
import { resolveWalletSigningInfo } from './transactions/psbtConstruction';
import {
  createTransactionSpendPolicyResolver,
  transactionChangeScriptTemplate,
} from './transactions/feePolicy';

/**
 * Get dust threshold from system settings
 */
export async function getDustThreshold(): Promise<number> {
  return getSetting('dustThreshold');
}

/**
 * Transaction estimation result
 */
export interface TransactionEstimate {
  fee: number;
  totalCost: number;
  inputCount: number;
  outputCount: number;
  changeAmount: number;
  sufficient: boolean;
  error?: string;
}

/**
 * Estimate transaction details before creating
 *
 * @param walletId - The wallet to estimate for
 * @param recipient - Recipient address (for validation)
 * @param amount - Amount to send in satoshis
 * @param feeRate - Fee rate in sat/vB
 * @param selectedUtxoIds - Optional specific UTXOs to use
 * @returns Estimation result with fee, costs, and sufficiency
 */
export async function estimateTransaction(
  walletId: string,
  _recipient: string,
  amount: number,
  feeRate: number,
  selectedUtxoIds?: string[]
): Promise<TransactionEstimate> {
  try {
    const dustThreshold = await getDustThreshold();
    const wallet = await walletRepository.findByIdWithSigningDevices(walletId);
    if (!wallet) throw new Error('Wallet not found');
    const networkName = normalizeLegacyBitcoinNetwork(wallet.network, 'mainnet');
    const network = getNetwork(networkName);
    const recipientScript = addressToOutputScript(_recipient, networkName);
    const signingInfo = resolveWalletSigningInfo(wallet, '[ESTIMATE] ');
    const selection = await selectUTXOsExact(
      walletId,
      amount,
      feeRate,
      {
        resolveSpendPolicies: createTransactionSpendPolicyResolver(walletId, signingInfo, network),
        recipientScript,
        changeScripts: [transactionChangeScriptTemplate(signingInfo)],
        dustThreshold,
      },
      selectedUtxoIds
    );

    const outputCount = selection.changeAmount >= dustThreshold ? 2 : 1;

    return {
      fee: selection.estimatedFee,
      totalCost: amount + selection.estimatedFee,
      inputCount: selection.utxos.length,
      outputCount,
      changeAmount: selection.changeAmount,
      sufficient: true,
    };
  } catch (error) {
    return {
      fee: 0,
      totalCost: amount,
      inputCount: 0,
      outputCount: 1,
      changeAmount: 0,
      sufficient: false,
      error: getErrorMessage(error),
    };
  }
}
