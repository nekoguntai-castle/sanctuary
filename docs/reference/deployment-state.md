# Deployment state inventory

Every file, directory and Docker volume a Sanctuary deployment creates, with who
writes it, whether a backup covers it, and what `uninstall.sh` does with it.

The source of truth is
[`config/deployment-state-manifest.json`](https://github.com/nekoguntai-castle/sanctuary/blob/main/config/deployment-state-manifest.json).
`tests/config/deploymentStateManifest.test.ts` fails when a Compose file gains a
named volume that the manifest does not list, or when a table row on this page
disagrees with the manifest. Change the manifest first, then this page.

## Placeholders

| Placeholder | Meaning |
|---|---|
| `<runtime-dir>` | `SANCTUARY_RUNTIME_DIR`, default `~/.config/sanctuary` |
| `<checkout>` | the Sanctuary checkout (`install.sh` default: `~/sanctuary`) |
| `<project>` | the Compose project name (`SANCTUARY_PROJECT`, default `sanctuary`) |
| `<backup-dir>` | `sanctuary-backup.sh --output-dir`, default `~/sanctuary-backups` |
| `<systemd-user-dir>` | `$XDG_CONFIG_HOME/systemd/user`, default `~/.config/systemd/user` |
| `<uid>` | numeric id of the operator account |
| `<tmp>` | `TMPDIR`, default `/tmp` |
| `<pid>` | process id of the script that wrote the file |

## Classes

Backup class:

| Class | Meaning |
|---|---|
| `operator-backup-required` | No backup path copies it. Losing it loses something that cannot be rebuilt. Back it up yourself. |
| `covered-by-upgrade-backup` | Copied into the pre-upgrade archive only. The host database dump and the in-app backup do not include it. |
| `covered-by-db-backup` | Included in every database backup. |
| `rebuildable` | Recreated by the scripts or from the checkout. |
| `ephemeral` | Transient or disposable. Nothing depends on it surviving. |

Uninstall class:

| Class | Meaning |
|---|---|
| `delete-with-data` | Removed by `./uninstall.sh --delete-data`. Kept by a plain `./uninstall.sh`. |
| `keep` | Never removed by `uninstall.sh`, with or without `--delete-data`. |
| `ephemeral` | Not managed by `uninstall.sh`; the script that created it removes it. |

A volume marked `delete-with-data` is deleted only when the active deployment
created it. A volume adopted from an installation that predates deployment
manifests is treated as external and is kept; `uninstall.sh` says so when it
finishes.

## Host paths

| Artifact | Location | Contents | Backup class | Uninstall class |
|---|---|---|---|---|
| `runtime-env` | `<runtime-dir>/sanctuary.env` | Encryption key and salt, service secrets, database and Redis passwords, ports, optional-stack flags, deployment identity | `covered-by-upgrade-backup` | `keep` |
| `runtime-env-transient` | `<runtime-dir>/sanctuary.env.tmp.<pid>`<br />`<runtime-dir>/sanctuary.env.bak.<pid>` | Full copy of the env file during a rewrite. A killed script can leave one behind | `ephemeral` | `ephemeral` |
| `legacy-checkout-env` | `<checkout>/.env`<br />`<checkout>/.env.local` | Env file of installations made before the runtime directory existed | `covered-by-upgrade-backup` | `delete-with-data` |
| `runtime-tls` | `<runtime-dir>/ssl/fullchain.pem`<br />`<runtime-dir>/ssl/privkey.pem` | TLS certificate and private key for the frontend and the gateway | `covered-by-upgrade-backup` | `keep` |
| `legacy-checkout-tls` | `<checkout>/docker/nginx/ssl/fullchain.pem`<br />`<checkout>/docker/nginx/ssl/privkey.pem` | TLS files of installations made before the runtime directory existed | `covered-by-upgrade-backup` | `delete-with-data` |
| `ownership-store` | `<runtime-dir>/ownership/` | Deployment identity, revision pointers and manifests, mutation lock, resource registrations and their signing keys | `operator-backup-required` | `keep` |
| `compose-label-overlay` | `<runtime-dir>/compose-resource-labels.<project>.yml` | Compose overlay that pins the labels of existing volumes and networks | `rebuildable` | `keep` |
| `upgrade-backup-archives` | `<runtime-dir>/backups/offline-upgrades/` | One pre-upgrade archive per upgrade. Nothing prunes them | `operator-backup-required` | `keep` |
| `project-mutation-locks` | `/tmp/sanctuary-ownership-<uid>/project-locks/` | Locks held while install, setup, start or backup run | `ephemeral` | `ephemeral` |
| `script-temp-files` | `<tmp>/sanctuary-compose-args.*`<br />`<tmp>/sanctuary-compose-build.*.log`<br />`<tmp>/sanctuary-offline-bundle.*` | Working files of a running script | `ephemeral` | `ephemeral` |
| `host-db-backups` | `<backup-dir>/daily/sanctuary-*.sql.gz`<br />`<backup-dir>/weekly/sanctuary-*.sql.gz`<br />`<backup-dir>/last-run`<br />`<backup-dir>/.sanctuary-backup.lock` | Host database dumps, the last-run status record and the run lock | `operator-backup-required` | `keep` |
| `host-db-backup-units` | `<systemd-user-dir>/sanctuary-backup.service`<br />`<systemd-user-dir>/sanctuary-backup.timer` | systemd user units for the host database dump. `uninstall.sh` does not disable the timer | `rebuildable` | `keep` |
| `push-credentials` | `the paths in FCM_SERVICE_ACCOUNT and APNS_KEY_FILE` | Operator-supplied push credentials. Sanctuary never writes them | `operator-backup-required` | `keep` |
| `checkout` | `<checkout>/` | Source tree, Compose files and scripts | `rebuildable` | `keep` |

## Docker volumes and images

Volume names are prefixed with the Compose project. The monitoring and Tor
volumes exist only when that optional stack is enabled.

| Artifact | Location | Contents | Backup class | Uninstall class |
|---|---|---|---|---|
| `volume-postgres-data` | `<project>_postgres_data` | The database: users, wallets, transactions, labels, drafts, settings, audit log | `covered-by-db-backup` | `delete-with-data` |
| `volume-redis-data` | `<project>_redis_data` | Job queues, caches, rate-limit counters, locks. Jobs queued at the time of loss are not replayed | `ephemeral` | `delete-with-data` |
| `volume-backup-data` | `<project>_backup_data` | In-app scheduled backups, newest seven kept. Deleted together with the database | `operator-backup-required` | `delete-with-data` |
| `volume-support-capture-runtime` | `<project>_support_capture_runtime` | Hand-off directory for support-package captures | `ephemeral` | `delete-with-data` |
| `volume-tor-hidden-service` | `<project>_tor_hidden_service` | Onion service private key and hostname behind `PAYJOIN_PUBLIC_URL` | `operator-backup-required` | `delete-with-data` |
| `volume-grafana-data` | `<project>_grafana_data` | Grafana users, admin password hash, dashboards made in the UI | `rebuildable` | `delete-with-data` |
| `volume-grafana-quiescence` | `<project>_grafana_quiescence` | Control records for the Grafana password migration | `ephemeral` | `delete-with-data` |
| `volume-loki-data` | `<project>_loki_data` | Container log history | `ephemeral` | `delete-with-data` |
| `volume-promtail-positions` | `<project>_promtail_positions` | Log read offsets | `ephemeral` | `delete-with-data` |
| `volume-prometheus-data` | `<project>_prometheus_data` | Metric history | `ephemeral` | `delete-with-data` |
| `volume-jaeger-data` | `<project>_jaeger_data` | Trace history | `ephemeral` | `delete-with-data` |
| `images-and-build-cache` | `Docker images tagged for <project> and the shared build cache` | Built service images | `rebuildable` | `keep` |
