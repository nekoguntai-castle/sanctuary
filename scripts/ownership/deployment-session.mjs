#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalSha256 } from './canonical-json.mjs';
import { assertNoActiveCleanup } from './deployment-cleanup-gate.mjs';
import { assertLegacyCleanupProjectNotCurrent } from './cleanup-legacy-guard.mjs';
import { composeArguments, resolveDeploymentDefinition } from './deployment-definition.mjs';
import {
  assertBoundCoordinatedRevision, deploymentIdentityOptions,
} from './deployment-coordinated-authority.mjs';
import { sha256 } from './crypto.mjs';
import { acquireDeploymentLock, assertDeploymentLock, releaseDeploymentLock } from './deployment-lock.mjs';
import { DeploymentStore } from './deployment-store.mjs';
import {
  acquireProjectMutationLock, assertProjectMutationLock, releaseProjectMutationLock,
} from './project-lock.mjs';
import { resolveProjectIdentity } from './project-identity.mjs';
import {
  assertFirstManifestDockerResources,
  assertLegacyDurablePreconditions,
  assertLegacyUpgradePostconditions,
  resolveLegacyDurableComposeOverlay,
} from './legacy-docker-inspection.mjs';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function flag(name) { return ['1', 'true', 'yes'].includes((process.env[name] ?? '').toLowerCase()); }

function state() {
  const runtimeDirectory = required('SANCTUARY_RUNTIME_DIR');
  const deploymentId = required('SANCTUARY_DEPLOYMENT_ID');
  const store = new DeploymentStore({ runtimeDirectory, deploymentId });
  const coordinated = deploymentIdentityOptions(runtimeDirectory, deploymentId, store);
  return { runtimeDirectory, deploymentId, store, coordinated };
}

function definitionOptions() {
  const projectDirectory = path.resolve(required('SANCTUARY_PROJECT_DIR'));
  const policyPath = path.join(projectDirectory, 'config/resource-ownership-contract.json');
  const contextFingerprint = canonicalSha256({
    dockerContext: process.env.DOCKER_CONTEXT ?? 'default',
    dockerHost: process.env.DOCKER_HOST ?? 'default',
    projectDirectory,
  });
  return {
    projectDirectory,
    envFile: required('SANCTUARY_ENV_FILE'),
    runtimeDirectory: required('SANCTUARY_RUNTIME_DIR'),
    composeProjectName: resolveProjectIdentity(),
    installMode: flag('SANCTUARY_OFFLINE_MODE') || process.env.SANCTUARY_INSTALL_MODE === 'offline' ? 'offline' : 'online',
    monitoring: flag('SANCTUARY_INCLUDE_MONITORING'),
    tor: flag('SANCTUARY_INCLUDE_TOR'),
    mcp: flag('SANCTUARY_INCLUDE_MCP'),
    customOverlays: JSON.parse(process.env.SANCTUARY_CUSTOM_COMPOSE_OVERLAYS_JSON ?? '[]'),
    ownerId: required('SANCTUARY_OWNER_ID'),
    release: required('SANCTUARY_RELEASE'),
    commit: required('SANCTUARY_COMMIT'),
    policyDigest: sha256(readFileSync(policyPath)),
    contextFingerprint,
  };
}

function resolveDefinition(options, baseBundle, legacyResources = []) {
  assertLegacyDurablePreconditions({ legacyResources, definition: baseBundle.definition });
  const compatibility = resolveLegacyDurableComposeOverlay({
    composeArgs: composeArguments(baseBundle.definition), legacyResources,
  });
  return resolveDeploymentDefinition({
    ...options,
    generatedOverlays: compatibility ? [{ name: 'legacy-durable-resources', bytes: compatibility }] : [],
  });
}

function existingRevisionLegacyResources(store, inspection) {
  for (const pointer of [inspection.pending, inspection.prepared, inspection.active]) {
    if (pointer) return store.readManifest(pointer.value.generation, { verifySnapshots: true }).manifest.legacyResources;
  }
  return [];
}

function projectFromStore(store) {
  return store.readIdentity().composeProjectName;
}

function projectForSession(store) {
  if (process.env.COMPOSE_PROJECT_NAME || process.env.SANCTUARY_PROJECT) {
    return resolveProjectIdentity();
  }
  return resolveProjectIdentity({}, projectFromStore(store));
}

function lock(store, operationRunId, project = projectForSession(store)) {
  const runtimeDirectory = required('SANCTUARY_RUNTIME_DIR');
  const inherited = process.env.SANCTUARY_DEPLOYMENT_LOCK_TOKEN;
  const inheritedProject = process.env.SANCTUARY_PROJECT_LOCK_TOKEN;
  if (inherited) {
    if (inheritedProject !== inherited) {
      throw new Error('deployment and project lock tokens must be inherited together');
    }
    assertProjectMutationLock(runtimeDirectory, project, inherited, operationRunId);
    assertDeploymentLock(store.lockPath, inherited, operationRunId);
    assertNoActiveCleanup({ runtimeDirectory, deploymentId: required('SANCTUARY_DEPLOYMENT_ID') });
    return { token: inherited, owned: false, projectOwned: false, project };
  }
  const controllerPid = Number(required('SANCTUARY_LOCK_CONTROLLER_PID'));
  const acquiredAt = new Date();
  const projectOwner = inheritedProject
    ? assertProjectMutationLock(runtimeDirectory, project, inheritedProject, operationRunId)
    : acquireProjectMutationLock(runtimeDirectory, project, {
      operationRunId, controllerPid, now: () => acquiredAt,
    });
  try {
    const owner = acquireDeploymentLock(store.lockPath, {
      operationRunId, controllerPid, token: projectOwner.token, now: () => acquiredAt,
    });
    try {
      assertNoActiveCleanup({
        runtimeDirectory, deploymentId: required('SANCTUARY_DEPLOYMENT_ID'),
      });
    } catch (error) {
      releaseDeploymentLock(store.lockPath, owner.token, operationRunId);
      throw error;
    }
    return { token: owner.token, owned: true, projectOwned: !inheritedProject, project };
  } catch (error) {
    if (!inheritedProject) {
      releaseProjectMutationLock(runtimeDirectory, project, projectOwner.token, operationRunId);
    }
    throw error;
  }
}

function releaseLocks(store, held, operationRunId, { releaseProject = true } = {}) {
  const errors = [];
  try { releaseDeploymentLock(store.lockPath, held.token, operationRunId); } catch (error) {
    errors.push(error);
  }
  if (releaseProject) {
    try {
      releaseProjectMutationLock(
        required('SANCTUARY_RUNTIME_DIR'), held.project, held.token, operationRunId,
      );
    } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'failed to release deployment mutation locks');
}

function assertLocks(store, project = projectForSession(store)) {
  const token = required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN');
  const projectToken = required('SANCTUARY_PROJECT_LOCK_TOKEN');
  const operationRunId = required('SANCTUARY_OPERATION_RUN_ID');
  if (token !== projectToken) throw new Error('deployment and project lock tokens differ');
  assertProjectMutationLock(required('SANCTUARY_RUNTIME_DIR'), project, token, operationRunId);
  assertDeploymentLock(store.lockPath, token, operationRunId);
  return project;
}

function output(fields) { process.stdout.write(`${fields.join('\t')}\n`); }

function begin() {
  const { store, coordinated } = state();
  const operationRunId = required('SANCTUARY_OPERATION_RUN_ID');
  const options = definitionOptions();
  const held = lock(store, operationRunId, options.composeProjectName);
  try {
    const baseBundle = resolveDeploymentDefinition(options);
    store.initialize({
      projectDirectory: baseBundle.definition.projectDirectory,
      composeProjectName: baseBundle.definition.composeProjectName,
      ...coordinated.identity,
    });
    const inspection = store.reconcilePointers({ operationRunId, lockToken: held.token });
    const existingLegacyResources = existingRevisionLegacyResources(store, inspection);
    let bundle = resolveDefinition(options, baseBundle, existingLegacyResources);
    assertBoundCoordinatedRevision(coordinated, inspection, bundle, store);
    if (inspection.pending) {
      const resumed = store.resumePending({
        operationRunId, lockToken: held.token, expectedPendingDigest: inspection.pending.digest,
        expectedDefinitionDigest: bundle.definition.definitionDigest,
      });
      output(['pending', resumed.pending.generation, resumed.pendingDigest, held.token,
        held.owned ? 'owned' : 'inherited', resumed.pending.stage]);
      return;
    }
    if (inspection.prepared) {
      const resumed = store.resumePreparedRevision({
        operationRunId, lockToken: held.token, expectedPreparedDigest: inspection.prepared.digest,
        expectedDefinitionDigest: bundle.definition.definitionDigest,
      });
      output(['pending', resumed.pending.generation, resumed.pendingDigest, held.token,
        held.owned ? 'owned' : 'inherited', resumed.pending.stage]);
      return;
    }
    let legacyResources = existingLegacyResources.filter((entry) => entry.resourceClass !== 'compose_container');
    if (inspection.active) {
      const active = store.readManifest(inspection.active.value.generation, { verifySnapshots: true });
      if (active.manifest.definitionDigest === bundle.definition.definitionDigest) {
        output(['active', inspection.active.value.generation, '-', held.token, held.owned ? 'owned' : 'inherited', 'active']);
        return;
      }
      legacyResources = active.manifest.legacyResources.filter((entry) => entry.resourceClass !== 'compose_container');
    }
    if (!inspection.active) {
      const legacyInspection = assertFirstManifestDockerResources({
        definition: bundle.definition,
        composeArgs: composeArguments(baseBundle.definition),
        deploymentId: required('SANCTUARY_DEPLOYMENT_ID'),
        ownerId: required('SANCTUARY_OWNER_ID'),
        projectLabel: required('SANCTUARY_PROJECT'),
        allowUnlabeledUpgrade: flag('SANCTUARY_UPGRADE_MODE'),
      });
      legacyResources = legacyInspection.legacyResources;
      bundle = resolveDefinition(options, baseBundle, legacyResources);
    }
    const prepared = store.prepareRevision({
      bundle,
      expectedActiveDigest: inspection.active?.value.manifestDigest ?? null,
      operationRunId,
      lockToken: held.token,
      legacyResources,
      now: coordinated.createdAt ? () => new Date(coordinated.createdAt) : undefined,
    });
    output(['pending', prepared.manifest.generation, prepared.pendingDigest, held.token,
      held.owned ? 'owned' : 'inherited', prepared.pending.stage]);
  } catch (error) {
    if (held.owned) releaseLocks(store, held, operationRunId, { releaseProject: held.projectOwned });
    throw error;
  }
}

function verifyLegacyUpgrade() {
  const { store } = state();
  assertDeploymentLock(
    store.lockPath,
    required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN'),
    required('SANCTUARY_OPERATION_RUN_ID'),
  );
  const inspection = store.inspect();
  const pointer = inspection.pending ?? inspection.active;
  if (!pointer) throw new Error('deployment has no revision to verify');
  const revision = store.readManifest(pointer.value.generation, { verifySnapshots: true });
  assertLegacyUpgradePostconditions({
    definition: revision.manifest,
    composeArgs: composeArguments(revision.manifest, { snapshotRoot: revision.revisionRoot }),
    deploymentId: required('SANCTUARY_DEPLOYMENT_ID'),
    ownerId: required('SANCTUARY_OWNER_ID'),
    projectLabel: required('SANCTUARY_PROJECT'),
    legacyResources: revision.manifest.legacyResources,
  });
  output(['verified']);
}

function verifyLegacyPreconditions() {
  const { store } = state();
  assertDeploymentLock(
    store.lockPath,
    required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN'),
    required('SANCTUARY_OPERATION_RUN_ID'),
  );
  const inspection = store.inspect();
  const pointer = inspection.pending ?? inspection.active;
  if (!pointer) throw new Error('deployment has no revision to verify');
  const revision = store.readManifest(pointer.value.generation, { verifySnapshots: true });
  assertLegacyDurablePreconditions({ legacyResources: revision.manifest.legacyResources, definition: revision.manifest });
  output(['verified']);
}

function verifyLegacyComposeVolume(composeResource, locator) {
  if (!composeResource || !locator || composeResource.includes('\0') || locator.includes('\0')) {
    throw new Error('legacy Compose volume identity is invalid');
  }
  const { store } = state();
  assertLocks(store);
  const inspection = store.inspect();
  const pointer = inspection.pending ?? inspection.active;
  if (!pointer) throw new Error('deployment has no revision to verify');
  const generation = Number(required('SANCTUARY_DEPLOYMENT_GENERATION'));
  if (!Number.isSafeInteger(generation) || generation !== pointer.value.generation) {
    throw new Error('deployment generation does not match current revision');
  }
  if (inspection.pending) {
    if (required('SANCTUARY_PENDING_DIGEST') !== inspection.pending.digest) {
      throw new Error('pending deployment digest does not match current revision');
    }
    if (required('SANCTUARY_DEPLOYMENT_STAGE') !== inspection.pending.value.stage) {
      throw new Error('pending deployment stage does not match current revision');
    }
  }
  const revision = store.readManifest(generation, { verifySnapshots: true });
  const matches = revision.manifest.legacyResources.filter((entry) => (
    entry.resourceClass === 'compose_volume'
      && entry.composeResource === composeResource
      && entry.locator === locator
  ));
  if (matches.length === 0) {
    output(['not-legacy']);
    return;
  }
  if (matches.length !== 1) throw new Error('legacy Compose volume identity is ambiguous');
  const options = { legacyResources: matches, definition: revision.manifest };
  assertLegacyDurablePreconditions(options);
  assertLegacyDurablePreconditions(options);
  output(['legacy']);
}

function useActive() {
  const { store } = state();
  const operationRunId = required('SANCTUARY_OPERATION_RUN_ID');
  const held = lock(store, operationRunId);
  try {
    const inspection = store.inspect();
    if (inspection.pending) throw new Error('deployment has an unresolved pending revision (run ./start.sh --abort-pending to discard it)');
    if (!inspection.active) throw new Error('deployment is unregistered; mutation is refused');
    store.readManifest(inspection.active.value.generation, { verifySnapshots: true });
    output(['active', inspection.active.value.generation, '-', held.token, held.owned ? 'owned' : 'inherited', 'active']);
  } catch (error) {
    if (held.owned) releaseLocks(store, held, operationRunId, { releaseProject: held.projectOwned });
    throw error;
  }
}

function lockOnly() {
  const { store } = state();
  const operationRunId = required('SANCTUARY_OPERATION_RUN_ID');
  const held = lock(store, operationRunId);
  output([held.token, held.owned ? 'owned' : 'inherited']);
}

function assertLock() {
  const { store } = state();
  const project = assertLocks(store);
  output(['locked', project]);
}

function guardLegacyCleanup(project) {
  const { store } = state();
  assertLocks(store, project);
  assertLegacyCleanupProjectNotCurrent(store, project);
  output(['guarded', project]);
}

function transition(nextStage) {
  const { store } = state();
  const result = store.transitionPending({
    operationRunId: required('SANCTUARY_OPERATION_RUN_ID'),
    lockToken: required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN'),
    expectedPendingDigest: required('SANCTUARY_PENDING_DIGEST'),
    nextStage,
  });
  output([result.pendingDigest]);
}

function activate() {
  const { store } = state();
  store.activateRevision({
    operationRunId: required('SANCTUARY_OPERATION_RUN_ID'),
    lockToken: required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN'),
    expectedPendingDigest: required('SANCTUARY_PENDING_DIGEST'),
  });
  output(['active']);
}

function finalizePrepared() {
  const { store } = state();
  store.finalizePreparedRevision({
    operationRunId: required('SANCTUARY_OPERATION_RUN_ID'),
    lockToken: required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN'),
    expectedPendingDigest: required('SANCTUARY_PENDING_DIGEST'),
  });
  output(['prepared']);
}

function abortPending() {
  const { store } = state();
  const operationRunId = required('SANCTUARY_OPERATION_RUN_ID');
  const held = lock(store, operationRunId);
  try {
    const inspection = store.reconcilePointers({ operationRunId, lockToken: held.token });
    if (!inspection.pending) throw new Error('no pending deployment revision to abort');
    const result = store.abortPendingRevision({
      operationRunId, lockToken: held.token, expectedPendingDigest: inspection.pending.digest,
    });
    output(['aborted', result.aborted.generation, result.active?.value.generation ?? 'none']);
  } finally {
    if (held.owned) releaseLocks(store, held, operationRunId, { releaseProject: held.projectOwned });
  }
}

function discardPrepared() {
  const { store } = state();
  const operationRunId = required('SANCTUARY_OPERATION_RUN_ID');
  const held = lock(store, operationRunId);
  try {
    const inspection = store.reconcilePointers({ operationRunId, lockToken: held.token });
    if (!inspection.prepared) throw new Error('no prepared deployment revision to discard');
    const result = store.discardPreparedRevision({
      operationRunId, lockToken: held.token, expectedPreparedDigest: inspection.prepared.digest,
    });
    output(['discarded', result.discarded.generation, result.active?.value.generation ?? 'none']);
  } finally {
    if (held.owned) releaseLocks(store, held, operationRunId, { releaseProject: held.projectOwned });
  }
}

function composeArgs(generation) {
  const { store } = state();
  const revision = store.readManifest(Number(generation), { verifySnapshots: true });
  const args = composeArguments(revision.manifest, { snapshotRoot: revision.revisionRoot });
  process.stdout.write(Buffer.from(`${args.join('\0')}\0`));
}

function release() {
  const { store } = state();
  releaseLocks(store, {
    token: required('SANCTUARY_DEPLOYMENT_LOCK_TOKEN'), project: projectForSession(store),
  }, required('SANCTUARY_OPERATION_RUN_ID'), {
    releaseProject: process.env.SANCTUARY_PROJECT_LOCK_OWNERSHIP !== 'inherited',
  });
}

const COMMANDS = new Map([
  ['begin', [begin, 0]], ['lock-only', [lockOnly, 0]], ['assert-lock', [assertLock, 0]],
  ['guard-legacy-cleanup', [guardLegacyCleanup, 1]], ['use-active', [useActive, 0]],
  ['transition', [transition, 1]], ['activate', [activate, 0]],
  ['finalize-prepared', [finalizePrepared, 0]],
  ['abort-pending', [abortPending, 0]], ['discard-prepared', [discardPrepared, 0]],
  ['verify-legacy-preconditions', [verifyLegacyPreconditions, 0]],
  ['verify-legacy-compose-volume', [verifyLegacyComposeVolume, 2]],
  ['verify-legacy-upgrade', [verifyLegacyUpgrade, 0]], ['compose-args', [composeArgs, 1]],
  ['release', [release, 0]],
]);

async function main([command, ...args]) {
  const entry = COMMANDS.get(command);
  if (!entry || args.length !== entry[1]) {
    throw new Error('usage: deployment-session.mjs begin|lock-only|assert-lock|guard-legacy-cleanup PROJECT|use-active|transition STAGE|activate|finalize-prepared|abort-pending|discard-prepared|verify-legacy-preconditions|verify-legacy-compose-volume COMPOSE_RESOURCE LOCATOR|verify-legacy-upgrade|compose-args GENERATION|release');
  }
  entry[0](...args);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`deployment-session: ${error.message}\n`);
  process.exitCode = 1;
});
