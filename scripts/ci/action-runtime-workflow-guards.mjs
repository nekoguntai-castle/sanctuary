const WORKSPACE_ABSOLUTE_HELPERS = [
  'ensure-node',
  'ensure-python',
  'install-semgrep',
];

export function addUniqueError(state, error) {
  if (state.errorSet.has(error)) {
    return;
  }
  state.errorSet.add(error);
  state.errors.push(error);
}

export function inspectWorkspaceAbsoluteHelperCalls(workflow, relativePath, state) {
  const helperPattern = new RegExp(
    `\\bbash\\s+scripts/ci/(${WORKSPACE_ABSOLUTE_HELPERS.join('|')})\\.sh\\b`,
  );

  workflow.split(/\r?\n/).forEach((line, index) => {
    const match = line.match(helperPattern);
    if (!match) {
      return;
    }

    addUniqueError(
      state,
      `${relativePath}:${index + 1}: root CI helper scripts/ci/${match[1]}.sh must be ` +
        'invoked through ${{ github.workspace }}/scripts/... so job working-directory changes ' +
        'cannot break it',
    );
  });
}

export function inspectStrictFullTestSummaryGate(workflow, relativePath, state) {
  if (relativePath.replace(/\\/g, '/') !== '.github/workflows/test.yml') {
    return;
  }

  inspectTestSuiteWorkflowName(workflow, relativePath, state);
  if (workflow.includes('Test Suite / Full Test Summary (pull_request)')) {
    addUniqueError(
      state,
      `${relativePath}: required Full Test Summary pull_request context must be emitted by the ` +
        'real full-test-summary job, not posted manually from another job',
    );
  }

  const fullLaneSection = workflow.split(/\n\s+# Full Lane /)[1] ?? '';
  if (fullLaneSection.includes("github.event_name != 'pull_request'")) {
    addUniqueError(
      state,
      `${relativePath}: strict full-lane jobs must run on pull_request so merged code is tested before merge`,
    );
  }

  if (/needs\.[A-Za-z0-9_-]+\.result\s*!=\s*'failure'/.test(fullLaneSection)) {
    addUniqueError(
      state,
      `${relativePath}: full-lane dependency gates must not treat skipped prerequisites as success; ` +
        'require success or explicitly prove the prerequisite lane is out of scope',
    );
  }

  const summaryJobMatch = workflow.match(
    /\n\s{2}full-test-summary:\n(?<body>[\s\S]*?)(?:\n\s{2}[A-Za-z0-9_-]+:\n|$)/,
  );
  const summaryJobBody = summaryJobMatch?.groups?.body ?? '';
  if (!summaryJobBody.includes('name: Full Test Summary')) {
    addUniqueError(
      state,
      `${relativePath}: full-test-summary job must be named "Full Test Summary" to satisfy the required PR context`,
    );
  }
  if (summaryJobBody.includes("github.event_name != 'pull_request'")) {
    addUniqueError(
      state,
      `${relativePath}: full-test-summary job must not exclude pull_request events`,
    );
  }
  requireJobTextInOrder(
    summaryJobBody,
    relativePath,
    state,
    'full-test-summary',
    [
      'name: Checkout repository',
      'continue-on-error: true',
      'uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd',
      'name: Download backend coverage',
    ],
    'must attempt a non-blocking checkout before invoking its local artifact downloader',
  );

  inspectFullLaneParallelization(workflow, relativePath, state);
  inspectExhaustivePrDeduplication(workflow, relativePath, state);
  inspectFalseFullLaneDependencies(workflow, relativePath, state);
  inspectFullLaneReadyHop(workflow, relativePath, state);

  const browserJobBody =
    extractWorkflowJobBody(workflow, 'full-browser-e2e-tests');
  if (/\n\s+matrix:/.test(browserJobBody)) {
    addUniqueError(
      state,
      `${relativePath}: full-browser-e2e-tests must stay sequential; Forgejo matrix children have failed before checkout on the shared runner`,
    );
  }
}

function inspectExhaustivePrDeduplication(workflow, relativePath, state) {
  const mappings = [
    // The mutation gate covers a full scan through the classifier's whole-diff
    // critical_mutation_required output, which is true for every full-scan
    // trigger the gate can read and for schedule and manual runs.
    [
      'quick-critical-mutation',
      'full-critical-mutation-shards',
      'critical_mutation_changed',
      "needs.detect-changes.outputs.critical_mutation_required != 'false'",
    ],
  ];

  for (const [quickJob, fullJob, relevantOutput, fullScanCondition] of mappings) {
    const quickBody = extractWorkflowJobBody(workflow, quickJob);
    if (!quickBody) {
      continue;
    }
    requireJobText(
      quickBody,
      relativePath,
      state,
      quickJob,
      "needs.detect-changes.outputs.full_scan != 'true'",
      'must skip when the exhaustive full-scan lane is required',
    );
    requireJobText(
      quickBody,
      relativePath,
      state,
      quickJob,
      "needs.detect-changes.outputs.test_suite_changed != 'true'",
      'must skip when the exhaustive test-suite lane is required',
    );

    const fullBody = requireJobBody(workflow, relativePath, state, fullJob);
    requireJobText(
      fullBody,
      relativePath,
      state,
      fullJob,
      fullScanCondition,
      `must cover exhaustive runs (${fullScanCondition}) before ${quickJob} can skip`,
    );
    requireJobText(
      fullBody,
      relativePath,
      state,
      fullJob,
      `needs.detect-changes.outputs.${relevantOutput} == 'true'`,
      `must cover ${relevantOutput} before ${quickJob} can skip`,
    );
  }
}

function inspectTestSuiteWorkflowName(workflow, relativePath, state) {
  if (!/^\s*name:\s*Test Suite\s*$/m.test(workflow)) {
    addUniqueError(
      state,
      `${relativePath}: workflow must be named "Test Suite" so required check contexts stay stable`,
    );
  }
}

function inspectFullLaneParallelization(workflow, relativePath, state) {
  const backendCoverageBody = requireJobBody(
    workflow,
    relativePath,
    state,
    'full-backend-unit-coverage',
  );
  forbidJobNeeds(
    backendCoverageBody,
    relativePath,
    state,
    'full-backend-unit-coverage',
    'full-backend-unit-coverage',
  );
  requireJobTextInOrder(
    backendCoverageBody,
    relativePath,
    state,
    'full-backend-unit-coverage',
    [
      'backend-coverage-shards.sh',
      'test -s .vitest-reports/blob-1-6.json',
      'test -s .vitest-reports/blob-2-6.json',
      'test -s .vitest-reports/blob-3-6.json',
      'test -s .vitest-reports/blob-4-6.json',
      'test -s .vitest-reports/blob-5-6.json',
      'test -s .vitest-reports/blob-6-6.json',
      'backend-coverage-merge.sh',
    ],
    'must run all six backend coverage shards concurrently in this job, verify all six blobs, and merge them',
  );

  const coverageMergeBody = requireJobBody(
    workflow,
    relativePath,
    state,
    'full-frontend-coverage-merge',
  );
  forbidJobNeeds(
    coverageMergeBody,
    relativePath,
    state,
    'full-frontend-coverage-merge',
    'full-frontend-coverage-merge',
  );
  requireJobTextInOrder(
    coverageMergeBody,
    relativePath,
    state,
    'full-frontend-coverage-merge',
    [
      'npm run test:coverage:shards',
      'test -s .vitest-reports/blob-1-6.json',
      'test -s .vitest-reports/blob-2-6.json',
      'test -s .vitest-reports/blob-3-6.json',
      'test -s .vitest-reports/blob-4-6.json',
      'test -s .vitest-reports/blob-5-6.json',
      'test -s .vitest-reports/blob-6-6.json',
      'npm run test:coverage:merge -- .vitest-reports',
    ],
    'must run all six frontend coverage shards concurrently in this job, verify all six blobs, and merge them',
  );

  const backendIntegrationBody = requireJobBody(
    workflow,
    relativePath,
    state,
    'full-backend-integration-tests',
  );
  // Must stay sequential (one job, one Postgres) — mirrors full-browser-e2e-tests.
  // A matrix span up five concurrent Postgres `services:` containers that get
  // OOM-killed and recreated empty mid-run under shared-runner memory pressure
  // (schema vanishes -> "table public.users does not exist").
  if (/\n\s+matrix:/.test(backendIntegrationBody)) {
    addUniqueError(
      state,
      `${relativePath}: full-backend-integration-tests must stay sequential; concurrent Postgres "services:" containers are OOM-killed under shared-runner load. Loop the groups in one job instead.`,
    );
  }
  // Coverage of all groups is enforced by backend-integration-groups.sh --groups
  // (+ its --check guard, exercised by tests/ci/backend-integration-groups.test.sh),
  // so the single job must enumerate groups through that script rather than hard-code them.
  requireJobText(
    backendIntegrationBody,
    relativePath,
    state,
    'full-backend-integration-tests',
    'backend-integration-groups.sh',
    'must enumerate integration groups via backend-integration-groups.sh',
  );
  requireJobText(
    backendIntegrationBody,
    relativePath,
    state,
    'full-backend-integration-tests',
    '--groups',
    'must loop all integration groups via backend-integration-groups.sh --groups',
  );

  // Full Test Summary reads the leaf lanes directly. The former aggregate jobs
  // (full-backend-tests, full-frontend-tests, full-critical-mutation) were
  // pure result checks, or a seconds-long report merge, that each waited for a
  // runner slot in series: on run 20174 that tail added 12.6 min after the last
  // real lane (tasks/ci-speedup-analysis-2026-10-05.md).
  const summaryBody = requireJobBody(workflow, relativePath, state, 'full-test-summary');
  for (const leaf of [
    'full-fast-checks',
    'full-backend-unit-coverage',
    'full-backend-integration-tests',
    'full-frontend-coverage-merge',
    'full-critical-mutation-shards',
  ]) {
    requireJobNeeds(summaryBody, relativePath, state, 'full-test-summary', leaf);
  }
  requireJobTextInOrder(
    summaryBody,
    relativePath,
    state,
    'full-test-summary',
    [
      'npm run mutation:merge-shards',
      'node scripts/mutation/check-critical-mutation-gate.mjs',
      'name: Resolve lane results',
      'name: Check full lane result',
    ],
    'must merge and gate the critical mutation shards, then resolve lane results before checking them',
  );
  for (const aggregate of ['full-backend-tests', 'full-frontend-tests', 'full-critical-mutation']) {
    if (extractWorkflowJobBody(workflow, aggregate)) {
      addUniqueError(
        state,
        `${relativePath}: ${aggregate} is folded into full-test-summary; do not reintroduce it as a separate job`,
      );
    }
  }
  for (const unpackedFastJob of [
    'full-backend-typecheck',
    'full-frontend-typechecks',
    'full-gateway-tests',
    'full-llm-egress-proxy-tests',
    'full-build-check',
  ]) {
    if (extractWorkflowJobBody(workflow, unpackedFastJob)) {
      addUniqueError(
        state,
        `${relativePath}: ${unpackedFastJob} is packed into full-fast-checks; do not reintroduce it as a separate job`,
      );
    }
  }
}

function inspectFalseFullLaneDependencies(workflow, relativePath, state) {
  const forbiddenNeeds = [
    ['full-frontend-coverage-merge', 'full-fast-checks'],
    ['full-frontend-coverage-merge', 'full-frontend-typechecks'],
    ['full-llm-egress-proxy-tests', 'full-gateway-tests'],
    ['full-browser-e2e-tests', 'full-critical-mutation-shards'],
    ['full-fast-checks', 'full-render-e2e-tests'],
    ['full-build-check', 'full-render-e2e-tests'],
    // DIND-era co-residence orderings. Each Playwright lane runs in its own
    // job container under rootless Podman and peaks at 3-5 GiB, so these
    // edges only put an idle wait on the critical path.
    ['full-browser-e2e-tests', 'full-backend-unit-coverage'],
    ['full-render-e2e-tests', 'full-browser-e2e-tests'],
    // The same DIND-era orderings on the backend tail: integration waited for
    // the coverage shards and the browser lane, and so finished last in every
    // sampled run. With 3 jobs per host, MemAvailable stayed >= 16 GiB
    // (tasks/ci-speedup-analysis-2026-10-05.md).
    ['full-backend-integration-tests', 'full-backend-unit-coverage'],
    ['full-backend-integration-tests', 'full-browser-e2e-tests'],
    // Fast checks are a fail-fast gate. They still block the full lane through
    // Full Test Summary; gating coverage on them only delayed it.
    ['full-backend-unit-coverage', 'full-fast-checks'],
    ['full-backend-unit-coverage', 'full-backend-typecheck'],
  ];

  for (const [jobId, forbiddenNeed] of forbiddenNeeds) {
    forbidJobNeeds(
      extractWorkflowJobBody(workflow, jobId),
      relativePath,
      state,
      jobId,
      forbiddenNeed,
    );
  }
}

// Full Lane Ready only re-checked that Detect Changed Files succeeded, at the
// cost of one runner dispatch in front of every full lane. Full lanes gate on
// needs.detect-changes directly.
function inspectFullLaneReadyHop(workflow, relativePath, state) {
  if (/\bfull-lane-ready\b/.test(workflow)) {
    addUniqueError(
      state,
      `${relativePath}: full lanes must gate on detect-changes directly; do not reintroduce the full-lane-ready pass-through job`,
    );
  }
}

function requireJobBody(workflow, relativePath, state, jobId) {
  const body = extractWorkflowJobBody(workflow, jobId);
  if (!body) {
    addUniqueError(state, `${relativePath}: required workflow job "${jobId}" is missing`);
  }
  return body;
}

function extractWorkflowJobBody(workflow, jobId) {
  const escapedJobId = escapeRegExp(jobId);
  return workflow.match(
    new RegExp(`\\n\\s{2}${escapedJobId}:\\n(?<body>[\\s\\S]*?)(?:\\n\\s{2}[A-Za-z0-9_-]+:\\n|$)`),
  )?.groups?.body ?? '';
}

function requireJobNeeds(jobBody, relativePath, state, jobId, requiredNeed) {
  if (!jobBody || jobNeedsJob(jobBody, requiredNeed)) {
    return;
  }
  addUniqueError(
    state,
    `${relativePath}: workflow job "${jobId}" must need "${requiredNeed}"`,
  );
}

function forbidJobNeeds(jobBody, relativePath, state, jobId, forbiddenNeed) {
  if (!jobBody || !jobNeedsJob(jobBody, forbiddenNeed)) {
    return;
  }
  addUniqueError(
    state,
    `${relativePath}: workflow job "${jobId}" must not need "${forbiddenNeed}"`,
  );
}

function jobNeedsJob(jobBody, neededJob) {
  const needsMatch = jobBody.match(/\n\s+needs:\s*(?<needs>[^\n]*(?:\n\s+-\s*[A-Za-z0-9_-]+)*)/);
  // Whole job ids only: `-` is not a word boundary, so full-backend-unit-coverage
  // must not be satisfied by full-backend-unit-coverage-shards.
  return new RegExp(`(?<![\\w-])${escapeRegExp(neededJob)}(?![\\w-])`).test(needsMatch?.groups?.needs ?? '');
}

function requireJobText(jobBody, relativePath, state, jobId, text, message) {
  if (!jobBody || jobBody.includes(text)) {
    return;
  }
  addUniqueError(state, `${relativePath}: workflow job "${jobId}" ${message}`);
}

function requireJobTextInOrder(jobBody, relativePath, state, jobId, texts, message) {
  let position = -1;
  for (const text of texts) {
    position = jobBody.indexOf(text, position + 1);
    if (position === -1) {
      addUniqueError(state, `${relativePath}: workflow job "${jobId}" ${message}`);
      return;
    }
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
