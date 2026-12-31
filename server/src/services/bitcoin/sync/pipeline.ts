/**
 * Sync Pipeline Executor
 *
 * Orchestrates the execution of sync phases in sequence.
 */

import { walletRepository, addressRepository } from "../../../repositories";
import { getNodeClient, type NodeClientInterface } from "../nodeClient";
import { normalizeLegacyBitcoinNetwork } from "../networks";
import { getExistingElectrumPool } from "../electrumPool/poolRegistry";
import { createLogger } from "../../../utils/logger";
import { getErrorMessage } from "../../../utils/errors";
import { walletLog } from "../../../websocket/notifications";
import { getBlockHeight } from "../utils/blockHeight";
import { parseAddressDerivationPath } from "@sanctuary/shared/utils/bitcoin";
import { assertCanonicalAddressesMatchWallet } from '../../wallet/canonicalAddressValidation';
import { hasCanonicalPolicyIdentity } from '../../wallet/canonicalPolicy';

import { createSyncContext } from "./context";
import {
  createSyncStageRuntime,
  isSyncStageBudgetError,
  type SyncAttemptRuntime,
} from './attemptRuntime';
import type {
  SyncContext,
  SyncPhase,
  SyncResult,
  PipelineOptions,
  BitcoinNetwork,
  SyncPipelineError,
} from "./types";
import type { SyncExecutionStage } from '@sanctuary/shared/schemas/syncProgress';
import {
  releaseAuthenticatedEvidence,
  withAttemptEvidenceProjector,
} from './evidenceAuthentication';

const log = createLogger("BITCOIN:SVC_SYNC_PIPELINE");

interface AddressChainSummary {
  receive: number;
  change: number;
  unknown: number;
}

function summarizeAddressChains(
  addresses: Array<{ derivationPath?: string | null }>,
): AddressChainSummary {
  const summary = { receive: 0, change: 0, unknown: 0 };

  for (const address of addresses) {
    const parsed = parseAddressDerivationPath(address.derivationPath);
    if (!parsed) {
      summary.unknown++;
      continue;
    }
    summary[parsed.chain]++;
  }

  return summary;
}

/**
 * Execute a sync pipeline with the given phases
 */
export async function executeSyncPipeline(
  walletId: string,
  phases: SyncPhase[],
  options?: PipelineOptions,
): Promise<SyncResult> {
  const attemptRuntime: SyncAttemptRuntime | undefined = options?.attemptRuntime
    ?? (options?.signal
      ? { signal: options.signal, deadlineAt: Number.POSITIVE_INFINITY }
      : undefined);
  attemptRuntime?.signal.throwIfAborted();
  const startTime = Date.now();
  const phaseProgress = attemptRuntime?.phaseProgress;
  phaseProgress?.begin('initial_network');

  // Load wallet
  const wallet = await walletRepository.findById(walletId);
  if (!wallet) {
    phaseProgress?.finish('stage_failed', 'Wallet sync initialization failed.');
    throw new Error(`Wallet ${walletId} not found`);
  }

  const network = normalizeLegacyBitcoinNetwork(wallet.network, "mainnet") as BitcoinNetwork;

  const existingPoolBeforeClient = getExistingElectrumPool(network);
  let viaTor = existingPoolBeforeClient?.isProxyEnabled() ?? false;

  walletLog(
    walletId,
    "info",
    "SYNC",
    viaTor ? "Starting wallet sync via Tor..." : "Starting wallet sync...",
  );

  // Get node client and current block height
  const initialStage = attemptRuntime
    ? createSyncStageRuntime(attemptRuntime, 'initial_network')
    : undefined;
  const requestOptions = initialStage
    ? { signal: initialStage.signal, deadlineAt: initialStage.deadlineAt }
    : undefined;
  let client: NodeClientInterface;
  let currentBlockHeight: number;
  try {
    client = requestOptions
      ? await getNodeClient(network, requestOptions)
      : await getNodeClient(network);
    if (!existingPoolBeforeClient) {
      viaTor = getExistingElectrumPool(network)?.isProxyEnabled() ?? false;
    }
    currentBlockHeight = requestOptions
      ? await getBlockHeight(network, requestOptions)
      : await getBlockHeight(network);
  } catch (error) {
    if (
      isSyncStageBudgetError(error)
      || isSyncStageBudgetError(initialStage?.signal.reason)
    ) {
      phaseProgress?.budgetExpired('Initial wallet network check exceeded its remote budget.');
    } else {
      phaseProgress?.finish(
        attemptRuntime?.signal.aborted ? 'stage_aborted' : 'stage_failed',
        'Initial wallet network check failed.',
      );
    }
    throw error;
  } finally {
    initialStage?.dispose();
  }

  // Load all addresses for the wallet
  const addresses = await addressRepository.findByWalletId(walletId);

  // Remote observations must never confer ownership on stale or drifted rows.
  // Wallets that predate canonical address evidence carry none to compare
  // against, so this check cannot apply to them; they synced without it before
  // it existed and must keep doing so, or every upgraded install stops syncing
  // entirely. Such a wallet's ownership anchor is its stored address, with no
  // descriptor cross-check — v0.8.62 parity, deliberately weaker than the
  // evidence a canonical wallet gets. Handing out a receive address stays
  // fail-closed for them (see addressDisplaySafety), so remediation is still
  // the way a legacy wallet becomes fully usable.
  if (addresses.length > 0 && hasCanonicalPolicyIdentity(wallet)) {
    assertCanonicalAddressesMatchWallet(wallet, addresses);
  }

  if (addresses.length === 0 && !wallet.descriptor) {
    walletLog(walletId, "info", "BLOCKCHAIN", "No addresses to scan");
    phaseProgress?.finish();
    return {
      addresses: 0,
      transactions: 0,
      utxos: 0,
      stats: {
        historiesFetched: 0,
        transactionsProcessed: 0,
        newTransactionsCreated: 0,
        utxosFetched: 0,
        utxosCreated: 0,
        utxosMarkedSpent: 0,
        addressesUpdated: 0,
        newAddressesGenerated: 0,
        correctedConsolidations: 0,
      },
      elapsedMs: Date.now() - startTime,
    };
  }

  if (addresses.length === 0) {
    walletLog(
      walletId,
      "info",
      "BLOCKCHAIN",
      "No stored addresses found; deriving wallet addresses before scanning",
    );
  }

  // Log address breakdown
  const chainSummary = summarizeAddressChains(addresses);
  walletLog(
    walletId,
    "info",
    "BLOCKCHAIN",
    `Scanning ${addresses.length} addresses`,
    {
      receive: chainSummary.receive,
      change: chainSummary.change,
      unknown: chainSummary.unknown,
    },
  );

  // Create the sync context
  let ctx = createSyncContext({
    walletId,
    wallet,
    network,
    client,
    addresses,
    currentBlockHeight,
    viaTor,
    mutationFence: options?.mutationFence,
    attemptRuntime,
  });

  // Filter phases based on options
  let phasesToExecute = phases;

  if (options?.onlyPhases && options.onlyPhases.length > 0) {
    phasesToExecute = phases.filter((p) =>
      options.onlyPhases!.includes(p.name),
    );
  } else if (options?.skipPhases && options.skipPhases.length > 0) {
    phasesToExecute = phases.filter(
      (p) => !options.skipPhases!.includes(p.name),
    );
  }

  // Execute phases in sequence inside one attempt-scoped evidence projector so
  // worker threads are reused across phases and deterministically closed on exit.
  await withAttemptEvidenceProjector(ctx, async () => {
    for (const phase of phasesToExecute) {
      attemptRuntime?.signal.throwIfAborted();
      if (phase.executionStage) {
        phaseProgress?.begin(
          phase.executionStage,
          undefined,
          phase.executionStage === 'address_history'
            ? { completed: 0, total: ctx.addresses.length, unit: 'addresses' }
            : undefined,
        );
      }
      const phaseStart = Date.now();
      log.debug(`[SYNC] Starting phase: ${phase.name}`);

      try {
        ctx = await phase.execute(ctx);
        attemptRuntime?.signal.throwIfAborted();
        ctx.completedPhases.push(phase.name);

        const phaseElapsed = Date.now() - phaseStart;
        log.debug(`[SYNC] Completed phase: ${phase.name} (${phaseElapsed}ms)`);

        // Call progress callback if provided
        if (options?.onPhaseComplete) {
          options.onPhaseComplete(phase.name, ctx);
        }
      } catch (error) {
        releaseAuthenticatedEvidence(ctx, 'rollback');
        if (isSyncStageBudgetError(error)) {
          phaseProgress?.budgetExpired();
        } else {
          phaseProgress?.finish(
            attemptRuntime?.signal.aborted ? 'stage_aborted' : 'stage_failed',
          );
        }
        const pipelineError: SyncPipelineError = {
          name: "SyncPipelineError",
          message: `Sync pipeline failed at phase "${phase.name}": ${getErrorMessage(error)}`,
          cause: error instanceof Error ? error : new Error(String(error)),
          completedPhases: ctx.completedPhases,
          failedPhase: phase.name,
        };
        throw pipelineError;
      }
    }
  });

  phaseProgress?.finish();

  // Calculate final results
  const elapsed = Date.now() - startTime;
  const result: SyncResult = {
    addresses: ctx.addresses.length + ctx.newAddresses.length,
    transactions: ctx.stats.newTransactionsCreated,
    utxos: ctx.stats.utxosCreated,
    stats: ctx.stats,
    elapsedMs: elapsed,
  };

  walletLog(
    walletId,
    "info",
    "SYNC",
    `Sync completed in ${(elapsed / 1000).toFixed(1)}s`,
    {
      addresses: result.addresses,
      transactions: result.transactions,
      utxos: result.utxos,
      viaTor,
    },
  );

  return result;
}

/**
 * Create a phase object with name and execute function
 */
export function createPhase(
  name: string,
  execute: (ctx: SyncContext) => Promise<SyncContext>,
  executionStage?: SyncExecutionStage,
): SyncPhase {
  return { name, execute, ...(executionStage ? { executionStage } : {}) };
}
