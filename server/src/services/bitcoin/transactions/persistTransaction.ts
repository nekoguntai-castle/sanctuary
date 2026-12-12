/**
 * Persist Transaction
 *
 * Handles persisting a broadcast transaction to the database within
 * a Prisma transaction. Manages UTXO marking, RBF tracking, I/O storage,
 * and internal wallet detection.
 */

import { stageBroadcastAlerts, type StagedBroadcastAlert } from '../../../repositories/broadcastNotificationRepository';
import { withTransaction } from '../../../models/prisma';
import { broadcastDebit } from './broadcastAccounting';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../utils/logger';
import { resolveReplacementLinkAfterBroadcast, selectCandidateOutpoints } from './replacementLink';
import { storeTransactionInputs, storeTransactionOutputs } from './storeTransactionIO';
import {
  createInternalReceivingTransactions,
  type InternalReceivingOutcome,
} from './internalReceiving';
import { BROADCASTED_DRAFT_STATUS } from '@sanctuary/shared/constants/drafts';
import { archiveDraftsForSigningIntent } from '../../../repositories/draftSigningIntentRepository';
import type { PrismaTxClient, TransactionInputMetadata, TransactionOutputMetadata } from './types';

const log = createLogger('BITCOIN:SVC_TX_PERSIST');

type Outpoint = { txid: string; vout: number };

const outpointKey = (outpoint: Outpoint): string => `${outpoint.txid}:${outpoint.vout}`;

/**
 * The `metadata.utxos` entries this wallet owns. `utxos` is the full canonical
 * input list, which for a payjoin includes the receiver's peer input; the
 * durable `inputs` carry each input's address, so an input whose address is not
 * one of this wallet's addresses is skipped. Without `inputs` (rows recorded
 * before payjoin support) every entry is treated as the wallet's, as before.
 */
async function selectWalletOwnedOutpoints(
  tx: PrismaTxClient,
  walletId: string,
  metadata: { utxos: Outpoint[]; inputs?: TransactionInputMetadata[] },
): Promise<Outpoint[]> {
  const inputs = metadata.inputs ?? [];
  if (inputs.length === 0) return metadata.utxos;
  const owned = await tx.address.findMany({
    where: { walletId, address: { in: [...new Set(inputs.map(input => input.address))] } },
    select: { address: true },
  });
  const ownedAddresses = new Set(owned.map(row => row.address));
  const foreign = new Set(
    inputs.filter(input => !ownedAddresses.has(input.address)).map(outpointKey)
  );
  return metadata.utxos.filter(utxo => !foreign.has(outpointKey(utxo)));
}

/** `signingIntentId` names the accepted intent whose bound drafts are archived too. */
export interface PersistTransactionOptions {
  signingIntentId?: string;
}

/**
 * Persist a broadcast transaction to the database within a Prisma transaction.
 * Handles UTXO marking, RBF tracking, I/O storage, and internal wallet detection.
 * `signingIntentId` names the accepted intent, so every draft bound to it is
 * archived too, including one saved after the broadcast's metadata was frozen.
 */
export async function persistTransaction(
  walletId: string,
  txid: string,
  rawTx: string,
  metadata: {
    recipient: string;
    amount: number;
    fee: number;
    label?: string;
    memo?: string;
    replacesTxid?: string;
    utxos: Array<{ txid: string; vout: number }>;
    draftId?: string;
    inputs?: TransactionInputMetadata[];
    outputs?: TransactionOutputMetadata[];
  },
  options: PersistTransactionOptions = {}
): Promise<{
  txType: 'sent' | 'consolidation';
  mainTransactionCreated: boolean;
  unlockedCount: number;
  draftArchived: boolean;
  receivingTransactions: InternalReceivingOutcome[];
}> {
  return withTransaction(async (tx) => {
    // Mark the wallet's own UTXOs as spent (a payjoin peer input has no row here)
    for (const utxo of await selectWalletOwnedOutpoints(tx, walletId, metadata)) {
      await tx.uTXO.update({
        where: {
          walletId_txid_vout: {
            walletId,
            txid: utxo.txid,
            vout: utxo.vout,
          },
        },
        data: {
          spent: true,
        },
      });
    }

    // Release UTXO locks if broadcasting from a draft
    let unlockedCount = 0;
    let draftArchived = false;
    if (metadata.draftId) {
      const unlockResult = await tx.draftUtxoLock.deleteMany({
        where: { draftId: metadata.draftId },
      });
      unlockedCount = unlockResult.count;

      // Keep draft archival atomic with transaction persistence so later draft
      // updates cannot resurrect a broadcasted spend after node acceptance.
      const archiveResult = await tx.draftTransaction.updateMany({
        where: { id: metadata.draftId },
        data: {
          status: BROADCASTED_DRAFT_STATUS,
          updatedAt: new Date(),
        },
      });
      draftArchived = archiveResult.count > 0;
    }
    if (options.signingIntentId) {
      await archiveDraftsForSigningIntent(walletId, options.signingIntentId, tx);
    }

    // Check if recipient is a wallet address (consolidation) or external (sent)
    const isConsolidation = await tx.address.findFirst({
      where: {
        walletId,
        address: metadata.recipient,
      },
    });

    // Structural RBF linkage: `assertReplacementLink` already verified
    // `metadata.replacesTxid` before this transaction was broadcast. This is
    // a best-effort re-check (the original could have confirmed, or been
    // linked to a different replacement by a concurrent broadcast, in the
    // race between that check and this persistence transaction) and must
    // never fail persistence of an already-broadcast transaction — a stale
    // link only skips linkage and logs a warning.
    // `resolveReplacementLinkAfterBroadcast` performs the actual
    // compare-and-swap write (via the repository) so the check-then-link
    // race is closed at the database layer, not re-verified here.
    // `metadata.memo` is display text only and has no bearing on this
    // decision (rbf-memo-prefix-spoofs-transaction-replacement).
    const replacement = await resolveReplacementLinkAfterBroadcast(
      walletId,
      txid,
      metadata.replacesTxid,
      selectCandidateOutpoints(metadata.inputs, metadata.utxos),
      tx
    );
    const replacementForTxid = replacement ? metadata.replacesTxid : undefined;
    let labelToUse = metadata.label;
    const memoToUse = metadata.memo;

    if (replacement && !labelToUse && replacement.inheritedLabel) {
      labelToUse = replacement.inheritedLabel;
    }

    // Save transaction to database
    const txType = isConsolidation ? 'consolidation' : 'sent';
    // For consolidation: amount is negative fee (only fee is lost, funds stay in wallet)
    // For sent: amount is negative (funds leaving wallet = amount + fee)
    const txAmount = -broadcastDebit(txType, BigInt(metadata.amount), BigInt(metadata.fee));

    const newTransactionId = randomUUID();
    const insertResult = await tx.transaction.createMany({
      data: [{
        id: newTransactionId,
        txid,
        walletId,
        type: txType,
        amount: txAmount,
        fee: BigInt(metadata.fee),
        confirmations: 0,
        label: labelToUse,
        memo: memoToUse,
        blockHeight: null,
        blockTime: null,
        replacementForTxid,
        rbfStatus: 'active',
        rawTx,
        counterpartyAddress: metadata.recipient,
      }],
      skipDuplicates: true,
    });
    const mainTransactionCreated = insertResult.count > 0;
    const txRecord = mainTransactionCreated
      ? { id: newTransactionId }
      : await tx.transaction.findUnique({
        where: { txid_walletId: { txid, walletId } },
        select: { id: true },
      });
    if (!txRecord) {
      throw new Error(`Unable to resolve broadcast transaction ${txid} for wallet ${walletId}`);
    }
    if (!mainTransactionCreated) {
      log.warn(`Transaction ${txid} already existed for wallet ${walletId} during broadcast save`);
    }

    // Store transaction inputs
    await storeTransactionInputs(tx, txRecord.id, txid, walletId, metadata);

    // Store transaction outputs
    await storeTransactionOutputs(tx, txRecord.id, txid, walletId, rawTx, metadata, !!isConsolidation);

    // Create pending received transactions for internal wallets
    const receivingTransactions = await createInternalReceivingTransactions(tx, txid, walletId, rawTx);

    const alerts: StagedBroadcastAlert[] = [];
    if (mainTransactionCreated) {
      alerts.push({ transactionId: txRecord.id, type: txType, amount: BigInt(metadata.amount), feeSats: BigInt(metadata.fee) });
    }
    for (const received of receivingTransactions) {
      if (received.status === 'created') {
        alerts.push({ transactionId: received.transactionId, type: 'received', amount: BigInt(received.amount), feeSats: null });
      }
    }
    await stageBroadcastAlerts(tx, alerts);

    return {
      txType: txType as 'sent' | 'consolidation',
      mainTransactionCreated,
      unlockedCount,
      draftArchived,
      receivingTransactions,
    };
  });
}
