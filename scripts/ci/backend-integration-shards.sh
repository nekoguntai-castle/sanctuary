#!/usr/bin/env bash
# Run non-destructive backend integration specs across concurrent Vitest shards
# inside one job, sharing the single Postgres and Redis service containers.
#
# Each shard gets its own isolated Postgres database (<base_db>_shard_<n>) and
# Redis logical database (/<n>, reserving /0 for the base and destructive runs),
# its own per-shard JUnit report path, Vitest retry log directory, and
# diagnostic log (further scoped by SANCTUARY_INTEGRATION_ATTEMPT when set).
# Note: Redis logical DB selection (`SELECT <n>`) isolates keys and streams
# (BullMQ queues, distributed locks, rate limiters, heartbeat slots), but does
# NOT isolate server-wide Pub/Sub channels. All current integration specs are
# isolated under this model; any future live Redis Pub/Sub integration spec
# must namespace its channel names per shard or test.
# Every shard is awaited even after another fails so every failure is reported
# and its redacted log is surfaced to the caller's attempt log for database-loss
# classification. Mirrors scripts/ci/backend-coverage-shards.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SHARD_TOTAL="${SANCTUARY_BACKEND_INTEGRATION_SHARDS:-4}"
wait_seconds="${SANCTUARY_DB_WAIT_SECONDS:-90}"
log_dir="${DIAGNOSTIC_DIR:-.tmp/ci-diagnostics/backend-integration}"
base_vitest_log_dir="${SANCTUARY_VITEST_INFRA_LOG_DIR:-.tmp/vitest-infra-retries}"

attempt_prefix=''
if [ -n "${SANCTUARY_INTEGRATION_ATTEMPT:-}" ]; then
  if [[ ! "$SANCTUARY_INTEGRATION_ATTEMPT" =~ ^[1-9][0-9]*$ ]]; then
    echo "backend-integration-shards: SANCTUARY_INTEGRATION_ATTEMPT must be a positive integer (got: $SANCTUARY_INTEGRATION_ATTEMPT)" >&2
    exit 2
  fi
  attempt_prefix="attempt-${SANCTUARY_INTEGRATION_ATTEMPT}-"
fi

fail() {
  echo "backend-integration-shards: $*" >&2
  exit 1
}

if [ "$#" -lt 1 ]; then
  echo 'Usage: scripts/ci/backend-integration-shards.sh SPEC [SPEC...]' >&2
  exit 2
fi

if [[ ! "$SHARD_TOTAL" =~ ^[1-9][0-9]*$ ]] || [ "$SHARD_TOTAL" -gt 15 ]; then
  echo "backend-integration-shards: SANCTUARY_BACKEND_INTEGRATION_SHARDS must be an integer from 1 through 15 (got: $SHARD_TOTAL)" >&2
  exit 2
fi

base_database_url="${TEST_DATABASE_URL:-${DATABASE_URL:-}}"
if [ -z "$base_database_url" ]; then
  echo '::error::backend-integration-shards: neither TEST_DATABASE_URL nor DATABASE_URL is set' >&2
  exit 2
fi
base_redis_url="${REDIS_URL:-}"

# Guard the base URL before touching Postgres or deriving shard URLs.
node "$SCRIPT_DIR/integration-db-guard.mjs" "$base_database_url" >/dev/null

# Wait once for the shared Postgres container, tune ephemeral durability off
# (fsync=off, synchronous_commit=off, full_page_writes=off), migrate ONE
# template database, and clone each shard DB via CREATE DATABASE ... TEMPLATE
# (~50ms per shard instead of running Prisma migrations N times).
DATABASE_URL="$base_database_url" \
  TEST_DATABASE_URL="$base_database_url" \
  node "$SCRIPT_DIR/check-integration-db.mjs" wait "--timeout=$wait_seconds"

DATABASE_URL="$base_database_url" \
  TEST_DATABASE_URL="$base_database_url" \
  node "$SCRIPT_DIR/check-integration-db.mjs" tune-ephemeral

derive_template_db() {
  SANCTUARY_SHARD_BASE_DB_URL="$base_database_url" \
    node -e '
      const dbUrl = new URL(process.env.SANCTUARY_SHARD_BASE_DB_URL);
      const baseDb = dbUrl.pathname.replace(/^\/+|\/+$/g, "");
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(baseDb)) {
        console.error(`backend-integration-shards: invalid base database name "${baseDb}"`);
        process.exit(2);
      }
      const templateDb = `${baseDb}_template`;
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(templateDb)) {
        console.error(`backend-integration-shards: derived template database name "${templateDb}" exceeds identifier rules`);
        process.exit(2);
      }
      dbUrl.pathname = `/${templateDb}`;
      process.stdout.write(`${templateDb}\t${dbUrl.toString()}\n`);
    '
}

template_info="$(derive_template_db)"
IFS=$'\t' read -r template_db_name template_db_url <<< "$template_info"
[ -n "$template_db_name" ] && [ -n "$template_db_url" ] \
  || fail 'could not derive template database endpoint'

DATABASE_URL="$base_database_url" \
  TEST_DATABASE_URL="$base_database_url" \
  node "$SCRIPT_DIR/check-integration-db.mjs" ensure-db "--name=$template_db_name"

DATABASE_URL="$template_db_url" \
  TEST_DATABASE_URL="$template_db_url" \
  "$SCRIPT_DIR/prepare-integration-db.sh"

derive_shard_endpoints() {
  local shard="$1"
  SANCTUARY_SHARD_BASE_DB_URL="$base_database_url" \
    SANCTUARY_SHARD_BASE_REDIS_URL="$base_redis_url" \
    node -e '
      const shard = process.argv[1];
      const dbUrl = new URL(process.env.SANCTUARY_SHARD_BASE_DB_URL);
      const baseDb = dbUrl.pathname.replace(/^\/+|\/+$/g, "");
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(baseDb)) {
        console.error(`backend-integration-shards: invalid base database name "${baseDb}"`);
        process.exit(2);
      }
      const shardDb = `${baseDb}_shard_${shard}`;
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(shardDb)) {
        console.error(`backend-integration-shards: derived shard database name "${shardDb}" exceeds identifier rules`);
        process.exit(2);
      }
      dbUrl.pathname = `/${shardDb}`;
      let shardRedis = "";
      if (process.env.SANCTUARY_SHARD_BASE_REDIS_URL) {
        const redisUrl = new URL(process.env.SANCTUARY_SHARD_BASE_REDIS_URL);
        redisUrl.searchParams.delete("db");
        redisUrl.pathname = `/${shard}`;
        shardRedis = redisUrl.toString();
      }
      process.stdout.write(`${shardDb}\t${dbUrl.toString()}\t${shardRedis}\n`);
    ' "$shard"
}

shard_db_names=()
shard_db_urls=()
shard_redis_urls=()

for shard in $(seq 1 "$SHARD_TOTAL"); do
  endpoints="$(derive_shard_endpoints "$shard")"
  IFS=$'\t' read -r shard_db_name shard_db_url shard_redis_url <<< "$endpoints"
  [ -n "$shard_db_name" ] && [ -n "$shard_db_url" ] \
    || fail "could not derive endpoints for shard ${shard}/${SHARD_TOTAL}"
  DATABASE_URL="$base_database_url" \
    TEST_DATABASE_URL="$base_database_url" \
    node "$SCRIPT_DIR/check-integration-db.mjs" ensure-db "--name=$shard_db_name" "--template=$template_db_name" --recreate
  shard_db_names+=("$shard_db_name")
  shard_db_urls+=("$shard_db_url")
  shard_redis_urls+=("$shard_redis_url")
done

# Keep shard processes in this step's process group so runner cancellation
# signals reach them cleanly.
mkdir -p .tmp
pids=()
shard_logs=()
for index in "${!shard_db_urls[@]}"; do
  shard=$((index + 1))
  shard_log="${log_dir}/${attempt_prefix}backend-integration-shard-${shard}.log"
  junit_file=".tmp/${attempt_prefix}junit-integration-shard-${shard}-${SHARD_TOTAL}.xml"
  shard_logs+=("$shard_log")
  shard_db_url="${shard_db_urls[$index]}"
  shard_redis_url="${shard_redis_urls[$index]}"
  (
    export DATABASE_URL="$shard_db_url"
    export TEST_DATABASE_URL="$shard_db_url"
    if [ -n "$shard_redis_url" ]; then
      export REDIS_URL="$shard_redis_url"
    fi
    export SANCTUARY_VITEST_INFRA_LOG_DIR="${base_vitest_log_dir}/${attempt_prefix}shard-${shard}-${SHARD_TOTAL}"
    exec "$SCRIPT_DIR/run-with-log.sh" "$shard_log" \
      bash -euo pipefail -c '
        node "$1" assert --table=users \
          && "$2" "backend integration shard $3/$4" \
               "$5" "backend integration shard $3/$4" \
               npm run test:run:ci -- "--shard=$3/$4" "--outputFile.junit=$6" "${@:7}"
      ' _ \
        "$SCRIPT_DIR/check-integration-db.mjs" \
        "$SCRIPT_DIR/retry-vitest-infrastructure-failure.sh" \
        "$shard" "$SHARD_TOTAL" \
        "$SCRIPT_DIR/time-command.sh" \
        "$junit_file" \
        "$@"
  ) &
  pids+=("$!")
done

status=0
for index in "${!pids[@]}"; do
  shard=$((index + 1))
  shard_status=0
  wait "${pids[$index]}" || shard_status=$?
  if [ "$shard_status" -ne 0 ]; then
    shard_log="${shard_logs[$index]}"
    echo "backend-integration-shards: shard ${shard}/${SHARD_TOTAL} failed with exit ${shard_status}; see ${shard_log}" >&2
    if [ -f "$shard_log" ]; then
      echo "::group::backend integration shard ${shard}/${SHARD_TOTAL} failure log"
      cat "$shard_log"
      echo '::endgroup::'
    fi
    status=1
  fi
done
exit "$status"
