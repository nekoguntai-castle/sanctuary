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
| `recovery-2fa-backups` | `<runtime-dir>/recovery/` | Pre-reset user 2FA recovery backups written by `scripts/reset-user-2fa.sh` | `operator-backup-required` | `keep` |
| `grafana-quiescence-locks` | `/tmp/sanctuary-grafana-quiescence-locks-<uid>/` | Owner-only lock files serializing Grafana password migrations | `ephemeral` | `ephemeral` |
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

## What each backup covers

There are three backup paths. None of them is a full backup of the deployment.

| Backup | Made by | Written to | Contains |
|---|---|---|---|
| Pre-upgrade archive | `scripts/create-upgrade-backup.sh`, run by `install.sh` before an upgrade or by hand | `<runtime-dir>/backups/offline-upgrades/<timestamp>-<version>/` | A `pg_dump` custom-format dump, the env file, the `*.pem`, `*.crt` and `*.key` files in the TLS directory, metadata and checksums |
| Host database dump | `scripts/ops/sanctuary-backup.sh`, run by the systemd user timer that `scripts/ops/install-sanctuary-backup.sh` installs | `<backup-dir>/daily/` and `<backup-dir>/weekly/` | A gzipped plain-SQL `pg_dump`. Nothing else |
| In-app scheduled backup | the worker, or Administration > Backup & Restore | the `backup_data` volume | A JSON export of the durable database tables. Nothing else |

Coverage of everything that is not rebuildable or ephemeral:

| Artifact | Pre-upgrade archive | Host database dump | In-app backup |
|---|---|---|---|
| `volume-postgres-data` | yes | yes | yes |
| `runtime-env` | yes | no | no |
| `legacy-checkout-env` | yes | no | no |
| `runtime-tls` | yes | no | no |
| `legacy-checkout-tls` | yes | no | no |
| `ownership-store` | no | no | no |
| `recovery-2fa-backups` | no | no | no |
| `upgrade-backup-archives` | no | no | no |
| `host-db-backups` | no | no | no |
| `push-credentials` | no | no | no |
| `volume-backup-data` | no | no | no |
| `volume-tor-hidden-service` | no | no | no |

What this means in practice:

- **A database dump alone cannot restore a wallet server.** Sensitive columns
  are encrypted with `ENCRYPTION_KEY` and `ENCRYPTION_SALT` from the env file.
  The host database dump and the in-app backup do not contain that file. If
  the scheduled host dump is your only backup, you do not have the key.
- **The pre-upgrade archive has the key but is made only at upgrade time**, and
  it is stored in the runtime directory on the same disk as the deployment.
  For `legacy-checkout-env` it copies `.env`, not `.env.local`.
- **The Tor onion-service key is in no backup.** It lives only in the
  `tor_hidden_service` volume. If the volume is lost, Tor generates a new
  `.onion` address and every Payjoin URI already given out stops working.
- **The in-app backups share a fate with the database.** They sit in a volume
  of the same deployment on the same host, and `./uninstall.sh --delete-data`
  deletes them together with the database.
- **The host database dump finds the database by container name.** The default
  is `sanctuary-postgres-1`. With another Compose project name, pass
  `--postgres-container` to `install-sanctuary-backup.sh`, which writes it into
  the timer's command, or to the script when you run it by hand. Otherwise the
  run fails with `postgres container '...' is not running` and records the
  failure in `<backup-dir>/last-run`.

## Backing up what the scripts do not

Do these in addition to a database backup, and store the results off the host.

Runtime directory (env file, TLS files, ownership store). The archive holds
secrets, so create it with a private umask:

```bash
umask 077
tar -C "$HOME/.config" --exclude='sanctuary/backups' \
  -czf "sanctuary-runtime-$(date -u +%Y%m%d).tar.gz" sanctuary
```

If `SANCTUARY_RUNTIME_DIR`, `SANCTUARY_ENV_FILE` or `SANCTUARY_SSL_DIR` point
somewhere else, archive those paths instead. An installation that still uses
`.env` in the checkout must archive that file. The ownership store records the
checkout path and the env file's device and inode, so it is only meaningful on
the host it came from; the env file and TLS files are what a new host needs.

Tor onion-service key, when the Tor stack is enabled:

```bash
docker cp "${TOR_CONTAINER_NAME:-sanctuary-tor}:/var/lib/tor/hidden_service" ./tor-hidden-service
```

The copied directory contains the private key. Restoring it has not been
drilled. The Tor container refuses to start unless
`/var/lib/tor/hidden_service` in the volume is owned by uid 101 and has mode
700 (`docker/compose/tor.yml`).

In-app backups: download the file you want to keep from Administration >
Backup & Restore, or copy the pre-upgrade archives and host dumps off the host.

Push credentials: keep your own copies of the files named by
`FCM_SERVICE_ACCOUNT` and `APNS_KEY_FILE`.
