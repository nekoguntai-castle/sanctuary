#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHARD_SCRIPT="$ROOT_DIR/scripts/ci/frontend-coverage-shard.sh"
MERGE_SCRIPT="$ROOT_DIR/scripts/ci/frontend-coverage-merge.sh"
SHARDS_SCRIPT="$ROOT_DIR/scripts/ci/frontend-coverage-shards.sh"
SETUP_VERIFIER_SCRIPT="$ROOT_DIR/scripts/ci/setup-verifier-test-dependencies.sh"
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

assert_fails_with() {
  local expected="$1"
  shift

  local output_file="$TEST_TEMP_DIR/output"
  if "$@" >"$output_file" 2>&1; then
    fail "expected command to fail: $*"
  fi

  grep -Fq -- "$expected" "$output_file" || fail "expected output to contain: ${expected}"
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

  bash -n "$SHARD_SCRIPT"
  bash -n "$MERGE_SCRIPT"
  bash -n "$SHARDS_SCRIPT"
  bash -n "$SETUP_VERIFIER_SCRIPT"

  local setup_fixture="$TEST_TEMP_DIR/setup-repo"
  local captured_npm_args="$TEST_TEMP_DIR/setup-npm-args"
  mkdir -p "$setup_fixture/scripts/ci" "$setup_fixture/scripts/verify-addresses" "$setup_fixture/bin"
  cp "$SETUP_VERIFIER_SCRIPT" "$setup_fixture/scripts/ci/setup-verifier-test-dependencies.sh"
  : > "$setup_fixture/scripts/verify-addresses/package.json"
  : > "$setup_fixture/scripts/verify-addresses/package-lock.json"
  cat > "$setup_fixture/bin/npm" <<'SETUP_NPM'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" > "${CAPTURED_NPM_ARGS:?}"
SETUP_NPM
  chmod +x "$setup_fixture/bin/npm"
  PATH="$setup_fixture/bin:$PATH" CAPTURED_NPM_ARGS="$captured_npm_args" \
    bash "$setup_fixture/scripts/ci/setup-verifier-test-dependencies.sh"
  assert_file_contains '--prefix' "$captured_npm_args"
  assert_file_contains "$setup_fixture/scripts/verify-addresses" "$captured_npm_args"
  assert_file_contains 'ci' "$captured_npm_args"
  assert_file_contains '--strict-allow-scripts' "$captured_npm_args"
  assert_file_contains "$setup_fixture/.tmp/npm-cache" "$captured_npm_args"
  mv "$setup_fixture/scripts/verify-addresses/package-lock.json" \
    "$setup_fixture/scripts/verify-addresses/package-lock.json.missing"
  assert_fails_with 'verifier package manifest or lockfile is missing' \
    env PATH="$setup_fixture/bin:$PATH" CAPTURED_NPM_ARGS="$captured_npm_args" \
    bash "$setup_fixture/scripts/ci/setup-verifier-test-dependencies.sh"

  assert_fails_with 'expected shard index and shard total' bash "$SHARD_SCRIPT"
  assert_fails_with 'shard index must be a positive integer' bash "$SHARD_SCRIPT" 0 2
  assert_fails_with 'shard total must be a positive integer' bash "$SHARD_SCRIPT" 1 nope
  assert_fails_with 'shard index must be less than or equal to shard total' bash "$SHARD_SCRIPT" 3 2

  local coordinator_fixture="$TEST_TEMP_DIR/coordinator-fixture"
  local shard_one_args="$TEST_TEMP_DIR/coordinator-shard-one.args"
  local shard_two_args="$TEST_TEMP_DIR/coordinator-shard-two.args"
  mkdir -p "$coordinator_fixture/scripts/ci"
  cp "$SHARD_SCRIPT" "$coordinator_fixture/scripts/ci/frontend-coverage-shard.sh"
  cat >"$coordinator_fixture/scripts/ci/cleanup-ci-callsite.sh" <<'FAKE_COORDINATOR'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" >"${CAPTURED_COORDINATOR_ARGS:?}"
FAKE_COORDINATOR
  chmod +x "$coordinator_fixture/scripts/ci/cleanup-ci-callsite.sh"
  CAPTURED_COORDINATOR_ARGS="$shard_one_args" \
    bash "$coordinator_fixture/scripts/ci/frontend-coverage-shard.sh" 1 2
  CAPTURED_COORDINATOR_ARGS="$shard_two_args" \
    bash "$coordinator_fixture/scripts/ci/frontend-coverage-shard.sh" 2 2
  assert_file_contains 'frontend-coverage-shard-1-2' "$shard_one_args"
  assert_file_contains 'frontend-coverage-shard-2-2' "$shard_two_args"
  if cmp -s "$shard_one_args" "$shard_two_args"; then
    fail 'frontend coverage shards reused one cleanup coordinator identity'
  fi

  local fake_vitest_bin="$TEST_TEMP_DIR/fake-vitest"
  local captured_args="$TEST_TEMP_DIR/vitest-args"
  local captured_reports_dir="$TEST_TEMP_DIR/coverage-reports-dir"
  cat >"$fake_vitest_bin" <<'FAKE_VITEST'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" >"$CAPTURED_VITEST_ARGS"
printf '%s\n' "${SANCTUARY_FRONTEND_COVERAGE_REPORTS_DIR:-}" >"$CAPTURED_COVERAGE_REPORTS_DIR"
mkdir -p .vitest-reports
: > .vitest-reports/blob-1-2.json
FAKE_VITEST
  chmod +x "$fake_vitest_bin"

  (
    cd "$TEST_TEMP_DIR"
    CAPTURED_COVERAGE_REPORTS_DIR="$captured_reports_dir" \
      CAPTURED_VITEST_ARGS="$captured_args" \
      VITEST_BIN="$fake_vitest_bin" \
      bash "$SHARD_SCRIPT" 1 2
  )
  assert_file_contains '--pool' "$captured_args"
  assert_file_contains 'forks' "$captured_args"
  assert_file_contains '--maxWorkers=1' "$captured_args"
  assert_file_contains '--no-file-parallelism' "$captured_args"
  assert_file_contains '--shard' "$captured_args"
  assert_file_contains '1/2' "$captured_args"
  assert_file_equals 'coverage-shards/shard-1-2' "$captured_reports_dir"

  assert_fails_with 'SANCTUARY_FRONTEND_COVERAGE_REPORTS_DIR must be a safe relative path' \
    env VITEST_BIN="$fake_vitest_bin" \
      SANCTUARY_FRONTEND_COVERAGE_REPORTS_DIR=/tmp/not-safe \
      bash "$SHARD_SCRIPT" 1 2

  rm -rf "$TEST_TEMP_DIR/.vitest-reports" "$TEST_TEMP_DIR/coverage-shards" \
    "$TEST_TEMP_DIR/.tmp"

  local retry_vitest_bin="$TEST_TEMP_DIR/retry-vitest"
  local retry_count="$TEST_TEMP_DIR/retry-count"
  cat >"$retry_vitest_bin" <<'RETRY_VITEST'
#!/usr/bin/env bash
set -euo pipefail
attempt=1
if [ -f "$CAPTURED_VITEST_ATTEMPTS" ]; then
  attempt="$(($(cat "$CAPTURED_VITEST_ATTEMPTS") + 1))"
fi
printf '%s' "$attempt" >"$CAPTURED_VITEST_ATTEMPTS"
if [ "$attempt" -eq 1 ]; then
  exit 139
fi
mkdir -p .vitest-reports
: > .vitest-reports/blob-1-2.json
RETRY_VITEST
  chmod +x "$retry_vitest_bin"

  (
    cd "$TEST_TEMP_DIR"
    CAPTURED_VITEST_ATTEMPTS="$retry_count" VITEST_BIN="$retry_vitest_bin" bash "$SHARD_SCRIPT" 1 2
  )
  assert_file_equals '2' "$retry_count"

  rm -rf "$TEST_TEMP_DIR/.vitest-reports" "$TEST_TEMP_DIR/coverage-shards" \
    "$TEST_TEMP_DIR/.tmp"

  local ipc_vitest_bin="$TEST_TEMP_DIR/ipc-vitest"
  local ipc_count="$TEST_TEMP_DIR/ipc-count"
  cat >"$ipc_vitest_bin" <<'IPC_VITEST'
#!/usr/bin/env bash
set -euo pipefail
attempt=1
if [ -f "$CAPTURED_VITEST_ATTEMPTS" ]; then
  attempt="$(($(cat "$CAPTURED_VITEST_ATTEMPTS") + 1))"
fi
printf '%s' "$attempt" >"$CAPTURED_VITEST_ATTEMPTS"
if [ "$attempt" -eq 1 ]; then
  echo 'Error: write EPIPE while terminating Vitest worker' >&2
  exit 1
fi
mkdir -p .vitest-reports
: > .vitest-reports/blob-1-2.json
IPC_VITEST
  chmod +x "$ipc_vitest_bin"

  (
    cd "$TEST_TEMP_DIR"
    CAPTURED_VITEST_ATTEMPTS="$ipc_count" VITEST_BIN="$ipc_vitest_bin" bash "$SHARD_SCRIPT" 1 2
  )
  assert_file_equals '2' "$ipc_count"

  rm -rf "$TEST_TEMP_DIR/.vitest-reports" "$TEST_TEMP_DIR/coverage-shards" \
    "$TEST_TEMP_DIR/.tmp"

  local fail_vitest_bin="$TEST_TEMP_DIR/fail-vitest"
  local fail_count="$TEST_TEMP_DIR/fail-count"
  local fail_output="$TEST_TEMP_DIR/fail-output"
  cat >"$fail_vitest_bin" <<'FAIL_VITEST'
#!/usr/bin/env bash
set -euo pipefail
attempt=1
if [ -f "$CAPTURED_VITEST_ATTEMPTS" ]; then
  attempt="$(($(cat "$CAPTURED_VITEST_ATTEMPTS") + 1))"
fi
printf '%s' "$attempt" >"$CAPTURED_VITEST_ATTEMPTS"
echo 'non-retryable-vitest-failure' >&2
exit 1
FAIL_VITEST
  chmod +x "$fail_vitest_bin"

  if (
    cd "$TEST_TEMP_DIR"
    CAPTURED_VITEST_ATTEMPTS="$fail_count" VITEST_BIN="$fail_vitest_bin" bash "$SHARD_SCRIPT" 1 2
  ) >"$fail_output" 2>&1; then
    fail 'expected non-139 Vitest failure to fail'
  fi
  assert_file_contains 'non-retryable-vitest-failure' "$fail_output"
  assert_file_equals '1' "$fail_count"

  rm -rf "$TEST_TEMP_DIR/.vitest-reports" "$TEST_TEMP_DIR/coverage-shards" \
    "$TEST_TEMP_DIR/.tmp"

  # A crashed first attempt that already created the shard's coverage report
  # directory (and blob, and a scratch .tmp-* artifact) before segfaulting
  # must have those attempt artifacts renamed aside -- never deleted -- so
  # the retry attempt starts clean without losing crash diagnostics.
  local stale_dir_vitest_bin="$TEST_TEMP_DIR/stale-dir-vitest"
  local stale_dir_count="$TEST_TEMP_DIR/stale-dir-count"
  cat >"$stale_dir_vitest_bin" <<'STALE_DIR_VITEST'
#!/usr/bin/env bash
set -euo pipefail
attempt=1
if [ -f "$CAPTURED_VITEST_ATTEMPTS" ]; then
  attempt="$(($(cat "$CAPTURED_VITEST_ATTEMPTS") + 1))"
fi
printf '%s' "$attempt" >"$CAPTURED_VITEST_ATTEMPTS"
if [ "$attempt" -eq 1 ]; then
  mkdir -p coverage-shards/shard-1-2
  printf 'attempt-1-partial-coverage\n' > coverage-shards/shard-1-2/partial-coverage.json
  mkdir -p .vitest-reports
  printf 'attempt-1-partial-blob\n' > .vitest-reports/blob-1-2.json
  printf 'attempt-1-scratch\n' > coverage-shards/.tmp-scratch
  exit 139
fi
mkdir -p .vitest-reports
printf 'attempt-2-final-blob\n' > .vitest-reports/blob-1-2.json
STALE_DIR_VITEST
  chmod +x "$stale_dir_vitest_bin"

  (
    cd "$TEST_TEMP_DIR"
    CAPTURED_VITEST_ATTEMPTS="$stale_dir_count" VITEST_BIN="$stale_dir_vitest_bin" \
      bash "$SHARD_SCRIPT" 1 2
  )
  assert_file_equals '2' "$stale_dir_count"

  [ ! -e "$TEST_TEMP_DIR/coverage-shards/shard-1-2" ] || \
    fail 'expected the crashed attempt report directory not to remain at its original path'
  [ -d "$TEST_TEMP_DIR/coverage-shards/shard-1-2-attempt-1-failed" ] || \
    fail 'expected the crashed attempt report directory to be renamed aside, not deleted'
  assert_file_contains 'attempt-1-partial-coverage' \
    "$TEST_TEMP_DIR/coverage-shards/shard-1-2-attempt-1-failed/partial-coverage.json"

  [ -f "$TEST_TEMP_DIR/.vitest-reports/blob-1-2.json.attempt-1-failed" ] || \
    fail 'expected the crashed attempt blob report to be renamed aside, not deleted'
  assert_file_contains 'attempt-1-partial-blob' \
    "$TEST_TEMP_DIR/.vitest-reports/blob-1-2.json.attempt-1-failed"
  assert_file_contains 'attempt-2-final-blob' "$TEST_TEMP_DIR/.vitest-reports/blob-1-2.json"

  [ -f "$TEST_TEMP_DIR/coverage-shards/.tmp-scratch.attempt-1-failed" ] || \
    fail 'expected the crashed attempt .tmp-* scratch artifact to be renamed aside, not deleted'
  assert_file_contains 'attempt-1-scratch' \
    "$TEST_TEMP_DIR/coverage-shards/.tmp-scratch.attempt-1-failed"

  rm -rf "$TEST_TEMP_DIR/.vitest-reports" "$TEST_TEMP_DIR/coverage-shards" \
    "$TEST_TEMP_DIR/.tmp"

  # A coverage report directory that already existed before the shard script
  # ran at all (not created by a retry attempt) must still be refused.
  mkdir -p "$TEST_TEMP_DIR/coverage-shards/shard-1-2"
  local pre_existing_output="$TEST_TEMP_DIR/pre-existing-output"
  if (
    cd "$TEST_TEMP_DIR"
    VITEST_BIN="$stale_dir_vitest_bin" bash "$SHARD_SCRIPT" 1 2
  ) >"$pre_existing_output" 2>&1; then
    fail 'expected pre-existing frontend coverage report directory to be refused'
  fi
  assert_file_contains 'refusing stale frontend coverage report directory' "$pre_existing_output"

  rm -rf "$TEST_TEMP_DIR/.vitest-reports" "$TEST_TEMP_DIR/coverage-shards" \
    "$TEST_TEMP_DIR/.tmp"

  assert_fails_with 'blob report directory does not exist' bash "$MERGE_SCRIPT" "$TEST_TEMP_DIR/missing"
  mkdir "$TEST_TEMP_DIR/empty-reports"
  assert_fails_with 'no Vitest blob reports found' bash "$MERGE_SCRIPT" "$TEST_TEMP_DIR/empty-reports"

  local reports_with_stale_blob="$TEST_TEMP_DIR/reports-with-stale-blob"
  local merge_vitest_bin="$TEST_TEMP_DIR/merge-vitest"
  local captured_merge_reports_dir="$TEST_TEMP_DIR/merge-reports-dir"
  mkdir "$reports_with_stale_blob"
  : >"$reports_with_stale_blob/blob-1-2.json"
  : >"$reports_with_stale_blob/blob-2-2.json"
  : >"$reports_with_stale_blob/blob.json"
  cat >"$merge_vitest_bin" <<'MERGE_VITEST'
#!/usr/bin/env bash
set -euo pipefail

reports_arg=''
previous_arg=''
for arg in "$@"; do
  if [ "$previous_arg" = "--mergeReports" ]; then
    reports_arg="$arg"
    break
  fi
  previous_arg="$arg"
done

if [ -z "$reports_arg" ]; then
  echo 'missing --mergeReports argument' >&2
  exit 1
fi

printf '%s' "$reports_arg" >"$CAPTURED_MERGE_REPORTS_DIR"

if [ "$reports_arg" = "$ORIGINAL_REPORTS_DIR" ]; then
  echo 'merge reused original report directory' >&2
  exit 1
fi

if [ -e "$reports_arg/blob.json" ]; then
  echo 'stale blob.json was copied into merge directory' >&2
  exit 1
fi

[ -f "$reports_arg/blob-1-2.json" ] || { echo 'missing blob-1-2.json' >&2; exit 1; }
[ -f "$reports_arg/blob-2-2.json" ] || { echo 'missing blob-2-2.json' >&2; exit 1; }

mkdir -p coverage
printf '{}\n' >coverage/coverage-summary.json
MERGE_VITEST
  chmod +x "$merge_vitest_bin"

  (
    cd "$TEST_TEMP_DIR"
    CAPTURED_MERGE_REPORTS_DIR="$captured_merge_reports_dir" \
      ORIGINAL_REPORTS_DIR="$reports_with_stale_blob" \
      VITEST_BIN="$merge_vitest_bin" \
      bash "$MERGE_SCRIPT" "$reports_with_stale_blob"
  )
  [ "$(cat "$captured_merge_reports_dir")" != "$reports_with_stale_blob" ] || \
    fail 'expected merge script to use a sanitized report directory'

  assert_concurrent_shards_runner

  echo 'frontend coverage script regression checks passed'
}

# frontend-coverage-shards.sh must overlap the shard processes (R3 of
# tasks/ci-speedup-analysis-2026-09-29.md), wait for every shard even after
# one fails, and fail when any shard fails.
assert_concurrent_shards_runner() {
  local fixture="$TEST_TEMP_DIR/shards-fixture"
  local markers="$TEST_TEMP_DIR/shard-markers"
  mkdir -p "$fixture/scripts/ci" "$markers"
  cp "$SHARDS_SCRIPT" "$fixture/scripts/ci/frontend-coverage-shards.sh"
  cat >"$fixture/scripts/ci/run-with-log.sh" <<'FAKE_RUN_WITH_LOG'
#!/usr/bin/env bash
set -euo pipefail
log="$1"
shift
mkdir -p "$(dirname "$log")"
"$@" >"$log" 2>&1
FAKE_RUN_WITH_LOG
  cat >"$fixture/scripts/ci/time-command.sh" <<'FAKE_TIME_COMMAND'
#!/usr/bin/env bash
set -euo pipefail
shift
exec "$@"
FAKE_TIME_COMMAND
  # Each fake shard records its start, then waits for every shard to start.
  # A sequential runner would never start shard 2..6 while shard 1 waits.
  cat >"$fixture/scripts/ci/frontend-coverage-shard.sh" <<'FAKE_SHARD'
#!/usr/bin/env bash
set -euo pipefail
: >"$SHARD_MARKERS/started-$1"
printf '%s' "${SANCTUARY_FRONTEND_COVERAGE_REPORTS_DIR:-}" >"$SHARD_MARKERS/reports-$1"
for _ in $(seq 100); do
  if [ -e "$SHARD_MARKERS/started-1" ] && [ -e "$SHARD_MARKERS/started-2" ] \
    && [ -e "$SHARD_MARKERS/started-3" ] && [ -e "$SHARD_MARKERS/started-4" ] \
    && [ -e "$SHARD_MARKERS/started-5" ] && [ -e "$SHARD_MARKERS/started-6" ]; then
    break
  fi
  sleep 0.1
done
if [ ! -e "$SHARD_MARKERS/started-1" ] || [ ! -e "$SHARD_MARKERS/started-2" ] \
  || [ ! -e "$SHARD_MARKERS/started-3" ] || [ ! -e "$SHARD_MARKERS/started-4" ] \
  || [ ! -e "$SHARD_MARKERS/started-5" ] || [ ! -e "$SHARD_MARKERS/started-6" ]; then
  echo "shard $1 never overlapped its siblings" >&2
  exit 90
fi
echo "shard $1/$2 ran"
if [ "$1" = "${FAIL_SHARD:-}" ]; then
  exit 7
fi
: >"$SHARD_MARKERS/finished-$1"
FAKE_SHARD
  chmod +x "$fixture/scripts/ci/"*.sh

  (
    cd "$fixture"
    SHARD_MARKERS="$markers" DIAGNOSTIC_DIR="$fixture/logs" \
      bash scripts/ci/frontend-coverage-shards.sh
  ) || fail 'expected all six overlapping frontend coverage shards to pass'
  for shard in 1 2 3 4 5 6; do
    assert_file_contains "shard ${shard}/6 ran" "$fixture/logs/frontend-coverage-shard-${shard}.log"
    assert_file_equals "coverage-shards/shard-${shard}-6/reports" "$markers/reports-${shard}"
  done

  rm -rf "$markers" "$fixture/logs"
  mkdir -p "$markers"
  assert_fails_with 'shard 6/6 failed with exit 7' \
    env SHARD_MARKERS="$markers" DIAGNOSTIC_DIR="$fixture/logs" FAIL_SHARD=6 \
      bash -c "cd '$fixture' && bash scripts/ci/frontend-coverage-shards.sh"
  for shard in 1 2 3 4 5; do
    [ -e "$markers/finished-${shard}" ] || fail "shard ${shard} was not awaited after shard 6 failed"
  done

  rm -rf "$markers" "$fixture/logs"
  mkdir -p "$markers"
  assert_fails_with 'shard 1/6 failed with exit 7' \
    env SHARD_MARKERS="$markers" DIAGNOSTIC_DIR="$fixture/logs" FAIL_SHARD=1 \
      bash -c "cd '$fixture' && bash scripts/ci/frontend-coverage-shards.sh"
  for shard in 2 3 4 5 6; do
    [ -e "$markers/finished-${shard}" ] || fail "shard ${shard} was not awaited after shard 1 failed"
  done

}

main "$@"
