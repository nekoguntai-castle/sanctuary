#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHARDS_SCRIPT="$ROOT_DIR/scripts/ci/backend-integration-shards.sh"
CHECK_SCRIPT="$ROOT_DIR/scripts/ci/check-integration-db.mjs"
GUARD_SCRIPT="$ROOT_DIR/scripts/ci/integration-db-guard.mjs"
REAL_NODE="$(command -v node)"
TEST_TEMP_DIR=''

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

cleanup() {
  if [ -n "$TEST_TEMP_DIR" ]; then
    rm -rf "$TEST_TEMP_DIR"
  fi
}

assert_file_contains() {
  local expected="$1"
  local file="$2"
  grep -Fq -- "$expected" "$file" || fail "expected ${file} to contain: ${expected}"
}

assert_file_equals() {
  local expected="$1"
  local file="$2"
  local actual
  actual="$(cat "$file")"
  [ "$actual" = "$expected" ] || fail "expected ${file} to equal ${expected}, got ${actual}"
}

main() {
  TEST_TEMP_DIR="$(mktemp -d)"
  trap cleanup EXIT

  bash -n "$SHARDS_SCRIPT"
  "$REAL_NODE" --check "$CHECK_SCRIPT"

  local fixture="$TEST_TEMP_DIR/fixture"
  local bin_dir="$TEST_TEMP_DIR/bin"
  local markers="$TEST_TEMP_DIR/markers"
  mkdir -p "$fixture/scripts/ci" "$fixture/scripts/lib" "$bin_dir" "$markers"
  cp "$SHARDS_SCRIPT" "$fixture/scripts/ci/backend-integration-shards.sh"
  cp "$GUARD_SCRIPT" "$fixture/scripts/ci/integration-db-guard.mjs"
  cp "$CHECK_SCRIPT" "$fixture/scripts/ci/check-integration-db.mjs"
  cp "$ROOT_DIR/scripts/lib/is-main-module.mjs" "$fixture/scripts/lib/is-main-module.mjs"

  # Validation checks fail closed before touching Postgres.
  if DATABASE_URL='postgresql://test:test@127.0.0.1:5432/sanctuary_test?schema=public' \
    bash "$fixture/scripts/ci/backend-integration-shards.sh" >/dev/null 2>&1; then
    fail 'expected missing specs to fail'
  fi

  local bad_shards
  for bad_shards in 0 16 -1 abc; do
    if SANCTUARY_BACKEND_INTEGRATION_SHARDS="$bad_shards" \
      DATABASE_URL='postgresql://test:test@127.0.0.1:5432/sanctuary_test?schema=public' \
      bash "$fixture/scripts/ci/backend-integration-shards.sh" tests/integration/a.test.ts >/dev/null 2>&1; then
      fail "expected invalid SANCTUARY_BACKEND_INTEGRATION_SHARDS=${bad_shards} to fail"
    fi
  done

  local bad_attempt
  for bad_attempt in 0 -1 abc; do
    if SANCTUARY_INTEGRATION_ATTEMPT="$bad_attempt" \
      DATABASE_URL='postgresql://test:test@127.0.0.1:5432/sanctuary_test?schema=public' \
      bash "$fixture/scripts/ci/backend-integration-shards.sh" tests/integration/a.test.ts >/dev/null 2>&1; then
      fail "expected invalid SANCTUARY_INTEGRATION_ATTEMPT=${bad_attempt} to fail"
    fi
  done

  if env -u DATABASE_URL -u TEST_DATABASE_URL \
    bash "$fixture/scripts/ci/backend-integration-shards.sh" tests/integration/a.test.ts >/dev/null 2>&1; then
    fail 'expected missing DATABASE_URL to fail'
  fi

  local prod_out="$TEST_TEMP_DIR/prod.out"
  if env -u TEST_DATABASE_URL -u SANCTUARY_ALLOW_INTEGRATION_DB_TARGET \
    DATABASE_URL='postgresql://prod:secret@prod.example.invalid:5432/sanctuary' \
    bash "$fixture/scripts/ci/backend-integration-shards.sh" tests/integration/a.test.ts >"$prod_out" 2>&1; then
    fail 'expected production DATABASE_URL to be refused'
  fi
  assert_file_contains 'refusing to target integration database host "prod.example.invalid"' "$prod_out"

  # Stub node to intercept only check-integration-db.mjs (letting guard and URL
  # derivation execute on the real Node runtime), plus stub wrappers/npm.
  cat >"$bin_dir/node" <<'STUB_NODE'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  */check-integration-db.mjs)
    cmd="${2:-}"
    shift 2
    printf '%s %s %s\n' "$cmd" "$*" "${DATABASE_URL:-}" >>"${SHARD_MARKERS:?}/check-db.log"
    exit 0
    ;;
esac
exec "${REAL_NODE:?}" "$@"
STUB_NODE

  cat >"$fixture/scripts/ci/run-with-log.sh" <<'STUB_RUN_WITH_LOG'
#!/usr/bin/env bash
set -euo pipefail
log="$1"
shift
mkdir -p "$(dirname "$log")"
set +e
"$@" >"$log" 2>&1
rc=$?
set -e
exit "$rc"
STUB_RUN_WITH_LOG

  cat >"$fixture/scripts/ci/prepare-integration-db.sh" <<'STUB_PREPARE'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\t%s\n' "${DATABASE_URL:-}" "${TEST_DATABASE_URL:-}" >>"${SHARD_MARKERS:?}/prepare.log"
STUB_PREPARE

  cat >"$fixture/scripts/ci/retry-vitest-infrastructure-failure.sh" <<'STUB_RETRY'
#!/usr/bin/env bash
set -euo pipefail
label="$1"
shift
printf '%s\t%s\n' "$label" "${SANCTUARY_VITEST_INFRA_LOG_DIR:-}" >>"${SHARD_MARKERS:?}/retry.log"
exec "$@"
STUB_RETRY

  cat >"$fixture/scripts/ci/time-command.sh" <<'STUB_TIME'
#!/usr/bin/env bash
set -euo pipefail
label="$1"
shift
printf '%s\n' "$label" >>"${SHARD_MARKERS:?}/time.log"
exec "$@"
STUB_TIME

  cat >"$bin_dir/npm" <<'STUB_NPM'
#!/usr/bin/env bash
set -euo pipefail
shard_arg=''
for arg in "$@"; do
  case "$arg" in
    --shard=*) shard_arg="${arg#--shard=}" ;;
  esac
done
shard="${shard_arg%%/*}"
: >"${SHARD_MARKERS:?}/started-${shard}"
printf '%s' "${DATABASE_URL:-}" >"${SHARD_MARKERS}/db-${shard}"
printf '%s' "${TEST_DATABASE_URL:-}" >"${SHARD_MARKERS}/test-db-${shard}"
printf '%s' "${REDIS_URL:-}" >"${SHARD_MARKERS}/redis-${shard}"
printf '%s' "$*" >"${SHARD_MARKERS}/cmd-${shard}"
for _ in $(seq 100); do
  if [ -e "${SHARD_MARKERS}/started-1" ] && [ -e "${SHARD_MARKERS}/started-2" ] \
    && [ -e "${SHARD_MARKERS}/started-3" ] && [ -e "${SHARD_MARKERS}/started-4" ]; then
    break
  fi
  sleep 0.05
done
if [ ! -e "${SHARD_MARKERS}/started-1" ] || [ ! -e "${SHARD_MARKERS}/started-2" ] \
  || [ ! -e "${SHARD_MARKERS}/started-3" ] || [ ! -e "${SHARD_MARKERS}/started-4" ]; then
  echo "shard ${shard} never overlapped its sibling" >&2
  exit 90
fi
echo "shard ${shard_arg} ran"
if [ "$shard" = "${FAIL_SHARD:-}" ]; then
  echo "PrismaClientInitializationError: P1001: Can't reach database server" >&2
  exit 7
fi
: >"${SHARD_MARKERS}/finished-${shard}"
STUB_NPM

  chmod +x "$bin_dir/node" "$bin_dir/npm" "$fixture/scripts/ci/"*.sh

  # Happy path: 4 default shards overlap with isolated Postgres DBs, isolated Redis DBs,
  # isolated JUnit report paths, isolated Vitest retry log dirs, and exact
  # shard flags. Also verifies trailing slash stripping on DATABASE_URL and
  # `?db=` query removal on REDIS_URL.
  (
    cd "$fixture"
    PATH="$bin_dir:$PATH" \
      REAL_NODE="$REAL_NODE" \
      SHARD_MARKERS="$markers" \
      DIAGNOSTIC_DIR="$fixture/logs" \
      SANCTUARY_VITEST_INFRA_LOG_DIR="$fixture/vitest-logs" \
      DATABASE_URL='postgresql://test:secret@127.0.0.1:5432/sanctuary_test/?schema=public' \
      REDIS_URL='redis://:redispass@127.0.0.1:6379/?db=0&tls=1' \
      bash "$fixture/scripts/ci/backend-integration-shards.sh" \
        tests/integration/a.test.ts tests/integration/b.test.ts >/dev/null
  )

  assert_file_contains 'wait --timeout=90 postgresql://test:secret@127.0.0.1:5432/sanctuary_test/?schema=public' "$markers/check-db.log"
  assert_file_contains 'tune-ephemeral  postgresql://test:secret@127.0.0.1:5432/sanctuary_test/?schema=public' "$markers/check-db.log"
  assert_file_contains 'ensure-db --name=sanctuary_test_template postgresql://test:secret@127.0.0.1:5432/sanctuary_test/?schema=public' "$markers/check-db.log"
  assert_file_equals "$(printf 'postgresql://test:secret@127.0.0.1:5432/sanctuary_test_template?schema=public\tpostgresql://test:secret@127.0.0.1:5432/sanctuary_test_template?schema=public')" "$markers/prepare.log"
  for shard in 1 2 3 4; do
    assert_file_contains "ensure-db --name=sanctuary_test_shard_${shard} --template=sanctuary_test_template --recreate" "$markers/check-db.log"
    assert_file_contains "assert --table=users postgresql://test:secret@127.0.0.1:5432/sanctuary_test_shard_${shard}?schema=public" "$markers/check-db.log"
    assert_file_equals "postgresql://test:secret@127.0.0.1:5432/sanctuary_test_shard_${shard}?schema=public" "$markers/db-${shard}"
    assert_file_equals "postgresql://test:secret@127.0.0.1:5432/sanctuary_test_shard_${shard}?schema=public" "$markers/test-db-${shard}"
    assert_file_equals "redis://:redispass@127.0.0.1:6379/${shard}?tls=1" "$markers/redis-${shard}"
    assert_file_contains "--shard=${shard}/4 --outputFile.junit=.tmp/junit-integration-shard-${shard}-4.xml tests/integration/a.test.ts tests/integration/b.test.ts" "$markers/cmd-${shard}"
    assert_file_contains "backend integration shard ${shard}/4	${fixture}/vitest-logs/shard-${shard}-4" "$markers/retry.log"
    assert_file_contains "backend integration shard ${shard}/4" "$markers/time.log"
    assert_file_contains "shard ${shard}/4 ran" "$fixture/logs/backend-integration-shard-${shard}.log"
  done

  # Outer retry attempt scoping isolates per-attempt shard logs, Vitest retry
  # log dirs, and JUnit output paths so retry attempt 2 never overwrites
  # attempt 1 diagnostics.
  rm -rf "$markers"
  mkdir -p "$markers"
  (
    cd "$fixture"
    PATH="$bin_dir:$PATH" \
      REAL_NODE="$REAL_NODE" \
      SHARD_MARKERS="$markers" \
      DIAGNOSTIC_DIR="$fixture/logs" \
      SANCTUARY_VITEST_INFRA_LOG_DIR="$fixture/vitest-logs" \
      SANCTUARY_INTEGRATION_ATTEMPT=2 \
      DATABASE_URL='postgresql://test:secret@127.0.0.1:5432/sanctuary_test?schema=public' \
      REDIS_URL='redis://:redispass@127.0.0.1:6379' \
      bash "$fixture/scripts/ci/backend-integration-shards.sh" \
        tests/integration/a.test.ts tests/integration/b.test.ts >/dev/null
  )
  for shard in 1 2 3 4; do
    assert_file_contains "shard ${shard}/4 ran" "$fixture/logs/attempt-2-backend-integration-shard-${shard}.log"
    assert_file_contains "backend integration shard ${shard}/4	${fixture}/vitest-logs/attempt-2-shard-${shard}-4" "$markers/retry.log"
    assert_file_contains "--shard=${shard}/4 --outputFile.junit=.tmp/attempt-2-junit-integration-shard-${shard}-4.xml tests/integration/a.test.ts tests/integration/b.test.ts" "$markers/cmd-${shard}"
  done

  # Failure path: when shard 1 fails, sibling shards are still awaited to completion
  # and shard 1's log (including any DB-loss signature) is surfaced to stdout.
  rm -rf "$markers" "$fixture/logs"
  mkdir -p "$markers"
  local fail_out="$TEST_TEMP_DIR/fail.out"
  if (
    cd "$fixture"
    PATH="$bin_dir:$PATH" \
      REAL_NODE="$REAL_NODE" \
      SHARD_MARKERS="$markers" \
      DIAGNOSTIC_DIR="$fixture/logs" \
      FAIL_SHARD=1 \
      DATABASE_URL='postgresql://test:secret@127.0.0.1:5432/sanctuary_test?schema=public' \
      REDIS_URL='redis://:redispass@127.0.0.1:6379' \
      bash "$fixture/scripts/ci/backend-integration-shards.sh" \
        tests/integration/a.test.ts tests/integration/b.test.ts
  ) >"$fail_out" 2>&1; then
    fail 'expected shard 1 failure to fail backend-integration-shards.sh'
  fi

  for shard in 2 3 4; do
    [ -e "$markers/finished-${shard}" ] || fail "shard ${shard} was not awaited after shard 1 failed"
  done
  assert_file_contains 'shard 1/4 failed with exit 7' "$fail_out"
  assert_file_contains 'P1001: Can'\''t reach database server' "$fail_out"

  echo 'backend integration shards regression checks passed'
}

main "$@"
