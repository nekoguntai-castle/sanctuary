# Sanctuary Release Gates

Date: 2026-08-28 (Pacific/Honolulu)
Status: Phase 4 release-gate baseline; RC11 wallet-sync persistence replay is release-blocking; upgrade matrix promoted to release-blocking; Phase 3 generated capacity proof is current; PR-first CI/CD strategy active; merge-queue ready but blocked by current user-owned repository eligibility

This document records the checks that should protect the A-grade engineering goals in `docs/plans/codebase-health-assessment.md`. A release should not claim an A grade in a domain unless the matching gate has passed or the plan explicitly marks the gate as pending with an owner and date.

## Policy

- Required gates block a release when they fail.
- Pending gates do not prove an A-grade claim yet. They are tracked here so skipped data-dependent work is visible instead of silently ignored.
- Area-specific gates are required when the release touches that area or when the release notes claim an improvement in that area.
- External maturity references must not silently expand Sanctuary's supported runtime. Bitcoin Core, hardware devices, and third-party tools may be required as lab or release evidence only when the product feature being released does not require them at runtime; Bitcoin evidence areas keep this boundary executable in `server/src/services/bitcoin/validationEvidenceContracts.ts`.
- Accepted dependency findings must remain documented in `docs/plans/dependency-audit-triage.md`; new high or critical production advisories require a fix or explicit risk acceptance before release.
- CI/CD tiering, required aggregate checks, merge-queue behavior, and emergency hotfix rules are documented in `docs/reference/ci-cd-strategy.md`.
- Release/tag recovery is governed by [Release distribution](release-distribution.md);
  contributor or command documentation must not invent a separate policy.
- Stable promotion requires the exact accepted RC's external
  [release-candidate canary receipt](../how-to/release-candidate-canary.md), with
  affected-fleet outcomes, diagnostics, metric and bounded-error evidence, and
  operator signoff. For v0.8.69 and later, the compact v2 receipt must bind the
  private raw evidence sidecar. The receipt and support evidence never enter the
  repository.

## Nonblocking Release Observations

RC fresh-install validation scans exactly the four candidate-built application
images with digest-pinned Trivy after verifying their candidate and image-lock
OCI labels and the daemon-host socket bind source. The 90-day JSON artifact is
evidence for deciding a future policy;
its status is `observed`, `partial`, or `unavailable`, never “passed” or “clean.”
Scanner/database failure and vulnerability findings do not feed `Validation
Summary` and cannot approve or block a release. New high or critical production
advisories still require the existing dependency-review process and explicit
risk ownership. A blocking image-CVE gate requires a separately reviewed
baseline and at least 95% observer availability.

## Required Gates

| Area | Gate | Evidence | Status |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend correctness | Strict app/test typechecks plus catch-all workspace coverage | `npm run typecheck:app`, `npm run typecheck:tests`, and `npm run typecheck:all`; the Test Suite quick/full frontend lanes run all three before frontend tests | Required |
| Frontend tests | Threshold-enforced coverage | `npm run test:coverage` or the frontend lanes of the `Full Test Summary` CI job | Required for main/release |
| Backend build | TypeScript build and Prisma generation | `cd server && npm run build` | Required |
| Backend test typing | Complete server test-suite typecheck | `cd server && npm run typecheck:tests`; `cd server && npm run typecheck:tests:full` is a compatibility alias for the same required gate | Required for backend changes |
| Backend tests | Unit and integration coverage | `cd server && npm run test:unit -- --coverage` and `cd server && npm run test:integration`, or the backend lanes of the `Full Test Summary` CI job | Required for main/release |
| Gateway build | TypeScript build | `cd gateway && npm run build` | Required |
| Gateway tests | Threshold-enforced coverage | `cd gateway && npm run test:coverage` or the `full-gateway-tests` CI job | Required for main/release |
| Critical security logic | Mutation gate for auth, access control, address derivation, PSBT validation, broadcast canonicality, and Bitcoin validation-evidence runtime scope | `cd server && npm run test:mutation:critical:gate` or the critical mutation gate in the `Full Test Summary` CI job | Required when touched; required for main/nightly |
| Safety fail-closed catch guard | New non-terminal `catch` blocks in safety modules must throw, return, call an approved fail-closed helper, or be added to the accountable baseline; stale baseline entries fail so cleanup is visible | `npm run check:safety-catch-guards`; included in `npm run lint:server`; baseline debt is tracked in `scripts/quality/safety-catch-allowlist.json` | Required when safety modules change |
| Broadcast canonicality and Electrum preflight | Transaction broadcast routes derive recipient, amount, fee, and input set from decoded PSBT/raw payload data before policy, audit success, persistence, or node submission; production propagation fails closed when the configured Electrum backend cannot witness each final input prevout as fetchable, standard-address, and still unspent | `cd server && npm run test:mutation:critical:gate`; `cd server && npx vitest run tests/unit/api/transactions-http-routes.test.ts tests/unit/services/bitcoin/transactionServiceBroadcast/broadcastContracts.test.ts tests/unit/services/bitcoin/blockchain/broadcastPreflight.test.ts tests/unit/services/bitcoin/industry/broadcastSafety.test.ts tests/unit/services/bitcoin/validationEvidenceContracts.test.ts`; full backend integration `flows` matrix | Required when broadcast paths change; Bitcoin Core `testmempoolaccept` remains release-lab fixture evidence, not a production runtime requirement while Sanctuary is Electrum-only |
| Descriptor/xpub import safety | Raw descriptors and parsed JSON, BlueWallet, and Coldcard imports fail closed on private extended keys, wrong-network key/path/declaration combinations, mixed-network cosigners, unsupported receive/change branches, quorum overflow, duplicate multisig cosigners, malformed cosigner suffixes, and raw descriptor script/path mismatches | `cd server && npx vitest run tests/unit/services/bitcoin/descriptorParser.test.ts`; no Bitcoin Core, hardware device, or new runtime dependency is required for this parser gate | Required when wallet import, descriptor parser, or hardware account import surfaces change |
| Wallet-safety audit review | A versioned, read-only wallet audit report for the exact release commit can support an independent human review when that governance model is reinstated | `npm run audit:wallet-safety -- --output <private-path>` remains available for local review; no release-candidate or publisher receipt input is currently consumed | **Suspended v0.8.65** — needs a human attestation this single-maintainer repo cannot meaningfully produce; reinstate with a second maintainer (see `wallet-safety-audit-review-runbook.md`). Automated wallet-safety gates remain required |
| Hardware signing proof                        | Tier 2 Trezor emulator conformance runs the production adapter against exact OCI platform/image/config digests, firmware, Bridge, and Connect core protocol versions/SRIs; Ledger Tier 2 runs the production adapter against digest-pinned Speculos/builder bases and separately hash-verified Bitcoin/Bitcoin Test app binaries; Jade Tier 2 builds exact hash-verified vendor QEMU source with a digest-pinned builder and runs the production protocol session over TCP. Tier 3 claims require replayable adapter-native artifacts, a reachable tested commit, current source manifest, and a trusted signed Core receipt | `npm run test:trezor-emulator-proof`; `npm run test:ledger-emulator-proof`; `npm run test:jade-emulator-proof`; vendor physical-only gates use `REQUIRE_TREZOR_PHYSICAL_FIXTURES=1`, `REQUIRE_LEDGER_PHYSICAL_FIXTURES=1`, or `REQUIRE_JADE_PHYSICAL_FIXTURES=1` with the hardware fixture test; full physical gate: `REQUIRE_HARDWARE_SIGNED_FIXTURES=1 npm --prefix server run test -- --run tests/unit/services/bitcoin/psbt.hardware-signed-vectors.test.ts` | Tier 2 is required in ordinary relevant CI but never enables a capability. Tier 3 and its trusted evidence key remain pending; all Ledger, Trezor, and Jade rows stay disabled. |
| Threat model and external review package | Public trust claims must map assets, actors, boundaries, non-goals, release evidence, and limitations without overstating hardware, AI/MCP, release, broadcast, or node-trust guarantees | `docs/reference/wallet-threat-model.md`, `docs/reference/trust-and-verification.md`, `docs/reference/external-review-package.md`, docs link/Mermaid tests, and docs build | Required before public high-trust, audited-software, or funds-loss-grade claims; update when trust boundaries or release gates change |
| Browser auth and CSP | API-client cookie auth, CSRF double-submit, refresh flow, and route-scoped Swagger CSP | `npm run test:run -- tests/api/client.test.ts tests/api/refresh.test.ts tests/services/websocket.test.ts tests/contexts/UserContext.test.tsx`; `cd server && npx vitest run tests/unit/middleware/csrf.test.ts tests/unit/middleware/auth.test.ts tests/unit/api/auth.test.ts tests/unit/api/openapi.test.ts tests/unit/websocket/auth.test.ts` when backend auth/CSP/docs routing changes | Required when touched |
| API/gateway contracts | Contract and drift-prone boundary tests | Targeted tests for gateway HMAC, WebSocket auth, mobile permission, request logging, body parsing, gateway whitelist, and new/touched schemas | Required when touched |
| Dependency security | Production advisory review | `npm audit --audit-level=high`, `npm audit --workspace server --audit-level=high`, `npm audit --workspace gateway --audit-level=high`; production narrowing with `npm audit --omit=dev --workspaces=false` and `npm audit --workspace gateway --omit=dev --omit=optional`; plus documented accepted findings | Required before release |
| Release provenance | Stable release artifacts must be covered by a manifest, signed `SHA256SUMS`, local checksums, SBOM/provenance references, and offline bundle metadata | `npm run release:verify-artifacts -- --manifest release-manifest.json --strict-stable --public-key scripts/offline/keys/sanctuary-offline-release-public.pem`; `npm run test:release-artifacts` when verifier code changes | Required for stable releases; keep release objects draft/prerelease when required manifest material is missing |
| Container/install validation | Fresh install, install script, container health, auth flow | `.github/workflows/install-test.yml` prerelease gate; stable promotion and publication require its exact accepted-RC ref/SHA evidence | Required for release candidates/releases |
| Upgrade preservation | Historical ref-to-ref upgrade matrix with fixture-backed user-visible smoke | Prerelease-tag `.github/workflows/install-test.yml` runs `tests/install/e2e/upgrade-install.test.sh --mode core` across `latest-stable/baseline`, `n-2/baseline`, `latest-stable/browser-origin-ip`, `latest-stable/legacy-runtime-env`, `latest-stable/notification-delivery`, and `latest-stable/optional-profiles` (v0.8.67 is the oldest supported source; the v0.8.66 scheduler-retirement lane was removed with that compatibility code); accepted RC evidence is reused for the identical stable commit instead of rerunning the matrix, while `.github/workflows/release-candidate.yml` is a SHA-bound preflight and deliberately does not duplicate health, auth, or upgrade jobs; failed upgrade lanes upload redacted artifacts | Required for release candidates/releases |
| Wallet-sync persistence safety | Exact production-path PostgreSQL replay of the rejected RC10 and candidate RC11, plus independently reachable maximum input/output and joint-weight boundaries | `.github/workflows/release-candidate.yml` builds immutable RC10 and exact-head RC11 server images once, exports digest-addressed OCI archives, and makes the serialized `wallet-sync-live-shape` and `wallet-sync-maximum-shapes` jobs load and reverify those bytes. The revision-independent controller runs `fetchHistories -> checkExisting -> processTransactions -> fetchUtxos`, seals database/cgroup/health/timing receipts, requires the RC10 failure to reach persistence, proves RC11's 100/69/no-op repair passes, and exercises accepted-axis success/rollback/idempotency plus combined over-weight rejection. The measured worker is fixed at 1 CPU, 1 GiB memory, and 1280 MiB memory+swap; PostgreSQL is fixed at 2 CPUs, 1 GiB memory, 1280 MiB memory+swap, and a 30-second statement timeout. | **Required and release-blocking for RC11 and later wallet-sync persistence changes** |
| Operations supportability | Runbook coverage and proof for backup/restore, gateway audit persistence, alert receiver delivery, and monitoring stack behavior | `docs/how-to/operations-runbooks.md` updated when alerts or operational flows change; `npm run test:ops:phase2` when backup/restore or in-process gateway audit paths are touched; `npm run ops:gateway-audit:phase2` when backend/gateway containers or gateway audit delivery paths are touched; `npm run ops:monitoring:phase2` when monitoring Compose, Prometheus/Loki/Grafana/Jaeger/Alertmanager, or Promtail paths are touched; `npm run ops:alert-receiver:phase2` when Alertmanager routing or receiver config is touched | Required when touched |
| AI, Console, and MCP | Provider profile redaction, Console tool execution, prompt history, MCP transport/auth, and admin key management | Focused frontend Console/AI Settings/MCP tests; focused backend Console/MCP/admin route tests; LLM egress proxy Console tests; `npm run typecheck:app`; `npm run typecheck:tests`; `npm run typecheck:server:tests`; `npm run lint:app`; `npm run lint:server`; `npm run check:openapi-route-coverage`; MCP/Console docs updated when behavior changes | Required when touched |
| Performance and scale | Phase 3 benchmark harness in strict mode | `npm run perf:phase3:compose-smoke` for disposable local authenticated generated-data capacity proof; `SANCTUARY_BENCHMARK_STRICT=true npm run perf:phase3` with operator-owned testnet/regtest or approved non-production scenario inputs for target-environment calibration | Generated proof complete; target-environment rerun required when topology/hardware differs |

### Wallet-sync persistence replay policy

Migrations and the replay seal: `scripts/perf/wallet-sync-persistence-manifest.json`
pins two migration-tree digests. `rc10MigrationTreeSha256` is the tree inside the
immutable RC10 negative-control image and never changes. `migrationTreeSha256`
is the candidate's tree. A pull request that adds a migration must, in the same
pull request, append the migration directory name to `postRc10Migrations` and
update `migrationTreeSha256`. The controller and
`server/tests/unit/prisma/replayManifestMigrationPin.test.ts` reject a stale
candidate pin and any tree that edits or removes an RC10-era migration. The
controller also rejects a new migration that is not timestamped after the last
timestamped RC10 migration ("Candidate migrations do not extend the RC10
tree"). Each subject applies its own tree to its own database, so the candidate
schema may extend RC10's but may not diverge from it.

The replay-image job requires at least two host CPUs, 4 GiB RAM, and 15 GiB
free disk before building. It builds each RC10/RC11 subject once, exports a
Docker-loadable OCI-layout archive containing `oci-layout`, `index.json`, and
content-addressed blobs, records the OCI manifest and archive SHA-256 digests
plus revision and image-lock labels, and uploads the archives. Replay jobs may
only download, digest-check, load, and
reverify those artifacts; rebuilding or retagging a subject downstream
invalidates the gate.

The live-shape job has a 120-minute hard limit and stops its controller at 100
minutes, retaining at least 20 minutes less setup time for cleanup and evidence
upload. Each of the first two repair passes is limited to 15 minutes and the
third no-op pass to two minutes. The maximum-shape job runs only after the live
job, has a 60-minute hard limit, and stops its controller at 45 minutes. Every
accepted-axis success, rollback, and idempotency case has its own five-minute
watchdog; the combined over-weight rejection has a two-minute watchdog and the
controller stops on the first failed case.

Redacted ordered phase/mutation traces, pass-by-pass database receipts, SQL and
fenced-transaction timings, external `/live`, `/ready`, and
`/metrics/prometheus` samples, sampled memory, authoritative cgroup-v2
`memory.peak`, container exit/restart state, fixture digests, and cleanup results
are retained for 90 days on success and failure. Accepted maximum-axis cases
require every SQL statement below 20 seconds and every fenced transaction below
45 seconds. The exact live shape retains the production 30-second statement and
60-second fenced-transaction ceilings.

Upgrade-path policy: upgrade regressions can lock operators out of existing nodes, so the ref-to-ref upgrade matrix is a release-blocking Install Tests gate. The core lane preserves encrypted admin 2FA, encrypted secondary-user 2FA, legacy plaintext 2FA, backup-code state, representative app data, runtime secrets, legacy `.env` compatibility, browser/proxy login and refresh, CSRF-protected support-package generation, worker health, notification worker DLQ diagnostics, optional monitoring/Tor/MCP profile enablement, and migration completion. The script's `--mode full` path remains available for deliberate operator rehearsal, but the RC preflight does not claim that evidence.

## Wallet-Safety Audit Review Evidence

> **Suspended as of v0.8.65 — not enforced by CI or by `release:publish`.** The
> gate needs a human attestation, and with one maintainer it collapsed into a
> self-review of an audit over a zero-wallet deployment. The automated
> wallet-safety gates (per-file mutation proofs and their canary map, classifier
> drift, `verify-vectors` with the hardware emulator proofs) all remain blocking.
> Reinstate when a second maintainer exists;
> `docs/reference/wallet-safety-audit-review-runbook.md` carries the full
> rationale and the exact steps to restore it.

The full audit report contains recovery-sensitive wallet evidence and must remain in an operator-controlled private location. Release automation consumes only a strict redacted receipt. The receipt is valid for seven days, must name the exact release commit, and must record an approving reviewer who is different from the audit operator. Do not add descriptors, addresses, xpubs, fingerprints, derivation paths, wallet names, or device labels to the receipt.

```json
{
  "schemaVersion": "sanctuary.wallet-safety-release-review.v1",
  "sourceCommit": "<40-character release commit>",
  "audit": {
    "schemaVersion": "sanctuary.wallet-safety-audit.v2",
    "generatedAt": "2026-08-09T10:00:00.000Z",
    "result": "clean",
    "exitCode": 0,
    "findingCount": 0,
    "reportSha256": "<64-character SHA-256 of the private report>",
    "operatorId": "<accountable operator identifier>"
  },
  "review": {
    "decision": "approved",
    "reviewedAt": "2026-08-09T11:00:00.000Z",
    "reviewerId": "<independent reviewer identifier>",
    "reference": "<ticket or signed review reference>"
  }
}
```

An audit with findings may use `"result": "findings_reviewed"`, exit code `2`, and a positive `findingCount`; approval would attest that every finding was resolved or explicitly accepted in the referenced review. This receipt format is retained for a future multi-maintainer governance model, but Release Candidate Validation and the trusted publication command currently consume no wallet-audit receipt. Automated wallet-safety classifiers and Vector proofs remain active independently of this suspended human gate.

The canonical inventory deliberately owns the complete send component/context and QR component surfaces, rather than selecting individual signing files. Transaction construction, signing-method selection, animated QR transport, signed-PSBT intake, and Jade QR behavior cross those module boundaries, so narrowing the gate to current entrypoints would create a silent release blind spot as files move.

The same ownership rule covers device parsers, operational wallet import, wallet/device/xpub client APIs, descriptor-bearing backup/import services, descriptor-policy database schema, and the shared device identity contract. `tests/fixtures/wallet-safety-required-files.json` independently pins the funds-safety files identified from PR2A and representative current hardware/address/import/signing boundaries; release tests fail when any pinned file falls outside the canonical inventory.

## Phase 3 Target-Environment Evidence

Repository-controlled generated-data evidence is current enough for the local scalability/performance claim. These gates are required before broadening production scale-out support or claiming that a specific deployment topology has the same capacity:

- Current cleanup status as of 2026-04-14 HST: no target-environment calibration run was performed in this cleanup batch because no release target topology, hardware, load balancer, Postgres, Redis, or worker sizing was provided. The local generated proof remains current; deployment-specific capacity claims remain pending until the release record captures the topology and evidence fields below.
- Last generated capacity evidence was produced 2026-04-15 UTC (proof artifacts removed from repo; available in git history at `docs/plans/phase3-compose-benchmark-smoke-2026-04-15T06-25-20-675Z.md` and `docs/plans/phase3-benchmark-2026-04-15T06-25-45-349Z.md`). Regenerate with `npm run perf:phase3:compose-smoke` when Compose startup, seeded auth, benchmark provisioning, synthetic large-wallet history, WebSocket fanout, backup validation/restore, worker queue handler, worker scale-out, Electrum ownership, Redis-backed backend scale-out, backend fanout paths, Nginx backup payload limits, runtime TLS material handling, or Postgres/Redis capacity snapshot logic change.
- The current generated profile covers 25,000 synthetic transactions, 100 authenticated transaction-history requests at concurrency 10, p95 70 ms, p99 77.17 ms, a 16.3 MiB generated restore with 25,076 records, 6 worker queue proof jobs, two-worker diagnostic processing/ownership, 100/100 Redis-bridged WebSocket clients across two backend replicas, and Postgres/Redis capacity snapshots.
- Repeat transaction history, wallet sync queue, WebSocket fanout, worker queue, backend scale-out, and worker scale-out checks on the target non-production topology when hardware, load balancer, Postgres, Redis, or worker sizing differs from the local Compose proof.
- Use approved backup restore only in a restore-safe environment, with `SANCTUARY_ADMIN_TOKEN`, `SANCTUARY_BACKUP_FILE`, and `SANCTUARY_ALLOW_RESTORE=true`, when the supported backup size exceeds the 16.3 MiB generated proof.

Do not benchmark third-party real-world wallets, addresses, or public wallet histories. Public testnet availability can be used for operator-owned fixture wallets, but scale should come from generated/regtest data or approved non-production testnet wallets rather than profiling someone else's wallet activity.

Target-environment calibration is not complete until the release record names the exact non-production topology and captures all of the following:

- Hardware or instance class, CPU count, memory, disk class, and network placement for backend, gateway, worker, Postgres, and Redis.
- Replica counts and load-balancer behavior for frontend, backend, gateway, and worker containers.
- Database and Redis connection limits, pool settings, and observed p95 latency during the run.
- Benchmark input shape: generated transaction count, history request count/concurrency/page size, WebSocket client count, worker queue job count, worker replica count, backend replica count, and approved backup size if restore is claimed.
- Strict-mode command and environment overrides, including whether the run used generated/regtest data or operator-owned testnet fixtures.
- Pass/fail decision against the initial performance gates, with any release-specific thresholds called out explicitly.

Record benchmark output under `docs/plans/` and link it from `docs/plans/codebase-health-assessment.md`.

## Phase 4 Typecheck Gate

`npm run typecheck:tests` passed after the Phase 4 unused-symbol fixture cleanup and is now a required frontend correctness gate alongside `npm run typecheck:app`.

## AI, Console, And MCP Release Gate

Releases that claim AI/MCP/Console improvements must prove both supported paths:

- Sanctuary Console remains the recommended user path and runs through authenticated backend services, the LLM egress proxy, and the shared read-tool registry.
- Direct MCP remains an advanced external-client path, defaults to loopback, and requires scoped bearer keys for every request.
- Provider credentials are write-only in admin requests and are never returned in settings responses, logs, support packages, OpenAPI examples, or restored backups.
- Console prompt history supports search, save/unsave, replay, delete, and expiration without storing raw high-sensitivity tool payloads by default.
- MCP keys can be created, listed, and revoked from **Administration -> AI Settings -> MCP Access**, and restored keys are forced revoked.
- Direct LAN MCP release notes must repeat the TLS/VPN/reverse-proxy requirement and must not present public internet exposure as supported.

Minimum local proof for touched AI/MCP/Console behavior should include the focused suites for the touched layer plus the matching typecheck/lint gates. Use `docs/how-to/ai-mcp-console.md` as the operator checklist for release-candidate smoke testing.

## Backend Coverage Policy

Backend unit coverage is enforced at literal 100% statements, branches, functions, and lines through `server/vitest.config.ts`. New reachable logic should be covered with focused unit tests before thresholds are updated or code is merged.

Allowed backend coverage exclusions are limited to generated Prisma output, type-only files, zero-logic compatibility re-export shims, side-effect-only daemon entrypoints whose behavior is covered through modules they wire together, and external-service producers that require live infrastructure and are covered by integration tests. Any `v8 ignore` pragma must state the unreachable or externally covered condition in the comment. Prefer adding a test and removing the pragma whenever the branch is reachable without live infrastructure.

The main backend coverage command is:

```bash
cd server && npm run test:unit -- --coverage
```

The required server test type gate covers the complete server test suite:

```bash
cd server && npm run typecheck:tests
```

The compatibility command `cd server && npm run typecheck:tests:full` runs the same
gate for existing local and automation workflows.

## Phase 4 Browser Auth Gate

**Resolved as of 2026-04-13.** The HttpOnly cookie migration (ADR 0001) and Web Locks-coordinated refresh flow (ADR 0002) shipped together. See ADR 0001/0002 Resolution sections and `docs/how-to/operations-runbooks.md` "Browser Auth Cookies" for the full behavior.

- The access token lives in a `sanctuary_access` HttpOnly, Secure, SameSite=Strict cookie. Scripts cannot read it.
- The refresh token lives in a `sanctuary_refresh` HttpOnly cookie scoped to `Path=/api/v1/auth`, where only refresh/logout auth handlers consume it.
- Access and CSRF cookies have identical expiry/security/host-only attributes, CSRF is overwritten on every access rotation, and set/clear paths match.
- `AUTH_CSRF_SESSION_STALE` is emitted only for the exact trusted credential stale-pair classifier; the first request is rejected, negatives remain ordinary 403s, and missing-CSRF logout/all still execute revocation and audit.
- Every server replica must pass the precursor gate before frontend stale retry/shared-lock rollout; mixed old/new issuance is not allowed and frontend rollback comes first.
- CSRF is enforced via a `sanctuary_csrf` readable double-submit cookie echoed as `X-CSRF-Token` on POST/PUT/PATCH/DELETE when the request authenticates via cookie. `Authorization: Bearer` requests (mobile/gateway) are exempt.
- Proactive refresh fires 60s before `X-Access-Expires-At`; reactive refresh on 401 retries the request once; `navigator.locks` serializes refresh across same-origin tabs; BroadcastChannel propagates `refresh-complete` and `logout-broadcast` state.
- Refresh-on-401 exempt list is only the four credential-presentation endpoints: `/auth/login`, `/auth/register`, `/auth/2fa/verify`, `/auth/refresh`. `/auth/me`, `/auth/logout`, and `/auth/logout-all` refresh-and-retry on 401 so valid-session recovery and server-side revocation both work.
- The WebSocket upgrade reads `sanctuary_access` from the `Cookie` header; the deprecated `?token=` query parameter path is removed. The client waits for the server's `'connected'` welcome message before sending any subscribe/unsubscribe frames (gating on `readyState === OPEN` races the server's async cookie auth).

Gate: `tests/api/client.test.ts`, `tests/api/refresh.test.ts`, `tests/services/websocket.test.ts`, `tests/contexts/UserContext.test.tsx`, `server/tests/unit/middleware/csrf.test.ts`, `server/tests/unit/middleware/auth.test.ts`, `server/tests/unit/api/auth.test.ts`, and `server/tests/unit/websocket/auth.test.ts` must all pass. The 100% frontend coverage gate must stay green for `src/api/refresh.ts`, the 401 interceptor branches in `src/api/client.ts`, and the `isServerReady` branches in `src/services/websocket.ts`.
