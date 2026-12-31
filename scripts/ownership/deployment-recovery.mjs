import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson, canonicalSha256 } from './canonical-json.mjs';
import {
  ensureOwnerDirectory, fsyncDirectory, readCanonical, readOptional, writeCreateOnly,
} from './deployment-store-io.mjs';
import { pendingIsActivating } from './deployment-store-validation.mjs';

function recordRecoveryEntry(recordPath, record, timestampKey) {
  if (existsSync(recordPath)) {
    const existing = readCanonical(recordPath).value;
    const stable = { ...record, [timestampKey]: existing[timestampKey] };
    if (!canonicalJson(existing).equals(canonicalJson(stable))) {
      throw new Error('deployment recovery record collision');
    }
    return existing;
  }
  writeCreateOnly(recordPath, canonicalJson(record));
  return record;
}

export function abortPendingRevision(store, {
  operationRunId,
  lockToken,
  expectedPendingDigest,
  now = () => new Date(),
}) {
  store.assertLocked(lockToken, operationRunId);
  const pending = store.readPending();
  if (!pending || pending.digest !== expectedPendingDigest) {
    throw new Error('pending revision compare-and-swap failed');
  }
  if (pendingIsActivating(pending.value)) {
    throw new Error('activating revision cannot be aborted; reconcile pointers instead');
  }
  const transitionDir = path.join(
    store.revisions, String(pending.value.generation), 'transitions', operationRunId,
  );
  ensureOwnerDirectory(transitionDir);
  const recordPath = path.join(
    transitionDir, `${String(pending.value.sequence + 1).padStart(4, '0')}-abort.json`,
  );
  const aborted = recordRecoveryEntry(recordPath, {
    abortVersion: 1,
    deploymentId: store.deploymentId,
    operationRunId,
    priorOperationRunId: pending.value.operationRunId,
    generation: pending.value.generation,
    manifestDigest: pending.value.manifestDigest,
    priorActiveDigest: pending.value.priorActiveDigest,
    mode: pending.value.mode,
    stage: pending.value.stage,
    pendingPointerDigest: pending.digest,
    abortedAt: now().toISOString(),
  }, 'abortedAt');
  unlinkSync(store.pendingPath);
  fsyncDirectory(store.root);
  return { aborted, abortedDigest: canonicalSha256(aborted), active: store.readActive() };
}

export function discardPreparedRevision(store, {
  operationRunId,
  lockToken,
  expectedPreparedDigest,
  now = () => new Date(),
}) {
  store.assertLocked(lockToken, operationRunId);
  if (store.readPending()) {
    throw new Error('cannot discard a prepared revision while a pending revision exists');
  }
  const prepared = readOptional(store.preparedPath);
  if (!prepared || prepared.digest !== expectedPreparedDigest) {
    throw new Error('prepared revision compare-and-swap failed');
  }
  if (prepared.value.deploymentId !== store.deploymentId) {
    throw new Error('prepared pointer deployment identity mismatch');
  }
  const transitionDir = path.join(
    store.revisions, String(prepared.value.generation), 'transitions', operationRunId,
  );
  ensureOwnerDirectory(transitionDir);
  const recordPath = path.join(transitionDir, 'discard-prepared.json');
  const discarded = recordRecoveryEntry(recordPath, {
    discardVersion: 1,
    deploymentId: store.deploymentId,
    operationRunId,
    generation: prepared.value.generation,
    manifestDigest: prepared.value.manifestDigest,
    priorActiveDigest: prepared.value.priorActiveDigest,
    preparedPointerDigest: prepared.digest,
    discardedAt: now().toISOString(),
  }, 'discardedAt');
  unlinkSync(store.preparedPath);
  fsyncDirectory(store.root);
  return { discarded, discardedDigest: canonicalSha256(discarded), active: store.readActive() };
}
