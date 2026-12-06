# Sanctuary CI Rethink — Concrete Implementation Plan (Repo-Only, No Persistent LAN Fleet)

**Date:** 2026-12-06  
**Source Architecture:** `reports/ci-rethink-2026-12-06.md`  
**Scope:** Everything in the CI rethink **excluding** persistent LAN fleet / host-level `runner-infra` changes (no host `/var/cache` mounts, no new runner hosts, no LAN `buildkitd`, no registry pushes). All caching uses repository-owned `./.github/actions/cache` and stays 100% compliant with `scripts/ci/check-workflows-test-only.sh`.

---

## Hard Constraints Preserved Across All 6 PRs

1. **Test-only CI (`scripts/ci/check-workflows-test-only.sh`):** No `write` permissions, no registry logins, no `docker push` / `buildx --push` / `type=registry`, no secrets beyond diagnostics.
2. **Branch protection locked (`CLAUDE.md`):** Keep exact required aggregate contexts: `PR Required Checks`, `Full Test Summary`, `Code Quality Required Checks`, `Verify Bitcoin Vectors / summary`.
3. **Zero coverage weakening (`docs/reference/ci-cd-strategy.md`):** Frontend 100%, Backend unit 100%, Gateway 100/98/100/100%, LLM egress proxy 69/90/81/78%.
4. **Fail-closed funds safety (`scripts/ci/check-wallet-safety-classifier.mjs`):** No positive `paths:` filters on `verify-vectors.yml`; any proof skip must be proven by a mechanically tested input-closure digest and fail closed on miss/error.
5. **Classifier & callsite parity:** Update `scripts/ci/npm-ci-callsite-policy.json`, `.github/ci-performance-budget.json`, `tests/ci/check-workflow-composition.test.sh`, and `tests/ci/classify-*.test.sh` in the same PR as every workflow/script change.

---

## PR 1 — Vitest Execution Model & Critical Mutation Rebalance

**Goal:** 2x–4x faster FE/BE unit coverage and Stryker mutation (both locally and in CI) with zero workflow-policy changes.

### Changes
1. **Frontend Vitest `node` vs. DOM projects (`config/tooling/vitest.config.ts`, `config/tooling/vitest.coverage-shard.config.ts`):**
   - Split root tests into `projects`:
     - `node`: pure-TS suites (`tests/utils/**`, `tests/services/**`, `tests/shared/**`, `tests/scripts/**`, `tests/api/**`, `tests/ci/**`, `tests/config/**`) running `environment: 'node'`, no `@vitejs/plugin-react`, no `nodePolyfills`, lightweight setup (no `jsdom` or `vi.importActual` overhead).
     - `dom`: React/DOM suites (`tests/components/**`, `tests/hooks/**`, `tests/contexts/**`, `tests/pages/**`). Benchmark `happy-dom` vs. `jsdom`; adopt `happy-dom` if 100% of DOM specs pass cleanly, otherwise keep lean `jsdom`.
   - Audit & enable `isolate: false` across stateless suites (keep a small explicit `isolated` project for specs mutating module-level singletons or `window`/`process.env`).
   - Benchmark switching `scripts/ci/frontend-coverage-shard.sh` from `--pool forks` to `--pool threads` (matching backend), keeping the 6-shard LPT contract and 100% V8 coverage merge.
2. **Backend Unit & Stryker `isolate: false` (`server/vitest.config.ts`, `server/vitest.coverage-shard.config.ts`, `server/stryker.critical.config.mjs`):**
   - Enable `isolate: false` for stateless unit specs in `server/tests/unit` (carving out any `process.env`/module-singleton specs like `loadEnv` into an `isolated` project).
   - Add a dedicated lean `server/vitest.stryker.config.ts` (avoiding redundant per-file `vi.importActual('../src/utils/encryption')` on every mutant).
   - Rebalance Critical Mutation Shard 3 (`352s`, currently 2.1× Shard 1's `167s`) in `server/scripts/mutation/shards.mjs` by moving `auth.ts` / `accessControl.ts` (and their scoped `testFiles`) into Shard 1 (`167s`), keeping `ALL_MUTATE` and `check-critical-mutation-config.mjs` exact.

### Verification
- `npm run typecheck:app && npm run typecheck:tests && npm run typecheck:all`
- `npm run test:coverage:shards && npm run test:coverage:merge` (verify 100/100/100/100 and benchmark wall time vs 301s baseline)
- `cd server && npx tsc --noEmit && npm run typecheck:tests && bash ../scripts/ci/backend-coverage-shards.sh && bash ../scripts/ci/backend-coverage-merge.sh`
- `node scripts/ci/check-critical-mutation-config.mjs` + local timed Shard 1–4 run

---

## PR 2 — Ephemeral In-Memory Postgres (`tmpfs` + `fsync=off`) & `TEMPLATE` DB for Backend Integration

**Goal:** Cut `Full Backend Integration Tests` from ~188s to ~35–50s (4x–5x).

### Changes
1. **Ephemeral CI Postgres flags (`.github/workflows/test.yml` `full-backend-integration-tests`):**
   - Configure the `postgres:16-alpine` service container with non-durable CI settings (`-c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_wal_size=1GB`) and `--tmpfs /var/lib/postgresql/data:rw,size=768m` (verify Podman/act_runner `services.*.options` compatibility on a draft PR run; keep `--tmpfs` optional fallback if service-level `--tmpfs` is unsupported while keeping `fsync=off`).
2. **Single-migrate `TEMPLATE` DB (`scripts/ci/backend-integration-shards.sh`, `scripts/ci/check-integration-db.mjs`, `scripts/ci/prepare-integration-db.sh`):**
   - Migrate `sanctuary_template` **once** before the shard loop.
   - Replace per-shard `prepare-integration-db.sh` (`prisma migrate deploy` × 4) with `CREATE DATABASE sanctuary_test_shard_<n> TEMPLATE sanctuary_template` (~50ms/shard) and clone `sanctuary_test` from the same template for `ops-destructive`.
3. **Fast cleanup between integration tests (`server/tests/integration/setup/testDatabase.ts`):**
   - Re-benchmark `TRUNCATE ... RESTART IDENTITY CASCADE` under `fsync=off` (which previously stalled at ~4s/call solely due to `fsync=on` relfilenode fsyncs).

### Verification
- `bash scripts/ci/backend-integration-groups.sh --check`
- `bash tests/ci/check-workflow-composition.test.sh`
- Live integration run via Docker Compose / CI draft PR comparing `CI timing::backend integration shard *`

---

## PR 3 — Browser & Render E2E Rethink

**Goal:** Cut `Full Browser E2E Tests` (~6.9m) and `Full Render E2E Tests` (~5.5m) by 3x–4x.

### Changes
1. **Drop duplicate `--project=mobile-chrome` (`scripts/ci/run-browser-e2e-subject.sh:337`):**
   - Run `--project=chromium` only (matching `docs/reference/ci-cd-strategy.md:440` and `full-render-e2e-tests`). Retain explicit mobile viewport assertions in dedicated viewport specs.
2. **Eliminate 8× redundant Playwright CLI + `install-playwright-chromium.sh` runs (`scripts/ci/run-browser-e2e-subject.sh`):**
   - Invoke `npx playwright test` directly (the workflow already runs `install-playwright-chromium.sh` once up front).
   - Run `auth-wallet-live` (`--workers=1`), then execute **all 16 route-mocked specs in a single `playwright test --project=chromium --workers=6` invocation** so Playwright's work-stealing scheduler eliminates group-tail imbalance.
3. **Decouple live-backend E2E from mocked E2E + share `dist/` (`.github/workflows/test.yml`):**
   - Build `dist/` once (or share via `./.github/actions/cache` keyed on frontend source + lockfile hash) instead of running `vite build` 3× across `full-build-check`, `full-browser-e2e-tests`, and `full-render-e2e-tests`.
   - Separate the 2 live-backend specs (`auth.spec.ts`, `wallet.spec.ts`) from the 16 purely mocked specs so mocked E2E never waits on Postgres/Redis/backend build/migrations/seeding.
4. **Consolidate cold page navigations in `tests/e2e/render-regression.spec.ts`:**
   - Group multi-viewport (`1440`/`390`/`320`) and dark/light theme checks onto a single hydrated page load per route using `page.setViewportSize(...)` and in-page theme toggling, preserving every existing PNG snapshot baseline (`tests/e2e/render-regression.spec.ts-snapshots/`) and contrast/overflow assertion.

### Verification
- `bash scripts/ci/browser-e2e-groups.sh --check`
- `npm run test:run -- tests/ci/browserSmokeInputsClassified.test.ts tests/ci/renderHarnessInputsClassified.test.ts`
- Local static-`dist/` Playwright run against throwaway no-`webServer` config (`CLAUDE.md:28-33`), confirming 100% PNG snapshot parity and zero `unhandledRequests`

---

## PR 4 — Quality, Dependency Caching & Micro-Job Packing (Pure Repo-Level)

**Goal:** Cut `quality.yml` from ~2.5m to ~25–35s, remove 4 raw `npm ci` callsites, and slash Forgejo 7-slot queueing on `test.yml` & `verify-vectors.yml`.

### Changes
1. **Cache `shared/dist` & eliminate all 4 uncached `npm ci` callsites:**
   - Extend `.github/actions/setup-server-deps/action.yml` + `scripts/ci/setup-server-dependencies.sh` to cache `shared/dist` keyed on `hashFiles('shared/**', 'package-lock.json', '.nvmrc')`.
   - Wire `workspace-node-modules-v4` into `full-gateway-tests` (`test.yml:766`) and `scripts/ci/run-quality-lint.sh:50` (removing its fresh `git clone` + full lifecycle `npm ci`).
   - Cache `scripts/verify-addresses/node_modules` (`test.yml:656`) and `scripts/verify-psbt/node_modules` (`verify-vectors.yml:205`) keyed on their respective `package-lock.json` + `.nvmrc`.
   - Update `scripts/ci/npm-ci-callsite-policy.json` to match.
2. **Cache Quality tools via `./.github/actions/cache` + single-pass ESLint + diff-scoped scanners:**
   - Cache pinned `semgrep` venv, `lizard` venv, `gitleaks` binary, and `actionlint` binary keyed on `config/ci-toolchain-lock.json` + Python/OS version (no `runner-infra` image needed!).
   - Collapse `package.json:115-120`'s 5 sequential `eslint` calls into 1 single-pass `eslint` invocation (stopping 3× linting of `shared/**/*.ts`) with `--cache`. Optionally evaluate `oxlint` for standard AST rules if parity is 100%.
   - Scope `semgrep` and `lizard` to changed files on `pull_request` (retaining full-repo scan on `forgejo-mq/**`, `schedule`, and `workflow_dispatch`).
   - Parallelize independent steps inside `quality.yml`'s `policy-and-audit` job (lockfile peer resolution, npm audit, actionlint + runtime check).
3. **Collapse micro-job fan-out & free `docker-socket` slots:**
   - In `test.yml`: pack `full-frontend-typechecks`, `full-backend-typecheck`, `full-gateway-tests`, `full-llm-egress-proxy-tests`, and `full-build-check` into **one `fast-checks` job** (1 slot instead of 5; still gating each step by its existing classifier booleans and feeding `Full Test Summary` with identical lane reporting).
   - Collapse the 2-hop summary tail (`full-test-summary` → `pr-required-checks`) by letting `pr-required-checks` depend directly on leaf jobs (or evaluate whether both required contexts can finish in parallel on the same final wave instead of serially).
   - In `verify-vectors.yml`: switch `verify-vectors-mutation-binding` and `verify-vectors-mutation-fee` from `runs-on: docker-socket` + `container: sanctuary-ci-go` to `runs-on: ubuntu-22.04` (they use neither Docker nor Go).

### Verification
- `npm run lint && npm run check:npm-ci-callsites && npm run check:supply-chain-locks && npm run check:github-action-runtimes`
- `bash scripts/ci/check-workflows-test-only.sh`
- `bash tests/ci/check-workflow-composition.test.sh` and `scripts/ci/run-parallel-suites.sh`

---

## PR 5 — Dockerfile Cache Hygiene, Single-Bake `docker-build.yml`, and Flattened `install-test.yml`

**Goal:** 3x–5x faster Docker image validation, install tests, and RC lanes while remaining 100% test-only.

### Changes
1. **Fix layer-busting across all 6 runtime Dockerfiles + test Dockerfile:**
   - Move volatile `ARG SANCTUARY_SOURCE_COMMIT` / `SANCTUARY_IMAGE_LOCK_SHA256` / `SANCTUARY_BUILD_VERSION` / `SANCTUARY_BUILD_ID` + validation `RUN test` + `LABEL` to the **end** of the runtime stage in:
     - `server/Dockerfile`
     - `gateway/Dockerfile`
     - `docker/frontend/Dockerfile`
     - `llm-egress-proxy/Dockerfile`
     - `docker/tor/Dockerfile`
     - `docker/grafana-migration/Dockerfile`
   - Fix `COPY` before `npm ci`:
     - `docker/test/backend.Dockerfile`: copy workspace manifests before `npm ci`, then `COPY . .`.
     - `docker/frontend/Dockerfile`: remove `COPY shared` / `COPY server/prisma` / `COPY server/.husky` before `npm ci`; pass `--ignore-scripts`; narrow builder `COPY` to frontend/shared inputs only (stop `COPY . .`).
     - `server/Dockerfile`: move `COPY server/prisma` after `RUN npm ci` (right before `npx prisma generate`).
   - Add BuildKit cache mounts (`--mount=type=cache,target=/root/.npm`) to `npm ci` steps (verify compatibility with `kumo`'s `DOCKER_BUILDKIT=1` override in `install-test.yml:244` and `docker-build.yml`'s Buildx).
2. **Consolidate `docker-build.yml` with `docker buildx bake` (test-only `--load`):**
   - Replace the 7 copy-pasted image jobs (especially duplicate `build-backend` + `build-prisma-migration` builds of `server/Dockerfile`) with a repo-owned `docker-bake.hcl` invoked by `docker buildx bake --load` (grouped so `backend` + `prisma-migration` share `node-toolchain`/`deps`/`builder` in one BuildKit DAG and one `type=gha` cache scope).
   - Keep `validate-docker-build-results.sh`, `write-runtime-image-evidence.mjs`, and `cleanup-ci-callsite.sh` contracts intact.
3. **Flatten `install-test.yml` DAG:**
   - Remove the 2 no-op `docker-socket` relay jobs (`install-script-test`, `upgrade-extended-test`), routing their status logic directly into `test-summary`.
   - Allow `install-stack-smoke` and `upgrade-baseline-test` to start concurrently across `kumo` and `x300` on release-surface PRs instead of serializing via `needs:`.

### Verification
- `bash tests/install/unit/upgrade-helpers.test.sh` + full `scripts/ci/run-install-unit-tests.sh`
- `bash scripts/ci/check-workflows-test-only.sh`
- `bash tests/ci/check-workflow-composition.test.sh`
- Draft PR touching Dockerfiles to observe live `docker-build.yml` + `install-test.yml` timings

---

## PR 6 — Cryptographic Input-Closure CAS Proof Cache + Two-Tier PR / `forgejo-mq` Split + Diff-Line Mutation

**Goal:** 3x–10x cut on typical PRs, rebases, and `forgejo-mq` batches; eliminate 2× exhaustive CI.

### Changes
1. **Deterministic Input-Closure Hasher (`scripts/ci/compute-proof-input-hash.mjs`) + Completeness Tests:**
   - Compute canonical SHA-256 over exact sorted `(relativePath, fileSha256)` closures plus pinned image digests and lockfile/config hashes for:
     - `verify-vectors` core (address verifier + Bitcoin Core PSBT proof + Jade protocol harness)
     - `verify-trezor-emulator`, `verify-ledger-emulator`, `verify-jade-emulator`
     - Each of the 4 Critical Mutation Shards (`critical-mutation-shard-1..4`)
     - Each of the 7 Wallet-Safety Mutation Proofs (`wallet-safety-mutation-<profile>`)
   - Add Vitest drift guards (`tests/ci/proofInputClosureClassified.test.ts`, modeled directly on `tests/ci/browserSmokeInputsClassified.test.ts`) that statically walk every import/fixture/script reachable from each proof and fail CI if any file is omitted from its digest.
2. **Test-Only Attestation Cache via `./.github/actions/cache`:**
   - Before running any expensive proof, look up `sanctuary-proof-v1-<lane>-<input-sha256>` via `./.github/actions/cache`.
   - On exact hit (and only when `event_name != 'schedule'` and `event_name != 'workflow_dispatch'`): verify attestation JSON schema & matching `<input-sha256>`, log the original proving commit/run ID into the job summary, and short-circuit in <2s.
   - On any miss, parse error, or cache outage: fail closed and run the full proof, writing a fresh attestation JSON on success.
   - Preserves `scripts/ci/check-wallet-safety-classifier.mjs` (no `paths:` filters on `verify-vectors.yml`, all mandatory proof commands remain present).
3. **Diff-Line Stryker on `pull_request` + Full Non-Incremental Proof on `forgejo-mq/**`:**
   - Add `scripts/ci/compute-diff-mutation-ranges.mjs`: on `pull_request`, map changed hunks in critical files (with enclosing function/block expansion) to Stryker `file.ts:start-end` patterns (same mechanism already proven in `scripts/ci/run-two-pass-mutation-proof.mjs:57`). Any non-PR event (`forgejo-mq/**`, `merge_group`, `schedule`, `workflow_dispatch`), config/test-helper edit, or unmappable diff fails closed to full shard mutation.
   - Because `forgejo-mq/batch/*` batches up to 4 PRs, full non-incremental mutation runs once per batch (amortizing cost by 4×) and still hits CAS cache for any unchanged shard!
4. **Eliminate cross-workflow test duplication:**
   - Deduplicate `check-workflow-composition.test.sh` (currently 3×) and `check:resource-ownership-contract` (currently 3×).
   - Gate the 14 overlapping server Bitcoin Vitest specs in `verify-vectors.yml:326-345,377-383` behind CAS cache (or keep on schedule/standalone dispatch) when already proven in `test.yml` on the same SHA.

### Verification
- `node scripts/ci/check-wallet-safety-classifier.mjs`
- `npm run test:run -- tests/ci/proofInputClosureClassified.test.ts` + unit tests for `compute-proof-input-hash.mjs` & `compute-diff-mutation-ranges.mjs` (covering miss, hit, corruption, cache-unavailable, rename/delete, and fail-closed fallback cases)
- `bash scripts/ci/check-workflows-test-only.sh` + `bash tests/ci/check-workflow-composition.test.sh`
- Live PR + `forgejo-mq` batch measurement via `tasks/ci-latency-tools/` comparing required-green p50/p90 and active job-minutes against PR #1558 baseline (`test.yml` 13.4m / 46.5 job-min, `verify-vectors.yml` 10.7m).
