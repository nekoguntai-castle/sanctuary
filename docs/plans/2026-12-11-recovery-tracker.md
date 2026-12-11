# Sanctuary recovery tracker

Baseline commit `00a8fa347` · [Audit and design decisions](2026-12-11-greenfield-audit.md)

“Verified locally” means the focused tests below passed. Integration, hardware and rollout evidence is tracked separately. No live funds are needed for these checks.

| ID | Priority | Status | Evidence and acceptance criteria |
| --- | --- | --- | --- |
| ENV-1 | High | Partial | Reproduce installation and test runs on Windows ARM64. Check the Node and npm versions seen by nested workspace commands. |
| ENV-2 | Medium | Verified locally | Blocking I/O checker flagged all six allowlisted paths on Windows. Require the listed path to pass and an unlisted file with the same basename to fail. |
| REC-1 | High | Verified locally | A public URL previously implied receiving capability. Require explicit support, suppress issuance, keep sender negotiation and release-original working. Verify valid legacy links still receive the documented unavailable response. |
| REC-2 | High | Verified locally | Failed Payjoin generation previously exposed a plain address as a Payjoin URI. Withhold QR and copy until ready or explicitly switched off. Reject sub-satoshi amounts, discard stale results and reuse the send amount parser. |
| EVT-1 | High | Verified locally | Batch events previously assigned net spend to the first recipient. Preserve recipient order, repeated outputs and amounts. Exclude change and consolidation. Return an empty list when legacy metadata lacks outputs. |
| SEND-1 | High | Verified locally | Exercise refresh and navigation failures after acceptance. Preserve the accepted result without invoking the send failure callback. |
| SEND-2 | High | Partial | PostgreSQL replay after a lost completion write, policy retry and concurrent recovery tested with simulated network responses. Process termination and live node rehearsal remain. A crash between insert and dispatch can lose a notification. |
| EVT-2 | High | Verified locally | Versioned internal accounting separates debit, external outputs, fee and peer contribution. Preserve existing socket fields. |
| REC-3 | Medium | Partial | Chrome decoded the plain address QR and confirmed clipboard equality against simulated legacy and current status responses. Live mixed-version deployment remains untested. |
| ARCH-1 | Medium | Verified locally | Split format dispatch and network selection from the transactional writer. Both import cycles removed. Retained existing import validation and transaction boundaries. |
| PROD-1 | Medium | Verified locally | Updated maturity claims and [capability matrix](../reference/wallet-capabilities.md). Added wallet-scoped pending status with automatic refresh for up to 20 recent unresolved broadcasts. |
| ENV-3 | Medium | Partial | Evaluate Node 26 in an isolated comparison using the same npm version, lockfile, app tests, Prisma generation, Docker builds, CI runner and signer harnesses. Preserve the existing pins until the comparison passes. |

## Local evidence on 11 December 2026

All 642 focused tests passed on each of Node 24.24.0 and Node 26.13.1 on Windows ARM64. The run comprised 199 frontend and tooling tests, 432 server tests and 11 gateway tests. Both runs invoked Vitest directly with dependencies installed under Node 24. This comparison does not establish a clean Node 26 install or complete build compatibility.

The September [npm decision](npm12-toolchain-2026-09-19.md) deferred Node 26 until LTS. The [Node release schedule](https://github.com/nodejs/Release/blob/main/schedule.json) places that transition on 28 October 2026. Test a coordinated upgrade before changing package engines, CI runners, container pins and emulator images.

The default Windows Node 26 and npm 11 launchers failed the project engine check. A temporary npm 12.0.2 installation and compatible Node 24 runtime succeeded with npm ci --ignore-scripts, followed by explicit shared compilation and Prisma generation. The ordinary lifecycle install remains unverified with the corrected launchers. Neither the lockfile nor runtime pins changed.

Windows fixes include native URL conversion in server and gateway Vitest configs and explicit AppRoutes directory imports to distinguish the component from appRoutes.tsx. Frontend and server source and test typechecks passed. ESLint passed on changed production TypeScript. All eight checks listed below passed. Subsequent Node 24 runs passed 3,048 focused server tests, 1,042 frontend tests and 58 integration tests against disposable PostgreSQL 18. These totals overlap earlier runs. The wider Windows runs still had 10 failures in backup and WebSocket tests and 60 frontend tooling and harness failures on retry. Check Linux CI before merging. Physical devices, live node behavior and deployment rollback require separate release testing.

## Reproduction

Use the repo toolchain in a clean checkout. The default baseline is Node 24.22.3 from `.nvmrc` and npm 12.0.2 from `package.json`. Run `node -v` and `npm -v` from the checkout and verify that both launchers resolve to the intended installation. On Windows a system npm launcher can select the adjacent system node.exe even when a different Node is first on PATH.

Run `npm ci` at the root. Build shared types with `npm run build --workspace=shared` and run `prisma generate` from the server workspace when preparing dependencies without lifecycle scripts.

### Focused regression commands

```sh
node scripts/check-bitcoin-network-boundaries.mjs
node scripts/check-safety-catch-guards.mjs
node scripts/check-blocking-io.mjs
node scripts/check-architecture-boundaries.mjs
node scripts/check-api-body-validation.mjs
node scripts/check-browser-auth-contract.mjs
node scripts/check-openapi-route-coverage.mjs
node scripts/check-wallet-sync-mutation-boundaries.mjs
npm run test:run -- ReceiveModal useBroadcast.test.tsx checkBlockingIo Payjoin AppRoutes.authPhase App.branches
node node_modules/vitest/vitest.mjs run --config gateway/vitest.config.ts tests/unit/middleware/trailingSlash.test.ts
npm --prefix server run test:run -- tests/unit/api/payjoin.test.ts tests/unit/api/openapi.test.ts tests/unit/services/bitcoin/transactionService.broadcast.test.ts tests/unit/services/payjoinService.test.ts tests/unit/services/featureFlags/definitions.test.ts
```
