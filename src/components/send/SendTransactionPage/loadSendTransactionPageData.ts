import { isSubmittedDraft } from '@sanctuary/shared/constants/drafts';
import * as bitcoinApi from '../../../api/bitcoin';
import * as devicesApi from '../../../api/devices';
import type { BitcoinDashboardNetwork } from '../../../api/bitcoin';
import { getDraft, type DraftTransaction } from '../../../api/drafts';
import * as transactionsApi from '../../../api/transactions';
import * as walletsApi from '../../../api/wallets';
import type { Device, Wallet } from '../../../types';
import { createLogger } from '../../../utils/logger';
import { canEditWallet } from '../../../utils/walletCapabilities';
import {
  buildDraftTxData,
  buildInitialState,
  formatFees,
  formatMempoolData,
  formatUtxos,
  formatWallet,
  formatWalletAddresses,
  resolveWalletDevices,
} from './sendTransactionPageHelpers';
import type { SendTransactionLoadResult } from './types';

const log = createLogger('SendTxPage');

interface LoadSendTransactionPageDataParams {
  draftData?: Pick<DraftTransaction, 'id' | 'replacesTxid'>;
  preSelectedUTXOs?: string[];
  showInfo: (message: string) => void;
  userId: string;
  walletId: string;
}

function getMempoolNetwork(walletNetwork: Wallet['network']): BitcoinDashboardNetwork | null {
  if (!walletNetwork) return 'mainnet';
  if (walletNetwork === 'regtest') return null;
  return walletNetwork;
}

// A second tab may have submitted the payment since the browser saved this route.
async function loadResumableDraft(walletId: string, reference: Pick<DraftTransaction, 'id' | 'replacesTxid'>) {
  const draftData = await getDraft(walletId, reference.id);
  if (draftData.walletId !== walletId || draftData.id !== reference.id) {
    throw new Error('The requested draft could not be verified.');
  }
  if (isSubmittedDraft(draftData)) {
    throw new Error('This payment was already submitted. Check wallet activity before sending again.');
  }
  if (draftData.expiresAt && Date.parse(draftData.expiresAt) <= Date.now()) {
    throw new Error('This draft has expired. Return to the wallet to review your drafts.');
  }
  if (draftData.isRBF && reference.replacesTxid) {
    return { ...draftData, replacesTxid: reference.replacesTxid };
  }
  return draftData;
}

export async function loadSendTransactionPageData({
  draftData: reference,
  preSelectedUTXOs,
  showInfo,
  userId,
  walletId,
}: LoadSendTransactionPageDataParams): Promise<SendTransactionLoadResult> {
  const apiWallet = await walletsApi.getWallet(walletId);

  if (!canEditWallet(apiWallet)) {
    return { kind: 'readOnly' };
  }

  const draftData = reference ? await loadResumableDraft(walletId, reference) : undefined;
  const wallet = formatWallet(apiWallet, userId);
  const walletNetwork = apiWallet.network ?? 'mainnet';
  const mempoolNetwork = getMempoolNetwork(apiWallet.network);
  const [utxoData, feeEstimates, mempoolData, addressData, allDevices] = await Promise.all([
    transactionsApi.getAllUTXOs(walletId),
    bitcoinApi.getFeeEstimates(walletNetwork),
    mempoolNetwork ? bitcoinApi.getMempoolData(mempoolNetwork).catch(() => null) : Promise.resolve(null),
    transactionsApi.getAddresses(walletId).catch(() => []),
    devicesApi.getDevices().catch(() => []),
  ]);

  const utxos = formatUtxos(utxoData.utxos, wallet.scriptType);
  const { mempoolBlocks, queuedBlocksSummary } = formatMempoolData(mempoolData);
  const walletAddresses = formatWalletAddresses(addressData);
  const devices = resolveWalletDevices(apiWallet, allDevices, walletId);

  logWalletAddressResult(walletAddresses);
  logDeviceFiltering(walletId, allDevices, devices);

  return {
    kind: 'loaded',
    data: {
      devices,
      draftTxData: draftData ? buildDraftTxData(draftData) : undefined,
      fees: formatFees(feeEstimates),
      initialState: buildInitialState({
        addresses: addressData,
        draftData,
        preSelectedUTXOs,
        showInfo,
        utxos,
        walletType: apiWallet.type,
      }),
      mempoolBlocks,
      queuedBlocksSummary,
      utxos,
      wallet,
      walletAddresses,
    },
  };
}

function logWalletAddressResult(walletAddresses: Array<{ address: string }>) {
  if (walletAddresses.length === 0) {
    log.warn('No wallet addresses loaded for label lookup');
    return;
  }

  log.info('Wallet addresses loaded:', {
    count: walletAddresses.length,
    sample: walletAddresses.slice(0, 3).map((address) => `${address.address.substring(0, 20)}...`),
  });
}

function logDeviceFiltering(walletId: string, allDevices: Device[], matchedDevices: Device[]) {
  log.info('Device filtering debug:', {
    walletId,
    totalDevices: allDevices.length,
    deviceDetails: allDevices.map((device) => ({
      id: device.id,
      type: device.type,
      label: device.label,
      fingerprint: device.fingerprint,
      wallets: device.wallets?.map((walletRef) => ({
        walletId: walletRef.wallet?.id,
        walletName: walletRef.wallet?.name,
      })),
    })),
  });

  log.info('Filtered devices for wallet:', {
    walletId,
    matchedDevices: matchedDevices.map((device) => ({
      id: device.id,
      type: device.type,
      label: device.label,
    })),
  });
}
