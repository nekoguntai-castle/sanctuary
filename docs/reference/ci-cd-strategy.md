# Sanctuary CI strategy

Date: 2026-07-30 (Pacific/Honolulu)
Status: Active Forgejo-authoritative, test-only CI baseline

This document explains which checks should run at each point in development. The goal is not to run fewer tests; it is to run each test at the cheapest point where it gives useful signal.

## Development Model

Normal development happens on short-lived branches in the local Forgejo
repository and enters `main` through Forgejo pull requests. Direct human pushes
to `main` are reserved for documented emergencies only. GitHub is a passive
public mirror: GitHub Actions is disabled and GitHub pull requests are not an
authoritative development path.

`main` is protected with:

- Pull requests required before merge.
- Required status checks enabled.
- Linear history required.
- Force pushes and branch deletion disabled.
- Stable aggregate status checks produced by Forgejo Actions.

Because this repository currently has a single human collaborator, the branch protection baseline requires a PR but does not require an external approving review. If additional maintainers are added, raise `required_approving_review_count` to `1` and enable stale-review dismissal.

## Pull request merge status

Forgejo pull requests are the active merge model for protected `main`. A PR may
merge only after the exact required contexts `PR Required Checks`,
`Full Test Summary`, `Code Quality Required Checks`, and
`Verify Bitcoin Vectors / summary` succeed. The repository
may retain compatibility handling for `merge_group` event payloads, but GitHub
merge queue is not an operational or authoritative path.

## Required Checks

Use stable aggregate jobs as branch-protection targets. Do not require path-conditional leaf jobs directly, because docs-only or unrelated PRs can leave those checks absent.

Required for PRs (both the `main` and `main-protection` rules):

- `PR Required Checks`
- `Full Test Summary`
- `Code Quality Required Checks`
- `Verify Bitcoin Vectors / summary` (required since 2026-09-30)

Push runs on `main` (see "Tier 2 - Main Confidence Backstop"):

- `Architecture`, when its paths match

`Code Quality` and `Verify Bitcoin Vectors` run on pull requests, merge-queue
test branches (`forgejo-mq/**`, covering both single-PR `forgejo-mq/<pr>` and
batched `forgejo-mq/batch/<id>` branches, with `repoBatchMax` = 4 target for
`sanctuary`), and their weekly schedules on `main`; like `Test Suite`, they do
not re-run on push to `main` because squash merges under
`block_on_outdated_branch` land the exact tree already proven on the PR/MQ run.

`PR Required Checks` and `Full Test Summary` live in the same `Test Suite`
workflow. Forgejo pull requests run both the changed-file quick lane and the
path-aware full lane; `PR Required Checks` fails unless `Full Test Summary`
succeeds. Pushes to `main` do not repeat it: the squash-merged tree is the tree
the PR run proved, and the nightly schedule re-proves `main`. This intentionally
keeps exhaustive pre-merge validation while Forgejo pull requests, rather than a
merge queue, are the active merge model.

`Verify Bitcoin Vectors / summary` can be required because the workflow has no
path filter, so it starts on every PR, and its `summary` job runs `if: always()`:
it passes when every proof lane succeeded, when `determine-verify-scope` proved a
non-wallet-safety PR so `verify-vectors` and all three hardware emulator jobs
succeeded while the two wallet-safety mutation jobs skipped, or when the scope
classifier proved the change documentation-only and every lane skipped. Emulator
flakes therefore block a merge until the whole workflow is re-run under the
retrigger discipline in `CLAUDE.md`; Forgejo has no single-job re-run.

Its proof lanes run as parallel jobs immediately after `determine-verify-scope`.
`verify-vectors` runs the vector, derivation and live Bitcoin Core PSBT proofs
(with the 13 server Bitcoin address and PSBT unit specs batched into one Vitest
invocation, cached workspace dependencies via `setup-server-deps`, and
`stop_grace_period: 1s` on the ephemeral verifier containers), and the Trezor,
Ledger and Jade emulator jobs run in parallel beside it rather than waiting for
`verify-vectors` to finish. The seven wallet-safety Stryker proofs run beside
them in two jobs, `verify-vectors-mutation-binding` and
`verify-vectors-mutation-fee`, gated by the fail-closed
`run_wallet_safety_mutation` output of
`scripts/ci/classify-verify-vectors-scope.sh` (non-wallet-safety PRs skip the
two mutation jobs while merge-queue `forgejo-mq/**` pushes, scheduled/manual
runs, wallet-safety critical paths, hardware proof sources, and any unrecognized
path fail closed to running all seven mutation proofs): the proofs are CPU-bound,
so each job needs its own CPU quota to overlap the other lanes, and fee-policy
alone takes about as long as the other five together. For the multi-file
`serverFeePolicy`, `serverPsbtAccountBinding`, and `browserPsbtAccountBinding`
profiles, `scripts/ci/run-two-pass-mutation-proof.mjs` runs Pass 1 with
`disableBail: false` over the full profile and Pass 2 with `disableBail: true`
over the canary line ranges only, then merges deterministic `killedBy`
attribution into the canonical report. Inside each mutation job, profiles run
across two concurrent tracks bounded to the job's 8-CPU quota (`4 + 4` workers
in `verify-vectors-mutation-binding` — browser binding beside the server
binding/taproot proofs followed by wallet-policy — and `6 + 2` workers in
`verify-vectors-mutation-fee` — fee-policy beside receive-evidence under its own
300 s (`--kill-after=30s`) deadline), with per-profile `.stryker-tmp-*`
sandboxes, sandbox-local `.vite-cache` directories, and per-proof diagnostic
logs so sibling Stryker processes never collide. When mutation proofs run, `summary`
downloads all seven reports and runs `check-wallet-safety-mutation-map.mjs` once
across them (`tasks/ci-speedup-analysis-2026-10-05.md`).

Do not globally require `Validate Docker Images` or `Install Test Summary`. Those
workflows are path-gated or release-gated, and requiring them would block
unrelated PRs where the workflow never starts.

## PR validation checklist

- Confirm `PR Required Checks` runs on the pull request and fails when a required quick-lane child or `Full Test Summary` fails.
- Confirm `Code Quality Required Checks` runs on the pull request and reflects lint, gitleaks, lizard, and jscpd.
- Confirm `Full Test Summary` runs and succeeds on the pull request before merge.
- Confirm docs-only or workflow-only PRs do not wait on absent Docker, install, or vector checks.
- After merge, confirm the push-to-`main` run that remains (`Architecture`, path-gated) passes. `Test Suite`, `Code Quality`, `Verify Bitcoin Vectors`, `Validate Docker Images` and `Install Tests` no longer run on push to `main`; see "Tier 2 - Main Confidence Backstop".

## First PR Validation Result

The first aggregate implementation was validated on 2026-04-19 HST with PR #8,
`ci-pr-flow-aggregates`, merged as `72bdce96`. Its quick-only PR policy is
historical; the current workflow also requires the full PR lane.

- `PR Required Checks` passed on the PR.
- `Code Quality Required Checks` passed on the PR.
- `Full Test Summary` was skipped under the historical policy. Do not use that
  result as evidence for the current full pre-merge contract.
- Path-gated workflow checks behaved correctly: Docker build, install tests, and vector verification ran because this PR changed their workflow files; they were not global requirements for unrelated PRs.
- The post-merge `main` backstop passed: `Full Test Summary`, full backend, full frontend, full gateway, full E2E, full build, install summary, release check, and dev image build completed successfully.

Historical GitHub-era merge-queue validation is retained in repository history;
it is not part of the current Forgejo operating model.

## Actions permissions and mutation boundary

Repository workflow permissions are intentionally read-only:

- Forgejo Actions is the only CI authority and performs validation only.
- GitHub Actions is disabled at repository level.
- Workflows must not request write permissions, use distribution credentials,
  log in to registries, push images, create releases, deploy Pages, or dispatch
  downstream workflows.
- Diagnostic log-sink credentials and Forgejo artifact/cache uploads are allowed
  because they retain test evidence rather than publishing product artifacts.
- `scripts/ci/check-workflows-test-only.sh` enforces this boundary.
- After both exact accepted-RC Forgejo gates and the production canary pass, a
  trusted operator runs `npm run release:promote -- ...` with explicit RC,
  stable, receipt, raw-evidence, rehearsal-output, and key paths. Only that
  command may push the stable tag. The operator then runs
  `npm run release:publish -- <stable> --candidate <rc> --receipt <abs>
  --evidence <abs> --rehearsal-manifest <abs> --public-key <abs>` to revalidate
  the same evidence, verify mirror/tag parity, and create matching
  Forgejo/GitHub Release objects. The complete command sequence is in
  [Release distribution](release-distribution.md#release-sequence).

## Bumping a funds-critical package

`config/ci-toolchain-lock.json` `fundsCriticalPackages` pins one reviewed
`version` + `integrity` per Bitcoin/hardware-wallet-signing dependency
(currently `bitcoinjs-lib`, the `@ledgerhq/*` transports, `@trezor/connect{,-web}`,
and `cbor-x`), together with the exact `manifests` and `lockfiles` that must
all agree on it. `scripts/ci/check-supply-chain-locks.mjs` (`npm run
check:supply-chain-locks`, run in the Determine Quality Scope job on every
quality run, whatever paths changed) fails closed
if any of them drift. `bitcoinjs-lib` alone spans four manifests and three
lockfiles (root, `server`, `scripts/verify-addresses`,
`scripts/verify-psbt`); those verifier lockfiles are deliberately **not**
consolidated into the root workspace, because a shared lockfile would let an
unrelated root dependency bump change `scripts/verify-addresses`'
resolved dependency tree and silently invalidate its address-generation
provenance digest. The separate lockfiles are the point, not an oversight —
which is why a bump has to touch all of them together instead of via a normal
`npm update`.

Renovate cannot open a passing PR for these packages (`.github/renovate.json`
gates them behind `dependencyDashboardApproval: true` instead, so they show up
on the dashboard rather than as doomed PRs). A human or agent bump goes
through `scripts/bump-funds-critical.sh <package> <version>`:

- `--dry-run` prints the plan (which manifests/lockfiles would change, whether
  the hardware-compatibility statement needs re-pinning) without touching
  anything; run it first.
- The real run edits every listed manifest's exact pin, updates each listed
  lockfile via `npm install <package>@<version> --package-lock-only` in its
  own directory (never by hand — a pre-commit hook blocks direct lockfile
  edits), asserts the lockfile diff touched only that package's entries,
  re-pins `config/ci-toolchain-lock.json`, re-pins
  `docs/reference/generated/hardware-wallet-compatibility.{json,md}` when the
  package is in `config/signing-dependency-scope.json`, and finally runs
  `npm run check:supply-chain-locks`.
- It never runs Docker and never regenerates verification vectors — those
  stay manual, because they require live Bitcoin Core containers and a
  byte-identical proof a script should not wave through unsupervised. The
  script's own final output lists the exact commands: regenerate address
  vectors with `npm run generate:repeatable` then `npm run verify:repeatable`
  in `scripts/verify-addresses` (Docker + 5 Bitcoin Core containers + Go +
  pinned Python image), regenerate PSBT vectors with
  `scripts/ci/run-psbt-core-subject.sh live`, update the version string in
  `scripts/verify-addresses/implementations/bitcoinjs.ts` and the version
  expectations in `tests/scripts/verifyAddressesGenerated.test.ts` /
  `verifyAddressesConsensus.test.ts` (the script greps for the old version
  literal to surface any file it did not already rewrite), and prove the
  regenerated vector data is byte-identical to the previous vectors apart from
  version labels / provenance `version` / `sourceSha256`.
- Review the upstream tarball diff (`npm pack <pkg>@<old> <pkg>@<new>` +
  `diff -r`) before trusting the new version at all.

PR #1225 (bitcoinjs-lib 7.0.1 → 7.0.2) is the worked example of the full
procedure, including the vector regeneration and byte-identical proof.
`scripts/verify-addresses/README.md` links back here for the vector side of
the process.

## Renovate preflight

Renovate pushes a `renovate/**` branch but opens its pull request only after
the branch's commit statuses are green (`prCreation: "status-success"` in
`.github/renovate.json`). The status comes from `renovate-preflight.yml`, one
validation-only job that runs the checks dependency updates have historically
failed:

- clean install, including `devEngines`;
- install-script policy and supply-chain locks;
- lockfile peer resolution;
- `npmOverridesApplied` and the hardware-compatibility lockfile pin;
- the frontend typechecks;
- the npm audit gate.

A branch that fails preflight never gets a pull request or a full CI run. It
waits, and Renovate rechecks it when it rebases the branch (when `main` moves or
the update changes). Override pins (`overrides` depType) also stay behind
dashboard approval. Their lockfile repair runs as a Renovate post-upgrade
task, allowed centrally in `security-monitoring-infra`.

A red audit gate on `main` itself is reported by the daily Security Monitor
in a dedicated "npm audit gate failing on main" issue. Fix it there first:
until then every Renovate branch fails preflight.

## Lizard Remediation PR Loop

The lizard cleanup loop now uses the same PR-first workflow as other development:

1. Start each batch from updated `main` on a short-lived branch.
2. Refactor the next highest-value complexity target with focused tests and local lizard verification.
3. Update `docs/plans/codebase-health-assessment.md`, grade history, and `tasks/todo.md` with the new warning count and verification evidence.
4. Open a PR and wait for `PR Required Checks`, `Full Test Summary`, and `Code Quality Required Checks`.
5. Merge only after required checks pass, then wait for any post-merge `Architecture` run on `main` when its paths match.
6. Rebase or recreate the next batch branch from the updated `main`.

Validated loop sample: PR #42, `chore/lizard-batch-43-final-warnings`, passed `PR Required Checks`, `Code Quality Required Checks`, Quick Frontend, Quick Backend, Quick Backend Integration Smoke, Quick E2E, Quick Test Hygiene, lizard, jscpd, gitleaks, lint, vector verification, and Docker builds before merge. `Full Test Summary` appeared as skipped/success on the PR. After merge, the push-to-`main` backstop passed `Full Test Summary`, full backend, full frontend, full gateway, full E2E, full build, install tests, release, and dev image builds; the lizard loop ended at 0 warnings.

Operational note: `Test Suite` no longer runs on push to `main`, so its scheduled run no longer shares a concurrency group with a push backstop (the contention seen during PR #18 validation cannot recur).

## CI Tiers

### Tier 0 - Local Loop

Run focused commands before pushing:

- Frontend/UI: `npm run typecheck:app`, `npm run typecheck:tests`, `npm run typecheck:all`, and focused `npm run test:run -- ...`.
- Backend: `cd server && npm run typecheck:tests` and focused `npx vitest run ...`.
- Gateway: `cd gateway && npm run test:run` or focused gateway tests.
- Docker/install: relevant `tests/install/*` scripts when practical.

Before opening or updating a PR, run the full local gate for the touched package
so Forgejo Actions is a protection layer, not the first place basic package
coverage/build failures are discovered:

- Gateway changes: `cd gateway && npm run test:coverage && npm run build`.
- LLM egress proxy changes: `npm --prefix llm-egress-proxy run build` plus `npm run test:run -- tests/llm-egress-proxy`.
- Server security, Bitcoin, auth, access-control, or shared-service changes: focused tests, `npm run typecheck:server:tests`, and the broader changed-server test gate when paths are critical.
- Frontend changes: strict app/test typechecks plus the relevant coverage command for the changed surface.

Push once per batch after the relevant local gate is green, then let the Forgejo
PR checks run once. If CI finds a reproducible local gap, add that command to
this Tier 0 checklist before retrying.

### Expensive failure and rerun control

An expensive failure starts a stop-and-discriminate boundary. Before another
attempt, record the exact 40-character commit SHA, workflow run and job IDs, a
short redacted failure signature, a concrete new hypothesis, and the result of a
bounded cheap discriminator. A differently worded retrigger without new evidence
does not satisfy this rule. Confirm any resource-owning predecessor and its signed
cleanup receipt are terminal before pushing or rerunning work on the same host.

Repository-owned retry wrappers are mechanically tested: test execution may only
retry after its dedicated classifier identifies a documented infrastructure
signature, while generic retries remain for idempotent setup/build boundaries.
This cannot enforce operator actions in Forgejo; UI/API reruns remain procedural
and must carry the same evidence.

The authenticated Forgejo 17.0.1 schema was rechecked on 2026-11-16. Under
`/api/v1/repos/{owner}/{repo}/actions`, it exposes run listing/detail, artifacts,
jobs, logs, and run cancellation, and two rerun routes that the 16.0.3 schema
(checked 2026-09-08) did not have:

- `actions/runs/{run_id}/rerun` reruns the whole workflow, like the instance UI
  control observed during incident recovery.
- `actions/jobs/{job_id}/rerun` reruns one completed job and its dependent jobs.

The job route was used once, on PR #1526 (2026-11-17, job 295840
`verify-trezor-emulator` in run 24047): the failed job and its dependent
`summary` job reran as attempt 2 on the same SHA, and the required
`Verify Bitcoin Vectors / summary` status moved from failure to success. The run
route has not been exercised on this repository, so its behavior here is
unverified. When a rerun is justified, first verify the same immutable SHA and
inputs, wait for the superseded run's resource-owning jobs and cleanup receipts
to become terminal, and require the new aggregate job as well as the formerly
failed child. After a single-job rerun, confirm that the aggregate job reran on
the same SHA; do not assume it. `verify-vectors.yml` exposes no single-emulator
workflow-dispatch input, so dispatch is not a targeted emulator retry. Do not use
an undocumented endpoint, broad dispatch, or required-check bypass as a
substitute.

`scripts/ci/report-commit-workflows.sh` provides a read-only, fail-closed status
snapshot for one exact 40-character SHA. The caller supplies an event-specific
manifest of `workflow_id` values and required aggregate job names; path-triggered
events must not share an assumed universal manifest. The reporter validates two
identical, bounded, fully paginated run snapshots, exact run details, and two
identical latest-attempt job snapshots. The newest run ID for a duplicated
workflow dominates older runs, while Forgejo's job `attempt` identifies a UI
rerun within the same run. Every returned row must match the requested
`commit_sha` and event. Required aggregates must be terminal `success`; absent,
skipped, failed, unstable, oversized, or unavailable evidence returns nonzero.
`progress: not_measured` means exactly that and never upgrades a running or
unknown state.

The reporter must run inside the cleanup coordinator because its bounded API
responses use registered owner-only staging. The coordinator retires that
staging and emits its own signed receipt. Reporter output is operational
observation, not permission to merge or rerun; protected aggregate checks remain
authoritative.

### Tier 1 - PR Feedback And Full Gate

The PR quick lane and path-aware full lane start concurrently after changed-file
classification. Both lanes are part of the required pre-merge contract, but the
quick lane is feedback rather than a prerequisite for starting exhaustive work.

`Test Suite` runs changed-file detection (including test hygiene directly on
changed test files via `scripts/test-hygiene.mjs`, requiring no dependency
install) and then conditionally runs:

- Critical mutation configuration sanity for critical Bitcoin/auth/access-control
  paths. The full lane owns the single exhaustive pre-merge mutation execution.
- Frontend, backend, gateway, LLM egress proxy, browser-flow, and render changes
  rely directly on their path-aware full jobs, which start immediately after
  classification without duplicate quick-lane copies.

`PR Required Checks` fails if `Detect Changed Files`, `Quick Critical Mutation
Configuration`, or `Full Test Summary` fails, and allows skipped path-conditional
children.

`Code Quality` packs its static-analysis and lint checks (`gitleaks`,
`lint`, `semgrep-sast`, `lizard`, `jscpd`, `large-file-classification`, and
`lifecycle-callsites`) into one `static-analysis` job (`Static analysis & lint`)
whose independent tracks run concurrently via
`scripts/ci/run-quality-static-analysis.sh`, packs lockfile peer resolution,
npm audit/deprecations, and workflow policy guards (`actionlint` + action
runtime check) into one `policy-and-audit` job (`Policy & dependency audit`),
and runs its `ci-classifier-tests` Node and Bash suites concurrently
(`SANCTUARY_PARALLEL_SUITES_JOBS=10` via `scripts/ci/run-parallel-suites.sh`,
keeping the shared runner default at 6 for Docker-heavy install unit lanes).
`Code Quality Required Checks` fails if `static-analysis`, `policy-and-audit`
(when in scope), any in-scope sub-check, or `ci-classifier-tests` fails.

Workspace `node_modules` caching (`workspace-node-modules-v4` in
`.github/actions/setup-server-deps`, `.github/workflows/architecture.yml`, and
`full-llm-egress-proxy-tests`) keys on `.nvmrc` and `package-lock.json` alone
(exact keys, no prefix `restore-keys`) so script-only `package.json` edits stay
warm. Every cache-producing install writes a canonical post-install stamp
(`node_modules/.sanctuary-manifest-sync.json` capturing `allowScripts`,
`overrides`, and `devEngines`) via `scripts/ci/check-workspace-dep-sync.mjs
--write-stamp`, and every cache hit runs `--require-stamp` to verify both
lockfile-tracked fields (`name`, dependency maps, `bundledDependencies`,
`engines`, `workspaces`) and the stamp fail-closed before skipping `npm ci`
(also invalidating `server-prisma-v4` on drift). `Architecture` runs on
`ubuntu-22.04`, clears stale gitignored `node_modules` trees before cache
restore on its `clean: false` checkout, consumes `workspace-node-modules-v4`
read-only via deep copies (`cp -a`), and caches `docs/site/node_modules`
(`docs-site-node-modules-v1`); `full-llm-egress-proxy-tests` caches
`llm-egress-proxy/node_modules` (`llm-egress-proxy-node-modules-v1`).

The CI lizard job scans `.js`, `.ts` and `.tsx` (lizard's `typescript` language does not include `.tsx`, so `-l tsx` is passed explicitly) and gates a measured CI-scope baseline of 86 warnings. That prevents new complexity regressions while the broader remediation loop continues ratcheting down the full lizard backlog. Lower `LIZARD_WARNING_BASELINE` whenever the CI-scope warning count is reduced; `tests/ci/quality-lizard-bootstrap.test.sh` keeps the workflow value and the `scripts/quality.sh` default identical.

The `Architecture` workflow classifies its changed paths into independent core
architecture and Docusaurus validation groups. Source, architecture-script,
boundary-policy, and generated-architecture changes skip docs-site install and
build work. Published documentation and docs-site implementation changes skip
application-workspace install, boundary scans, and graph regeneration. Changes
under `docs/architecture/` and per-service `ARCHITECTURE.md` files intentionally
run both because they are architecture evidence and published site input.

### Tier 2 - Main Confidence Backstop

Pushes to `main` do not re-run the heavy lanes (CI speed-up plan section 6,
option 2, 2026-09-30). Every PR merges by squash under
`block_on_outdated_branch: true`, so the tree that lands on `main` is exactly
the tree its green PR run proved. Before this change, 106 of 106 sampled main
pushes repeated an already-green PR tree, which cost about 29% of workflow
time and competed with the next PR in the serial merge queue.

| Workflow | Push to `main` | What proves `main` |
| --- | --- | --- |
| `Architecture` | runs (path-gated) | its push run; generated graphs can go stale only on `main` |
| `Code Quality` | no (`forgejo-mq/**` still runs) | the PR/merge-queue run, plus the Monday full run |
| `Test Suite` | no (`forgejo-mq/**` still runs) | the PR/merge-queue run, plus the nightly exhaustive run (07:00 UTC) |
| `Verify Bitcoin Vectors` | no (`forgejo-mq/**` still runs) | the PR/merge-queue run (full mutation proofs on `forgejo-mq/**`), plus the Sunday full run |
| `Validate Docker Images` | no | the PR run (it never publishes) |
| `Install Tests` | no (prerelease tags still run it) | the PR run, the nightly unit run, and the release-candidate nightly Fresh Install E2E |

Inside a scheduled job `github.event_name` is `schedule`, so the classifiers
select the exhaustive scan. Only the runs API reports scheduled runs as
`event: push` (with `trigger_event: schedule`). `tests/ci/check-workflow-composition.test.sh`
fails if `Test Suite`, `Code Quality`, `Verify Bitcoin Vectors`,
`Validate Docker Images` or `Install Tests` regains a trigger that fires on a
push to `main`.

`Test Suite` full lane runs on pull requests, schedule, and manual dispatch.
Pull requests classify changed paths and run only the relevant full lanes.
Schedule and manual dispatch set `full_scan=true` and remain exhaustive.

Markdown and MDX files are docs-only for the test classifiers, including package-local docs under `server/`, `gateway/`, `llm-egress-proxy/`, and `tests/install/`. A docs-only change may still get required aggregate/no-op checks on PRs, but it must not start source tests, DB-backed tests, E2E lanes, install tests, or image builds.

Two kinds of documentation are not plain docs. A doc listed in `config/wallet-safety-critical-paths.json` forces a `Test Suite` full scan and runs `verify-vectors.yml`. A doc listed in `config/hardware-emulator-source-inventory.json` runs `verify-vectors.yml` only, because the emulator proofs that hash it live there; it stays docs-only for `Test Suite`.

- Full backend typecheck for backend changes, test-workflow changes, or exhaustive runs. This job does not start Postgres or run migrations.
- Full backend unit coverage for backend changes, test-workflow changes, or exhaustive runs. Four logical shards run as concurrent processes after one checkout/install in one job (`scripts/ci/backend-coverage-shards.sh`; each keeps its single-worker contract), which then merges their four blob reports and runs the coverage threshold once (`scripts/ci/backend-coverage-merge.sh`) while continuing to publish `backend-coverage`.
- Full backend integration tests for integration-sensitive backend changes, test-workflow changes, or exhaustive runs. Integration-sensitive paths include API routes, middleware, repositories, Prisma migrations, worker/queue infrastructure, package/config files, and integration tests. The job provisions digest-pinned Postgres and Redis services. Each Redis health check installs a job-unique password; the resolver prefers a runner-assigned published port and, when Forgejo omits it, authenticates every concrete service-alias IP and accepts exactly one. With `SANCTUARY_REQUIRE_REDIS_INTEGRATION=true`, the four Redis worker suites fail during test collection if Redis evidence is unavailable instead of silently skipping. Clearly unit-scoped backend helpers skip the DB-backed integration groups on merge/main but still run backend typecheck and unit coverage.
- `Full Test Summary` resolves the backend, frontend and critical-mutation aggregate results itself (its "Resolve lane results" step, with the rules the former `Full Backend Tests`, `Full Frontend Tests` and `Full Critical Mutation Gate` jobs applied), and it merges and gates the critical mutation shard reports. Branch protection still depends only on `Full Test Summary` and `PR Required Checks`, never on path-conditional leaf jobs. The separate aggregate jobs were removed because each waited for a runner slot in series (`tasks/ci-speedup-analysis-2026-10-05.md`).
- Full frontend app typecheck, test typecheck, and threshold-enforced coverage for frontend changes, test-workflow changes, or exhaustive runs. The three typecheck commands run as separately timed steps after one checkout/install. The six logical coverage shards run as concurrent processes after one checkout/install in the coverage job (`scripts/ci/frontend-coverage-shards.sh`; each keeps its single-worker contract), which then combines their blob reports, generates the normal `coverage/` output, and enforces the existing thresholds once. They stay in one job because separate matrix jobs lost the saving to runner queueing (PR #884).
- Full gateway coverage for gateway changes, test-workflow changes, or exhaustive runs.
- Full LLM egress proxy build plus `tests/llm-egress-proxy` for LLM egress proxy changes, test-workflow changes, or exhaustive runs.
- Critical mutation gate (four balanced Stryker shards in `server/scripts/mutation/shards.mjs`) for critical mutation paths, for full-scan triggers the gate can read, and for scheduled and manual runs. The classifier decides this over the whole diff and emits `critical_mutation_required` plus a fail-closed JSON shard array `critical_mutation_shards` (`scripts/ci/classify-critical-mutation-shards.mjs`, derived from `server/scripts/mutation/shards.mjs` and runtime import closures). On `pull_request` events with a clean diff touching only mapped critical files, only the impacted shards run, `merge-shard-reports.mjs` verifies that every expected shard report is present, and `check-critical-mutation-gate.mjs` logs scoped vs full mode while enforcing the baseline floor per shard and in aggregate; non-`pull_request` events (`forgejo-mq/**` pushes, `merge_group`, `schedule`, `workflow_dispatch`), `full_scan`, `test_suite_changed`, `shared_changed`, global mutation triggers, unmapped critical files, deleted server files, and unresolved imports all fail closed to `[1,2,3,4]`. A full-scan trigger skips the gate only when it is named in `is_mutation_irrelevant_full_scan_trigger_file` (`scripts/ci/classify-files-lib.sh`): other packages' manifests and configs, lint and scanner configuration, and the integration-database and Playwright helpers. Anything not named there still runs the gate, including root and server manifests and lockfiles, the shared TypeScript, Vitest and Stryker configs, `test.yml`, the composite actions, and `.github/ci-performance-budget.json`. `tests/ci/classify-test-changes.test.sh` walks what the mutation jobs execute and fails if any of it is on the list. Before this split, 21 of 26 PR mutation runs between 2026-11-04 and 2026-11-17 came from the full-scan flag alone (`tasks/ci-openclaw-playbook-review-2026-11-17.md`). The critical mutation gate runs non-incrementally, so a change to a killing test is re-proved (D-12.C3).
- Full browser-flow Playwright E2E for any change to the frontend runtime tree (`src/` entry points, components, hooks, contexts, providers, themes, utils, services, types, API clients and public assets), `shared/`, the root package files, server API/route/auth-middleware paths, non-render E2E paths (plus the render harness file that `network-sync-toggle-dark.spec.ts` imports), test-workflow changes, or exhaustive runs. Every browser spec boots `src/main.tsx` and drives flows through hash routes, so `tests/ci/browserSmokeInputsClassified.test.ts` derives the covered set from the app's and the browser specs' import closure and fails if a reachable runtime file does not select the lane. After migrating the isolated test database, the lane reconciles guarded, idempotent auth and wallet fixtures so login, 2FA-prompt, logout, and wallet list-to-detail behavior execute without conditional skips. Changes to that seeder are themselves browser-smoke inputs. This lane starts from path classification instead of waiting behind full coverage lanes, but keeps its deterministic spec groups serialized inside one E2E lock until an isolated-runner rehearsal proves browser fan-out is stable.
- Full render-regression Playwright E2E for any change to the same frontend runtime tree as the browser-flow lane (`src/` entry points, app, API clients, components, hooks, contexts, providers, themes, utils, services, types and public assets), `shared/`, the root package files, the render harness and the shared e2e files it imports, render snapshots, test-workflow changes, or exhaustive runs. The render spec drives the built app (`vite preview` in CI) against a mocked API, so API clients and services execute in it too; `tests/ci/renderHarnessInputsClassified.test.ts` derives the covered set from the import closure of the harness, `src/main.tsx` and `src/App.tsx`, and fails if a reachable file does not select the lane. Server, browser-only fixture and non-render spec changes do not select it. This lane is frontend-only and does not start backend services. It runs six Playwright workers on Desktop Chromium (`--project=chromium`, matching the 6 concurrent Chromium contexts used by `full-browser-e2e-tests` inside the 4 vCPU / 4 GiB / 512 PID / 512 MiB `/dev/shm` sandbox container, where three workers after dropping `mobile-chrome` showed `nr_throttled=0`: route-level checks run at 1280x720 plus explicit 1920x1080 and 390x844 viewport specs, and the visual consistency, contrast, and drawer suites sweep desktop `1440` and narrow mobile `640`/`390`/`320` viewports explicitly without duplicating them on `mobile-chrome` at 2.75x DPR; it uses deterministic finite-animation settles rather than fixed sleeps and keeps diagnostic `<main>` screenshots opt-in via `SANCTUARY_RENDER_CAPTURE_DIAGNOSTICS=1`). (Earlier on 2026-11-17, before `mobile-chrome` duplication and fixed sleeps were removed in PR #1546, a fourth worker had given no gain at 1,076 s against 1,032-1,104 s on three workers — PR #1521, `tasks/ci-openclaw-playbook-review-2026-11-17.md` section 9.) It starts from path classification beside the browser-flow lane rather than after it; the browser and render lanes each run in their own job container, so the former ordering only lengthened the frontend critical path.
- E2E-only changes run the relevant browser/render E2E lanes without also running backend integration, backend unit coverage, or frontend unit coverage. Backend/frontend source changes still trigger their source lanes independently, and test-workflow changes still run the broad full lane.
- Full frontend/backend build check for package, build config, Docker/image entrypoint, Prisma, test-workflow, or exhaustive runs. It also starts from path classification instead of waiting behind coverage. Typecheck and coverage remain the primary source-level compile gate for ordinary frontend/backend source changes.
- `Full Test Summary` aggregate, which fails if any required full-lane child fails.

The required browser evidence contract is Desktop Chromium. CI installs and
runs Chromium only. The Firefox, WebKit, and mobile projects in Playwright
configuration are developer-facing compatibility aids, not release evidence.
General UI support documentation may describe additional browsers, while
hardware-wallet flows remain limited by each browser's WebUSB, WebHID, and
WebSerial support; neither claim should be inferred from a green Chromium lane.

Coverage remains a deliberately mixed, non-decreasing policy rather than one
global percentage. This review retains every current threshold:

| Package/scope | Branches | Functions | Lines | Statements |
| --- | ---: | ---: | ---: | ---: |
| Frontend | 100% | 100% | 100% | 100% |
| Backend unit scope | 100% | 100% | 100% | 100% |
| Gateway | 100% | 98% | 100% | 100% |
| LLM egress proxy | 69% | 90% | 81% | 78% |

Thresholds must not be lowered merely to reduce validation time. A later change
requires mutation and escaped-defect evidence, a named replacement invariant,
and a non-decreasing ratchet for any scope that is not held at 100%.

The PR run proves the exact tree that lands on `main`; scheduled and manual
runs provide periodic exhaustive proof of `main` itself.

`Architecture` uses the same trigger paths for PR and `main` events. A merge
therefore receives the same specialized backstop that validated its source
branch, while unrelated main pushes do not consume an architecture runner.

### Tier 3 - Scheduled Deep Validation

Scheduled or manual validation is for expensive and environment-sensitive checks:

- Full multi-browser Playwright matrix if it is added beyond the current Chromium CI lane.
- Broad mutation testing.
- Bitcoin vector verification/regeneration.
- Docker install/upgrade suites outside release flow.
- Ops smoke proofs.
- Performance and scale benchmarks.

Promote a scheduled check into the PR quick gate only when escaped defects show that waiting until nightly is too late.

### Tier 4 - Release Gate

Release validation separates fast preflight evidence from canonical blocking
install evidence, and never publishes from CI:

- `Install Tests` validates fresh install, install script flow, container health, auth flow, and upgrade on release-critical paths.
- Pull-request and main-branch install tests are scoped by `tests/install/utils/classify-install-scope.sh`: unit-only, installer, compose/docker, auth-flow, upgrade-baseline, upgrade, or release-critical. Container-health and auth-flow reuse one stack when both are relevant. Prisma/migration-only changes run the baseline upgrade matrix, while upgrade harness/fixture changes, release tags, install workflow edits, and manual release-critical/all/upgrade runs include both baseline and extended upgrade fixtures. The scheduled drift check is deliberately unit-only; release tags remain the periodic full install/upgrade owner. Install Markdown/MDX changes are docs-only and should not run install tests.
- `Validate Docker Images` is scoped by
  `scripts/ci/classify-docker-build-images.sh`. Frontend-only inputs build only
  the frontend image, backend-only inputs build only the backend image, and
  shared image inputs build both. Every build uses `push: false`.
- `Release Candidate Validation` resolves one immutable candidate SHA and runs unit, hardware-compatibility, and fresh-install preflight checks. Its stable `Validation Summary` explicitly leaves release approval pending. It also runs as smoke on pull requests that touch the release surface (the exact install/release CI scripts and composite actions used by `install-test.yml`/`release-candidate.yml`, `scripts/ownership/**`, `tests/install/**`, `release-candidate.yml`, Dockerfiles, compose files, `start.sh`, `install.sh`, `scripts/setup.sh`, `scripts/reconcile-postgres-password.sh`, `scripts/create-upgrade-backup.sh`, `uninstall.sh`, `scripts/secrets/**`, `scripts/lib/**`, `server/scripts/migrate.sh`), validating the exact PR head commit so release-lane regressions surface before merge instead of one per RC (issue 1020) without firing on unrelated CI helper or test-workflow edits. The same narrowed release-surface PR smoke widens `install-test.yml`'s `install-stack-smoke` and baseline-upgrade lanes (single `latest-stable` source ref, no extended fixtures): `tests/install/utils/classify-install-scope.sh`'s `enable_pr_release_surface_smoke` carve-out enables them for any PR touching that path set, without duplicating the fresh-install/install-script E2E that `Release Candidate Validation`'s own PR run already covers same-commit.
- `Release Candidate Validation` also runs nightly (03:07 UTC, clear of `Install Tests`' 10:17 UTC unit-only heartbeat and `Test Suite`'s 07:00 UTC schedule) against `main`'s current head, so ownership/release-lane drift on `main` is found within a day instead of at release time (issue 1020 item 4). The idle-fleet gate is the same bounded `e2e` runner-lock wait every lane already uses (`scripts/ci/with-runner-lock.sh`, `SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS` below each job's `timeout-minutes`): a nightly run that lands on a busy fleet waits its turn and fails fast with a named diagnostic rather than needing a dedicated capacity check. Its concurrency group is ref-scoped (`sanctuary-release-candidate-refs/heads/main`), distinct from every tag group and every PR group, so it can never cancel or be cancelled by a tag validation.
- The RC fresh-install lane also observes high/critical CVEs in exactly the four
  candidate-built application images. It verifies candidate and image-lock OCI
  labels, discovers and verifies the daemon-host socket bind source on
  containerized rootless runners, scans immutable image IDs with digest-pinned
  Trivy, and retains JSON evidence for 90 days. This observer is nonblocking and
  reports `observed`, `partial`, or `unavailable`; it is not release approval and is not consumed by
  `Validation Summary`. Consider a blocking policy only after at least 95% report
  availability and an owned remediation baseline; roll the observer back if its
  p95 RC overhead exceeds 60 seconds or scanner/DB failures become persistent.
- Release-tag `Install Tests` owns the blocking same-commit install, health, auth, and upgrade evidence and remains the final Forgejo release gate.
- The trusted operator release command owns GitHub tag reconciliation and
  matching GitHub/Forgejo Release objects.

Release/tag validation workflows must not use broad cancellation rules. A
superseded PR run can be canceled; an immutable tag validation run should not be
canceled unless an operator does so intentionally.

## Emergency Hotfix Process

Use this only when production or release infrastructure is blocked and waiting for the normal PR process would cause more risk than bypassing it.

1. Temporarily bypass Forgejo branch protection as an administrator.
2. Make the smallest safe fix.
3. Run the focused local command that covers the failure mode.
4. Push the hotfix, wait for `Architecture` when its paths match, and dispatch `test.yml`, `quality.yml`, `verify-vectors.yml`, `docker-build.yml` and `install-test.yml` on `main` (`workflow_dispatch`) and wait for them too. A direct push never had a PR/merge-queue run, and those five no longer run on push to `main`.
5. Open a follow-up PR that documents the bypass, adds missing regression coverage if needed, and updates `tasks/lessons.md` if the issue was caused by a preventable process mistake.
6. Re-enable the normal branch protection state immediately.

Emergency bypasses are not a replacement for the PR workflow.

## Measurement

Track CI health by lane, not as one blended number:

- PR quick gate p50 and p90 wall time.
- Merge/main full gate p50 and p90 wall time.
- Cancellation count after force-push/rebase updates.
- Failures caught only after merge.
- Nightly/deep-check failures that should move earlier.

Use the duration helper when tuning a completed run:

```bash
FORGEJO_API_URL=https://forge.example/api/v1 \
FORGEJO_REPOSITORY=owner/sanctuary \
FORGEJO_TOKEN=... \
  bash scripts/ci/report-workflow-durations.sh <run-id>
```

The helper uses Forgejo's read-only run, job, and task APIs and prints the
longest jobs first. It resolves the database run ID to the run's exact task-ID
set, scans bounded 50-row task pages until every started job is present, and
fails rather than report a partial or still-running run as complete. The full
frontend jobs and the backend source/integration jobs also wrap their long
typecheck, coverage, and integration steps with `scripts/ci/time-command.sh`, so
use the job log timing notices to decide whether the next split should target
frontend coverage, backend integration tests, or setup overhead.

Use the timing-notice helper when a job is the tail and the setup/runtime split matters:

```bash
FORGEJO_API_URL=https://forge.example/api/v1 \
FORGEJO_REPOSITORY=owner/sanctuary \
FORGEJO_TOKEN=... \
  bash scripts/ci/report-timing-notices.sh --run <run-id> --job-filter "Full Browser E2E Tests"
```

This parses the notices emitted by `scripts/ci/time-command.sh` from matching
members of Forgejo's run-log ZIP without extracting attacker-controlled paths.
Forgejo may expose a partial archive for a still-running job, so absence from a
live run is unavailable evidence, not a zero duration. Prefer completed-run
evidence over eyeballing logs when deciding whether repeated setup, build,
migrations, or test runtime is the actual long pole.

For a compact wall-clock CSV and p50/p90 summary across runs, use the older
Forgejo-native collector:

```bash
SANCTUARY_FORGE_API_URL=https://forge.example \
SANCTUARY_FORGE_OWNER=owner \
SANCTUARY_FORGE_REPO=sanctuary \
SANCTUARY_FORGE_TOKEN=... \
  bash scripts/ci/measure-wallclock.sh --workflow test.yml --event pull_request --limit 20
```

Use the trend helper before changing a workflow shape:

```bash
FORGEJO_API_URL=https://forge.example/api/v1 \
FORGEJO_REPOSITORY=owner/sanctuary \
FORGEJO_TOKEN=... \
  bash scripts/ci/report-workflow-trends.sh --workflow test.yml --event schedule --branch main --limit 20
```

The Forgejo-native trend helper performs GET-only API calls and reports
wall-time p50/p90 for recent successful runs. It also reports runner-time and
the longest job when fixture or provider data includes job timestamps; the
current Forgejo job API does not expose those timestamps, so live reports mark
runner metrics as unavailable instead of inventing them. `Code Quality` uploads
an event-separated, non-blocking `ci-performance-report` artifact from trusted
scheduled/manual `main` runs. Keep PR, `main`, release/install, and
scheduled/manual cohorts separate; a combined average hides the cost model.
Do not shard or add setup reuse for a lane unless the p90 trend shows it remains
a real tail.

Keep coverage artifact names stable (`frontend-coverage`, `backend-coverage`)
so `Full Test Summary` remains the branch-protection aggregate. Frontend
coverage runs six concurrent Vitest shards in one job to avoid duplicate setup
and rebalance shard-4 tail skew. If it becomes the long pole again, change
parallelism only after measuring shard balance, setup overhead, runner
pressure, and merge overhead from workflow durations. The merge job uploads root-level `junit.xml`
as the separate `frontend-junit` artifact; never add it to the single-directory
`frontend-coverage` artifact, because that changes its extraction root and can
silently remove the coverage table from `Full Test Summary`.

`Full Test Summary` attempts a non-blocking checkout before invoking the local
Forgejo artifact downloader. The checkout and coverage downloads are
presentation-only and remain non-blocking; the upstream coverage gates own
threshold and artifact completeness. Single-directory artifacts extract
directly into their requested destination, so gateway coverage is read from
`gateway-results/coverage-summary.json` rather than a synthetic nested
`coverage/` directory.

Test jobs always write concise diagnostic notices into their job summaries, but
upload the verbose `ci-diagnostics-*` bundles only on failure. Browser and
render HTML reports follow the same failure-only policy. Required evidence is
different: coverage blobs and reports, mutation reports, and Playwright
`test-results` timing files continue to upload on every outcome. Do not convert
those evidence artifacts to failure-only troubleshooting data.

Each diagnostic summary also aggregates the job's local
`runner-lock: acquired/released/timeout` records into a wait/hold table before
the success-path logs disappear. It preserves incomplete and unavailable values
as `n/a`, writes `runner-lock-summary.json` beside failure diagnostics, and is
strictly observational: aggregation failure cannot change the owning job result.
The measurements are whole seconds and host-local. They must not justify lock
removal until the separately tracked workspace-clean/inode issue is resolved.

Backend integration tests now use deterministic groups in `scripts/ci/backend-integration-groups.sh`. Run the group check after adding, removing, or renaming an integration spec:

```bash
bash scripts/ci/backend-integration-groups.sh --check
```

`Full Backend Integration Tests` keeps the single Postgres and single Redis service containers (avoiding multi-container service OOMs) and runs all non-destructive groups across two concurrent Vitest shards via `scripts/ci/backend-integration-shards.sh` (configurable via `SANCTUARY_BACKEND_INTEGRATION_SHARDS`, default `2`). Each shard runs against its own database on the shared Postgres instance (`sanctuary_test_shard_1` and `sanctuary_test_shard_2`, created via `scripts/ci/check-integration-db.mjs ensure-db` and migrated with `scripts/ci/prepare-integration-db.sh`) and its own Redis logical database (`/1` and `/2`), followed by `ops-destructive` against the base `sanctuary_test` database and Redis DB `/0`.

Full browser-flow E2E uses deterministic spec groups in `scripts/ci/browser-e2e-groups.sh`. The groups run inside one job because Forgejo browser matrix children have failed before checkout on the shared runner pool. Revisit browser job fan-out only after an isolated-runner rehearsal proves checkout, Docker services, Playwright cache, and artifact upload are stable. Run the group check after adding, removing, or renaming a top-level browser spec:

```bash
bash scripts/ci/browser-e2e-groups.sh --check
```

`Full Browser E2E` runs the same check in `scripts/ci/run-browser-e2e-subject.sh` before it starts the backend, so an unassigned spec fails the lane instead of being skipped. Every top-level spec change selects that lane; a spec-only change does not select `CI classifier tests`.

To avoid repeating preview-server and sandbox-container bootstrap eight times per run, `scripts/ci/run-browser-e2e-subject.sh` starts one shared Vite preview server (registered with `scripts/ci/registered-collector-process.sh` as `browser-e2e-preview`, alongside `browser-e2e-backend`, with `SANCTUARY_PLAYWRIGHT_EXTERNAL_WEBSERVER=1` disabling Playwright's per-group `webServer`) and wraps the group runner (`--run-groups`) inside one outer `scripts/ci/run-sandboxed-playwright.mjs` container. Each group reuses that loopback WebSocket endpoint (`SANCTUARY_PLAYWRIGHT_WS_ENDPOINT`) under the existing fixed container limits (4 GiB RAM, 4 vCPU, 512 PIDs, 512 MiB `/dev/shm`), keeping both `--project=chromium` and `--project=mobile-chrome` and the `120s / 240s` per-group budgets intact. The two live-backend specs (`auth.spec.ts` and `wallet.spec.ts`) are isolated in `auth-wallet-live` and run alone (`--workers=1`, as is any spec referencing `BROWSER_E2E_FIXTURES`), while the seven route-mocked groups run heaviest-first with bounded group concurrency (`SANCTUARY_BROWSER_E2E_GROUP_CONCURRENCY`, default `2`) at `--workers=3` each (`SANCTUARY_BROWSER_E2E_WORKERS`, default `3`, giving 6 active Chromium contexts). Each group writes to isolated per-group `PLAYWRIGHT_OUTPUT_DIR` (`test-results/<group>`), `PLAYWRIGHT_HTML_REPORT` (`playwright-report/<group>`), `PLAYWRIGHT_JUNIT_OUTPUT_FILE`, and `PLAYWRIGHT_TIMING_OUTPUT_DIR` paths so overlapping Playwright processes never clobber one another's artifacts, and parent-only checkpoint appends preserve crash-resume semantics.

Playwright runs also emit per-spec timing files under the existing `test-results/` artifact directory: `playwright-timing.json` for machine-readable history and `playwright-timing.md` for quick review. `Full Browser E2E` isolates each group's Playwright output under `test-results/<group>/` (so Playwright clears only that group's directory instead of the shared `test-results/` root) and writes each group's timing to `.tmp/ci-timing/browser/<group>/`, uploading it on every run as `playwright-timing-browser`. The quick and full E2E jobs also wrap dependency install, Playwright browser install, frontend build, backend setup/build, and the Playwright command itself with `scripts/ci/time-command.sh`. Use those notices to separate setup cost from spec runtime before changing group membership, browser count, retries, or shared setup.

As of the 2026-04-30 review, recent `main` Test Suite push runs show browser-flow jobs as the recurring wall-time tail when full browser E2E runs. A sampled wallet-experience job spent about 79 seconds in timed dependency/build/backend setup notices and 67 seconds in Playwright runtime, with the remaining time in hosted-runner service startup, checkout, cache, server readiness, and artifact overhead. That means setup reuse is worth continuing to measure, but a shared build artifact or prebuilt test image is not yet justified without proving upload/download or image-build overhead is lower than the duplicated setup it replaces.

Backend integration jobs are currently not the merge-gate tail on recent `main` runs. The workflow now times dependency install, shared schema linking, Prisma generation, migrations, and the grouped Vitest command separately so another integration split can be justified from setup/runtime evidence rather than group duration alone.

Install workflow push runs currently tail on `Install Stack Smoke` or baseline upgrade lanes, depending on the path scope. Fresh install, install-script E2E, stack startup, stack subtests, and upgrade lanes now emit timing notices. The baseline and extended-fixture upgrade jobs become eligible together after their shared install prerequisites complete. Two `docker-socket` hosts can therefore run them concurrently, while the host-local `e2e` lock still limits each host to one active fixture and the `Upgrade Extended` relay still waits for both suites. Use the runner-lock wait/hold notices to measure whether this cross-host overlap lowers wall time before widening concurrency elsewhere.

### CI Timing Review Checkpoint

After 10-20 successful Forgejo PR or `main` runs with the E2E timing notices
enabled, review the latest `test.yml` trend sample and the slowest completed runs
before making another workflow-shape change.

- If dependency install or frontend build dominates E2E wall time, evaluate shared build artifacts, dependency-cache tuning, or moving repeated setup out of the browser matrix.
- If Playwright browser install dominates, tune browser cache keys, restore behavior, or install scope before changing test grouping.
- If backend setup, Prisma generation, migrations, or backend build dominates full browser E2E jobs, optimize backend setup reuse before adding more E2E shards.
- If Playwright runtime dominates after setup is accounted for, rebalance `scripts/ci/browser-e2e-groups.sh` or split the slowest spec group.
- Do not add another shard, shared artifact job, or cache layer unless the p90 trend shows the target remains a real tail across multiple runs.

When adding any new expensive CI trigger, add or update a classifier test in the same change so the path policy stays executable instead of living only in workflow comments.

Initial targets:

- Gateway-only PRs: under 3 minutes p50.
- Frontend/backend PRs without E2E-heavy changes: under 8 minutes p50.
- Merge/main full gate: under 15 minutes p50.

### Playwright version and follow-up capability inventory

`@playwright/test` is pinned to `1.65.1`. Playwright's bundled Chromium does
not meet Sanctuary's minimum browser floor, so `config/browser-toolchain.json`
independently pins Chrome for Testing `158.0.8127.36`, its minimum accepted
version `156.0.8078.73`, and the archive SHA-256. Browser and mobile-Chrome
projects use that executable explicitly. The CI image verifies and bakes the
same archive; `scripts/ci/install-playwright-chromium.sh` installs the same
verified archive into a versioned user cache when run outside that image.
The image and installer provision Playwright's FFmpeg separately so video
artifacts do not depend on installing the old bundled browser.

The following are **not implemented in this PR** — a follow-up list of
capabilities the 1.50-1.63 range adds that this suite could adopt:

- **Clock API** (`page.clock`) — deterministic time control (`install`,
  `pauseAt`, `fastForward`) for time-based UI assertions instead of mocking
  `Date`/timers by hand.
- **Aria snapshots** (`toMatchAriaSnapshot()`) — YAML-backed accessibility-tree
  snapshots; could replace some brittle role/name locator chains in
  `render-regression`.
- **`test.step()` improvements** — per-step timeouts, `test.step.skip()`, and
  `TestStepInfo.attach()` for richer step-level diagnostics in the longer
  flow specs (`user-journeys.spec.ts`, `send-transaction-flow.spec.ts`).
- **`locator.filter({ visible: true })`** — filters by visibility without a
  separate assertion.
- **`expect(locator).toContainClass()`** — a dedicated class-membership
  assertion instead of manual class-string checks.
- **`locator.describe()`** — human-readable step descriptions in the trace
  viewer for custom locator chains.
- **Accessibility assertions** (`toHaveAccessibleName()`,
  `toHaveAccessibleDescription()`, `toHaveRole()`) — could tighten the
  `accessibility.spec.ts` checks.
- **Screencast API** — recording, action annotations, and frame capture
  beyond the existing `video: 'on-first-retry'` option.
- **WebAuthn Credentials API** (`browserContext.credentials`) — relevant if
  passkey/WebAuthn flows are ever added.
- **WebStorage API** (`page.localStorage`/`page.sessionStorage`) — direct
  storage assertions without `page.evaluate()`, useful for the
  `settings-persistence.spec.ts` and theme-persistence checks.
- **HAR recording as a first-class API** (`tracing.startHar()`).
- **Isolated retries** (`retryStrategy: 'isolated'`) — reruns a failing test
  in a clean environment, which could reduce cross-test leakage as a source
  of flake.
- **Test locks** — serialize tests that share a named lock, useful for specs
  that mutate shared/mocked global state.
- **HTML report timeline/"speedboard" improvements** — per-test and per-step
  duration waterfalls in `playwright-report/`, useful input for the CI Timing
  Review Checkpoint above.
- **`page.consoleMessages()`/`pageErrors()`/`requests()`** — simpler
  structured access than manual event-listener wiring; could simplify
  `renderRegressionHarness.ts`'s `setupRenderRegressionErrorChecks()`.

Also worth a follow-up: a prebuilt Playwright runner image. `runner-infra`
already publishes one for another repo (label `playwright-1.61.1`, version
keyed off that repo's `playwright-core` lockfile pin), which is why Sanctuary
cannot simply adopt it: the version would follow the other repo. The decision
is to build a dedicated `sanctuary-ci-playwright` image whose version is read
from Sanctuary's own lockfile, so this bump and any later one flow into it
automatically. That is tracked separately (Dockerfile under
`scripts/ci/images/`, image definition and host labels in `runner-infra`,
then the two e2e jobs switch `runs-on`); until it lands, the e2e jobs keep
installing Chromium per run.

## Diagnostic harness for Docker-backed install jobs

Release tags use distinct workflow-level concurrency groups for
`install-test.yml` and `release-candidate.yml`, and each install release tag is
also isolated from scheduled and `main` install runs. GitHub-style concurrency
keeps only one pending run per group; sharing a group caused all three v0.8.58
release-candidate validations to be replaced before their jobs started. The
Docker-backed jobs use run-scoped projects and ports on the DIND runner so the
two workflows can coexist without coupling their pending slots.

Docker-backed install and release jobs require the organization's
`docker-socket` runner label. It means "runner that can expose a mountable
Docker API socket for the production `docker-proxy` service" — a capability,
not a host. Both runners carry it, so these lanes schedule on either.

It replaced `x300-canary`, which pinned twelve jobs to a single host and made
that host a single point of failure for the release gate. The pin existed
because the fleet ran Docker-in-Docker there; the fleet now runs rootless
Podman on every runner, and Podman's Docker-compatible API socket under
`$XDG_RUNTIME_DIR/podman/` satisfies the same contract. Verified end to end by
the canary in `.github/workflows/podman-socket-canary.yml`, which exercises the
socket mount, `tecnativa/docker-socket-proxy` against the compat API, published
ports, volume uid mapping, and healthcheck execution.

Two engine differences these lanes depend on, both handled in-tree:

- published ports resolve via `host.containers.internal`, not loopback, so
  container detection checks `/run/.containerenv` as well as `/.dockerenv`
- a healthcheck embedding shell syntax must use `CMD-SHELL`; the
  `["CMD","sh","-c",<script>]` form arrives truncated and never runs

### Runner fleet and build paths

The three `docker-socket` hosts, `x300`, `kumo` (capacity 3 each) and `sora`
(capacity 1), are provisioned from the same runner-infra bootstrap: rootless
Podman 5.4 behind the compat socket, the crun OCI runtime, and buildx. None
runs Docker Engine. The one build-relevant difference is that kumo's profile
exports `DOCKER_BUILDKIT=0` for another repository's workflows, so on kumo
`docker compose build` goes through Podman's native (Buildah) builder while on
x300 and sora it goes through BuildKit. The preflight diagnostic's `docker info`
"Name:" line and `docker buildx ls` say which host and builder a job used.

The native builder behaves differently in ways only image-inspecting lanes
notice (verified against Podman 5.4.2; runner-infra documents the same list
under its `DOCKER_BUILDKIT` guidance):

- A fully cached rebuild still commits a **new image ID**, because build labels
  are applied at commit; BuildKit returns the cached ID. Every service declares
  `pull_policy: build`, so a compose `up` without `--no-build` rebuilds. The
  upgrade lane registers its images for receipt-bound cleanup, and one
  post-registration `up` without `--no-build` left the registered backend image
  dangling on kumo for weeks while x300 stayed green (#1032, fixed in #1033;
  `tests/install/unit/upgrade-helpers.test.sh` now pins `--no-build` on every
  lane compose `up`, and teardown re-checks registered image identities).
- `docker container ls --filter ancestor=sha256:<id>` matches nothing; the bare
  ID or a name does.
- Plain `docker image ls` hides every dangling image; `--all` shows them plus
  every labelled intermediate layer image the native builder keeps.
- Compat builds store the name as `docker.io/library/<name>`, native builds as
  `localhost/<name>`, and inspect reports `RepoDigests` for local builds.

**CI job images.** A handful of lanes run inside a purpose-built image rather
than the stock `act` base, to keep a slow or flaky per-run install off the
critical path. `scripts/ci/images/go-runner.Dockerfile` bakes the Go
toolchain for the address cross-verification lane, and
`scripts/ci/images/playwright-runner.Dockerfile` bakes Playwright's Chromium
+ OS dependencies for the browser/render E2E lanes (`Full Browser E2E Tests`,
`Full Render E2E Tests` in `.github/workflows/test.yml`) — modelled directly
on counting-cats' image of the same name, both FROM runner-infra's
digest-pinned `act-ubuntu-node` base. The Dockerfile lives in this repo (a
clone should describe its own CI environment); runner-infra owns the build
and publish tooling fleet-wide (`docs/how-to/runner-job-images.md`, "Adding
an image"). `sanctuary-ci-playwright` is consumed via a job-level
`container:` block (below), so there is no runner-label mapping step for
it — `go-runner.Dockerfile`'s `sanctuary-ci-go`, by contrast, is also
consumed via `container:` in `verify-vectors.yml`, and neither image needs
`config/runner-images.env` or a host re-render. The Dockerfile's Playwright,
Chrome, archive-checksum, and combined toolchain tag defaults are enforced
against `package-lock.json` and `config/browser-toolchain.json` by
`tests/ci/check-playwright-runner-contract.test.mjs`.

The two E2E jobs name the image directly with a job-level `container:` block
— the same shape `verify-vectors.yml`'s `sanctuary-ci-go` jobs already use —
rather than a `sanctuary-playwright-<version>` runner label, per
runner-infra's documented "Prefer `container:` for new images" pattern
(`docs/how-to/runner-job-images.md`, proven fleet-wide by its
`job-image-canary` workflow):

```yaml
runs-on: docker-socket   # a capability, not an image
container:
  image: nexus.tabineko.dev/nekoguntai-castle/sanctuary-ci-playwright@sha256:<digest>
```

`docker-socket` is the same capability label `verify-vectors.yml`'s
`sanctuary-ci-go` jobs already run on — every `docker-socket` host can pull
and run a named image, so there is no per-host label to publish and no
rollout order to sequence. A missing or unpushed image fails the job at pull
time; it does not queue silently until `timeout-minutes` expires the way an
unpublished runner label would.

`scripts/ci/install-playwright-chromium.sh` stays wired into both jobs as a
fallback. It selects the image's verified executable or downloads and checks
the same pinned archive into a versioned user cache; it never installs
Playwright's bundled browser as a substitute.

**Bumping the Playwright version:**

1. Pin `@playwright/test` and update `config/browser-toolchain.json`. Select a
   Chrome for Testing release at or above `minimumBrowserVersion`, record its
   published archive SHA-256, and keep the package-lock Playwright version
   synchronized. The contract test checks the Docker args and combined
   `pw<version>-chrome<version>` toolchain tag.
2. Build and push from a runner-infra checkout:

   ```bash
   scripts/ops/build-runner-image.sh --image sanctuary-ci-playwright \
     --repo /path/to/sanctuary --push \
     --registry nexus.tabineko.dev/nekoguntai-castle/sanctuary-ci-playwright
   ```

3. Take the digest **the registry serves for the tag**, not the one the
   builder prints: the builder reports Podman's locally computed RepoDigest,
   which differs from the manifest digest the registry stores (observed on
   the first 1.63.0 build: printed `db88f6…`, served `14f52c…`; only the
   served one resolves on pull). Read it from the response header:

   ```bash
   curl -sI -u "nekoguntai:$FORGEJO_TOKEN" \
     -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
     https://nexus.tabineko.dev/v2/nekoguntai-castle/sanctuary-ci-playwright/manifests/pw<playwright-version>-chrome<browser-version> \
     | grep -i docker-content-digest
   ```

   Paste it into both `container.image` lines in `.github/workflows/test.yml`
   (`full-browser-e2e-tests` and `full-render-e2e-tests`) and the
   `sanctuary-ci-playwright` entry of `config/container-image-lock.json`; the
   supply-chain check requires the lock to match. Keep the prior digest until
   the rebuilt image is available.

No host re-render, no drain, and no `runner-job-images.md` rollout ordering
is needed at any step — the whole bump lands in this repo's own PR.

A lane that fails on one host only is a builder divergence, not flake: read
the host name before retriggering. The cleanup coordinator's job-log summary
carries `refusedResources` (class, identity, locator, classifications,
references) whenever cleanup refuses, so a refusal on a host without shell
access is diagnosable from the run alone. To force a run onto a particular
host, dispatch `install-test.yml` (`test_suite=upgrade`,
`upgrade_fixture=baseline`) and repeat; the scheduler picks any host.

#### Host-side evidence

A job cannot see its own runner host, and the job log shows only the symptom of
a host-level failure. Examples are an exit 137 from an OOM kill, a test timeout
under CPU or memory contention, and a step that stops making progress and ends
in `context deadline exceeded`. Each host keeps the evidence, read-only for
anyone with shell access to it:

- **Snapshots:** `/var/lib/forgejo-runner-health/snapshots/<epoch>.txt`, one
  every two minutes, kept for a week. Each one holds container and exec state,
  the process tree of every running step, host load, memory and pressure (PSI),
  and one line per container. A container line covers service containers such
  as a job's Postgres too, and records memory and peak, `oom_kill`, CPU
  throttling and pids.
- **Stuck-step alarms:** `journalctl -t forgejo-runner-long-exec`, with kernel
  stacks under `/var/lib/forgejo-runner-health/long-exec/`.
- **Journal:** persistent, capped at 16G (about two weeks). It carries the
  runner, the Podman API access log (every step's exec start and exit), kernel
  OOM lines and the reaper.

Take the host and the start and end times from the job log, list that window's
snapshots with `find . -newermt '<start>' ! -newermt '<end>'`, and read the
journal with `journalctl --since/--until`. runner-infra's
`docs/how-to/runner-sustainability.md` is the full reference.

The Docker-backed install jobs in `install-test.yml` and `release-candidate.yml`
run through a diagnostic logging harness so failures that happen *before* a
test body executes (Docker readiness, isolated workspace setup, port
assignment, secret generation, image build) still leave a downloadable,
redacted log artifact. The artifact contract is what makes those failures
diagnosable without a Forgejo Web UI session cookie.

**Wrapper composition order** for lock-protected steps:

```
scripts/ci/run-with-log.sh \
  scripts/ci/with-runner-lock.sh <lock-name> \
  scripts/ci/time-command.sh "<label>" \
  <command body>
```

`run-with-log.sh` is outermost on purpose: `with-runner-lock.sh` emits its
"Waiting for runner lock" line before invoking its child, so the logger
must wrap the lock to capture that wait line in the diagnostic artifact.
`tests/ci/check-workflow-composition.test.sh` enforces this order across
both workflows.

The cleanup coordinator writes bounded, fixed-schema
`SANCTUARY_CI_LIFECYCLE_V1` markers for `cleanup_prepared`, `subject_started`,
`subject_terminal`, `cleanup_started`, and `cleanup_terminal`. Only
`run-with-log.sh` may promote them to live `CI lifecycle` notices, and only after
redaction plus strict parsing of the exact schema, enum combinations, and bounded
exit status. Unknown fields, controls, encoded workflow-command characters,
redaction placeholders, resource locators, and arbitrary high-entropy values are
not forwarded. The original redacted line still belongs to the diagnostic log.

This is best-effort observability, not transactional durability. Child/container
loss after an event is ingested leaves the accepted diagnostic marker and may
leave its canonical live notice. An outer-process hard kill before ingestion can
leave neither; a kill after ingestion can preserve observed progress but cannot
create a terminal success sidecar. Provider ingestion itself is not proven by a
local file. Signed cleanup receipts remain cleanup authority, and required
aggregate jobs remain merge authority.

**`docker/setup-buildx-action` is omitted** from the retained
release-candidate `fresh-install-test`. Compose Bake is disabled in install E2E
and the dedicated `Docker Build` workflow owns Buildx coverage, so the action's
only role there was creating a buildx context the install path did not use,
while expanding the action-internal blind spot the diagnostic harness cannot
reach. Do not reintroduce it without restoring an actual Buildx-dependent
invocation.

**Diagnostic artifact retention** is set to 14 days explicitly on every
`upload-artifact` invocation that writes to `${{ env.JOB_LOG_DIR }}`,
so retention does not drift with Forgejo instance defaults.

**Trace opt-in**: set `SANCTUARY_CI_DEBUG_TRACE=1` at the workflow env
level only for jobs whose helpers are reviewed and known not to print
secrets (today: `wait-for-docker.sh`). Do not enable it globally for
installer/E2E bodies that may handle generated secrets — the redactor
in `run-with-log.sh` is a defense-in-depth backstop, not permission to
trace secret-heavy flows.
