# Sanctuary recovery tracker

Baseline commit `00a8fa347` · [Audit and design decisions](2026-12-11-greenfield-audit.md)

“Verified locally” means the focused tests below passed. Integration, hardware and rollout evidence is tracked separately. No live funds are needed for these checks.

| ID | Priority | Status | Evidence and acceptance criteria |
| --- | --- | --- | --- |
| ENV-1 | High | Verified locally | A clean Windows ARM64 lifecycle install and production frontend build passed with Node 24.24.0 and npm 12.0.2. Nested npm launchers must point to the same runtime. |
| ENV-2 | Medium | Verified locally | Blocking I/O checker flagged all six allowlisted paths on Windows. Require the listed path to pass and an unlisted file with the same basename to fail. |
| REC-1 | High | Verified locally | A public URL previously implied receiving capability. Require explicit support, suppress issuance, keep sender negotiation and release-original working. Verify valid legacy links still receive the documented unavailable response. |
| REC-2 | High | Verified locally | Failed Payjoin generation previously exposed a plain address as a Payjoin URI. Withhold QR and copy until ready or explicitly switched off. Reject sub-satoshi amounts, discard stale results and reuse the send amount parser. |
| EVT-1 | High | Verified locally | Batch events previously assigned net spend to the first recipient. Preserve recipient order, repeated outputs and amounts. Exclude change and consolidation. Return an empty list when legacy metadata lacks outputs. |
| SEND-1 | High | Verified locally | Exercise refresh and navigation failures after acceptance. Preserve the accepted result without invoking the send failure callback. |
| SEND-2 | High | Verified in regtest | Interrupted a disposable worker after Bitcoin Core accepted the payment. Recovery, a second restart and a PostgreSQL snapshot restore passed. The transactional outbox now covers interruption between posting and handoff. See [broadcast alert recovery](../reference/wallet-capabilities.md#broadcast-alert-recovery) for delivery limits. |
| EVT-2 | High | Verified locally | Versioned internal accounting separates debit, external outputs, fee and peer contribution. Preserve existing socket fields. |
| REC-3 | Medium | Verified locally | Ran current and legacy Receive components against the opposite status handler over loopback with fixture authentication and configuration. Chrome decoded the displayed QR and matched the address and clipboard in both directions. |
| ARCH-1 | Medium | Verified locally | Split format dispatch and network selection from the transactional writer. Both import cycles removed. Retained existing import validation and transaction boundaries. |
| PROD-1 | Medium | Verified locally | Updated maturity claims and [capability matrix](../reference/wallet-capabilities.md). Added wallet-scoped pending status with automatic refresh, recovery timestamps and stable pages of 20 unresolved broadcasts. Verified paging in PostgreSQL after the boundary payment was recorded. |
| ENV-3 | Medium | Partial | Clean installs, Prisma generation, frontend builds, signer capability tests and a Docker frontend builder comparison passed. The frontend, server and gateway Docker builder stages passed. Node 26 passed the isolated service checks below. CI runner and emulator qualification remain open before changing the pins. |

## Follow-up validation on 11 December 2026

### Recovery and rollback

With a disposable PostgreSQL 18 database and the repository-pinned Bitcoin Core 31.1 image on an isolated regtest network, a test worker wrote a short-lived claim, submitted a locally signed transaction and terminated immediately after Core returned its transaction ID. A fresh process queried Core through a test adapter, authenticated the bytes and ran the production reconciliation and posting code. One wallet input was spent and the ledger showed a single debit of 5,000,000,000 satoshis including a 10,000 satoshi fee. A second restart left the posting alone. Restoring the pre-recovery database dump into a separate database reproduced the same result. No payment was resubmitted.

This exercise used synthetic signing intent data, a Core CLI adapter and mocked notification sinks. It tested database restoration. A production service rollback, physical-device signing and external notification delivery require separate evidence. The committed PostgreSQL regression also puts a malformed accepted record ahead of an expired claim with a batch size of one. The second pass must reach the recoverable record. A separate unit test injects a failed acceptance write after a positive lookup and forbids another submission.

The affected Windows backend run passed 4,273 tests with 434 skipped. The disposable PostgreSQL run passed 59 tests. A separate WebSocket and backup run passed 683 tests. These counts overlap. Windows backup fixtures now use native paths and the client WebSocket server lets an in-progress protocol close transmit its status code.

### Runtime comparison

Clean source copies of e6101385c used the same lockfile, npm 12.0.2 and separate dependencies. Both completed the install lifecycle including Prisma generation, shared compilation and a Vite production build. After applying the follow-up sources, each passed 996 frontend and 794 server tests including signer capability, recovery and WebSocket checks. Node 26.13.1 required an isolated change to the development engine constraint and reported package engine warnings. An isolated frontend Docker builder also completed on Node 26.15.0 Alpine with npm 12.0.2. No engine changes were applied to the checkout.

On Windows ARM64, putting Node 24 first on PATH was insufficient when the only npm.cmd was next to Node 26. For the clean install, a temporary npm.cmd invoked the same absolute node.exe and npm-cli.js paths for the outer and nested commands. Put that launcher's directory first on the process PATH, then the matching Node directory. Check both npm.cmd -v and node -v before running npm ci. Git hooks were disabled in the disposable source copies. Some shell tests also need Git Bash, Linux-specific tools and longer Windows subprocess timeouts.

### Node 26 service check on 12 December 2026

A temporary archive of `cf347f070` used Node 26.15.0 Alpine (digest `sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e`) and npm 12.0.2. The experiment changed the Node engine ranges in the archive's manifests and lockfile and the Node base in the server and gateway Dockerfiles. The application, migration and gateway images built and ran as UID 1001. No images were published.

On a Docker internal network with disposable PostgreSQL 18, the Compose-pinned Redis image and temporary credentials, the migration entry point succeeded twice against the same database. The API waited for the worker heartbeat when the worker was absent. With the worker running, worker `/ready`, API `/health` and gateway `/health` each returned HTTP 200. The gateway used internal HTTP without published ports. This check did not exercise TLS, external providers, real wallets, CI runner images or signing emulators on Node 26. Retain Node 24 for the supported build until those remaining dependencies are qualified.

## Initial local evidence on 11 December 2026

All 642 focused tests passed on each of Node 24.24.0 and Node 26.13.1 on Windows ARM64. The run comprised 199 frontend and tooling tests, 432 server tests and 11 gateway tests. Both runs invoked Vitest directly with dependencies installed under Node 24. This comparison does not establish a clean Node 26 install or complete build compatibility.

The September [npm decision](npm12-toolchain-2026-09-19.md) deferred Node 26 until LTS. The [Node release schedule](https://github.com/nodejs/Release/blob/main/schedule.json) places that transition on 28 October 2026. Test a coordinated upgrade before changing package engines, CI runners, container pins and emulator images.

The default Windows Node 26 and npm 11 launchers failed the project engine check. A temporary npm 12.0.2 installation and compatible Node 24 runtime succeeded with npm ci --ignore-scripts, followed by explicit shared compilation and Prisma generation. The later clean-install comparison above verified the ordinary lifecycle with the corrected launchers. Neither the lockfile nor runtime pins changed.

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
