import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const installWorkflowPath = resolve(root, '.github/workflows/install-test.yml');
const rcWorkflowPath = resolve(root, '.github/workflows/release-candidate.yml');
const installWorkflow = readFileSync(installWorkflowPath, 'utf8');
const rcWorkflow = readFileSync(rcWorkflowPath, 'utf8');
const { default: YAML } = await import('../../ci/lib/yaml.mjs');
const installTriggers = YAML.parse(installWorkflow).on;
const rcTriggers = YAML.parse(rcWorkflow).on;

function matchesPathFilter(filePath, patterns) {
  let included = false;
  for (const pattern of patterns) {
    const excluded = pattern.startsWith('!');
    const glob = excluded ? pattern.slice(1) : pattern;
    if (!matchesGlob(filePath, glob)) continue;
    included = !excluded;
  }
  return included;
}

function assertEventPathsCover(paths, workflowLabel, event) {
  const missing = paths.filter((filePath) => !matchesPathFilter(filePath, event.paths ?? []));
  assert.deepEqual(
    missing,
    [],
    `${workflowLabel} ${event.name} path filter misses release-surface paths`,
  );
}

function stripComments(sourceText, relPath) {
  const lines = sourceText.split(/\r?\n/);
  const kept = [];
  let inDescriptionBlock = false;
  let descriptionIndent = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    if (relPath && relPath.endsWith('/action.yml')) {
      const indent = line.length - trimmed.length;
      if (inDescriptionBlock) {
        if (trimmed.length === 0 || indent > descriptionIndent) {
          continue;
        }
        inDescriptionBlock = false;
      }
      if (/^description:\s*[>|]/.test(trimmed)) {
        inDescriptionBlock = true;
        descriptionIndent = indent;
        continue;
      }
      if (/^description:/.test(trimmed)) {
        continue;
      }
    }
    kept.push(line);
  }
  return kept.join('\n');
}

function extractWorkflowJobRefs(workflowText) {
  const jobsIdx = workflowText.indexOf('\njobs:');
  const body = jobsIdx === -1 ? workflowText : workflowText.slice(jobsIdx);
  const visited = new Set();
  const queue = [];

  function scanSource(sourceText, relPath) {
    const cleaned = stripComments(sourceText, relPath);
    for (const match of cleaned.matchAll(/scripts\/ci\/[A-Za-z0-9._/-]+/g)) {
      const candidate = match[0].replace(/[.,:;)'"`]+$/, '');
      const full = resolve(root, candidate);
      if (existsSync(full) && statSync(full).isFile() && !visited.has(candidate)) {
        visited.add(candidate);
        queue.push(candidate);
      }
    }
    if (relPath && relPath.startsWith('scripts/ci/')) {
      const dir = relPath.slice(0, relPath.lastIndexOf('/'));
      for (const match of cleaned.matchAll(
        /(?:\$\{?(?:SCRIPT_DIR|script_dir|CI_DIR)\}?|\$\(dirname[^)]+\)|\.)\/([A-Za-z0-9._/-]+\.(?:sh|mjs|cjs|js|ts))/g,
      )) {
        const candidate = `${dir}/${match[1]}`.replace(/\/+/g, '/');
        const full = resolve(root, candidate);
        if (existsSync(full) && statSync(full).isFile() && !visited.has(candidate)) {
          visited.add(candidate);
          queue.push(candidate);
        }
      }
    }
    for (const match of cleaned.matchAll(/\.github\/actions\/([A-Za-z0-9._-]+)/g)) {
      const actionManifest = `.github/actions/${match[1]}/action.yml`;
      if (existsSync(resolve(root, actionManifest)) && !visited.has(actionManifest)) {
        visited.add(actionManifest);
        queue.push(actionManifest);
      }
    }
  }

  scanSource(body, null);
  while (queue.length > 0) {
    const rel = queue.shift();
    const content = readFileSync(resolve(root, rel), 'utf8');
    scanSource(content, rel);
  }
  return [...visited].sort();
}

const installReleaseSurfacePaths = [
  ...extractWorkflowJobRefs(installWorkflow),
  'scripts/ci/cleanup-ci-callsite.sh',
  'scripts/ci/run-compose-e2e-subject.sh',
  'scripts/ci/run-install-e2e-isolated-subject.sh',
  'scripts/ci/run-upgrade-baseline-isolated-subject.sh',
  'scripts/ci/wait-for-migration.sh',
  'scripts/ownership/future-owner-driver.mjs',
  'tests/install/e2e/future-install-flow.test.sh',
  '.github/workflows/install-test.yml',
  '.github/actions/setup-node-toolchain/action.yml',
  '.github/actions/upload-artifact/action.yml',
  '.github/actions/verify-cleanup-receipt/action.yml',
  '.github/actions/upload-cleanup-evidence/action.yml',
  'Dockerfile',
  'server/Dockerfile',
  'gateway/Dockerfile',
  'docker/nested/Dockerfile',
  'future-component/nested/Dockerfile',
  'docker-compose.production.yml',
  'docker/compose/future-overlay.yml',
  'start.sh',
  'install.sh',
  'scripts/setup.sh',
  'server/scripts/migrate.sh',
];

const rcReleaseSurfacePaths = [
  ...extractWorkflowJobRefs(rcWorkflow),
  'scripts/ci/cleanup-ci-callsite.sh',
  'scripts/ci/observe-runtime-image-cves.sh',
  'scripts/ci/wallet-sync-replay-image.sh',
  'scripts/ci/check-wallet-sync-replay-host.sh',
  'scripts/ownership/future-owner-driver.mjs',
  'tests/install/e2e/future-install-flow.test.sh',
  '.github/workflows/release-candidate.yml',
  '.github/actions/setup-node-toolchain/action.yml',
  '.github/actions/upload-artifact/action.yml',
  '.github/actions/download-artifact/action.yml',
  '.github/actions/verify-cleanup-receipt/action.yml',
  '.github/actions/upload-cleanup-evidence/action.yml',
  'Dockerfile',
  'server/Dockerfile',
  'gateway/Dockerfile',
  'docker/nested/Dockerfile',
  'docker-compose.production.yml',
  'docker/compose/future-overlay.yml',
  'start.sh',
  'install.sh',
  'scripts/setup.sh',
  'server/scripts/migrate.sh',
];

assertEventPathsCover(installReleaseSurfacePaths, 'install-test', {
  name: 'push',
  ...installTriggers.push,
});
assertEventPathsCover(installReleaseSurfacePaths, 'install-test', {
  name: 'pull_request',
  ...installTriggers.pull_request,
});
assert.deepEqual(
  installTriggers.pull_request.paths,
  installTriggers.push.paths,
  'push and pull_request release-surface path filters must stay aligned',
);
assertEventPathsCover(rcReleaseSurfacePaths, 'release-candidate', {
  name: 'pull_request',
  ...rcTriggers.pull_request,
});

// Regression: broad wildcards must stay retired so unrelated CI scripts,
// workflows, and actions do not trigger 75+ minutes of Docker install/RC E2E.
for (const forbiddenGlob of ['scripts/ci/**', '.github/workflows/**', '.github/actions/**']) {
  assert.equal(
    installTriggers.pull_request.paths.includes(forbiddenGlob),
    false,
    `install-test must not retain broad wildcard ${forbiddenGlob}`,
  );
  assert.equal(
    rcTriggers.pull_request.paths.includes(forbiddenGlob),
    false,
    `release-candidate must not retain broad wildcard ${forbiddenGlob}`,
  );
}

for (const unrelatedCiPath of [
  'scripts/ci/browser-e2e-groups.sh',
  'scripts/ci/frontend-coverage-shards.sh',
  'scripts/ci/backend-coverage-shards.sh',
  'scripts/ci/classify-test-changes.sh',
  '.github/workflows/test.yml',
  '.github/workflows/quality.yml',
  '.github/workflows/verify-vectors.yml',
  '.github/actions/setup-go-toolchain/action.yml',
  '.github/actions/setup-server-deps/action.yml',
]) {
  assert.equal(
    matchesPathFilter(unrelatedCiPath, installTriggers.pull_request.paths),
    false,
    `unrelated CI file must not trigger install-test: ${unrelatedCiPath}`,
  );
  assert.equal(
    matchesPathFilter(unrelatedCiPath, rcTriggers.pull_request.paths),
    false,
    `unrelated CI file must not trigger release-candidate: ${unrelatedCiPath}`,
  );
}

for (const docPath of [
  'tests/install/README.md',
  'tests/install/unit/notes.md',
  'tests/install/e2e/guide.mdx',
  'tests/install/unit/guide.md',
]) {
  assert.equal(
    matchesPathFilter(docPath, installTriggers.pull_request.paths),
    false,
    `install documentation should remain excluded: ${docPath}`,
  );
}
assert.equal(
  matchesPathFilter('src/App.tsx', installTriggers.pull_request.paths),
  false,
  'unrelated application files must not trigger install tests',
);
assert.equal(
  matchesPathFilter('gateway/Service.Dockerfile', installTriggers.pull_request.paths),
  false,
  'Dockerfile glob must match the exact basename, not a basename suffix',
);

assert.deepEqual(
  installTriggers.push.tags,
  ['v*.*.*-rc*', 'v*.*.*-alpha*', 'v*.*.*-beta*', 'v*.*.*-dev*'],
  'prerelease tag trigger list must remain unchanged',
);
assert.equal(installTriggers.push.branches, undefined, 'install-test must remain tag-only on push');
assert.deepEqual(
  rcTriggers.push.tags,
  ['v*-rc*', 'v*-alpha*', 'v*-beta*', 'v*-dev*'],
  'release-candidate prerelease tag trigger list must remain unchanged',
);

console.log('Install workflow trigger contract passed');
