#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
cd "$PROJECT_ROOT"

[[ ${SANCTUARY_CLEANUP_COORDINATED:-0} == 1 ]] || {
  echo 'Browser E2E subject requires the signed cleanup coordinator' >&2
  exit 1
}

readonly mocked_group_workers="${SANCTUARY_BROWSER_E2E_WORKERS:-4}"
if [[ ! "$mocked_group_workers" =~ ^[1-9][0-9]*$ ]]; then
  echo "SANCTUARY_BROWSER_E2E_WORKERS must be a positive integer (got: $mocked_group_workers)" >&2
  exit 1
fi

group_uses_live_backend() {
  local spec
  for spec in "$@"; do
    case "$spec" in
      tests/e2e/auth.spec.ts|tests/e2e/wallet.spec.ts)
        return 0
        ;;
    esac
    if [ -f "$PROJECT_ROOT/$spec" ] && grep -Fq 'BROWSER_E2E_FIXTURES' "$PROJECT_ROOT/$spec"; then
      return 0
    fi
  done
  return 1
}

run_browser_e2e_groups() {
  [[ -n ${SANCTUARY_PLAYWRIGHT_WS_ENDPOINT:-} ]] || {
    echo 'Browser E2E group runner requires SANCTUARY_PLAYWRIGHT_WS_ENDPOINT from the shared sandbox server' >&2
    exit 1
  }

  # Playwright clears test-results/ before every group, which would leave only
  # the last group's per-spec timing. Each group writes its own timing directory
  # here instead, and the workflow uploads it on every run.
  readonly timing_root="$PROJECT_ROOT/.tmp/ci-timing/browser"

  local browser_group group_workers
  local completed_groups_file="${SANCTUARY_BROWSER_E2E_COMPLETED_GROUPS_FILE:-}"
  local -a browser_specs
  while IFS= read -r browser_group; do
    if [ -n "$completed_groups_file" ] && [ -f "$completed_groups_file" ] \
      && grep -Fxq "$browser_group" "$completed_groups_file"; then
      printf 'Skipping already-completed browser-flow E2E group %s\n' "$browser_group"
      continue
    fi
    echo "::group::Browser E2E ${browser_group}"
    mapfile -t browser_specs < <("$SCRIPT_DIR/browser-e2e-groups.sh" "$browser_group")
    if [ "${#browser_specs[@]}" -eq 0 ]; then
      echo "No browser-flow E2E specs found for ${browser_group}."
      echo '::endgroup::'
      continue
    fi

    if group_uses_live_backend "${browser_specs[@]}"; then
      group_workers=1
    else
      group_workers="$mocked_group_workers"
    fi

    printf 'Running browser-flow E2E group %s (workers=%s):\n' "$browser_group" "$group_workers"
    printf '  %s\n' "${browser_specs[@]}"
    VITE_API_URL="${BROWSER_E2E_API_URL:?}" \
      PLAYWRIGHT_TIMING_OUTPUT_DIR="$timing_root/$browser_group" \
      "$SCRIPT_DIR/retry-playwright-infrastructure-failure.sh" "browser-flow E2E ${browser_group}" \
        "$SCRIPT_DIR/time-command.sh" "browser-flow E2E ${browser_group}" \
        node "$SCRIPT_DIR/run-sandboxed-playwright.mjs" -- \
        npm run test:e2e -- --project=chromium --project=mobile-chrome "--workers=${group_workers}" "${browser_specs[@]}"
    if [ -n "$completed_groups_file" ]; then
      printf '%s\n' "$browser_group" >> "$completed_groups_file"
    fi
    echo '::endgroup::'
  done < <("$SCRIPT_DIR/browser-e2e-groups.sh" --groups)
}

if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && [ "$1" = "--run-groups" ]; then
    run_browser_e2e_groups
    exit 0
  fi
  echo "Usage: scripts/ci/run-browser-e2e-subject.sh [--run-groups]" >&2
  exit 1
fi

# The group loop below runs only assigned specs, so an unassigned spec would
# be skipped silently. Refuse before starting the backend.
"$SCRIPT_DIR/browser-e2e-groups.sh" --check

readonly api_port="${BROWSER_E2E_API_PORT:?}"
readonly preview_port="${PLAYWRIGHT_PORT:-5173}"
if [[ ! "$preview_port" =~ ^[1-9][0-9]*$ ]] || [ "$preview_port" -gt 65535 ]; then
  echo "PLAYWRIGHT_PORT must be a valid TCP port (got: $preview_port)" >&2
  exit 1
fi

readonly backend_script="$PROJECT_ROOT/server/dist/server/src/index.js"
readonly backend_log="$PROJECT_ROOT/.tmp/browser-e2e-backend.log"
readonly preview_script="$PROJECT_ROOT/node_modules/vite/bin/vite.js"
readonly preview_log="$PROJECT_ROOT/.tmp/browser-e2e-preview.log"
backend_pid=0
backend_terminal=''
backend_gate_fd=''
backend_gate_released=0
preview_pid=0
preview_terminal=''
preview_gate_fd=''
preview_gate_released=0
preview_gate_in=''
preview_gate_rw=''
preview_gate_fifo=''
completed_groups_file=''
outer_attempt_log=''

mark_collectors_terminal() {
  local subject_status=$? marker_status=0
  trap - EXIT
  if [ -n "$outer_attempt_log" ]; then
    rm -f "$outer_attempt_log" || true
    outer_attempt_log=''
  fi
  if [ -n "$completed_groups_file" ]; then
    rm -f "$completed_groups_file" || true
    completed_groups_file=''
  fi
  if [ -n "$preview_gate_rw" ]; then
    exec {preview_gate_rw}>&- || true
    preview_gate_rw=''
  fi
  if [ -n "$preview_gate_in" ]; then
    exec {preview_gate_in}<&- || true
    preview_gate_in=''
  fi
  if [ -n "$preview_gate_fd" ]; then
    exec {preview_gate_fd}>&- || true
    preview_gate_fd=''
  fi
  if [ "$preview_gate_released" -eq 0 ] && [ "$preview_pid" -ne 0 ]; then
    wait "$preview_pid" >/dev/null 2>&1 || true
    preview_pid=0
  fi
  if [ -n "$preview_gate_fifo" ]; then
    rm -f "$preview_gate_fifo" || true
    preview_gate_fifo=''
  fi
  if [ "$preview_pid" -ne 0 ] && [ -n "$preview_terminal" ]; then
    "$SCRIPT_DIR/registered-collector-process.sh" terminal "$preview_terminal" \
      || marker_status=$?
  fi
  if [ -n "$backend_gate_fd" ]; then
    exec {backend_gate_fd}>&- || true
    backend_gate_fd=''
  fi
  if [ "$backend_gate_released" -eq 0 ] && [ "$backend_pid" -ne 0 ]; then
    wait "$backend_pid" >/dev/null 2>&1 || true
    backend_pid=0
  fi
  if [ "$backend_pid" -ne 0 ] && [ -n "$backend_terminal" ]; then
    "$SCRIPT_DIR/registered-collector-process.sh" terminal "$backend_terminal" \
      || marker_status=$?
  fi
  if [ "$subject_status" -eq 0 ] && [ "$marker_status" -ne 0 ]; then
    subject_status=$marker_status
  fi
  exit "$subject_status"
}
trap mark_collectors_terminal EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

mkdir -p "$(dirname "$backend_log")"
backend_start_token="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
coproc SANCTUARY_BACKEND {
  PORT="$api_port" SANCTUARY_COLLECTOR_START_TOKEN="$backend_start_token" \
    exec setsid node --import "$SCRIPT_DIR/registered-start-gate.mjs" \
      "$backend_script" >"$backend_log" 2>&1 ;
}
backend_pid=$SANCTUARY_BACKEND_PID
backend_gate_fd=${SANCTUARY_BACKEND[1]}
backend_output_fd=${SANCTUARY_BACKEND[0]}
exec {backend_output_fd}<&-
registration=$("$SCRIPT_DIR/registered-collector-process.sh" register \
  "$backend_pid" "$backend_script" browser-e2e-backend)
IFS=$'\t' read -r _ backend_terminal <<< "$registration"
[[ -n $backend_terminal ]]
backend_gate_released=1
printf 'registered %s\n' "$backend_start_token" >&"$backend_gate_fd"
exec {backend_gate_fd}>&-
backend_gate_fd=''

echo 'Waiting for backend server...'
for attempt in $(seq 1 60); do
  if curl -s --max-time 5 "http://localhost:${api_port}/health" >/dev/null 2>&1; then
    echo 'Backend is ready!'
    break
  fi
  if ! jobs -pr | grep -Fxq "$backend_pid"; then
    echo 'Backend process exited before becoming ready' >&2
    tail -200 "$backend_log" || true
    exit 1
  fi
  if [ "$attempt" -eq 60 ]; then
    echo 'Backend failed to start' >&2
    tail -200 "$backend_log" || true
    exit 1
  fi
  echo "Attempt $attempt: Backend not ready yet..."
  sleep 2
done

# Start one shared Vite preview server for all browser groups so Playwright does
# not spin up and tear down preview eight times. Use a pipe-backed FIFO gate
# (bash allows only one active coproc slot) and register it as a collector so
# the signed cleanup coordinator owns its shutdown alongside the backend.
preview_start_token="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
preview_fifo_dir="${SANCTUARY_RUNTIME_DIR:-$PROJECT_ROOT/.tmp}"
mkdir -p "$preview_fifo_dir"
preview_gate_fifo="${preview_fifo_dir}/browser-e2e-preview-gate.$$.fifo"
rm -f "$preview_gate_fifo"
mkfifo -m 600 "$preview_gate_fifo"
exec {preview_gate_rw}<>"$preview_gate_fifo"
exec {preview_gate_in}<"$preview_gate_fifo"
exec {preview_gate_fd}>"$preview_gate_fifo"
exec {preview_gate_rw}>&-
preview_gate_rw=''
rm -f "$preview_gate_fifo"
preview_gate_fifo=''
(
  exec 0<&"$preview_gate_in"
  exec {preview_gate_in}<&-
  exec {preview_gate_fd}>&-
  SANCTUARY_COLLECTOR_START_TOKEN="$preview_start_token" \
    exec setsid node --import "$SCRIPT_DIR/registered-start-gate.mjs" \
      "$preview_script" preview --config "$PROJECT_ROOT/config/tooling/vite.config.ts" \
      --port "$preview_port" --strictPort >"$preview_log" 2>&1
) &
preview_pid=$!
exec {preview_gate_in}<&-
preview_gate_in=''
preview_registration=$("$SCRIPT_DIR/registered-collector-process.sh" register \
  "$preview_pid" "$preview_script" browser-e2e-preview)
IFS=$'\t' read -r _ preview_terminal <<< "$preview_registration"
[[ -n $preview_terminal ]]
preview_gate_released=1
printf 'registered %s\n' "$preview_start_token" >&"$preview_gate_fd"
exec {preview_gate_fd}>&-
preview_gate_fd=''

echo "Waiting for shared Vite preview server on port ${preview_port}..."
for attempt in $(seq 1 60); do
  if curl -sf --max-time 5 "http://localhost:${preview_port}" >/dev/null 2>&1; then
    echo 'Shared Vite preview server is ready!'
    break
  fi
  if ! jobs -pr | grep -Fxq "$preview_pid"; then
    echo 'Preview server exited before becoming ready' >&2
    tail -200 "$preview_log" || true
    exit 1
  fi
  if [ "$attempt" -eq 60 ]; then
    echo 'Preview server failed to start' >&2
    tail -200 "$preview_log" || true
    exit 1
  fi
  echo "Attempt $attempt: Preview server not ready yet..."
  sleep 1
done

# Reuse one sandboxed Playwright browser server across all groups via
# SANCTUARY_PLAYWRIGHT_WS_ENDPOINT instead of creating eight sibling containers.
# If the shared browser server container itself crashes mid-run, recycle it once
# and resume from the first uncompleted group rather than re-running passed groups.
completed_groups_file="$PROJECT_ROOT/.tmp/browser-e2e-completed-groups.$$.txt"
: > "$completed_groups_file"
readonly outer_infra_attempts="${SANCTUARY_PLAYWRIGHT_INFRA_ATTEMPTS:-2}"
if [[ ! "$outer_infra_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "SANCTUARY_PLAYWRIGHT_INFRA_ATTEMPTS must be a positive integer (got: $outer_infra_attempts)" >&2
  exit 1
fi

for outer_attempt in $(seq 1 "$outer_infra_attempts"); do
  outer_attempt_log="$PROJECT_ROOT/.tmp/browser-e2e-outer-attempt-${outer_attempt}.$$.log"
  set +e
  SANCTUARY_PLAYWRIGHT_EXTERNAL_WEBSERVER=1 \
    PLAYWRIGHT_PORT="$preview_port" \
    SANCTUARY_BROWSER_E2E_WORKERS="$mocked_group_workers" \
    SANCTUARY_BROWSER_E2E_COMPLETED_GROUPS_FILE="$completed_groups_file" \
    node "$SCRIPT_DIR/run-sandboxed-playwright.mjs" -- \
    bash "$SCRIPT_DIR/run-browser-e2e-subject.sh" --run-groups \
    2>&1 | tee "$outer_attempt_log"
  outer_status="${PIPESTATUS[0]}"
  set -e

  if [ "$outer_status" -eq 0 ]; then
    break
  fi

  if [ "$outer_attempt" -lt "$outer_infra_attempts" ] \
    && grep -Eiq 'sandboxed browser server (exited unexpectedly|attachment failed)' "$outer_attempt_log"; then
    echo "run-browser-e2e-subject: recycling shared sandboxed browser server after crash (attempt $((outer_attempt + 1))/${outer_infra_attempts})" >&2
    rm -f "$outer_attempt_log"
    outer_attempt_log=''
    sleep 5
    continue
  fi

  exit "$outer_status"
done
