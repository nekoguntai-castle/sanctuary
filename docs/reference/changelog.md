# Changelog

All notable changes to Sanctuary are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Gateway: `GET /status` reports each push provider as `absent`, `valid` or `invalid` (with a reason), the backend link as `disabled`, `connecting`, `authenticated` or `auth_failed`, and the time of the last backend event (to callers inside the container only). `/info` reports the real gateway version instead of `0.1.0`. `/health` is unchanged. A push credential file that is present but invalid (a directory, unreadable, or not a JSON object) is logged at error at startup; the gateway still starts.
- Diagnostics read from the API process's memory say so. `GET /api/v1/health` `components.electrum.details.scope`, `GET /api/v1/admin/metrics/cache` `scope` and the support package's Telegram collector (`circuitBreakerScope`, `circuitBreakerNote`) are labelled `api-process`. The Electrum message when the API holds no breaker is now `No circuit breaker registered in the API process`.
- Support package: when the generator fences itself after a collector fails to stop, the API logs it at error, `POST /api/v1/admin/support-package` returns `503 support_package_generation_fenced` instead of the generic failure, the Support settings page says to restart the API service, and `GET /api/v1/health` reports a new `supportPackage` component (`details.fenced`). Other generation failures are now logged with a fixed code.
- Worker diagnostics report facts beside intent. The worker's `/metrics` JSON and, when requested, the diagnostics snapshot (and so the support package's `notificationWorker` collector) gain `subscriptionFacts`: `lockHeld`, `trackedAddresses`, `subscribedAddresses` and `pendingUnconfirmedLockReleases`. The existing `subscriptionOwner` and `subscribedAddresses` fields keep their meaning (manager running; tracked set). The diagnostics protocol stays at version 1: the new field is opt-in per request.
- Monitoring: the worker exports `sanctuary_subscription_status_refresh_tracking_since_timestamp_seconds{network}` from boot, and `SubscriptionStatusRefreshStalled` now uses `completed or tracking_since`. Before, a network that never completed a refresh pass after a worker restart had no series and the alert could not fire. Operators who copied the alert expression should update it.
- Startup now checks that `ENCRYPTION_KEY` and `ENCRYPTION_SALT` are the ones the database was encrypted with. The backend, worker and MCP server store a non-secret key check value on their first start and compare it on every later start. With a different key they log `FATAL: ENCRYPTION_KEY/ENCRYPTION_SALT do not match this database` and exit, instead of starting normally and failing at the next 2FA login or node connection. On the first start after upgrading, the check value is stored without operator action; if users with 2FA enabled or enabled webhook endpoints have stored secrets and none of them decrypt, that start is refused too. If the original key is lost, `SANCTUARY_ACCEPT_ENCRYPTION_KEY_CHANGE=<fingerprint from the log>` binds the database to the configured key for one start. See `docs/how-to/runtime-secrets.md`, "Encryption Key Check".
- Backups record the key check value of the instance that made them. Validating or restoring a backup made under a different key now warns about it up front. Older backups produce no warning.
- `GET /api/v1/health` reports `components.startup.details.encryptionKeyCheckOk`.

### Changed

- The login screen stays on screen while a sign-in, registration or two-factor check is in progress. It was replaced by the loading skeleton for the length of the request. The button shows progress and the fields cannot be edited until the request ends.
- An unrecognised `NODE_ENV`, `BITCOIN_NETWORK` or `ELECTRUM_PROTOCOL` now stops the backend, worker and MCP server at startup with an error that names the variable, the value and the accepted values. Before, `BITCOIN_NETWORK=Testnet4` ran as mainnet and `NODE_ENV=staging` ran as development. The gateway does the same for `NODE_ENV` and `TLS_MIN_VERSION` (`GATEWAY_TLS_MIN_VERSION` in compose). Values are case-sensitive; unset values keep their defaults, and `BITCOIN_NETWORK=testnet` still means `testnet3`.
- `docker-compose.yml` sets `NODE_ENV=production` for the backend, worker, MCP server, gateway and LLM egress proxy as a fixed value. A `NODE_ENV` exported in the operator's shell no longer reaches the containers.
- `PUT /api/v1/admin/settings` rejects unknown keys and wrong-typed values with a 400 before anything is stored, and no longer coerces values. Thresholds and ports must be JSON integers in range (confirmation thresholds 1 to 1000), and switches must be JSON booleans. Before, a string such as `"3"` was stored and every reader fell back to its default.
- At startup the backend logs one warning that lists stored settings whose value fails validation and is therefore not read as stored (most are read as the default). Re-save those settings in the admin UI.

### Fixed

- A sign-in refused because the email address is not verified now shows the "Resend verification email" button, with the typed username and password kept. The button was lost when the login form was rebuilt after the request, so it never appeared.
- A failed sign-in or registration keeps what was typed. The fields were emptied after every failed attempt, and a failed registration also switched the form back to sign-in.
- A sign-out that the server did not confirm is no longer silent. The browser is still signed out locally, and the login screen says that the session may still be active on this device and offers to try again. Before, a failed request (for example, while offline) left the session cookies valid with no sign of it.
- The two-factor setup window cannot be closed while the verification code is being checked, so the backup codes are always shown once two-factor authentication is on. Closing it at that moment enabled two-factor authentication without ever showing the codes. The backup-codes window has the same protection while new codes are generated.
- Worker: a failed Electrum health ping now closes the subscription connection the same way a dropped socket does. Before, the network was only marked down, so the old connection stayed open with its handlers attached: it kept delivering address activity beside its replacement, and when it finally closed it triggered a second, redundant resubscribe.
- Worker: a network whose first Electrum subscription connect failed no longer closes the shared request connection. Stopping the worker or losing subscription ownership while that network was waiting to reconnect closed the connection that sync and other requests use on a singleton-mode network (or after a pool fallback), failing whatever was in flight on it.


## [0.9.2] - 2026-11-21

### Security

- The server, gateway, frontend build and LLM egress proxy images move to Node.js 24.22.3 (from 24.22.2) for the Node.js security release of 2026-11-10.
- Signing dependencies: `bitcoinjs-lib` 7.0.5 (from 7.0.2), `tiny-secp256k1` 2.2.5, `bip39` 3.1.2, `cbor-x` 1.6.9 and `@keystonehq/bc-ur-registry` 0.8.1. `bitcoinjs-lib` now checks a PSBT input's previous transaction against the input before using its amount for the fee, and rejects a witness UTXO that disagrees with it. The CBOR decoders gain size, depth and truncation limits. Regenerated address and PSBT vectors are unchanged apart from version labels; see `docs/plans/signing-upgrade-evidence-2026-11-18.md`.
- `effect` is pinned to 3.22.4 (from 3.20.0) through root overrides, fixing a regular-expression denial of service in `Schema.TemplateLiteral` decoding (GHSA-7589-6fvf-x4pw, high). It reaches the tree only through the Prisma CLI's `@prisma/config`, whose newest 7.x release pins 3.20.0 exactly. Fixed rather than waived.

### Changed

- CI: the critical mutation shards are split by measured wall time. Shard 1 is address derivation; shard 2 is PSBT validation, broadcast, the signing-intent repository, auth and access control; shard 3 is `signingIntent/**`. Removing the unkillable mutants from `xpubConversion.ts` (#1522) and killing the survivors in `descriptorDerivation.ts` and the signing-intent schemas (#1524, #1525) changed what each slice costs. The gate's files and thresholds are unchanged.
- CI: the CI and address-verifier toolchain moves to Node.js 24.22.3, matching the production images. The `sanctuary-ci-go` runner image is rebuilt with it. The `sanctuary-ci-playwright` browser image is rebuilt on the current fleet base image (`act-ubuntu-node:26.13.1`, which carries Node 24.22.3 in its tool cache); Playwright and Chrome are unchanged.
- CI: the browser and render E2E lanes move to Playwright 1.65.1 (from 1.64.1) and Chrome for Testing 158.0.8127.36 (from 157.0.8103.38). The `sanctuary-ci-playwright` image is rebuilt with both, still sandbox policy revision 1.

## [0.9.1] - 2026-11-13

### Changed

- An invalid WebSocket limit now stops startup instead of disabling the limit. `MAX_WEBSOCKET_CONNECTIONS`, `MAX_WEBSOCKET_PER_USER`, `MAX_WS_MESSAGES_PER_SECOND`, `MAX_WS_SUBSCRIPTIONS`, `WS_GRACE_PERIOD_LIMIT` and `WS_MAX_QUEUE_SIZE` must be integers of 1 or more, and `WS_QUEUE_OVERFLOW_POLICY` must be `drop_oldest`, `drop_newest` or `disconnect`. Before, a value such as `MAX_WEBSOCKET_PER_USER=abc` was read as NaN and the per-user connection limit silently stopped applying.
- An invalid Electrum pool setting now stops startup with a named error instead of being read as NaN. The `ELECTRUM_POOL_*` values must be integers; the connection counts may be 0, and the interval and timeout values must be 1 or more.
- `GET /api/v1/health` no longer reports `queueLength` and `activeSyncs` under `components.sync`, and the "Sync queue appears stalled" state is gone. They came from an in-process queue that was retired when sync moved to the worker, so they always read 0.
- `GET /api/v1/health/circuits` and the support package's circuit-breaker section carry `scope: "api-process"`. Breakers are per process. The worker's breakers are now in the support package's `notificationWorker` section (`value.circuitBreakers`), with bucketed counts.
- The LLM egress proxy applies one rate limit per caller across all AI routes. The label and query routes had their own counter, so a caller could make twice the configured number of requests per minute.

### Fixed

- A consolidation broadcast from the app now sends its push notification to users who enabled consolidation notifications. It was announced to the push gateway as a sent transaction, so it followed the "sent" preference: a user with consolidation on and sent off got no push, and one with the reverse got one. The live event now carries the consolidation type and the fee as its amount, as a consolidation found by sync does, so the browser notice reads "Consolidation" with the fee.
- A transaction push is no longer dropped when the push gateway is disconnected or the recipient lookup fails. The backend holds the event (up to 200 events, for up to 10 minutes) and sends it when the gateway reconnects or on the next 30-second heartbeat. This covers new transactions and first confirmations. Events it gives up on, after three failed lookups or when the hold expires, are logged and written to the dead-letter queue under `push` / `gateway_event`, at most one entry every 10 minutes. Held events are kept in memory, so a backend restart while the gateway is down still loses them.
- A transaction push is no longer dropped after the push gateway disconnects while Redis is unreachable. The backend's own leftover presence record made it conclude that another API instance had the gateway, so for up to 90 seconds it neither held nor recorded the event.
- Held transaction pushes are sent in the order they were accepted. A newer push could overtake a held one, so "Transaction Confirmed" could arrive up to 30 seconds before "Bitcoin Received" for the same transaction.
- A held transaction push is kept through a database outage for the full 10 minutes. It was given up on after three failed recipient lookups, about a minute. An event is now given up on early only when its lookup keeps failing while the next event's lookup works.
- The push for a consolidation sent from the app reads "Consolidation Sent" with the fee. It read "Bitcoin Sent" with the fee shown as the amount sent.
- Push-loss records are more accurate: a non-push event delayed past the hold window is no longer counted as a lost push, a push still being prepared when the backend shuts down is recorded, and each record names the API instance that wrote it.
- The MCP server now receives the hardware-wallet operator attestation. `docker-compose.yml` passed it to the backend and worker only, so the MCP address resource refused receive addresses that the web UI showed for an attested Trezor wallet.
- Live updates recover from a failed start of the Redis WebSocket bridge. One failed attempt used to leave the backend or worker in local-only mode until the container restarted; the bridge now retries with backoff. The worker `/health` response reports the bridge as `uiEventBridge` (informational, not part of the healthy verdict).
- A wallet-level push (AI insight, consolidation suggestion) sent while the push gateway is disconnected is now reported as a failure, so it is retried or recorded instead of being counted as delivered and dropped. The backend records its gateway connection in Redis for the worker to check.
- Logging in on one browser tab no longer leaves other tabs showing the previous user while acting as the new one. The other tabs now switch to the new session.
- The forced change-password dialog no longer reappears for the next user who logs in on a tab where a default-password session ended without a reload.
- Persistent in-app notifications are stored with their owner. A session that ended without a logout (expired cookie, or a login in another tab) could show one user's warnings to the next user of the same browser.
- AI and Intelligence availability are checked again for each session instead of being cached for the life of the tab.
- AI features recover without a wait after the LLM egress proxy restarts. The proxy now stamps every response with a boot id, and the server pushes the provider config again as soon as the id changes. Before, three proxy routes answered "not configured" with 200 or 400, so the restart went unnoticed for up to five minutes.
- Loading the Intelligence status no longer uses up the worker's allowance at the LLM egress proxy. The status check ran in the worker's rate-limit bucket, so repeated page loads could make scheduled analysis skip a run. A rate-limited check is now reported as `rate_limited` instead of "proxy unreachable".
- AI and Intelligence controls come back without a hard reload. An "unavailable" answer (for example, the proxy was still starting) is checked again when a page using it opens more than a minute later.
- The receive dialog stops offering a fetched address once the wallet marks it used, and fetches the next unused one. A payment arriving while the dialog was open could leave the paid address on screen as unused.
- The push gateway reports a missing `GATEWAY_SECRET` once instead of retrying and logging an error every five seconds.
- The worker no longer logs "Subscription checkpoint work remains durable for recovery" about once a minute on a healthy system. The one-second recovery check could read a checkpoint in the instant the status refresh had it marked pending, subscribe to that address a second time, and report the lost completion as unavailable work. The check now reads in the same serialized lane as those writes.

### Security

- `npm audit --omit=dev` is clean again; it had three production findings.
  - `node-forge` 1.4.2 → 1.4.3 via a root override, because `@parse/node-apn` (gateway APNs push) pins it exactly, even in its newest 8.2.0. 1.4.3 fixes GHSA-6889-vf6x-f3g5, GHSA-w4xr-hqv8-ch44, GHSA-6cv4-p8m7-4r25 and GHSA-j8rw-jp99-435v. None of them was reachable: the gateway uses APNs token auth, and `node-apn` uses forge only for PEM/PKCS#12 certificate parsing.
  - `fast-xml-parser` 5.11.1 → 5.12.0, fixing GHSA-474x-hrwr-fgx4. It is a root dev dependency (the Jade JUnit verifier), and the gateway also resolves it through `firebase-admin` → optional `@google-cloud/storage`. The bump was split out of Renovate's blocked non-major dev group, which also carries funds-critical packages that need a coordinated bump.

## [0.9.0] - 2026-11-10

### Added

- An operator can now enable Trezor on their own instance without Tier 3 physical-device evidence, on their own attestation (`docs/plans/trezor-connect-10-migration.md` §9c; `docs/reference/hardware-wallet-validation.md`, "Per-Instance Operator Attestation").
  - Set `HARDWARE_WALLET_OPERATOR_ATTESTED_VENDORS=trezor` and `HARDWARE_WALLET_OPERATOR_ATTESTATION_ACK=not-tier3-verified` in the runtime env, then restart. Without both, nothing changes.
  - With them, the server and client unlock every Trezor capability for exact catalog models on that instance, and the UI labels the device "Operator-attested, not Tier 3 verified".
  - Default behavior is unchanged. The static capability rows, the compatibility statement and release evaluation all stay fail-closed, and every signing safety check still runs.

### Changed

- Trezor moves to Connect 10.0.1, because Connect 9 is end of life: Trezor no longer fixes it and plans to shut down the `connect.trezor.io/9` host it depends on (`docs/plans/trezor-connect-10-migration.md`, Phase B).
  - Every call now goes through Trezor Suite: Suite desktop 26.7.2 or newer on the computer running the browser, or the Suite Web window Connect opens when desktop isn't running. The Sanctuary server can stay on a remote machine.
  - Payload changes for Connect 10:
    - coins are sent as `btc`/`test`/`regtest`;
    - passphrase state is sent as a `DeviceState` object;
    - multisig pubkey order uses the protocol enum value;
    - every input carries its amount, with legacy inputs reading it from `nonWitnessUtxo`;
    - Connect debug logging is off.
  - "Canceled" and a declined Suite permission prompt map to clear messages.
  - The Trezor bundle chunk shrinks from about 530 KB to 63 KB.
  - `@trezor/connect` is now dev-only (emulator proof). The `axios` override (1.21.1) covers its Stellar SDK chain. The unused `toml` override and the stale install-script and deprecation entries are removed. `buffer` and `bip66`, previously only present through Trezor 9's tree, are declared explicitly.
  - This removes `elliptic`, `tiny-secp256k1@1` and `crypto-browserify` from the Trezor path (#537).
  - The Tier 2 emulator proof now runs over Trezor's node bridge, because Connect 10 no longer speaks the trezord-go protocol.
  - Trezor capability rows stay fail-closed unless an operator attests the instance (see Added).
- The Trezor SDK is now confined to one boundary module, `src/services/hardwareWallet/adapters/trezor/connectClient.ts`, ahead of the move to Trezor Connect 10 (`docs/plans/trezor-connect-10-migration.md`). The adapter talks to Connect through Sanctuary's own `TrezorConnectClient` interface and types, signing payloads are typed instead of `any`, and ESLint rejects `@trezor/*` imports anywhere else in production source. Trezor behavior is unchanged: the same Connect 9.7.3 calls, settings, coin labels and error messages.

### Fixed

- The backend builds its OpenTelemetry resource with the 2.x API (`resourceFromAttributes`). Since the 2.x upgrade every start logged `Failed to initialize OpenTelemetry: Resource is not a constructor`, and no traces reached Jaeger (#1496).

## [0.8.88] - 2026-11-09

### Changed

- CI: the critical mutation shards warn at 2,700 s instead of 1,200 s. Since `xpubConversion.ts` moved to shard 2 (#1466), the three shards took 1,102-2,495 s over 20 runs (medians 1,705, 2,078 and 2,005 s) and none came within 18 minutes of the 60-minute deadline, but 59 of those 60 shard jobs logged the 1,200 s warning, so it carried no signal. A warning now means the shard is within 15 minutes of timing out.

### Fixed

- The API and the worker recover state they missed while the Redis event bus was down (#1492, following #1489):
  - Redis pub/sub delivers at most once, so a process now resynchronises when its subscriber reconnects and when a peer announces that one of its publishes failed. Announcements retry every 5 s until shutdown, and a failed re-subscribe retries after 1 s.
  - On resync the wallet cache is cleared. Price and fee entries are kept: they expire within 60 s, and the price cache also holds the stale-price fallback.
  - On resync the API and the worker reapply the Electrum configuration only if the stored node and server settings differ from the ones they last applied, so a Redis blip no longer resets every Electrum connection.
  - A feature Electrum pool (for example silent payments) built while the configuration could not be read is re-probed every 30 s and retired once the configuration is readable, so the next request rebuilds it for its own servers.
  - The worker now runs cache invalidation, so confirmations and transactions it detects clear the API's cached wallet data.
- The backup modal's "don't show again" choice saved in browser storage by older versions is carried over to the account preference, and the browser key is removed once the preference reads back as set (#1492).

## [0.8.87] - 2026-11-09

### Changed

- CI and build: every remaining `curl` that saves a release or toolchain archive now retries timeouts and HTTP 5xx errors (`--retry 3`; not `--retry-all-errors`, which the older curl in the `act-ubuntu` image rejects) and has connect and total timeouts: the Node and npm bootstrap, the go-runner and Ledger emulator images, the vendored Forgejo artifact build, the Bitcoin Core image build and the local gitleaks install. All of them already failed on HTTP errors and checked a digest or signature. `check-workflow-composition.test.sh` now fails on any new `curl` download that lacks `--fail` and `--retry`, unless it reads the HTTP status itself.
- CI: the `Code Quality` gitleaks and actionlint installs now fail on an HTTP error, retry transient ones, and stop a stalled download after 120 s. The gitleaks archive is checked against a pinned SHA-256 (`GITLEAKS_LINUX_X64_SHA256`) before it is extracted, as actionlint's already was. Before, `curl -sSL` saved a GitHub 504 error page as the archive, and the secret scan failed with "not in gzip format" (run 23026); the gitleaks binary also ran without its digest being checked.
- CI: `Full Browser E2E` keeps each group's Playwright per-spec timing. Playwright clears `test-results/` before every group, so the `playwright-results-browser` artifact held only the last group's `playwright-timing.{json,md}`. Each group now writes to `.tmp/ci-timing/browser/<group>/`, uploaded on every run as `playwright-timing-browser`. This is step 1 of `docs/plans/browser-e2e-group-split.md`.
- CI: the `admin-auth` and `wallet-lifecycle` browser-flow groups are each split in two by measured spec time, into `admin-operations`, `auth-accessibility`, `wallet-create-import` and `wallet-journeys`. On hosts shared with mutation work they ran 180-200 s and 214-255 s against a 240 s hard budget, and `wallet-lifecycle` failed it once. Every group keeps the same 120 s / 240 s budget, and the group test now fails if a group has no budget entry. Step 3 of `docs/plans/browser-e2e-group-split.md`.
- CI: the `wallet-transactions` and `wallet-experience` browser-flow groups are split the same way, into `wallet-error-recovery`, `wallet-send`, `wallet-dashboard` and `wallet-settings`. After the first split they became the longest groups, at 189 s and 201 s on a host shared with mutation work. Full Browser E2E now runs eight groups, each at 120 s / 240 s.

### Fixed

- The API replicas and the worker no longer drift apart on state that one of them changed (#1489):
  - Transaction confirmations in the API are counted from the durable network header checkpoint, not from the block height the process saw at startup.
  - The price provider set is re-read every 30 s, so a change made through another process takes effect.
  - Wallet, price and fee cache invalidations, and Electrum server configuration changes, now reach every API process over the Redis event bus.
  - The LLM egress proxy's configuration is tracked in Redis, so a change to the AI settings always reaches the proxy, including disabling it. The credential is never sent while AI is disabled.
  - Draft notifications are deduplicated across replicas with a Redis claim, released again if every channel failed.
  - An Electrum pool built from a failed configuration read is marked degraded and re-probed every 30 s instead of being kept for good.
  - A worker-health takeover needs 3 failed probes in a row instead of 1.
  - A failed lazy import (hardware-wallet runtime, BitBox) is retried instead of being cached.
  - A feature-flag database fallback no longer pins its value in the cache.
  - Dismissing the backup-complete dialog is saved as a per-user preference instead of in the browser's localStorage. Users who had dismissed it before will see it once more.

  No schema change.

## [0.8.86] - 2026-11-07

### Changed

- CI: the sandboxed Chromium child's CPU quota is raised from 2 to 4 CPUs (`BROWSER_CONTAINER_RESOURCES.NanoCpus`). Host snapshots showed the 2-CPU cap binding on every sandboxed browser run (20-98 s throttled per child), which made `wallet-lifecycle` run 190-257 s against 46-68 s before the sandbox and tripped its 240 s hard budget on a busy host. The sandbox restrictions and the performance budget are unchanged. The runner also records the child's `usage_usec`, `nr_throttled` and `throttled_usec` in the browser report (`cpuThrottling`) and prints a `CI browser CPU` notice beside the timing output.
- CI: `forward-live-annotations.mjs` now forwards the `CI browser CPU` notice to the live job log. It had stayed in the step's diagnostic log, which is uploaded only on failure, so green runs carried no per-group throttling figure.

### Fixed

- CNY, INR and KRW prices went stale whenever CoinGecko rate-limited the server, because CoinGecko was their only provider. Coinbase now also serves CHF, AUD, JPY, CNY, KRW and INR, so every supported currency has a second source.
- The price service could build its providers several times at startup. Concurrent first requests each ran initialization, so about ten CoinGecko instances each sent a startup health-check request and kept their own rate-limit cooldown, which tripped CoinGecko's limit immediately. Initialization now runs once and is shared.
- Kraken prices for CHF and AUD always failed with `EQuery:Unknown asset pair`. Kraken lists those pairs as `XBTCHF` and `XBTAUD`, not `XXBTZCHF` and `XXBTZAUD`.

## [0.8.85] - 2026-11-06

### Added

- The periodic subscription status refresh, which catches a missed Electrum scripthash notification (#908), is now visible. The worker exports `sanctuary_subscription_status_mismatches_total{network,source}` (status changes that raised sync intent, by `notification`, `subscribe`, `reconnect` or `refresh`), `sanctuary_subscription_status_refresh_pages_total{network,outcome}` and `sanctuary_subscription_status_refresh_cycle_completed_timestamp_seconds{network}`, plus the `SubscriptionStatusRefreshStalled` and `SubscriptionStatusMissedNotifications` alerts. A refresh pass that crosses a disconnected network, a lost ownership or a failed page no longer counts as a completed cycle. ADR 0004, the operations runbook ("Is sync current?") and `server/ARCHITECTURE.md` now describe the backstop. No schema change.

### Changed

- CI: the critical mutation gate's shard 1 ran 38-59 minutes against its 60-minute deadline and timed out on busy runner hosts, while shard 2 finished in about 75 seconds. `xpubConversion.ts`, about 55% of shard 1's test executions, now runs in shard 2, so no shard is expected to need more than about 30 minutes uncontended.

### Removed

- The stale-wallet scheduler compatibility layer that v0.8.67 retired (#933): marker-absent `check-stale-wallets` scheduling, startup catch-up, the cutover and its marker policy, the `check-stale-wallets` handler, and the unused `SYNC_STALE_BATCH_SIZE`, `SYNC_STAGGER_DELAY_MS` and `SYNC_STARTUP_CATCH_UP_*` settings, which already only logged a deprecation warning. Every recurring-schedule reconciliation still removes a leftover `check-stale-wallets` repeatable and stale-only queued jobs, and backups keep the retired marker for rollback to v0.8.67–v0.8.84. **Upgrades are now supported from v0.8.67 or later**; the v0.8.66 `wallet-sync-retirement` upgrade lane was removed.

### Fixed

- CoinGecko rate limiting no longer starves price lookups. Spot prices for all requested currencies are now fetched in one batched request instead of one request per currency, and an HTTP 429 puts the provider in a cooldown that honours `Retry-After` (capped at 15 minutes) instead of retrying into the limit, so other providers answer meanwhile (#1467).
- Wallet sync status no longer marks a quiet wallet stale because time has passed. `isStale` on `GET /sync/status/:walletId` is now true only for a never-synced wallet or unprocessed requested sync work, matching the tip- and activity-driven sync model (ADR 0004). The ADR, operations runbook ("Is sync current?"), OpenAPI descriptions, schema comments and MCP wallet-health prompt now say that an old `lastSyncedAt` on a quiet wallet is expected.

## [0.8.84] - 2026-11-05

### Fixed

- A worker job that crashed its worker disappeared without a trace. BullMQ redelivered the stalled job, the restarted worker found the dead attempt's lock still held, and it marked the job completed as skipped. A redelivered job that finds its own lock still held now fails as unrecoverable and is recorded in the dead-letter queue. It is not re-run, because it would likely crash the worker again; a recurring job's next scheduled run proceeds normally. A job whose last two deliveries both stalled is also failed instead of re-run, because BullMQ never fails a repeatable job at its stall limit. Wallet-sync jobs, which re-delay on lock contention, keep their existing handling (#1463).
- Scheduled backups ran the worker out of memory on large installs. The job built the whole backup in memory and serialized it in one step, which exceeded the worker's heap at about 800k transaction outputs. Each nightly run crashed the worker, interrupting in-progress wallet syncs, and left a partial `.tmp` file behind. The crashed job was then skipped because its lock was still held, so it never reached the dead-letter queue. Backups are now written to the file one export page at a time. The admin backup download builds the file the same way in an owner-only temp file, records the audit entry, and only then sends it. An export or audit failure still returns an error, and a slow download no longer holds the database snapshot open (#1462).
- Scheduled backup retention no longer parses every kept backup to check it. New backups are named `sanctuary-backup-<timestamp>-<sha256>.json`, and retention verifies each one by streaming its hash. Older-named backups are still validated in full up to 64 MiB; larger ones are kept but not counted toward retention (#1462).

## [0.8.83] - 2026-11-05

### Changed

- Wallet sync no longer waits out a fresh drain window after every worker restart. Once activation has completed, a clean restart, a crash of an up-to-date worker, or a long stall re-admits sync as soon as the new worker is ready. The wait still applies when the evidence cannot rule out an older worker: an unknown-version or duplicate predecessor (about 68 minutes), lost Redis state, or a raised activation floor (31 minutes). ADR 0004 records the re-admission rule. The first deploy of this release still holds sync once, because the previous worker wrote no fenced restart marker (#1459).
- The worker container now gets 40 seconds to stop instead of Docker's default 10, so a normal shutdown retires its heartbeat instead of leaving a stale one behind (#1458).

### Added

- A banner tells users when wallet sync is paused after a worker restart, why, and roughly when it will resume, backed by `GET /api/v1/sync/availability`. A manual sync during the pause now returns "Wallet sync is paused until the background worker is ready" instead of a generic failure (#1458).

## [0.8.82] - 2026-11-04

### Security

- Node lookups required no login (GHSA-q288-2xgh-xv2g, reported by @hokvo). `GET /api/v1/bitcoin/transaction/:txid` was public, so anyone who could reach an install could make its Bitcoin node or Electrum server fetch arbitrary transactions. Bitcoin lookups keyed by caller input now require an authenticated session (#1440).
- A draft's claimed signer was never checked against the PSBT (GHSA-q288-2xgh-xv2g, reported by @hokvo). The client sent `signedDeviceId` with an uploaded PSBT and the server recorded that device as having signed without verifying it. The server now verifies the device's signature in the PSBT before it records the device as a signer, and rejects the upload otherwise (#1441).

### Changed

- Draft signing status (`unsigned`, `partial`, `signed`) is now derived on the server from the signatures in the PSBT. A `status` sent by the client is ignored and logged, and will be rejected in a later release (#1444).
- Agent alerts can now be acknowledged and resolved. Admins get Acknowledge and Resolve buttons in the agent wallet dashboard's alert panel, backed by `POST /api/v1/admin/agents/:agentId/alerts/:alertId/acknowledge` and `.../resolve`. Before, alerts could only be `open`, so the "Open alerts" counts only ever grew. The dashboard now lists acknowledged alerts too; the open counts stay open-only. The assistant's `recentAlertCount` now counts unresolved (open and acknowledged) alerts (#1455).
- Changing your email no longer unverifies a verified account. The current address stays active and verified until the link sent to the new address is followed, and re-saving the current address cancels a pending change. Before, a mistyped address with email verification required locked the user out until an admin fixed it (#1448).
- Gateway: the advertised exponential `retryAfter` backoff, which the limiter never enforced, is removed; `retryAfter` now reports the limiter's own window reset (#1449).
- Gateway: push formatters for five event types the server never sends (`broadcast_success`, `broadcast_failed`, `psbt_signing_required`, `draft_created`, `draft_approved`) are removed. The push event vocabulary is now shared between the server and the gateway (#1453).
- The support package's wallet sync summary counts wallets mid-sync in their own `syncing` bucket instead of `other` (#1452).
- The assistant and MCP UTXO responses no longer include `spentTxid`, which sync never wrote and was always null (#1452).
- CI: a new `check:status-writes` gate (Code Quality) fails when a guarded status or state column is written outside its owner modules (#1456).

### Fixed

- Revoking a wallet agent is now final. A later edit could set a revoked agent back to `active`, and its API keys are now revoked in the same transaction (#1442).
- The circuit breaker now needs its configured number of consecutive successes before closing after a failure; a previous run's successes no longer count (#1442).
- Approvals: drafts could stay `pending` forever after their policy changed or was deleted, or when a policy evaluation was refused. They are now re-evaluated, and a refused evaluation releases the draft's UTXO locks; the expiry sweep backs this up (#1445).
- Wallet sync: a lock-contention failure could overwrite the state of a sync that had just started, and a retry restored from a backup lost its worker ownership and stalled. Both writes are now fenced (#1446).
- Send: clicking a signing button while a draft was saving could leave the wizard locked until a reload. Saving now has its own slot and the signing controls are disabled while it runs (#1447).
- The live-update connection now closes on logout (including a forced logout or one in another tab) and reconnects for the next session, instead of reconnecting with the previous user's subscriptions (#1447).
- Gateway: after a dropped connection the server still showed the gateway as connected and pushes were silently lost. Both sides now heartbeat and reconnect (#1449).
- Push: a confirmation push was skipped when a block took a transaction from 0 to 2 or more confirmations at once (#1449).
- AI features could fail for up to five minutes after the LLM egress proxy restarted; the server now re-sends the proxy configuration when the proxy reports it has none (#1449).
- Agent funding overrides: revoking an override that a draft had just used no longer marks it revoked (#1450).
- Treasury Intelligence: an expired or already-resolved insight can no longer be dismissed or marked acted on (409), and expired insights no longer appear in active lists (#1450).
- Console: a failure after a turn completed could overwrite it as failed, and turns cut off mid-run (for example by a restart) stayed in progress forever. Finished turns no longer change, and a turn left unfinished for over an hour is marked failed when the session's next turn starts (#1450).
- Deployment and cleanup state files are written atomically. A crash or full disk mid-write left a torn file that made every later `./start.sh` or cleanup run fail until it was deleted by hand (#1451).
- Send: when a payjoin proposal's broadcast outcome is unknown, the wizard now says so instead of showing "broadcasting payjoin..." indefinitely. Broadcasting again resends only the same proposal (#1454).

## [0.8.81] - 2026-11-03

### Security

- Dependency refresh for moderate advisories. Runtime: nodemailer 10.3.1 (address-parser recipient confusion and SMTP AUTH regex denial of service), ip-address 10.7.5 (used by express-rate-limit to key IPv6 clients in the gateway and LLM egress proxy, and by the SOCKS client; fixes long-input denial of service and IPv6 range misclassification), fast-uri 3.1.9, and pbkdf2 3.1.7. Development: vitest 4.1.12 (manual-mock registration code injection). firebase-admin's optional Cloud Storage and Firestore clients now resolve gaxios 6.3.0 and google-gax 5.0.4, the newest releases outside the affected ranges; this drops their vulnerable uuid, glob and rimraf dependencies. Push notifications use firebase-admin messaging, which does not load either client.

### Changed

- CI: the CI and address-verifier toolchain moves to Node.js 24.22.2, matching the production images. The `sanctuary-ci-go` runner image is rebuilt with it, and the cross-verified address vectors were regenerated against Bitcoin Core; every vector is unchanged.

### Fixed

- `/api/v1/health` reported `version: "0.0.0"` and OpenTelemetry traces carried `service.version` `1.0.0` on every install. Both read `npm_package_version`, which npm sets only when a process starts through `npm run`, and the containers start Node directly. They now use the server's `package.json` version, as the admin version endpoint already did.

## [0.8.80] - 2026-11-02

### Security

- The server, gateway, frontend build and LLM egress proxy images move to Node.js 24.22.2 (from 24.19.0) for the Node.js security release of 2026-10-21. The most relevant fix is CVE-2026-111497, an out-of-bounds write in the Brotli decoder: Express accepts `Content-Encoding: br` request bodies and decompresses them with that decoder. The release also fixes TLS hostname checks that unusual IPv4/IPv6 spellings could mislead (CVE-2026-106069, CVE-2026-105483, CVE-2026-106072) and hostname truncation at a NUL byte in `dns.resolve*()` (CVE-2026-105482).

### Fixed

- Electrum pool: with more than one Electrum server configured, backup servers were reported unhealthy and put into backoff on every health pass even though they were reachable. Once the pool's connections were all in use (for example with failover-only load balancing, which sends every connection to the primary), its "every server has a connection" check could not open one to the backups and counted the pool's own refusal ("Pool connection capacity is reserved") as a failure of each backup. The check now leaves a server's health alone when the pool is full, so backups stay ready for failover.

## [0.8.79] - 2026-11-01

### Added

- CI: pull requests that change the Tor image (`docker/tor/`, `docker/compose/tor.yml`) now build it, check its configuration offline with `tor --verify-config`, confirm it runs as uid 101, and attach its SBOM and provenance in "Validate Docker Images", as the other shipped images already were.

### Fixed

- Upgrades and rebuilds: `./start.sh --rebuild`, `./start.sh` after an update, and `install.sh` upgrades could fail on a running install whose Docker network carries Sanctuary's ownership labels (installs created on v0.8.70 or later) with "network ... has active endpoints". Each new deployment generation relabels the network, so Docker Compose recreates it, and starting PostgreSQL on its own tried to do that while the rest of the previous generation was still attached. The previous generation's containers are now taken down first (every profile included); volumes and data are kept. Stopping first with `./start.sh --stop` is no longer needed.
- Upgrades and rebuilds no longer ask "Volume ... exists but doesn't match configuration in compose file. Recreate (data will be lost)? [y/N]" when run from a terminal on those installs. Answering `y` would have deleted the volume, including the PostgreSQL database; `start.sh` and `install.sh` now keep the existing volume without asking. Deleting volumes still requires `./scripts/ownership/run-operator-compose.sh --confirm-data-delete`.
- Running `./start.sh` again on an install that is already up (v0.8.70 or later) could fail with "network ... has active endpoints" and leave PostgreSQL stopped. Each run stamped new ownership labels on the project network and volumes, so Docker Compose saw them as changed. Existing volumes and networks are now re-declared with the labels they were created with: Compose reuses them as they are, and its "Recreate (data will be lost)?" volume question no longer appears at all. Resources created on later runs are labelled as before.
- `./scripts/ownership/run-operator-compose.sh up` and `create` no longer read the terminal, so Compose cannot ask to recreate (and empty) a volume there either, and `up`, `create` and `run` re-declare existing volumes and networks the same way. `exec` and `run` still read stdin.
- Release tooling: `npm run release:publish` exited with status 5 after creating both releases, because its cleanup step refused the provider releases it had just registered (`policy_mismatch`, then "ambiguous"). It now exits 0, and it still never deletes a provider release.

## [0.8.78] - 2026-11-01

### Changed

- Approvals: a `specific` approval request now counts only approvers who still have access to the wallet. A vote from a listed approver who later lost access, or was downgraded below approver, no longer counts toward quorum; a request whose listed approvers lost access stays pending until the approver list is edited or the request expires.
- Rejecting an agent funding draft on mobile now requires the approve capability (a signer-only user can no longer reject) and is recorded as a reject vote in the approval workflow, under the same rules as the web vote. Under a policy with `allowSelfApproval: false`, the owner who created the agent draft can no longer reject it on mobile: another eligible approver, expiry or deleting the draft declines it. An already approved draft returns 409.
- `GET /approvals/pending` and the assistant's pending-approvals tool no longer list requests on drafts already rejected, vetoed or expired; voting on or overriding such a draft returns 409.
- `POST /api/v1/wallets` with a descriptor and no signers now returns 400; import descriptor-only wallets with `POST /api/v1/wallets/import`, which links their signers. Known limitation: wallets already created from a descriptor alone are not repaired; they keep receiving but cannot spend, and the remedy is export and re-import.
- Agent funding caps count every accepted request: daily and weekly agent funding caps now count every accepted funding request in the window, including requests whose drafts are later rejected, expired, invalidated or deleted; an owner override allows an exceptional refill. Deleting, expiring or invalidating a draft, or broadcasting without one, no longer frees cap. Deleting a broadcast draft now returns 409 `draft_retained` and keeps its approval history.
- Wallet agent keys now need their user to be an owner or signer of the funding wallet, the same role a person needs to create a draft. A key whose user is (or is downgraded to) a viewer or approver of the funding wallet is refused with 403 `agent_user_wallet_role_insufficient`, and the admin cannot link such a user; any role on the operational wallet is still enough. **After upgrading, existing agents linked to a viewer or approver of their funding wallet stop working until that user is made an owner or signer;** check that each active agent's user can still edit its funding wallet.

### Fixed

- Tor: the optional Tor service (`./start.sh --with-tor`, SOCKS proxy and the Payjoin onion service) works again. Since late October 2026 the Tor network refuses Tor 0.4.3 ("missing protocols Desc=3 Microdesc=3"), and the third-party `dperson/torproxy` image Sanctuary used shipped exactly that version, so the Tor container exited with code 1 shortly after starting, on every release. Tor now runs from a repo-owned `sanctuary-tor` image (Alpine `tor` 0.4.9, digest-locked base; its build refuses a Tor older than 0.4.8) that `start.sh`, `install.sh` and the offline bundle build or ship like the other Sanctuary images. Tor runs unprivileged as the same uid the old image used, so existing onion keys are read as they are and the `.onion` address does not change. The admin "Tor container" control now creates the container from that locally built image instead of pulling from Docker Hub; on an install that never enabled Tor it asks you to run `./start.sh --with-tor` first.
- Startup: on a fresh database the backend, worker and MCP seed the default feature flags at the same moment, and the backend could exit during startup with "Transaction failed due to a write conflict or a deadlock" (the container's restart policy usually recovered it). Seeding is now replayed after such a conflict, up to five attempts.
- CPFP: a large low-fee parent can now be accelerated with an ordinary target fee rate. The target package fee rate is still capped at 1000 sat/vB, but the child's own rate may now exceed it, because the child pays the parent's shortfall, while it stays below 5000 sat/vB, the limit applied when a signed transaction is finalized, measured on the smallest size the signed child can have so that a signed child is never refused. For example, at a 50 sat/vB target a parent of up to about 9,500 vB can now be accelerated (before: about 2,100 vB); a larger one needs a lower target. This applies when the parent's size can be bounded from its authenticated data (single-sig and multisig inputs, Taproot key-path spends); a parent that spends a Taproot script path or an unknown witness version keeps the 1000 sat/vB child limit and says so. For those bounded input types, a parent served with a padded witness no longer inflates the child fee: the parent is priced at its largest valid size. A CPFP is now refused when its parent is already confirmed, both when it is created and when it is broadcast, and a child whose broadcast outcome is still being reconciled is never re-submitted once its parent is mined, so no child is sent for a mined parent. The CPFP draft opens in the send wizard ready to sign.
- CI: Full Browser E2E now fails when a top-level browser spec is not assigned to a browser E2E group (`scripts/ci/browser-e2e-groups.sh`). Before, such a spec was skipped and its PR could merge green.
- Drafts: a transaction that is already being broadcast can no longer be saved as a draft (409 `intent_broadcast_in_flight`), and when a broadcast is accepted every draft bound to the same signed transaction is archived, so a paid transaction no longer stays listed as an actionable draft. Drafts left by this problem before the upgrade are archived the next time their broadcast is retried, or expire as before.
- Node status: `GET /api/v1/bitcoin/status` and the assistant's network status tool reuse a status probe for 15 seconds (or the pool health-check interval when that is shorter; 5 seconds after a failure), and simultaneous requests share one probe, instead of opening a new Electrum connection (or Tor circuit) for every request. In pool mode, status requests reach the pool at most once per cache period.
- Treasury Intelligence: analysis runs in the worker, which could not reach the LLM egress proxy on a standard Compose install, so every analysis failed while the status showed Intelligence as available. The worker now joins the proxy's network with the proxy secret, so analyses reach the LLM egress proxy; Postgres and Redis stay off that network. Existing installs pick this up when the worker container is recreated, which an upgrade does.
- CI: Full Render E2E now runs for changes to `src/api`, `src/services`, `src/public` and `src/types`.
- Wallet sync: a spend whose parent transaction could not be fetched is no longer announced as received (push, Telegram, WebSocket and the `wallet.transaction.received` webhook). An incoming transaction whose inputs could not all be checked is still saved and shown, and is announced when a later sync completes its classification. Transactions that were already confirmed when Sanctuary first stored them (for example history found by the first sync after an import or a full resync) are not announced when a later sync completes them. Consequences: an incomplete received transaction that a sync stored before this release while it was unconfirmed or within two hours of confirming is announced once more when a later sync completes it (a duplicate for a genuine receive, the correct "sent" for a misclassified spend); a genuine receive held this way whose classification can never become complete (permanently unfetchable parent, or a sibling input spending a non-standard output) is saved and visible but never announced; a misclassified transaction stays visible in the history until the repair runs, as before.
- Wallets page: "Sync all" and "Full resync all" now show their outcome, including errors, under the header actions; a partial or failed full resync stays until dismissed.
- Console: a transaction query's amount filter and limit now reach the view it opens. The wallet transactions tab applies them through its filter summary; the multi-wallet results view scans up to 500 transactions per wallet, filters them by amount in the browser, and shows a warning when a wallet may have more matches than shown.
- CI: Full Browser E2E now runs for any change to the frontend runtime tree (`src/` components, hooks, contexts, types, utils, services and the rest of the app) and `shared/`. Before, it ran only for a hand-kept list of six component folders, so a change that broke the send, wallet creation, import, settings, console or dashboard flows merged green and was caught only by the nightly run. A drift guard derives the covered set from the app's import closure.
- Offline bundle: building a bundle (`create-bundle.sh` without `--skip-build`, the default for release asset preparation) bundles the images it just built again. Under the cleanup coordinator the build tags images with the lane name, while the bundle step looked only for `:local` images, so the build failed with "image not available locally" unless matching `:local` images already existed. The bundle still contains the same `sanctuary-*:local` images, now checked against the saved archive's image ID. Build mode points the build host's `sanctuary-*:local` tags at the new build, so run it on the packaging host, not on a host with a live stack.
- Mobile permissions: the first time a user's mobile permissions were saved (an owner setting a cap, or the user changing one of their own actions), the user lost mobile approve and reject for agent drafts, and an owner's reported policy management, because new rows stored those two as off. New rows now start with them on, like every other capability and like a reset. Rows saved before this fix keep their stored values; reset the user's mobile permissions, or turn the capabilities on again, to restore them.
- Electrum pool: when the connection pool failed and wallet requests fell back to the single server, they stayed on that server until its connection dropped, even after the pool recovered, while the dashboard could already show the pool as healthy. Requests now try the pool again every 30 seconds while on the fallback.
- Autopilot: a user who receives push notifications on the Sanctuary mobile app but has no Telegram set up can now turn Autopilot on. The settings card only checked for Telegram, although it said push works too. An Autopilot that is already on can always be turned off, and if the app cannot check for registered devices, the controls stay available with a note.
- Push notifications for Treasury Intelligence insights and autopilot consolidation suggestions are delivered again. The worker that runs these jobs has no APNs/FCM credentials (only the gateway does), so these pushes were silently dropped even with the push toggle on. The worker now resolves the recipients and hands a minimal event (wallet name plus severity and insight type, or fee rate; no AI summary text, amounts or UTXO counts) to the gateway over a gateway-only Redis channel, and the backend re-checks each recipient's wallet access and mobile `viewTransactions` cap, and re-reads the wallet name, before the gateway sends. Known limitation: if no gateway is connected when the event is published, the push is dropped, as transaction pushes already are.
- Node Config: "Verify Connection" no longer fails with "Invalid proxy configuration" after a reload for a proxy saved without a username (such as bundled Tor); the proxy test accepts the null credentials the settings read returns.
- CI: a pull request that changes only a composite action or the vendored artifact bundle under `.github/actions/` now runs the workflow policy guards (action runtimes, vendored-bundle verification) and the CI classifier suites; before, it passed Code Quality without them.
- Sync finds funds beyond the first 20 addresses again: Background wallet sync now derives and watches addresses past the gap limit for every wallet with a descriptor policy, whatever its signer. Funds received on later addresses are discovered, and the balance includes them. Showing, generating or exporting an unused address still needs the signer's display capability, which is still unavailable for every hardware signer. Wallets that predate descriptor policies (no persisted canonical policy) still sync only their stored addresses and still skip discovery past them; run wallet remediation on such a wallet to enable discovery.
- Large wallets over Tor can finish syncing, up to a limit: Each stage of the address-history step now gets a time budget that grows with its own work: history lookups, transactions and their parent transactions. The whole step stays inside a window of at most 20 minutes and at most two thirds of the time left in the sync attempt, so the sync always keeps time to save its results, including with a shorter `SYNC_MAX_DURATION_MS`. When a budget does run out, the sync now saves what it verified and retries cleanly, instead of failing outright. A follow-up pass over newly found addresses starts only when it can finish; otherwise the next scheduled sync continues it. **Capacity limit:** a wallet whose address history needs more lookups than fit in the 20-minute window (about 12,000 history items at one second per Tor round trip, about 24,000 at half a second) still cannot finish syncing; this is a known limit tracked for a later release.
- A batch send that also pays one of the wallet's own addresses can now be saved as a draft and broadcast, in any output order. The server returns the amount and recipient it checks (the payment leaving the wallet), and the send flow reports those instead of the total of all outputs or the first output in the list.
- Generating a support package while the database is slow no longer disables support-package generation until the API restarts. The scheduler-retirement readiness section gives up after 2 seconds per query and reports itself unavailable, like the other database sections.
- Tor: Payjoin over Tor works. Since v0.8.63 the Tor ingress removed the `Host` header, and the backend rejected every onion Payjoin request with 400 before it reached the receiver, so senders silently fell back to an ordinary transaction. The ingress now sends a fixed `Host: payjoin-ingress`, which names neither the `.onion` address nor the client. If you set `SANCTUARY_TOR_INGRESS_CONFIG` to your own copy of the ingress file, replace its `proxy_set_header Host "";` line the same way.
- Tor: the Tor Payjoin route also keeps reaching the backend after the backend or the Tor ingress container is recreated (for example after adding `PAYJOIN_PUBLIC_URL` to `.env`, or after an upgrade). The ingress now re-resolves the backend through the container DNS resolver, as the main frontend has done since #967. The Tor service checks the ingress address every 15 seconds and reloads Tor when it changes; the `.onion` address and keys are unchanged. Previously both hops kept the IP they saw at startup until Tor was restarted by hand.
- CI: changing a script or config that a CI-classifier suite runs now runs that suite on the same PR. The suites include root-layout, wallet-sync replay cleanup and readiness, runtime Prisma dependencies, critical-mutation config, `is-main-module`, release bump and Forgejo release scripts, offline bundle helpers, install-test helpers, the 2FA reset script, and the CLIs the ESM main-guard suite runs (support-package runner, signer-inventory generator, architecture graph generators, wallet-sync contract checks, server cycle baseline), the Phase 2/3 Compose smoke scripts, the upgrade baseline-ref helper, the install-test shell helpers, and the integration-test defaults. Files those scripts `source` count too. The trigger list is now checked against what `quality.yml` actually runs, not against a hand-kept list.
- Draft review shows the payments and amount the transaction makes: saving a draft now refuses (400 `metadata_mismatch`) outputs, change, decoy outputs or inputs that differ from the server-issued signing intent or omit its payments, an amount that differs from the draft's effective amount, and a consolidation recipient the transaction does not pay, so approvers and co-signers can no longer be shown a fabricated or partial payment list or amount. The fee is bound; the fee rate shown beside it is still the saving client's estimate, and a consolidation's amount (which pays nothing outside the wallet) is still the saving client's figure.
- Agent funding drafts can be created again: agent funding requests were refused by the stricter draft request schema since June; they now send their payment in the standard output shape.
- AI transaction queries in the wallet Transactions tab now count only the transactions the list shows. A fee-bumped (RBF-replaced) original no longer adds to "total sent", count, max or min, no longer takes a slot in a "top N" result, and is no longer counted in "Showing X of Y" or the loaded-transactions notice. (The server does not return replaced rows today; this keeps the AI summary consistent with the list if a future view does.)
- CI: the job failure breadcrumb no longer says a failure is "a post-verification runner/infrastructure fault -- not a proof regression" when earlier steps succeeded; it names the possibilities (an unwrapped verification preamble, a receipt verification, or a runner fault such as #1009) and tells the operator to find the failed step. The live and regenerate Bitcoin Core PSBT proofs now log Core create, image attestation and readiness as their own diagnostic step (`psbt-core-setup-<mode>.log`), so a failed attestation or a timeout there is reported as that step's failure.
- Ownership: cleanup execution, its signed journal, the receipt core and the receipt schema share one terminal-state rule. A cleanup whose first action fails while later actions are refused now finalizes as `partial` instead of leaving the approval reserved and the cleanup pointer active; the same applies to a cancellation observed after a failed action and to a cancelled mutation with an ambiguous reconciliation (both `cancelled`). Operator note: an execution already stranded this way (an upgrade refused with "deployment mutation is refused while cleanup state is active") is completed by the existing cleanup `recover` command. Existing receipts remain valid.
- Wallets whose transaction history pays out more than 600,000 outputs in total sync again. A wallet whose history exceeds the per-sync evidence capacity now reports `attempt_evidence_capacity_exceeded` in its sync error instead of a generic complexity error.
- The Standard and Economy fee presets, the default send fee rate and the Dashboard's normal and slow fee tiers now use the ~3-block and ~6-block rates their labels describe (Economy was the ~12-block rate). The fee-rate overpay warning now compares against the displayed Economy rate.
- SMTP settings, the server name and monitoring service URLs saved through the admin settings API are read without their JSON quotes; a restored backup's disabled SMTP settings now read as not configured.
- Webhooks now receive `wallet.transaction.confirmed` when a transaction first seen unconfirmed confirms, and endpoints with a confirmation threshold receive their events when it is reached. Saving a threshold above the confirmation-tracking horizon (the deep confirmation threshold, at most 6) is rejected. Known limitation: endpoints saved earlier with a threshold above it still never fire.
- The supply-chain image lock check now finds untagged images, continued `docker run` lines and image references in every shell, YAML, Dockerfile, Containerfile, Makefile and data source, and four mutable image pulls in the Podman socket canary and the install test harness are pinned to digests already in the lock.
- Missing-field population (fee, consolidation amount, counterparty, addressId) and signing-intent reconciliation lookups read only transaction bytes authenticated against the requested txid, so a malicious Electrum server can no longer forge stored fees, amounts, balances or counterparties; unauthenticated verbose `fee`/`prevout` fields are ignored.
- Electrum history and UTXO txids are normalized to lowercase hex, so a case-variant txid can no longer duplicate an authenticated transaction or UTXO and inflate the balance.
- Accepting an AI-suggested label refreshes the wallet's label list, so the new label appears in later label edits and filters immediately (it previously stayed missing, and accepting the same suggestion again failed with "already exists", until a reload).
- Every warning from an admin restore is shown (they previously collapsed into the last one) and survives the forced sign-in the restore causes: they are handed to the next admin session for 24 hours.
- Webhook delivery replay refuses a delivery retired by an endpoint repoint or signing-secret rotation, or recorded for a different URL than the endpoint's current one (409, `details.reason: endpoint_identity_changed`); replay takes a share lock on the endpoint and re-reads the delivery after the lock, so a replay racing a repoint or rotation is refused or retired. The 409 is documented in OpenAPI.
- Assistant and MCP date ranges accept a full leap year: a 29 February inside the requested range no longer counts against the day cap.
- CI: the verify-vectors PSBT account-binding mutation proof has a 15-minute step and 35-minute job bound (contended runs were killed at 8:00 in the last profile); the CI failure breadcrumb names a step log that never finished as an interrupted step instead of a post-verification infrastructure fault; the critical mutation gate runs non-incrementally so a weakened killing test is re-proved, and every test-tree input of its named entries selects the critical lane; negative assertions in shell test suites now fail their test, with a guard against new non-final `! cmd` statements.
- Release: from v0.8.78 the release-candidate canary refuses a stack whose images are not labelled with `CANARY_COMMIT` or that changed mid-run, and writes a v3 receipt with per-service image revisions that the verifier requires for tags >= v0.8.78 (v0.8.77 and older receipts still verify). Rebuild the local stack from the RC checkout before running the canary.
- Advanced transactions (RBF check and create, CPFP, advanced batch legacy inputs) now refuse any Electrum transaction whose bytes do not hash to the requested txid, so a malicious server can no longer redirect an RBF replacement's recipient or skew its fee figures.
- Creating a send or batch from a legacy (P2PKH) wallet no longer fails with a 500: the previous-transaction bytes used for `nonWitnessUtxo` are fetched as authenticated raw hex.
- Decoded Electrum transactions now report `scriptPubKey.hex` and `hash` as hex (they were comma-separated decimal bytes under bitcoinjs-lib 7), so `GET /api/v1/bitcoin/transaction/:txid` returns usable script and hash fields.
- Two-factor setup now shows the base32 secret for manual entry into an authenticator app instead of the encrypted value; only the ciphertext is stored.
- The public `/price/health` endpoint answers from a 30-second provider health cache with single-flight, time-bounded refresh instead of probing every price provider on each request.
- Admin restore waits 150 s, longer than the server's 120 s budget. A timeout or dropped connection shows a "server may still be restoring" message and removes the Restore button until a fresh upload, so a committing restore is never reported as failed or re-run.
- Electrum connection tests (saved server, add-server, Node Config test, `/node/test`) dial through the saved Tor SOCKS proxy. An unusable saved proxy fails the test closed instead of dialling directly and does not mark a saved server unhealthy.
- Create Wallet and add-signer accept signers shared with you directly or through a group; they previously failed with "Device not found" although the signer appeared in your device list.
- Install test suites fail when any assertion fails, not only the final statement.
- CI: changes to `server/scripts/migrate.sh` run the install-test and release-candidate lanes; changes to the install assertion-tracking runner run the install lanes like the shared helpers; changes to the shared e2e helpers the render harness imports run Full Render E2E; changes to the quality gate scripts, the backup scripts and the server pre-commit hook run their own regression suites.
- Draft creation now refuses (400 `metadata_mismatch`) a draft whose recipient, amount, fee, totals, selected UTXOs or RBF flag disagree with its signing intent, so the stored review fields and UTXO locks describe the transaction actually signed. Broadcast also checks an intent-bound draft's own fields even when the request supplies the canonical values.
- Scheduled backups no longer fail with EACCES on new or existing installs: a one-shot `backup-volume-init` service repairs `backup_data` ownership for the worker on every start, the backend mounts the volume read-only so the support package reports real backups, and the job fails fast with an actionable message when the directory is not writable.
- A payjoin endpoint is bound to the BIP21 recipient it came with and dropped when that recipient is removed or replaced, or the send type changes, so the signed original is never sent to another recipient's payjoin server. Round-two review totals show the sender's real net spend, and the flow preview shows the proposal's outputs (including Taproot).
- Ownership transfers with "keep existing users" off now remove every other wallet/device member and the group grant, audited as `wallet.unshare`/`device.unshare`; agent API keys are refused (403 `agent_user_wallet_access_lost`) once their user loses access to the funding or operational wallet.
- A 401 on a token whose expiry still looks fresh now refreshes, so a revoked session reaches logout instead of failing requests until the token expires.
- A global Telegram save no longer reverts per-wallet Telegram settings made elsewhere.
- Controlled-capture selectors can be re-entered after leaving and returning to the support package card, so an armed capture stays readable; Arm stays disabled until the capture is inactive.
- Node Config shows Electrum for unset fee estimators, matching what runtime uses, and saving no longer switches fees to mempool.space.
- Create Wallet lists single-sig signers that only have Taproot, Nested SegWit or Legacy accounts, offers only the selected signer's script types and rebinds the account in place when the type changes.
- `/price/history` rejects unsupported currencies before contacting CoinGecko (no circuit-breaker trips), and `/price/historical` fetches one price map per UTC day (single-flight, cached by date), returning 400 for a currency absent from that map, an invalid date or a date before 2013-04-28.
- The worker's `/ready` no longer reports not-ready for a moment during each no-op recurring-schedule reconcile.
- CI: a PR touching only a repo file that a Vitest suite reads (nginx/compose templates, proof configs, `verify-vectors.yml`, `.nvmrc`, verifier modules) now selects that suite's lane, and a drift guard keeps the list complete.
- Nested SegWit single-sig wallets whose signer key is stored as a SLIP-132 `ypub`/`upub` can estimate fees and send again (send, batch, RBF, CPFP): fee-policy key derivation converts the key to standard xpub/tpub first. A key for the wrong network is still rejected.
- `any_n` vault-policy approvals count only approve votes from users who are still effective approvers when the request resolves; an approver removed, downgraded, or overridden by a direct viewer grant after voting no longer satisfies quorum. The required count is not lowered by removals.
- Treasury Intelligence no longer polls its status once per second when the feature is disabled: a client error other than 408/429 stops polling for the session, and transient failures back off up to 60 s.
- Wallet transaction filters say when they cover only the loaded transactions: a partial-result notice and a "No matches in the N loaded transactions" empty state appear while older pages are not loaded.
- Changing a display preference (theme, sliders, sort) no longer reloads the device list, open wallet, drafts or node status, and a reload overlapping a device delete or rename can no longer undo it.
- Postgres password reconciliation (`start.sh`, `scripts/setup.sh`) targets the deployment's own Compose project, taken from the held deployment lock, instead of the checkout directory name, so a non-default `SANCTUARY_PROJECT` no longer silently skips the repair or changes another deployment's database password. A resumed deployment brings postgres back up before reconciling, and a missing or stopped postgres now fails the stage instead of marking it done. `start.sh --logs` and optional-stack detection use `SANCTUARY_PROJECT`.
- CI: the install smoke check that `backup-volume-init` can safely run again restarts it detached and waits for a fresh finish, instead of an attached re-run that could hang until its 60 s timeout on rootless Podman; on failure it prints the container state and logs.
- Saving Node Config or changing Electrum servers (including the Tor proxy) now takes effect in the background worker without a restart: the API publishes a change event, and the worker resets only the affected networks' node clients, pools and subscriptions. An unchanged save publishes nothing, testing a saved server or a no-op reorder no longer resets the worker pool, and a slow or unreachable Redis no longer delays the admin save.
- Creating or importing a multisig wallet with more than 16 signers is rejected with a clear message (Sanctuary cannot spend such a wallet, and above 20 keys nothing can). Existing wallets are unchanged.
- Devices whose account paths were stored in `h`/`H` hardened notation (for example `m/84h/0h/0h` from a Coldcard file) are shown again on the Devices page, the sidebar and in Create Wallet, under the right network. If a device holds the same account in both notations with the same xpub it is offered once; if the xpubs differ it is not offered.
- The Monitoring page shows Grafana's live anonymous-access state read-only (On / Off / Unknown) instead of a switch that never changed Grafana; the unused `PUT /admin/monitoring/grafana` endpoint is removed and `GRAFANA_ANONYMOUS_ENABLED` remains the only control.
- Singleton Electrum Quick Presets set host, port and SSL/TCP together; before, only the SSL setting stuck, so a TCP preset followed by Save stored a broken connection.
- CI: the upgrade E2E lane runs the target `install.sh` like an operator (no runtime secrets inherited from the harness, `SANCTUARY_ENV_FILE` only for a custom location) and compares secrets from the env file before and after, so a missing, dropped or regenerated secret now fails the lane; the `legacy-runtime-env` fixture really upgrades through the repo-root `.env` fallback.
- CI: the supply-chain lock gate runs on every quality run in Determine Quality Scope, so a Dockerfile, compose, manifest, lockfile or lock-file change can no longer merge without it; the real checkout files read by four classifier-only contract suites now select the CI classifier tests job.

### Security

- zod is upgraded to 4.6.7 for GHSA-mrhx-c7xc-m3w5: an array in a request body could exhaust server memory during validation.
- toml is upgraded to 5.0.1 for GHSA-4qx8-w7c3-pj3p (a transitive dependency of the Trezor connector).
- body-parser is upgraded to 2.4.0 in the server, gateway and LLM egress proxy (GHSA-27r3-jxmh-p828), with qs to 6.16.2 to meet its range; systeminformation to 5.33.18 (GHSA-3f7j-7jwc-fxfj); undici to 8.12.3 (GHSA-xjj6-f33q-929c, GHSA-4w7w-5xrc-9h26, GHSA-2m5v-pch6-74hx, GHSA-qrxm-fqhp-jwvm). The docs site build moves to dompurify 3.4.17 (GHSA-cg2g-xh64-v4q7, GHSA-mrv2-3pqr-j5jr) and body-parser 1.20.9. The two braces waivers are removed because GHSA-vfj7-8cjw-p6xm was withdrawn.
- The gateway's APNs client @parse/node-apn is upgraded to 8.1.1, which moves node-forge to 1.4.2 (GHSA-7wch-p9px-956x, a ReDoS in PEM decoding; also fixes GHSA-86w9-cpqp-85rv, so its waiver is removed and no audit waiver remains). follow-redirects is upgraded to 1.16.2 (GHSA-mrwp-f3q8-3g9p) in the app and the docs site, and the docs site build moves to joi 18.3.1 (GHSA-4528-x5fx-h6hg).


### Known limitations

- A deployment that synced against a hostile or intercepted Electrum server returning non-lowercase txids may hold duplicate `transactions`/`utxos`/`transaction_inputs`/`transaction_outputs` rows whose `txid` is not lowercase. They are never matched or retired again, so they keep the balance inflated. Every legitimate source produces lowercase txids, so any such row is suspect; detect them read-only with `SELECT 'transactions' AS t, count(*) FROM transactions WHERE txid <> lower(txid) UNION ALL SELECT 'utxos', count(*) FROM utxos WHERE txid <> lower(txid);`. A phantom UTXO cannot move funds: its outpoint parses to the real one, so a spend fails at the node as a duplicate or already-spent input.
- Missing-field values (fee, consolidation amount, counterparty, addressId) that a hostile server forged before this fix are fill-once and are not corrected automatically, and cannot be detected without re-fetching authenticated bytes.

### Upgrade validation

- No database migration or persisted settings schema change is introduced. Compose gains the one-shot `backup-volume-init` service (repairs `backup_data` ownership on fresh and upgraded installs), the worker joins `llm-egress-network` with the existing `LLM_EGRESS_PROXY_SECRET`, and the backend mounts `backup_data` read-only. New forwarded environment variables all have defaults, so no new required runtime variable is introduced. The upgrade lanes assert the worker can write `/data/backups` after upgrading, and the latest-stable and n-2 upgrade lanes, browser authentication smoke, wallet-sync persistence replays and automated wallet-safety proofs remain required.

## [0.8.77] - 2026-10-12

### Fixed

- Concurrent wallet imports now serialize admission and recheck duplicate
  wallets, signer access, and device capabilities inside the transaction, so
  parallel requests cannot create duplicate wallets or reuse stale signer data.
- The gateway preserves the mounted API prefix and forwards parsed request
  bodies with the gateway headers when proxying requests to the backend.
- Console planning and synthesis accept prompts up to 12,000 characters after
  trimming whitespace and reject whitespace-only input.
- Demo reset preserves shared test-vector devices while canary fleet wallets
  exist and refuses to purge their account until the fleet is removed.

### Security

- Update dependencies to address advisories in the MCP SDK, proxy-addr,
  shell-quote, and tinypool.

### Upgrade validation

- No database migration, Compose topology change, new required runtime
  environment variable, or persisted settings change is introduced. Existing
  upgrade fixtures cover application data, secrets, and browser/proxy
  authentication. The release still requires the latest-stable and n-2 upgrade
  lanes, wallet-sync persistence replays, and automated wallet-safety proofs;
  focused regression tests cover concurrent imports and gateway forwarding.

## [0.8.76] - 2026-10-01

### Changed

- Wallet import treats a wallet as a duplicate only when it uses the same
  script type and the same key origins (fingerprint and derivation path). One
  signer can now back a native segwit and a taproot wallet, or several accounts
  of one script type, and a duplicate import returns 409 Conflict naming the
  existing wallet instead of an unexpected 500 error.
- The Bitcoin donation address in the About dialog and README is now
  `bc1p26ul26xlyc909nnpzr8azsg3vq8uwhduw0tkcs4cln0vpsvmg5tskfpvs4`.
- The gateway image installs only its own production dependencies, which makes
  it smaller and speeds up builds and upgrades.

### Fixed

- Importing a Sanctuary JSON wallet backup now runs the same duplicate check as
  other imports, so the same wallet can no longer be imported twice.
- The Addresses tab of a watch-only wallet no longer says the wallet has no
  descriptor when hardware-wallet address display is temporarily unavailable,
  and it keeps showing the address summary in that case.
- Concurrent administrator settings changes back off before retrying a
  conflicted update, so the losing change is revalidated instead of failing
  with a conflict.

## [0.8.75] - 2026-09-29

### Changed

- Improve keyboard and mobile navigation across wallet and device flows, keep
  wallet creation controls available during asynchronous updates, and improve
  contrast for secondary controls.
- The wallet list's balance period (1D/1W/1M/1Y/All) now also drives every
  wallet card's sparkline, and is remembered with the list's other view
  settings.
- The LLM egress proxy admits the private LAN IP endpoint an admin saves in AI
  Settings (and one they run detection against) without an
  `LLM_EGRESS_PROXY_ALLOWED_CIDRS` entry. Only that exact address and port are
  admitted, never loopback or cloud metadata, and saving a new endpoint revokes
  the previous one; hostnames and the existing allowlists are unchanged.
- Install and upgrade no longer print the `ENCRYPTION_KEY` and
  `ENCRYPTION_SALT` values, because that output is kept in log files and
  shared when asking for help. The backup reminder names both secrets and
  points to the runtime env file that holds them.

### Fixed

- Enforce Payjoin sender authorization, admit authenticated WebSocket clients
  safely, retire stale Payjoin receive URIs, and restore receive QR readiness.
- Disable automatic write retries because a failed response may follow a
  committed change; inspect current state before manually retrying. Apply
  administrator settings changes atomically.
- Preserve two-factor status, backup codes, AI profiles, Telegram preferences,
  node settings, and saved variables when their initial loads fail.
- Keep asynchronous wallet, device, transaction, chat, and settings results
  owned by the current request or view so late responses cannot replace newer
  state or discard history.
- Preserve complete wallet history, normalize timeframe cache keys, retain push
  registrations after owner reassignment, and count effective group approvers
  in quorum decisions.
- Resume bounded WebSocket queues after sends complete and return persisted
  approval state after a vote resolves.
- Plot the Total Balance charts and wallet sparklines against real time in the
  reader's timezone, with hours, weekdays, dates or months on the axis for the
  selected period, instead of evenly spacing only the periods that had
  transactions.
- Show every bitcoin amount in the BTC/sats unit you selected. The Wallets page
  balance chart tooltip showed a raw sats integer. The dashboard gain/loss line,
  transaction-flow and draft fees, the block visualizer's pending-transaction
  card, AI filter totals, and the Autopilot UTXO health card always used sats
  (or switched by size), and transaction and balance notifications always used
  BTC. Fee rates stay in sat/vB; fee estimates and sats-denominated settings
  such as agent spend limits and the dust threshold stay in sats.
- The gateway finishes delivering push notifications for events it had already
  accepted before it shuts down or restarts, instead of dropping them.

### Upgrade validation

- No database migration, Compose or service-topology change, or new required
  runtime environment variable is added. The balance-history response gains a
  per-point `timestamp`; the new `viewSettings.wallets.timeframe` preference is
  optional and falls back to 1M when absent. Existing application-data and
  browser-authentication fixtures cover the affected upgrade surfaces. The
  release requires the `latest-stable` and `n-2` upgrade lanes and both
  wallet-sync persistence replay shapes before candidate acceptance.

## [0.8.74] - 2026-09-22

### Changed

- Separate Prisma migration tooling from application images and update runtime,
  monitoring, signing-verifier, and development dependencies.

### Fixed

- Reconcile wallet and device access after ownership transfers, enforce group
  membership and direct-role precedence, and apply consistent access checks to
  mobile clients, imports, and Telegram notifications.
- Prevent stale authentication, network, model-discovery, sharing-search, and
  hardware-wallet responses from overwriting a newer session or selection.
- Enforce replacement-transaction fee requirements, exclude replaced transactions
  from live accounting, and export transactions using their effective UTC date.
- Restore gateway transaction push delivery and drain database health checks,
  HTTP connections, and worker checkpoints during shutdown.
- Isolate monitoring upgrade fixture ports and correct owned-source canary image
  registration and verifier shutdown handling.
- Reconcile offline-to-online installation mode during source upgrades and keep
  failed container startup retryable until the selected services are healthy.

### Upgrade validation

- No database migration or new required runtime environment variable is added.
  Existing application-data, browser-authentication, legacy-environment, and
  optional-profile fixtures cover the affected upgrade surfaces. The release
  requires the `latest-stable` and `n-2` upgrade lanes and both wallet-sync
  persistence replay shapes before candidate acceptance.

## [0.8.73] - 2026-09-18

The only upgrade-path-relevant change since v0.8.72 is the Grafana volume
identity fix below: this release adds no Prisma migration, no Compose or
service-topology change, and no new runtime environment variable. That fix is
covered by the monitoring-enabled `optional-profiles` upgrade fixture, by new
`tests/install/unit/grafana-quiescence.test.sh` cases, and by the
`optional-owned-source` canary lane added here.

### Added

- A non-blocking `optional-owned-source` upgrade lane that runs the Tor,
  monitoring and MCP fixture against an ownership-aware source, restoring the
  coverage that pinning `optional-profiles` to v0.8.69 had removed.
- `scripts/bump-funds-critical.sh`, which performs the coordinated bump of a
  package pinned in `config/ci-toolchain-lock.json` across every manifest and
  lockfile that file names, and a Renovate dashboard-approval gate so those
  packages stop producing pull requests that cannot pass.
- A dedicated `sanctuary-ci-playwright` job image, so the browser and render
  E2E lanes start with Chromium already present instead of downloading it on
  every run.

### Changed

- The hardware-wallet compatibility statement pins only the resolved signing
  and hardware-wallet dependencies named in
  `config/signing-dependency-scope.json` rather than the whole lockfile, so an
  unrelated dependency change no longer invalidates it.
- `bitcoinjs-lib` 7.0.2 and `ecpair` 3.0.2 across the application and both
  verifier trees, with the address and PSBT vectors regenerated and their
  vector data byte-identical.
- `@playwright/test` 1.63 and routine backend, frontend and tooling dependency
  updates; `hono`, `qs`, `vitest` and the docs-site overrides move for
  published advisories.

### Fixed

#### Upgrade and operations

- The Grafana volume identity schema accepts any canonical millisecond
  timestamp instead of only `.000Z`, matching the ownership contract in
  `scripts/ownership/validation.mjs`. The stricter form made the credential
  migration reject the volume it had just created whenever the creation
  timestamp carried real milliseconds, which is what an ownership-aware
  monitoring upgrade produces.
- Exact image retirement gives the removal its own budget, so a slow
  multi-gigabyte image removal can no longer fail a job whose tests passed.
- An operator recovery run that halts after a success is labelled partial
  rather than complete.

#### Devices and hardware wallets

- Keystone account purpose and script type are derived from the parsed
  derivation path components, and an imported account's script type comes from
  the parsed path rather than a default.
- Disclosing or merging a device by fingerprint requires access to an existing
  device first.

#### Wallets and transactions

- A wallet's own output addresses are marked used when a transaction is
  persisted, so change and receive addresses are not handed out twice.
- Assistant balance-history buckets are summed as bigint instead of
  concatenating Decimal strings.

#### Access control

- Group-granted approver roles appear in the pending approvals list.
- Vault-policy usage reservations already taken are released when a later
  reservation call throws.

#### Notifications, console and account

- App notifications are cleared on terminal logout.
- Console turn results are applied only to the session they were sent from.
- The shared 2FA password field is cleared when backup-code regeneration
  completes.

#### Webhooks and MCP

- The webhook retry backoff multiplier is floored at 1.
- The MCP operation metric label is bounded to registered operations, and the
  audited MCP operation string is bounded before it reaches audit records, logs
  and metrics.

## [0.8.72] - 2026-09-16

No upgrade-path-relevant changes since v0.8.71: this release adds no Prisma
migration, no Compose or service-topology change, and no new runtime
environment variable. The TOTP single-use fix below is covered by the existing
upgrade browser-smoke and 2FA preservation assertions.

### Added

- Track the release-candidate canary drivers in `scripts/release/canary/`. They
  previously existed only on the deployment host, so the probe's activation
  timeout could not be reviewed, tested or diffed.
- Track the ownership TOTP step-guard test in the lifecycle callsite inventory,
  and refuse non-test database targets at every integration-DB entry point.

### Changed

- Pin `uint8array-tools` 0.0.10 so Node-side transaction parsing is linear, and
  preflight hex raw-transaction weight before handing it to bitcoinjs.
- Bound the HTTP metrics path label so unbounded request paths cannot grow the
  Prometheus label set.
- Gate `.tsx` files in the lizard complexity check.

### Fixed

#### Sending, RBF, CPFP and batching

- RBF drafts are change-aware end to end, derive replacement linkage from a
  structured `replacesTxid` instead of the memo, guard that linkage with a
  compare-and-swap, and refuse a replacement whose fee does not exceed the
  original.
- CPFP resolves the parent output and destination server-side, and batch and
  CPFP transactions honour frozen and draft-locked UTXOs, spend the whole
  pinned UTXO set, and respect the confirmation threshold.
- RBF, CPFP and batch user-input failures (recipient addresses, integer
  amounts, change adjustment) map to 400/404 responses instead of 500s.
- `psbt/create` validates the recipient address, hex PSBT imports check the
  magic and reject odd-length hex, decoy change never emits sub-dust outputs,
  and pending fee rates are computed from virtual size.
- Send-max and subtract-fees honour the confirmation and draft-lock
  spendability filters; the broadcast has its own operation lease, locks the
  signing controls while in flight, always reports and refreshes after a
  server-accepted broadcast, and gets the transaction-broadcast timeout.
- A signing attempt always releases the USB transport it opened, QR signing
  surfaces a PSBT combine failure instead of dropping collected signatures, and
  the send flow ignores superseded review-address and privacy-analysis
  responses and keeps the scanning output index aligned when an earlier output
  is removed.

#### Vault policy and approvals

- Spending-limit and velocity usage is reserved atomically before broadcast,
  RBF replacements reserve only the incremental usage, and reservations are
  released when a broadcast is rejected before reaching the network.
- Enforce-mode time-delay policies fail closed and are no longer treated as
  approval quorums; specific-quorum requests resolve against the live policy
  threshold and enforce specific-approver and all-quorum membership.
- Approval requests resolve only while still pending, and the draft status is
  derived correctly after an owner override.

#### Wallet sync, Electrum and UTXOs

- Sync never un-spends a locally spent UTXO on a listing alone, confirmation
  refresh never rewrites spent state, restores are guarded and traced in the
  release replay driver, and the confirmation-refresh lock is held until a
  timed-out writer settles.
- Electrum re-arms reconnect when resubscribe fails after a successful connect,
  destroys a socket that connects after its attempt settled, lets
  `disconnect()` cancel an in-flight connect, treats a non-positive
  `estimatefee` as no estimate, and leaves invalid `listunspent` batch items
  absent instead of empty.
- Destructive wallet and network resyncs and balance recalculation require edit
  access; sync results and spinners are scoped to the requested network.

#### Hardware wallets

- Trezor and generic hardware-wallet connects are generation-guarded so a
  stale connect cannot resurrect a disconnected device, in-flight connects are
  cancelled on disconnect, adapter handles are released on failure, and Trezor
  derives the coin from the BIP44 coin type instead of a path substring.
- Device import reports a total failure when no parsed account could be added.

#### Notifications, webhooks and push

- Telegram draft and AI-insight notifications report real per-send outcomes,
  per-channel delivery failures are recorded when other channels succeed, and
  push lookup and provider failures are reported instead of full success.
- Webhooks compare `minAmountSats` against the transaction magnitude, retire
  outstanding deliveries when an endpoint is repointed, and guard replay resets
  against in-flight attempts.
- Dead-letter entries that are oversized are truncated instead of dropped, and
  tombstone-suppressed writes are reported with tombstones cleared on fresh
  failures.
- Mobile push registration accepts a null `deviceName` and bounds its length.

#### Authentication, admin and settings

- A TOTP code is single-use via a `RevokedToken` marker, with no migration.
- The React Query cache is cleared on every logout path, and the wallet access
  cache is invalidated after an ownership transfer.
- Backup validate/restore authenticates before parsing the 200 MB body, a
  legacy backup that would restore nothing is rejected, and the backup-complete
  reminder shows after a backup and clears on dismiss.
- Deleting a user who is the sole member of a wallet is refused; the
  UsersGroups create-user form resets and group creation is single-flight.
- Node config saves keep the stored proxy password when the masked value is
  submitted; autopilot and Telegram PATCH bodies merge onto the stored settings
  inside the atomic preferences update; a failed preference save is reported.
- Autopilot surfaces a settings load failure instead of writing back defaults.
- Labels enforce the shared length bounds and nullable description on the
  backend schemas.

#### Frontend state scoping

- Draft lists, pending transfers, AI label suggestions, wallet webhooks, wallet
  Telegram saves, session transcripts, and the LabelManager draft are scoped to
  the mounted wallet, resource, or session, so a stale response can no longer
  land on a different one.
- Draft deletes apply against the current list, the create-label mutation
  resets when the form is cancelled, the operation error clears on retry, and
  transaction filters reset when the wallet changes.
- A superseded wallet refresh is a no-op instead of a failure, only the latest
  price refresh response is applied, UTXO stats load once per wallet on the
  Stats tab, and captured device-list, AI-toggle and label-create errors are
  rendered.
- The create-wallet wizard re-clamps the quorum to the selected signers and
  gates review on a valid pair; the network card surfaces server
  add/update/delete/toggle/reorder failures.
- WebSocket reconnect backoff resets only after a stable connection, so it
  survives accept-then-close.

#### Backend and infrastructure

- The worker initialises the encryption key before registering jobs.
- Route-specific body parsers match paths with a trailing slash or case
  variant; legacy testnet is normalised inside `getStatus`; the UTXO route uses
  the shared confirmation-threshold default; telemetry consumers and block
  explorers honour the active network identity.
- Maintenance applies the VACUUM statement timeout PostgreSQL accepts and pins
  it to one connection, restoring the configured default afterwards.
- The gateway bounds the mobile permission check with the backend request
  timeout.
- Symlinked ESM CLIs detect direct execution by resolved path instead of
  silently no-oping, and the backup script keeps the operator project identity
  under the cleanup coordinator.
- CI: renamed files are classified by their old path, coverage shard retries
  survive a crashed attempt's partial report directory, the compose e2e subject
  waits for the migration container, the install-test summary fails when any
  job failed on non-release runs, and the upgrade e2e waits for a fresh TOTP
  step before minting the next 2FA code.
- Correct the v0.8.71 changelog heading date to the date its tag was created.

## [0.8.71] - 2026-09-09

### Added

- Added an opt-in `io.runner-infra.owner-container` label to every Compose
  resource group so the runner-infra host reaper can reclaim a CI stack within
  minutes of its job container disappearing. The value is empty outside CI, so
  operator installs are never labelled and need no new environment variable.
- Added durable CI progress reporting and exact-commit status emission, shared
  subject deadlines that reserve finalization time, and a nightly (03:07 UTC)
  release-candidate validation of `main`'s head.
- Added `tests/ci/npmOverridesApplied.test.ts`, which reads resolved versions
  from every lockfile rather than the manifests, so a dead or drifting npm
  override pin fails closed instead of silently enforcing nothing.
- Documented the runner fleet and its per-host builder divergence in
  `docs/reference/ci-cd-strategy.md`.

### Changed

- The monitoring-disabled banner now points operators at `./start.sh
  --with-monitoring` instead of a raw multi-file Compose invocation.
- Release-surface pull requests now run the install stack smoke and upgrade
  baseline core lanes, and `USE_FRESH_INSTALL_STACK_COVERAGE` requires fresh
  install to have actually run so the smoke lane cannot report a false green.
- Subject-managed cleanup lanes install fresh so they build against the layer
  cache, and an ownership-aware source release now upgrades in place under
  coordinated cleanup.
- The Claude Code hook scripts are untracked as per-machine tooling; they were
  wired only from an already-ignored settings file and ship in no artifact.

### Security

- Fixed a remote denial of service in Nodemailer's `addressparser`, where a
  crafted address list triggers quadratic (O(n^2)) parsing
  (GHSA-2x7j-588g-ccc2, high). The server dependency moves to 9.1.1.
- Pinned the docs site's `js-yaml` to 3.15.2, where `maxTotalMergeKeys` failed
  to bound CPU use for empty merge sources (GHSA-2883-xcg3-v3hh, high), and
  added an exact `svgo` 3.3.5 pin for a `removeScripts` bypass that let
  executable links through via namespace and control-character tricks
  (GHSA-w27v-7q3p-w38r, high). Both are build-time-only documentation
  dependencies, and both were fixed rather than waived.

### Fixed

- Fixed `deepmerge-ts` stack exhaustion (GHSA-ggr8-5vv4-36mx, CWE-674) by
  pinning 8.0.2 through root overrides and dropping the upstream-blocked
  waiver, and forced `toml@4.2.0` the same way, retiring both of its waivers.
  Inert `overrides` blocks in the `server/` and `gateway/` manifests, which
  npm never honoured, are removed.
- Fixed the Trezor emulator proof exporting an empty bridge host: the CI image
  ships jq 1.6, where `jq -e` exits 0 on an empty file, so the readiness probe
  passed against an unwritten document. The resolver now fails closed on a
  missing or implausible host or port, and the forwarder is always torn down,
  including from the `EXIT` trap.
- Fixed the install-test lane rebuilding the backend image when it only needed
  to recreate the container, and preserved bounded preflight observation
  outcomes rather than discarding them.
- Fixed release promotion rejecting lightweight RC tags, and dated the v0.8.70
  changelog entry from its tag.

## [0.8.70] - 2026-09-05

### Added

- Added immutable deployment generations, canonical mutation locking, signed
  producer registrations, and application lifecycle authority references.
- Added a signed operator lost-authority recovery path with exact cleanup
  receipts and closeout for orphaned CI stacks.
- Added an additive `operational` projection to `GET /api/v1/bitcoin/status`:
  configured mode, the transport that actually answered (pool, singleton, or
  singleton fallback with a bounded reason), the observed route server, and
  freshness-aware per-server availability with failover primary/preferred/next
  roles.

### Changed

- Routed setup, start, stop, upgrade backup, and offline apply through retained
  Compose definitions and stamped Compose/OCI resources with ownership metadata.
- Failover-only Electrum pools now route requests to the highest-priority
  eligible server instead of the first idle socket, with deterministic
  `(priority, id)` ordering and primary failback without a pool restart.
- Redesigned the dashboard Node Status card around the operational projection:
  mode-specific headlines, a strategy badge, honest pool-fallback and
  unknown-health states, a `Last known` treatment for stale data, and an
  accessible server disclosure with text role and availability.

### Fixed

- Connectivity failures on the status endpoint now return the selected network,
  configured mode, and topology instead of a bare error envelope.
- The Node Status card no longer presents socket lease counts as server health
  or shows a previous network's servers after a network switch.

## [0.8.69] - 2026-08-30

### Added

- Whole-pipeline wallet-sync phase progress, active-stage age metrics, and
  request-negotiated worker diagnostics v2 while preserving diagnostics v1.
- Wallet-sync execution panels and alerts, live stage timing in the Log tab, and
  privacy-safe incident evidence for generation, lease, and worker state.

### Changed

- Made the default MCP-disabled launcher and release rebuild gate fail closed.
- Established one immutable-tag release recovery policy and an affected-fleet
  release-candidate canary contract for v0.8.69.

### Fixed

- Bounded wallet-sync remote work, cancellation, recursion, and fallback paths
  delivered by PRs #949, #950, and #951.
- Preserved causal ordering for equal-millisecond wallet-sync progress events
  across mixed worker versions.

## [0.8.68] - 2026-08-26

### Changed

- Prepared the v0.8.68 release from the accepted v0.8.67 baseline.

## [0.8.67] - 2026-08-26

### Added

- Added bounded cross-network wallet-sync recovery and retired the legacy stale-wallet scheduler.

### Fixed

- Coordinated frontend refresh and CSRF recovery, repaired MCP health probes, and updated monitoring and security dependencies.

## [0.8.66] - 2026-08-21

### Changed

- Unified the wallet-sync lifecycle, persistence, publication, retry ladder, and diagnostic contracts.
- Made static quality gates and architecture-boundary ratchets reflect the work they actually execute.

## [0.8.65] - 2026-08-20

### Added

- Added transaction sub-tabs, detachable panels, and clearer wallet-sync failure presentation.

### Changed

- Suspended the single-maintainer wallet-safety human-attestation gate while retaining automated evidence.

## [0.8.64] - 2026-08-19

### Fixed

- Restored sync for legacy wallets, enforced live WebSocket authorization, and hardened approval persistence.
- Corrected release evidence, Grafana migration settling, and install cleanup behavior.

## [0.8.63] - 2026-08-13

### Added

- Added hardware-wallet conformance and authenticated wallet-safety evidence for Ledger, Trezor, Jade, and Taproot flows.

### Fixed

- Corrected release-evidence builds and Tor configuration paths in upgrade tests.

## [0.8.62] - 2026-08-08

### Added

- Added strict frontend validation for wallet, UTXO, signing, fee, price, xpub, and RBF API responses.

### Fixed

- Made dashboard request failures visible instead of presenting them as empty data.

## [0.8.61] - 2026-08-07

### Fixed

- Made failed or stale backups externally visible and hardened send-fee and dashboard fee-rate handling.
- Isolated install lanes, migration waits, release notes, and runner-lock evidence.

## [0.8.60] - 2026-08-06

### Changed

- Made CI shell inventories self-checking and registered previously orphaned test suites.

### Fixed

- Removed the unusable Promtail host-log mount and hardened monitoring, diagnostics, and address-verification CI.

## [0.8.59] - 2026-08-05

### Added

- Reworked the dashboard layout, activity pagination, and BTC balance movement display.

### Fixed

- Corrected monitoring configuration seeding and strengthened package-compromise and AES-GCM validation.

## [0.8.58] - 2026-08-02

### Added

- Added privacy-safe notification diagnostics and single-incident support evidence.

### Fixed

- Restored candidate, upgrade, offline-upgrade, and isolated release build behavior.

## [0.8.57] - 2026-07-30

### Changed

- Made Forgejo the CI authority and GitHub the passive public mirror and operator-owned distribution endpoint.

### Fixed

- Hardened worker lock-loss termination, scheduling, webhook retries, migrations, transfers, backups, and outbound request bounds.

## [0.8.56] - 2026-06-07

### Added

- Added keyboard and dialog accessibility across dashboards, tables, charts, modals, and UTXO selection.

### Changed

- Converged shared transaction, draft, and vault-policy request schemas.

## [0.8.55] - 2026-05-27

### Added

- Added Silent Payments Electrum readiness infrastructure and wallet webhook notifications.

### Fixed

- Hardened remote LLM provider connectivity, persistent settings, and Codeberg tag refresh during upgrades.

## [0.8.54] - 2026-05-16

### Changed

- Completed quality, dependency-advisory, architecture, and hardware-readiness remediation.

### Fixed

- Corrected the release target after the prerelease preparation selected the wrong version line.

## [0.8.53] - 2026-05-13

### Changed

- Moved the prebuilt image path to Codeberg Packages and removed obsolete GitHub-only release workflows.

### Fixed

- Repaired fresh-install migrations, worker startup, release CI diagnostics, and image publication reliability.

## [0.8.52] - 2026-05-08

### Added

- Added blocking-I/O quality enforcement and reliability documentation.

### Changed

- Consolidated release-candidate upgrade evidence under the install-test owner and improved CI isolation.

## [0.8.50] - 2026-05-02

### Added

- Added signed offline-release bundle infrastructure and Codeberg installer fallback.

### Changed

- Removed the GitLab mirror and unused privacy-mixing references.

## [0.8.49] - 2026-05-02

### Added

- Added testnet and signet wallet workflows and a sidebar network selector.

### Fixed

- Hardened wallet addresses, derivation evidence, and PSBT safety verification.

## [0.8.48] - 2026-04-30

### Changed

- Published a version-only follow-up to v0.8.47.

## [0.8.47] - 2026-04-30

### Added

- Added requester-scoped agent-wallet setup and database-backed price-provider controls.

### Fixed

- Hardened decoy randomness, wallet references, derivation paths, transaction intent limits, and BullMQ job identifiers.

## [0.8.46] - 2026-04-28

### Added

- Added local AI providers and automatic Sanctuary Console context.

### Fixed

- Corrected Console transaction planning and expanded local-provider regression coverage.

## [0.8.45] - 2026-04-27

### Added

- Added the Sanctuary Console, AI provider credential boundary, MCP access controls, and assistant read tools.

### Changed

- Reduced complexity across transaction sync, signing, configuration, and UI flows while restoring exact quality gates.

## [0.8.44] - 2026-04-25

### Changed

- Unified notification worker delivery and parallelized browser, backend, and coverage CI lanes.

### Fixed

- Hardened privacy-score rendering, test semantics, and integration-suite ownership.

## [0.8.43] - 2026-04-24

### Fixed

- Restored Ledger xpub fetch flow
- Hardened 2FA upgrade release gate

### Changed

- Path-aware CI security and test scopes
- Skipped repo-quality workflow on workflow-only changes
- Cancelled superseded release-candidate CI runs
- Cleaned up CI duration reporting output

## [0.8.34] - 2026-04-15

### Changed

- Extracted admin Electrum server service from route layer
- Continued architecture cleanup: route-to-repository boundary enforcement reduced to 44 exceptions

### Fixed

- Allowed disabling worker-heartbeat startup gate for server-only runs
- Fixed install test SSL directory export for fresh installs

## [0.8.33] - 2026-04-14

### Fixed

- Migrated install e2e auth-flow scripts to Phase 6 cookie auth
- Propagated CSRF token correctly out of subshell in install tests

## [0.8.32] - 2026-04-14

### Fixed

- Lowered JS bundle size threshold to account for nginx gzip
- Synced ai-proxy lockfile with package.json dependencies
- Resolved flaky Layout test teardown race condition

## [0.8.31] - 2026-04-13

### Added

- Support bundle container diagnostics collector

### Fixed

- Prevented syncInProgress flag from getting permanently stuck
- Added dumb-init to gateway to prevent zombie process accumulation

## [0.8.30] - 2026-04-13

### Changed

- Refreshed README and install documentation
- Extracted shared `isConsolidation` utility and `useWalletLabels` hook

### Fixed

- Prevented memory exhaustion during transaction field population

## [0.8.29] - 2026-04-12

### Fixed

- Resolved BullMQ ConnectionOptions type errors in workerSyncQueue
- Achieved coverage thresholds for CI across frontend and backend

## [0.8.28] - 2026-04-12

### Fixed

- Restored legacy 2FA verification compatibility

## [0.8.27] - 2026-04-11

### Fixed

- Restored 2FA clock drift tolerance lost in otplib v13 migration

## [0.8.26] - 2026-04-10

### Fixed

- Bumped jsdom to 29.0.2
- Synced lockfiles for alpine npm ci in GitHub Actions

## [0.8.25] - 2026-04-09

### Fixed

- Corrected Prisma 7 seed.js path and Docker stage inclusion
- Fixed E2E import validation error selector

## [0.8.24] - 2026-04-08

### Changed

- Comprehensive technical debt cleanup across codebase

### Fixed

- Updated Zod v4 enum errorMap to message parameter in gateway

## [0.8.23] - 2026-04-07

### Changed

- Modernized typography: dropped serif italic, adopted General Sans medium

### Fixed

- Invalidated access cache for group members on group deletion
- Fixed CI integration test database configuration

## [0.8.22] - 2026-04-06

### Changed

- Closed backend coverage gaps for intelligence, notifications, and middleware

## [0.8.21] - 2026-04-05

### Changed

- Modernized UI with tighter radii, refined buttons, and segmented network tabs

### Fixed

- Resolved "no receive address" for wallets with many unused change addresses

## [0.8.20] - 2026-04-04

### Changed

- Covered sparkline edge cases and multisig branch for 100% coverage

## [0.8.19] - 2026-04-03

### Changed

- Extracted fetchUnusedAddresses callback and simplified effect

## [0.8.18] - 2026-04-02

### Changed

- Upgraded Docker actions to Node.js 24 versions

### Fixed

- Added REDIS_PASSWORD and AI_CONFIG_SECRET to CI and install workflows

## [0.8.17] - 2026-04-01

### Added

- Elevated login page with animations, effects, and micro-interactions

### Fixed

- Improved rate limit messages and reworked login gradient animation

## [0.8.16] - 2026-03-31

### Added

- AI Settings page gated behind aiAssistant feature flag

### Fixed

- Added missing migration for feature_flags tables

## [0.8.15] - 2026-03-30

### Fixed

- Resolved dashboard UI bugs: tooltip clipping, missing 24h price change, card border consistency

## [0.8.14] - 2026-03-29

### Added

- 20 premium UI enhancements for distinctive look and feel

### Changed

- Expanded test coverage with gateway unit tests and E2E user journeys

## [0.8.13] - 2026-03-28

### Fixed

- Standardized UI patterns across all admin components
- Repaired 3 pre-existing test failures in CI

## [0.8.12] - 2026-03-27

### Added

- Feature-flag key validation, runtime toggle coverage, and edge case tests
- Render regression visual baselines and PR gate

### Changed

- Deduplicated feature-flag key validation and shared constants

## [0.8.11] - 2026-03-26

### Added

- Treasury Autopilot frontend settings UI

### Changed

- Raised server test coverage thresholds to 99%, restored 100% frontend coverage

## [0.8.10] - 2026-03-25

### Added

- Treasury Autopilot Phase 1: fee monitoring and consolidation notifications

### Changed

- Closed coverage gaps across server and gateway

## [0.8.9] - 2026-03-24

### Fixed

- Live-refresh recent activity and show transaction lock state on dashboard
- Fixed worker readiness probes and compose health checks

## [0.8.8] - 2026-03-23

### Fixed

- Corrected rate limit env var names in docker-compose and auth flow tests
- Prevented `set -e` from exiting early during optional feature and prerequisite checks

## [0.8.7] - 2026-03-22

### Fixed

- Flaky UserContext theme test isolation

## [0.8.6] - 2026-03-21

### Fixed

- Moved nodemailer to production dependencies for Docker builds

## [0.8.5] - 2026-03-20

### Changed

- Refactored ConnectDevice, SendTransactionPage, and DeviceSharing into modular architecture
- Adopted `useLoadingState` hook across components

## [0.8.4] - 2026-03-19

### Fixed

- Fixed install tests for setup.sh refactoring

## [0.8.3] - 2026-03-18

### Fixed

- Handled docker compose build race condition errors gracefully
- setup.sh now handles SSL and startup

## [0.8.2] - 2026-03-17

### Fixed

- Fixed gateway whitelist to use full path including baseUrl
- Fixed TLS_ENABLED warning and docker-compose build for fresh clones

## [0.8.1] - 2026-03-16

### Fixed

- Added migration for lastSyncedBlockHeight column

## [0.8.0] - 2026-03-15

### Added

- Worker architecture: dedicated background worker for sync, subscriptions, and blockchain operations
- Block height tracking and pagination for large deployments

### Changed

- Removed navigation-triggered syncs in favor of worker-driven sync

[Unreleased]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.9.2...HEAD
[0.9.2]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.88...v0.9.0
[0.8.88]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.87...v0.8.88
[0.8.87]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.86...v0.8.87
[0.8.86]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.85...v0.8.86
[0.8.85]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.84...v0.8.85
[0.8.84]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.83...v0.8.84
[0.8.83]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.82...v0.8.83
[0.8.82]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.81...v0.8.82
[0.8.81]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.80...v0.8.81
[0.8.80]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.79...v0.8.80
[0.8.79]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.78...v0.8.79
[0.8.78]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.77...v0.8.78
[0.8.77]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.76...v0.8.77
[0.8.76]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.75...v0.8.76
[0.8.75]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.74...v0.8.75
[0.8.74]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.73...v0.8.74
[0.8.73]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.72...v0.8.73
[0.8.72]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.71...v0.8.72
[0.8.71]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.70...v0.8.71
[0.8.70]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.69...v0.8.70
[0.8.69]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.68...v0.8.69
[0.8.68]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.67...v0.8.68
[0.8.67]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.66...v0.8.67
[0.8.66]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.65...v0.8.66
[0.8.65]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.64...v0.8.65
[0.8.64]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.63...v0.8.64
[0.8.63]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.62...v0.8.63
[0.8.62]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.61...v0.8.62
[0.8.61]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.60...v0.8.61
[0.8.60]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.59...v0.8.60
[0.8.59]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.58...v0.8.59
[0.8.58]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.57...v0.8.58
[0.8.57]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.56...v0.8.57
[0.8.56]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.55...v0.8.56
[0.8.55]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.54...v0.8.55
[0.8.54]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.53...v0.8.54
[0.8.53]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.52...v0.8.53
[0.8.52]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.50...v0.8.52
[0.8.50]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.49...v0.8.50
[0.8.49]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.48...v0.8.49
[0.8.48]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.47...v0.8.48
[0.8.47]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.46...v0.8.47
[0.8.46]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.45...v0.8.46
[0.8.45]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.44...v0.8.45
[0.8.44]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.43...v0.8.44
[0.8.34]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.33...v0.8.34
[0.8.33]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.32...v0.8.33
[0.8.32]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.31...v0.8.32
[0.8.31]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.30...v0.8.31
[0.8.30]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.29...v0.8.30
[0.8.29]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.28...v0.8.29
[0.8.28]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.27...v0.8.28
[0.8.27]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.26...v0.8.27
[0.8.26]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.25...v0.8.26
[0.8.25]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.24...v0.8.25
[0.8.24]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.23...v0.8.24
[0.8.23]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.22...v0.8.23
[0.8.22]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.21...v0.8.22
[0.8.21]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.20...v0.8.21
[0.8.20]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.19...v0.8.20
[0.8.19]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.18...v0.8.19
[0.8.18]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.17...v0.8.18
[0.8.17]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.16...v0.8.17
[0.8.16]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.15...v0.8.16
[0.8.15]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.14...v0.8.15
[0.8.14]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.13...v0.8.14
[0.8.13]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.12...v0.8.13
[0.8.12]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.11...v0.8.12
[0.8.11]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.10...v0.8.11
[0.8.10]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.9...v0.8.10
[0.8.9]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.8...v0.8.9
[0.8.8]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.7...v0.8.8
[0.8.7]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.6...v0.8.7
[0.8.6]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/nekoguntai-castle/sanctuary/compare/v0.7.28...v0.8.0
