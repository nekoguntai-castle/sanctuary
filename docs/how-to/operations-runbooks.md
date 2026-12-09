# Sanctuary Operations Runbooks

Date: 2026-04-14 (Pacific/Honolulu)
Status: Phase 2 operations proof baseline with production-like runtime review

This document maps the existing monitoring stack and alert rules to concrete triage steps. It intentionally starts with the alerts and failure modes already present in the repo instead of inventing new operational processes.

## Phase 2 Proof Records

Phase 2 proof artifacts were last generated 2026-04-12 through 2026-04-15 and are available in git history (removed from the repo as transient CI artifacts). The proofs covered:

- PostgreSQL backup/restore drill and gateway audit persistence drill (2026-04-12)
- Local monitoring stack smoke: Grafana, Prometheus, Alertmanager, Jaeger, Loki, Promtail container health, Prometheus rule loading, Promtail runtime log checks, loopback-only host port bindings (2026-04-12)
- Full Compose backend/gateway audit smoke: signed audit persistence, unsigned audit rejection, gateway delivery-log checks, container health (2026-04-12)
- Alertmanager webhook receiver delivery smoke (2026-04-12)
- Production-like runtime window from generated-data full-stack Compose benchmark: all scenarios passed, all containers healthy, 0 failed worker queue proof jobs (2026-04-14)
- Run repeatable local proof with `npm run test:ops:phase2`.
- Disposable integration database defaults live in `scripts/integration-test-defaults.sh`; override those constants there or in the shell before running the proof if a local port conflict requires it.
- Run repeatable monitoring proof with `npm run ops:monitoring:phase2` after starting the monitoring stack.
- Run repeatable Alertmanager receiver delivery proof with `npm run ops:alert-receiver:phase2`.
- Run repeatable full backend/gateway audit proof with `npm run ops:gateway-audit:phase2`.

## Monitoring Exposure

The optional monitoring stack in `docker/compose/monitoring.yml` binds host ports to `127.0.0.1` by default through `MONITORING_BIND_ADDR`.

Default local endpoints:

- Scheduled backups: the worker writes to the `backup_data` volume. Installs created before this fix have a root-owned volume; the one-shot `backup-volume-init` service chowns the directory on every start, so existing installs self-repair on the next `./start.sh` or `install.sh upgrade`. The backend mounts the volume read-only for the support package. Backups are streamed to disk, so their size does not depend on the worker's heap. Each published file is named `sanctuary-backup-<timestamp>-<sha256>.json`, and retention keeps the newest seven whose bytes match that digest. Each run re-reads the kept backups to check their digests. A `.sanctuary-backup-*.tmp` file is an interrupted run; the next successful run removes any older than 24 hours. Backups written before digest names, if larger than 64 MiB, are kept but never counted or deleted; once seven digest-named backups exist, remove those older files by hand.
- Grafana: `http://127.0.0.1:3000`, authenticated as `admin` with the independent `GRAFANA_PASSWORD` stored in the Sanctuary runtime environment. Upgrades migrate an existing Grafana database before startup and never reuse `ENCRYPTION_KEY` as a login credential.
  Use `./scripts/setup.sh --upgrade --enable-monitoring` or `./start.sh --with-monitoring`. These wrappers resolve the physical `grafana_data` and `grafana_quiescence` Docker volumes, require positive stopped-state proof, and run the digest-verified packaged migration image under a fixed daemon-side container name. The control volume holds single-use leases and scoped terminal outcomes, so migration safety does not depend on client host paths, PID namespaces, or `flock`. A running or indeterminate sentinel blocks startup; a terminal sentinel is removed only after its exact `success` or `rolled-back` outcome is verified. A direct Compose start intentionally refuses unmarked legacy Grafana data without that proof.
- Prometheus: `http://127.0.0.1:9090`, no built-in auth.
- Alertmanager: `http://127.0.0.1:9093`, no built-in auth.
- Jaeger UI: `http://127.0.0.1:16686`, no built-in auth.
- Jaeger OTLP: `127.0.0.1:4317` and `127.0.0.1:4318`.
- Loki: `http://127.0.0.1:3100`, internal log API, no built-in auth.

Do not set `MONITORING_BIND_ADDR=0.0.0.0` unless the host is protected by firewall rules or the services sit behind an authenticated reverse proxy or private network. Prometheus, Alertmanager, Jaeger, and Loki should be treated as sensitive because they expose topology, labels, traces, and logs.

Recommended remote access:

- Prefer SSH tunnels or a private VPN.
- If browser access is required, expose only Grafana through authenticated HTTPS and keep Prometheus, Alertmanager, Jaeger, Loki, and OTLP ingestion private.
- Keep `GRAFANA_ANONYMOUS_ENABLED=false` for production. Administration › Monitoring shows the running Grafana container's live anonymous-access state read-only; the env var is the only control, and a change needs the Grafana container recreated.

## API And Gateway Exposure

Sanctuary's default deployment posture is private/self-hosted. The backend now
has coarse `express-rate-limit` guards on `/api` and `/internal`, mounted before
body parsing, while existing Redis-backed route policies remain the stricter
controls for auth, sync, AI, MCP, transaction, mobile permission, and other
sensitive flows.

Use different controls for different exposures:

- Private or LAN deployments: keep the default high-ceiling backend safety valve
  unless normal local clients are being throttled.
- Public backend exposure: prefer an authenticated reverse proxy or VPN. If the
  backend must be internet-facing, lower `RATE_LIMIT_API_DEFAULT`, keep TLS and
  CORS allowlists explicit, and monitor 429s and auth failures.
- Public gateway exposure: tune `GATEWAY_RATE_LIMIT_MAX` (compose forwards it to the gateway as `RATE_LIMIT_MAX`) and route-specific mobile
  limits for the expected client profile. The built-in gateway limiters are
  process-local, so multiple gateway instances multiply effective limits unless
  an edge limiter or shared store is added.
- Loopback/internal service exposure: avoid tight global throttles that can
  break maintenance jobs; rely on authentication, HMAC, and route-specific
  policies.

## Monitoring Stack Exercise

Start the local monitoring stack before running the smoke:

```bash
./start.sh --with-monitoring
npm run ops:monitoring:phase2
```

Use explicit loopback port overrides when defaults are already allocated. The 2026-04-12 smoke used this form because another local project already owned host port `3100`:

```bash
MONITORING_BIND_ADDR=127.0.0.1 \
GRAFANA_PORT=13000 \
PROMETHEUS_PORT=19090 \
ALERTMANAGER_PORT=19093 \
JAEGER_UI_PORT=16687 \
JAEGER_OTLP_GRPC_PORT=14317 \
JAEGER_OTLP_HTTP_PORT=14318 \
LOKI_PORT=13100 \
./start.sh --with-monitoring

MONITORING_BIND_ADDR=127.0.0.1 \
GRAFANA_PORT=13000 \
PROMETHEUS_PORT=19090 \
ALERTMANAGER_PORT=19093 \
JAEGER_UI_PORT=16687 \
JAEGER_OTLP_GRPC_PORT=14317 \
JAEGER_OTLP_HTTP_PORT=14318 \
LOKI_PORT=13100 \
npm run ops:monitoring:phase2
```

Environment-specific adjustments captured in the 2026-04-12 drill:

- `LOKI_PORT`, `JAEGER_OTLP_GRPC_PORT`, and `JAEGER_OTLP_HTTP_PORT` are configurable so the stack can be exercised without conflicting with other local services.
- Promtail is pinned to `grafana/promtail:3.5.0`; `2.9.0` used an older Docker API client and failed against this host's Docker daemon.
- Promtail health uses `/bin/promtail -config.file=/etc/promtail/config.yml -check-syntax` because the image does not include `wget`.
- Promtail Docker discovery is filtered to `com.docker.compose.project=sanctuary`, and the pipeline adds `job=sanctuary` so local unrelated containers are not collected and Loki streams always have at least one label.

## Alert Receiver Delivery Exercise

Run the disposable receiver delivery smoke when Alertmanager routing or receiver configuration changes:

```bash
npm run ops:alert-receiver:phase2
```

Expected behavior:

- The smoke starts a temporary Alertmanager container with a generated `phase2-webhook` receiver that points at a local webhook sink.
- The smoke submits a real `Phase2AlertReceiverProof` alert to Alertmanager's v2 API.
- Alertmanager routes the alert to the webhook sink, and the smoke verifies the delivered payload has `status=firing`, `receiver=phase2-webhook`, and the expected proof labels.
- The temporary container and generated config are removed after the proof unless `PHASE2_ALERT_RECEIVER_KEEP_STACK=true`.

This proves Alertmanager receiver routing and webhook delivery in a disposable local environment. It does not prove production Telegram, email, Slack, PagerDuty, or other external delivery; run a real production-channel delivery proof after the notification channel and credentials are chosen.

## First Checks

Run these before drilling into a specific alert:

```bash
./scripts/ownership/run-operator-compose.sh ps
./scripts/ownership/run-operator-compose.sh -f docker-compose.yml -f docker/compose/monitoring.yml ps
./scripts/ownership/run-operator-compose.sh logs --tail=200 backend
./scripts/ownership/run-operator-compose.sh logs --tail=200 worker
./scripts/ownership/run-operator-compose.sh logs --tail=200 gateway
```

Confirm the metrics endpoints from inside the Compose network when possible:

```bash
./scripts/ownership/run-operator-compose.sh exec backend wget -qO- http://localhost:3001/health
./scripts/ownership/run-operator-compose.sh exec backend wget -qO- http://localhost:3001/metrics
./scripts/ownership/run-operator-compose.sh exec worker wget -qO- http://localhost:3002/metrics/prometheus
```

## HTTP Errors And Latency

Alerts:

- `HighErrorRate`
- `CriticalErrorRate`
- `HighLatency`

Immediate triage:

- Open Grafana API Performance and Overview dashboards.
- Check backend logs for request IDs, route names, 5xx errors, and upstream timeout messages.
- Compare latency by route before restarting services; a single slow route usually points to DB, Electrum, or external API behavior rather than a whole-service failure.
- Check database latency and Electrum health alerts in the same window.

Mitigation:

- If one route is failing, disable the affected UI/mobile workflow operationally before restarting the whole stack.
- If most routes are failing and health checks are unhealthy, restart backend after capturing logs.
- If restarts temporarily recover the system, keep the incident open until the underlying route, database, or Electrum cause is identified.

## Wallet Sync Failures

Alert:

- `WalletSyncFailures`

Immediate triage:

- Open Grafana Wallet Sync and Worker dashboards.
- Check worker logs for sync job failures, lock contention, Electrum errors, and queue retry loops.
- Check backend logs for API-triggered sync requests that might be falling back to in-process polling.
- Confirm at least one Electrum server is healthy.

Mitigation:

- If Electrum is degraded, follow the Electrum runbook first.
- If the worker is unhealthy or stuck, inspect queue and worker logs before restart.
- Avoid repeatedly forcing full resyncs until Electrum health and worker ownership are understood.

### Is sync current?

Wallet sync follows the chain tip and address activity; it is not periodic
([ADR 0004](../adr/0004-wallet-sync-lifecycle.md)). The `check-stale-wallets`
scheduler was retired in #933 and its compatibility code was later removed, so
nothing re-syncs a wallet because time has passed. The `system_settings` key
`operational.wallet-sync.check-stale-wallets-forbidden.v1` may still exist; it
is kept for rollback to v0.8.67-v0.8.84 and the current release does not read it.

**Do not judge sync from `wallets.lastSyncedAt` or `lastSyncedBlockHeight`.**
They record the last wallet-history pass, which runs only on wallet creation,
address activity (including activity missed across a reconnect), a manual or
retry sync, or a full resync. On a wallet with no recent transactions they stay
days or weeks old while the wallet is fully current. A `lastSyncedBlockHeight` far below the chain tip is expected. The
support package's `lastSyncAgeBuckets` is built from the same column and has
the same limit.

Sync is current when all of these hold:

| Check | Where | Current means |
| --- | --- | --- |
| Chain tip | `network_header_checkpoints` | `lastProcessedHeight` equals the network tip (e.g. mempool.space), `observedAt` is recent, `coverageGapStartedAt` is null |
| Address subscriptions | `address_subscription_checkpoints` | `processedEnrollmentGeneration >= requestedEnrollmentGeneration` and `coverageGapStartedAt` is null |
| Wallet intent | `wallets` | `processedIncrementalSyncGeneration = requestedIncrementalSyncGeneration`, `processedFullResyncGeneration = requestedFullResyncGeneration`, `syncActionRequiredAt` is null |
| Last attempt | `wallets.lastSyncStatus` | `success` |
| Refresh backstop | `sanctuary_subscription_status_refresh_cycle_completed_timestamp_seconds{network}` on the worker's `/metrics/prometheus` | Within the expected pass time, about `ceil(addresses / 200)` minutes per network times the number of managed networks. The series is absent until the worker process completes its first clean pass for that network. Until then `sanctuary_subscription_status_refresh_tracking_since_timestamp_seconds{network}` gives the time the worker began tracking the network (set at boot); it never means a pass completed. The `SubscriptionStatusRefreshStalled` alert measures the age of the completed-pass time, or of the tracking-since time when there is none, and fires after 6 hours. |
| Missed notifications | `sanctuary_subscription_status_mismatches_total{network,source="refresh"}` | Flat. A sustained increase means the periodic subscription refresh found status changes that no live notification delivered (the `SubscriptionStatusMissedNotifications` warning). Sync still self-heals; check the Electrum server and subscription path. |

The refresh backstop is the periodic re-read of subscribed address statuses that
catches a missed Electrum notification (ADR 0004, "Missed-notification
backstop"). It raises sync intent only on a status mismatch.
`sanctuary_subscription_status_refresh_pages_total{network,outcome}` shows what
each minute's page did: `refreshed`, `skipped_disconnected`, `skipped_not_owner`
or `failed`. A pass that included a skipped or failed page does not update the
cycle timestamp.

`GET /api/v1/sync/status/:walletId` reports `isStale` when the wallet never
synced or has unprocessed requested work, never from elapsed time. A blocked
wallet is reported separately by `syncActionRequiredAt`, and a failed attempt by
`syncStatus`. The support package's `incremental`, `fullResync`, and
`actionRequired` sections cover the same checks in aggregate.

### Full resync

A full resync (wallet or network) deletes the wallet's transaction rows and
rebuilds them from the blockchain. Transaction labels, memos and label
assignments are preserved:

- The reset saves them in an operational system setting,
  `operational.wallet-resync-annotations.v1:<walletId>`, in the same database
  transaction as the delete. A crash between reset and completion loses
  nothing.
- When the resync completes, they are re-applied to every transaction the
  rebuild found again. A value edited after the transaction reappeared wins.
- Entries for transactions not found again stay in the setting and are
  re-applied by a later full resync. Deleting the wallet removes the setting.
  The setting is excluded from the admin settings list and from backups.
- The reset refuses a wallet with more than 50,000 annotated transactions, or
  one whose saved setting is unreadable. Nothing is deleted. The wallet moves
  to "action required"; export or clean up labels and memos before retrying.

## Transaction Broadcast Failures

Alert:

- `TransactionBroadcastFailures`

Immediate triage:

- Check backend logs for policy denial, insufficient funds, PSBT finalization, Electrum broadcast, and mempool rejection errors.
- Compare failures against wallet policy changes and recent fee-rate changes.
- Check Electrum health; broadcast failures during Electrum outages may be infrastructure rather than transaction-construction bugs.

Mitigation:

- If failures are policy or validation related, do not retry blindly; surface the specific rejection to the user workflow owner.
- If failures are Electrum transport related, follow the Electrum runbook and retry after healthy broadcast connectivity returns.
- Preserve the transaction/draft identifiers and request ID from logs for incident follow-up.

## Worker Or Queue Stall

Related alert:

- `SyncInProcessFallback`

Immediate triage:

- Check worker container health and logs.
- Read the worker's own state: `./scripts/ownership/run-operator-compose.sh exec worker wget -qO- http://localhost:3002/metrics`. `subscriptionFacts.lockHeld` says whether this worker holds the Electrum subscription lock now; `worker.electrumSubscriptionOwner` is the manager's running flag, which normally agrees but is not read from the lock. `subscriptionFacts.subscribedAddresses` counts acknowledged subscriptions on connected networks; `subscriptionFacts.trackedAddresses` (and the older `electrum.subscribedAddresses`) counts every tracked address. `subscriptionFacts.pendingUnconfirmedLockReleases` above 0 means a lock release was not confirmed and a wallet's sync can stay locked until the lock's TTL lapses. The support package's `notificationWorker` collector carries the same four facts, bucketed.
- Check Redis container health and connectivity.
- Look for repeated BullMQ failures, stalled jobs, lock acquisition failures, or maintenance job loops.
- Open Grafana Worker dashboard.

Mitigation:

- Restart the worker only after capturing logs around the first stall.
- If Redis is unhealthy, recover Redis first; worker restarts will not fix a broken queue backend.
- If the API entered in-process fallback, confirm it returns to worker-owned polling after worker recovery.

## Electrum Degradation

Alerts:

- `ElectrumPoolUnhealthy`
- `ElectrumPoolDegraded`

Immediate triage:

- Open Grafana Electrum Pool dashboard.
- Do not read the API's `GET /api/v1/health` `components.electrum` as the worker's state. It reports the API process's Electrum breakers only (`details.scope: api-process`); `No circuit breaker registered in the API process` means the API has not opened a pool, not that sync is healthy. The worker's breakers are in the support package's `notificationWorker` collector (`value.circuitBreakers`).
- Check worker logs for connection failures, timeout messages, subscription churn, and server-specific failures.
- Identify whether all servers are failing or only a subset.

Mitigation:

- If all servers fail, check host network/DNS before changing app config.
- If one server fails, remove or deprioritize that server from config and restart the worker during a maintenance window.
- Treat `ElectrumPoolUnhealthy` as blocking for sync and transaction freshness.

## Database Saturation

Alert:

- `HighDatabaseLatency`

Immediate triage:

- Open Grafana Infrastructure dashboard.
- Check backend logs for slow route clusters and Prisma errors.
- Check Postgres container CPU, memory, disk pressure, and connection limits.
- Look for concurrent backup/restore, export, sync, or maintenance jobs.

Mitigation:

- Stop or delay non-critical jobs that increase DB pressure.
- Restarting backend without resolving DB latency can amplify retries; prefer reducing load first.
- If disk is near full, address disk capacity before running cleanup jobs that write more data.

## Cache Hit Rate

Alert:

- `LowCacheHitRate`

Immediate triage:

- Open Grafana Cache Efficiency dashboard.
- `GET /api/v1/admin/metrics/cache` returns the API process's counters only (`scope: api-process`). The worker keeps its own cache.
- Check whether the drop started after deploy, restart, Redis issue, or a workload shift.
- Confirm Redis is healthy.

Mitigation:

- Treat this as informational unless paired with latency, DB pressure, or worker failures.
- If paired with DB latency, recover Redis/cache behavior before scaling backend.

## WebSocket Alerts

Alerts:

- `WebSocketConnectionSpike`
- `NoWebSocketConnections`

Immediate triage:

- Check backend WebSocket logs and Grafana Overview dashboard.
- For connection spikes, check gateway/frontend traffic sources and auth failures.
- For zero connections, confirm whether this is expected during maintenance or low traffic.

Mitigation:

- If a spike is legitimate load, watch Redis bridge and backend memory before scaling.
- If a spike is abusive, tighten gateway/rate-limit controls and block the source at the edge.
- If zero connections are unexpected, check frontend routing, backend WebSocket health, and auth token issuance.

## Backup And Restore Failures

Before relying on any backup, read
[what each backup covers](../reference/deployment-state.md#what-each-backup-covers).
The host database dump and the in-app backup contain the database only. They do
not contain the env file with `ENCRYPTION_KEY` and `ENCRYPTION_SALT`, the TLS
key, or the Tor onion-service key.

Signals:

- Backend 5xx logs on `/api/v1/admin/backup/*` or `/api/v1/admin/restore`.
- Support requests reporting failed validation, failed restore, or truncated uploads.

Immediate triage:

- Check backend logs for body-size errors, JSON parse errors, password verification errors, and Prisma restore failures.
- Confirm frontend/Nginx/client body limits match the intended 200MB admin restore limit. The default Nginx `/api/` proxy templates set `client_max_body_size 200m` to match the backend admin backup validate/restore parser.
- Confirm disk capacity before retrying restore.

Verification:

```bash
npm run test:ops:phase2
```

Expected behavior:

- The disposable PostgreSQL backup/restore drill creates, validates, deletes, restores, and rechecks representative rows.
- The test database uses `docker/compose/test.yml` and the defaults from `scripts/integration-test-defaults.sh`.
- Each checkout gets its own Compose project and an ephemeral host port, so two
  worktrees can run integration tests at the same time without colliding. The
  chosen port is printed as `Integration database published on localhost:<port>`.
  Set `TEST_POSTGRES_PORT` to pin it when attaching `psql` during a test, or
  `COMPOSE_PROJECT_NAME` to pin the project. `INTEGRATION_KEEP_DB=true` is refused:
  receipt-bound integration runs always clean their registered Compose resources.

CI receipt publication verifies the uploaded evidence key against the projected
coordinator state and provider/run-bound cleanup trust under `RUNNER_TEMP`; the
receipt's own `signerKeyId` is never the trust anchor. This protects against an
artifact bundle or upload step substituting its own key. It does not protect
against a malicious same-UID subject that can rewrite the runner's private runtime
tree; CI subjects and the coordinator intentionally share the runner account, so
that stronger isolation requires a separate privileged controller or external
attestation service.

Mitigation:

- Do not retry a restore against production until the backup file validates.
- Preserve the failing backup file and backend logs for diagnosis.
- Run a restore drill against a non-production database before retrying risky production restore paths.

## Support Package Refused

Signal: the Support settings page says generation is disabled until the API service is restarted, or `POST /api/v1/admin/support-package` returns `503 support_package_generation_fenced`.

- Confirm with `GET /api/v1/health`: `components.supportPackage.details.fenced` is `true`.
- Find the cause in the API log: `Support package generation fenced; restart the API service to clear` names the collector that timed out and did not stop.
- Restart the API service (the `backend` container). The fence is process memory and has no other reset. Nothing else is affected while it is set.
- A plain `503 support_package_unavailable` is a different failure; the API log line `Support package generation failed` carries its code.

## Encryption Key Mismatch At Startup

Signals:

- Backend, worker or MCP containers restart in a loop.
- Logs contain `FATAL: ENCRYPTION_KEY/ENCRYPTION_SALT do not match this database`.

Immediate triage:

- The configured `ENCRYPTION_KEY`/`ENCRYPTION_SALT` are not the ones the database was encrypted with. Typical causes are a restored host without its runtime env file, a regenerated env file, or a checkout pointed at another deployment's database.
- Restore the original values. Do not set `SANCTUARY_ACCEPT_ENCRYPTION_KEY_CHANGE` unless the original key is lost and you accept that stored secrets are unreadable.

Verification:

- Logs contain `Encryption key check passed` for each process.
- `GET /api/v1/health` reports `components.startup.details.encryptionKeyCheckOk: true`.

Full procedure: [Runtime Secrets, "Encryption Key Check"](runtime-secrets.md#encryption-key-check).

## Agent Wallet Funding Incidents

Signals:

- Unexpected agent funding draft appears in a funding wallet.
- Repeated rejected agent funding attempts.
- Operational wallet spend is larger than expected.
- Operational wallet fee is larger than expected.
- Agent API key prefix appears in logs, shell history, CI output, or an incident report.
- A human reviewer reports a draft destination that is not the linked operational wallet.

Immediate triage:

- Open `Admin -> Agent Wallets` and find the affected agent row.
- Pause the agent if any destination, amount, fee, signer, or cadence looks wrong.
- Review recent funding attempts, open alerts, recent operational spends, and pending drafts.
- Check audit logs for `wallet.agent_funding_draft_submit`, `wallet.agent_override_create`, `wallet.agent_override_use`, `wallet.mobile_agent_draft_reject`, and key create/revoke actions.
- Confirm the draft destination belongs to the linked operational wallet and that the draft label does not hide an unexpected `(owner override)` marker.

Suspected `agt_` key compromise:

1. Pause the affected agent.
2. Revoke the exposed agent API key from the agent management UI.
3. Reject all pending agent funding drafts that were created after the suspected exposure time unless they are independently verified.
4. Revoke any unused owner overrides for that agent.
5. Review funding attempts by reason code and source IP/user agent.
6. Rotate the runtime secret in the agent deployment.
7. Issue a new `agt_` key only after the runtime host is clean.
8. Resume the agent only after a successful non-production or low-value smoke submission.

If the agent signer private key may be compromised:

- Revoke the Sanctuary agent key immediately, but do not treat that as sufficient.
- Stop using the funding wallet descriptor that includes the compromised signer.
- Move funds to a new wallet descriptor with a fresh signer set after normal human approval.
- Preserve audit logs, pending drafts, PSBTs, and runtime logs for investigation.

If the operational wallet private key may be compromised:

- Pause the agent and revoke agent API keys.
- Treat the operational wallet balance as at risk because it is single-sig and agent-controlled.
- Move any recoverable operational funds to a new wallet controlled by fresh keys.
- Link a new watch-only operational wallet before resuming the agent.

Verification:

```bash
cd server
npm run test:run -- tests/unit/api/agent-wallet-funding-smoke.test.ts
npm run test:run -- tests/unit/services/agentFundingPolicy.test.ts tests/unit/services/agentFundingDraftValidation.test.ts
npm run test:run -- tests/unit/api/agent-routes.test.ts tests/unit/api/admin-agents-routes.test.ts tests/unit/api/mobile-agent-drafts-routes.test.ts
```

Backup and restore checks:

- Agent profiles, key hashes and prefixes, alerts, funding attempts, and owner overrides are part of Sanctuary backups.
- Raw `agt_` tokens and private keys are not recoverable from backup.
- After restore, rotate any agent runtime key whose raw token is not available in the deployment secret store.
- Before re-enabling agent runtimes after restore, run the agent wallet funding smoke test and verify `Admin -> Agent Wallets` shows the restored agent relationships.

## Browser Auth Cookies (ADR 0001 / ADR 0002)

Since Phase 4 landed on 2026-04-13, browser authentication uses HttpOnly cookies with a double-submit CSRF token and a Web Locks-coordinated refresh flow. This section documents the operational requirements and failure modes.

### TLS termination requirement

Browser auth cookies are set with `Secure`, which means the browser will only send them over HTTPS. Any reverse-proxy / Compose deployment **must** terminate TLS in front of the backend or users will be unable to log in on that origin. The existing Nginx config in this repo terminates TLS, so this is a configuration check, not a blocker — but if you deploy the backend directly on HTTP the login response will include Set-Cookie headers that the browser silently drops, and the user will see an apparent "login succeeded but the next request is 401" pattern.

**Triage:** if users report "I log in and then every page reload kicks me back to login":
- Confirm the app is served over HTTPS end-to-end.
- In browser devtools → Application → Cookies, confirm `sanctuary_access`, `sanctuary_refresh`, and `sanctuary_csrf` are present after login. If they are missing or marked "not set" in the Network panel's Set-Cookie column, TLS termination is misconfigured or the browser rejected the cookies (e.g., `SameSite=Strict` blocked a cross-site navigation).
- Confirm the Nginx `client_max_body_size` on `/api/v1/auth/refresh` is not 0 — a 413 from the proxy at refresh time looks like a silent logout.

### Cookie names and scopes

- `sanctuary_access` — HttpOnly, Secure, SameSite=Strict, Path=/. Access token; script cannot read it.
- `sanctuary_refresh` — HttpOnly, Secure, SameSite=Strict, **Path=/api/v1/auth**. Refresh token; this narrow auth scope lets refresh and logout consume and revoke it without exposing it to application routes.
- `sanctuary_csrf` — Secure, SameSite=Strict, **NOT HttpOnly**. The frontend reads it from `document.cookie` and echoes it as `X-CSRF-Token` on POST/PUT/PATCH/DELETE when authenticated via cookie.

### CSRF token rotation behavior

`csrf-csrf` uses a per-session double-submit token derived from the sanctuary JWT secret material. The CSRF cookie rotates on every credential auth response (registration, login, 2FA verify, refresh). In browsers with Web Locks, unsafe attempts construct their CSRF header while holding the shared browser-auth lock, preventing a race with exclusive refresh; without Web Locks, refresh remains single-flight within one tab but cross-tab coordination is unavailable. For a trusted registration, login, or 2FA `POST`, an access cookie plus either a missing CSRF cookie or a present CSRF cookie exactly echoed by the request header but failing its access-token binding is classified as stale. The server clears the stale cookies and returns the typed `AUTH_CSRF_SESSION_STALE` 403, after which the frontend may retry that credential request exactly once. Generic 401 refresh-and-replay remains separate and can replay eligible protected requests. In contrast, a protected unsafe request that fails CSRF and any ordinary CSRF 403 is never replayed through the stale-CSRF path. If a request persistently fails CSRF validation with `EBADCSRFTOKEN` in backend logs after Phase 4, the common causes are:
- The frontend read the cookie before the rotation response was processed (`sanctuary_csrf` is not HttpOnly so it is readable — confirm `document.cookie` reflects the new value).
- A non-same-origin request tried to attach credentials; SameSite=Strict blocked the cookie and the request authenticated via no path at all, but hit the CSRF-exempt check incorrectly.
- The JWT secret material was rotated without restarting the backend, invalidating all in-flight CSRF tokens.

### Refresh token TTL and rotation

- **TTL:** 7 days. Matches the existing implicit value in `server/src/api/auth/tokens.ts` rotation logic. Configurable via the existing JWT/session config.
- **Rotation:** on every successful `POST /api/v1/auth/refresh`, the server rotates the refresh token and issues a new `sanctuary_refresh` cookie. The previous token is marked used.
- **CSRF lifetime/recovery:** `sanctuary_access` and `sanctuary_csrf` have the same expiry and rotate together. A trusted credential request with a stale pair is rejected once with `AUTH_CSRF_SESSION_STALE` after all auth cookies are cleared. Do not treat ordinary CSRF 403s as recoverable; protected routes, untrusted/originless requests, and missing/wrong headers with a present CSRF cookie remain hard failures.
- **Rollout:** deploy the aligned server issuance/recovery contract to every replica before enabling the frontend retry/lock phase. Mixed old/new server issuance is unsupported. Roll back the frontend first.
- **Rotation failure detection:** if the same refresh token is presented twice, the second presentation returns 401 (revoked). This is the rotation security primitive — do not weaken it.

**Triage:** if a user reports "I was logged out after a short time":
- Check backend logs for `RefreshFailedError` and the user's token audience — a genuine refresh-token expiry at 7 days is the most common cause.
- If the refresh-route returns 401 with no corresponding server-side revocation, check Alertmanager for any event suggesting token store corruption, and check `server/src/api/auth/tokens.ts:rotateRefreshToken` return values. A `rotationResult === null` is treated as a **transient** 500 server error and the client's credentials are NOT cleared — the user can retry. Only terminal failures (JWT signature invalid, user not found, token revoked) clear the cookies.

### Cross-tab refresh coordination (Web Locks + BroadcastChannel)

Phase 4 introduced cross-tab coordination for the refresh flow. Two primitives are involved:

- **`navigator.locks.request('sanctuary-auth-refresh', { mode: 'exclusive' }, ...)`** — the Web Locks API provides real mutual exclusion across same-origin tabs. Only one tab holds the lock at a time; other tabs that try to acquire it queue. Inside the lock callback the holding tab re-checks `accessExpiresAtMs` against `Date.now() + REFRESH_LEAD_TIME_MS` (60s) — if another tab already refreshed, the check short-circuits without a network call.
- **`BroadcastChannel('sanctuary-auth')`** — used **only** for state propagation: `refresh-complete` (carries the new expiry so other tabs update their scheduled timers) and `logout-broadcast` (terminal failure or explicit logout; triggers the local logout flow). There is intentionally no `refresh-start` event; the Web Lock is the only start signal. If a future change introduces `refresh-start` or treats a BroadcastChannel message as a coordination primitive, the race window documented in ADR 0002 Option C returns.

**Triage: "all my tabs logged out at once":**
- Expected if any tab emitted `logout-broadcast`. Check that tab's console/network for the originating `RefreshFailedError` or an explicit user logout. The message propagates to all same-origin tabs and is the correct behavior.
- Check that the user's refresh token was not revoked administratively (look for `POST /auth/logout-all` in backend audit logs).

**Triage: "one tab is logged in, another is looping on 401":**
- A previous buggy revision of the ADR used BroadcastChannel as a coordination primitive and could race the refresh; the current implementation uses Web Locks and should not exhibit this. If you see it on current main, the `navigator.locks` polyfill (tests) or browser Web Locks support may be disabled. Check `navigator.locks` in devtools console — if it is undefined, the deployment's browser is below the supported floor (Chrome 69+, Firefox 96+, Safari 15.4+, Edge 79+).

**Triage: "a user's session is dying on every page reload" — the Phase 4 regression:**
- The 401 interceptor must refresh-and-retry for `/auth/me`, `/auth/logout`, and `/auth/logout-all`. If those endpoints are in the exempt list, a user with a valid refresh cookie but expired access token will be force-logged-out on every reload. See ADR 0001 Resolution for the narrowed exempt list: only the four credential-presentation endpoints (`/auth/login`, `/auth/register`, `/auth/2fa/verify`, `/auth/refresh`) are exempt.

### Release gate

See `docs/reference/release-gates.md` "Browser auth cookies and refresh flow" — the cookie/CSRF/refresh-flow test suite must run on any PR that touches `src/api/client.ts`, `src/api/refresh.ts`, `src/contexts/UserContext.tsx`, `src/services/websocket.ts`, `server/src/middleware/auth.ts`, `server/src/middleware/csrf.ts`, `server/src/api/auth/*`, or `server/src/websocket/auth.ts`.

## Gateway Audit Failures

Signals:

- Gateway warnings containing `Failed to send audit event to backend`.
- Gateway warnings containing `Error sending audit event to backend`.
- Backend 403 responses for `/api/v1/push/gateway-audit`.
- Missing gateway events from the admin audit log during known blocked-route or rate-limit activity.

Immediate triage:

- Read the gateway's effective state: `./scripts/ownership/run-operator-compose.sh exec gateway wget -qO- --no-check-certificate https://localhost:4000/status`. `backendLink: auth_failed` means the backend refused the gateway's HMAC response; `disabled` means the gateway has no `GATEWAY_SECRET`. `push.fcm` and `push.apns` report `absent`, `valid` or `invalid` with a reason (see `gateway/README.md`, "Gateway Status"). Gateway `/health` is liveness only and stays `ok` in all of these states.
- Check `GATEWAY_SECRET` is configured and identical in backend and gateway.
- Check backend availability from the gateway container.
- Check gateway logs for HMAC timestamp, timeout, or non-OK response warnings.
- Check backend logs for `MW:GATEWAY_AUTH` warnings.
- Confirm the gateway signs `/api/v1/push/gateway-audit` and the backend verifies the full original URL.

Verification:

```bash
cd server && npx vitest run tests/unit/api/push.test.ts tests/unit/middleware/gatewayAuth.test.ts
cd gateway && npx vitest run tests/unit/middleware/requestLogger.test.ts
npm run test:ops:phase2
npm run ops:gateway-audit:phase2
```

Expected behavior:

- Gateway audit delivery is fire-and-forget and should not break client requests.
- Backend `POST /api/v1/push/gateway-audit` must reject unsigned requests.
- Signed gateway audit events must create `auditLogRepository` entries with `source: gateway`.
- The Phase 2 ops proof sends an event through the actual gateway `logSecurityEvent` helper and verifies the persisted backend audit-log row in PostgreSQL.
- The Phase 2 Compose proof starts separate backend, gateway, Postgres, Redis, and worker containers, triggers a live gateway missing-token security event, verifies signed backend persistence, verifies unsigned backend audit rejection, and checks gateway logs for audit delivery errors.
- The local Compose proof pins `GATEWAY_TLS_ENABLED=false`; run TLS-specific gateway checks separately when TLS listener behavior changes.

Mitigation:

- If HMAC verification fails, rotate only after confirming both services are updated together.
- If backend is down or timing out, recover backend first; gateway retries are not currently durable.
- If audit persistence is failing while requests still work, keep the incident open because admin visibility and security forensics are degraded.
