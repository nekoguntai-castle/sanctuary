#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly pid_output=${1:?PID output path is required}
readonly mode=${2:-success}
readonly fixture="$PROJECT_ROOT/tests/ci/registered-collector-fixture.mjs"
readonly gate="$PROJECT_ROOT/scripts/ci/registered-start-gate.mjs"
readonly started_output="$pid_output.started"
start_token="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"

if [ "$mode" = dual-fifo-failure ]; then
  fifo_path="${pid_output}.gate.fifo"
  rm -f "$fifo_path"
  mkfifo -m 600 "$fifo_path"
  exec {fifo_rw}<>"$fifo_path"
  exec {fifo_in}<"$fifo_path"
  exec {fifo_fd}>"$fifo_path"
  exec {fifo_rw}>&-
  rm -f "$fifo_path"
  (
    exec 0<&"$fifo_in"
    exec {fifo_in}<&-
    exec {fifo_fd}>&-
    SANCTUARY_COLLECTOR_START_TOKEN="$start_token" \
    SANCTUARY_COLLECTOR_STARTED_PATH="$started_output" \
      exec setsid node --import "$gate" "$fixture" 2>"$pid_output.stderr"
  ) &
  fifo_pid=$!
  exec {fifo_in}<&-
  printf '%s\n' "$fifo_pid" > "$pid_output"
  if "$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" register \
    "$fifo_pid" "$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" \
    registered-collector-fifo-failure-test; then
    echo 'Mismatched FIFO collector script unexpectedly registered' >&2
    exit 1
  fi
  exec {fifo_fd}>&-
  wait "$fifo_pid" >/dev/null 2>&1 || true
  [[ ! -e $started_output ]]
  grep -Fq 'closed without exact registration authorization' "$pid_output.stderr"
  exit 0
fi

coproc SANCTUARY_TEST_COLLECTOR {
  SANCTUARY_COLLECTOR_START_TOKEN="$start_token" \
  SANCTUARY_COLLECTOR_STARTED_PATH="$started_output" \
    exec setsid node --import "$gate" "$fixture" 2>"$pid_output.stderr"
}
collector_pid=$SANCTUARY_TEST_COLLECTOR_PID
gate_fd=${SANCTUARY_TEST_COLLECTOR[1]}
output_fd=${SANCTUARY_TEST_COLLECTOR[0]}
exec {output_fd}<&-
printf '%s\n' "$collector_pid" > "$pid_output"

if [ "$mode" = await-cancellation ]; then
  while :; do sleep 1; done
fi

if [ "$mode" = registration-failure ]; then
  if "$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" register \
    "$collector_pid" "$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" \
    registered-collector-failure-test; then
    echo 'Mismatched collector script unexpectedly registered' >&2
    exit 1
  fi
  exec {gate_fd}>&-
  wait "$collector_pid" >/dev/null 2>&1 || true
  [[ ! -e $started_output ]]
  grep -Fq 'closed without exact registration authorization' "$pid_output.stderr"
  exit 0
fi
[[ $mode == success || $mode == dual-fifo ]] || { echo "Unsupported fixture mode: $mode" >&2; exit 2; }

registration=$("$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" register \
  "$collector_pid" "$fixture" registered-collector-live-test)
IFS=$'\t' read -r heartbeat terminal <<< "$registration"
[[ -s $heartbeat && -n $terminal ]]
printf 'registered %s\n' "$start_token" >&"$gate_fd"
exec {gate_fd}>&-
for _ in $(seq 1 100); do
  [[ -s $started_output ]] && break
  sleep 0.01
done
[[ -s $started_output ]]

if [ "$mode" = dual-fifo ]; then
  second_token="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  second_started="${pid_output}.second.started"
  fifo_path="${pid_output}.second.fifo"
  rm -f "$fifo_path"
  mkfifo -m 600 "$fifo_path"
  exec {fifo_rw}<>"$fifo_path"
  exec {fifo_in}<"$fifo_path"
  exec {fifo_fd}>"$fifo_path"
  exec {fifo_rw}>&-
  rm -f "$fifo_path"
  (
    exec 0<&"$fifo_in"
    exec {fifo_in}<&-
    exec {fifo_fd}>&-
    SANCTUARY_COLLECTOR_START_TOKEN="$second_token" \
    SANCTUARY_COLLECTOR_STARTED_PATH="$second_started" \
      exec setsid node --import "$gate" "$fixture" 2>"$pid_output.second.stderr"
  ) &
  second_pid=$!
  exec {fifo_in}<&-
  printf '%s\n' "$second_pid" > "${pid_output}.second"
  second_registration=$("$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" register \
    "$second_pid" "$fixture" registered-collector-fifo-live-test)
  IFS=$'\t' read -r second_heartbeat second_terminal <<< "$second_registration"
  [[ -s $second_heartbeat && -n $second_terminal ]]
  printf 'registered %s\n' "$second_token" >&"$fifo_fd"
  exec {fifo_fd}>&-
  for _ in $(seq 1 100); do
    [[ -s $second_started ]] && break
    sleep 0.01
  done
  [[ -s $second_started ]]
  "$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" terminal "$second_terminal"
fi

"$PROJECT_ROOT/scripts/ci/registered-collector-process.sh" terminal "$terminal"
