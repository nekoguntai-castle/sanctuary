#!/usr/bin/env bash
# Runs the independent static-analysis checks concurrently inside the packed
# `static-analysis` job in `.github/workflows/quality.yml`.
#
# Each enabled check writes its own redacted diagnostic log under
# `$DIAGNOSTIC_DIR/<check>.log` via `scripts/ci/run-with-log.sh`, runs inside
# its own isolated workspace/staging lane when it mutates or installs anything,
# and records an explicit exit status file under `$DIAGNOSTIC_DIR/status/`.
# Every launched track runs to completion even if another fails; exact per-check
# outcomes (`success`, `failure`, `skipped`) are emitted through provider-context.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
# shellcheck source=scripts/ci/provider-context.sh
. "$SCRIPT_DIR/provider-context.sh"
DIAGNOSTIC_DIR="${DIAGNOSTIC_DIR:?DIAGNOSTIC_DIR is required}"
GITLEAKS_BIN="${GITLEAKS_BIN:-/tmp/gitleaks}"

EVENT_NAME="${EVENT_NAME:-}"
BASE_SHA="${BASE_SHA:-}"
HEAD_SHA="${HEAD_SHA:-}"
RUN_REPO_QUALITY="${RUN_REPO_QUALITY:-false}"
RUN_SOURCE_QUALITY="${RUN_SOURCE_QUALITY:-false}"
RUN_WORKFLOW_QUALITY="${RUN_WORKFLOW_QUALITY:-false}"
RUN_LIFECYCLE_CALLSITES="${RUN_LIFECYCLE_CALLSITES:-false}"
INSTALL_GITLEAKS_OUTCOME="${INSTALL_GITLEAKS_OUTCOME:-skipped}"
PYTHON_TOOLCHAIN_OUTCOME="${PYTHON_TOOLCHAIN_OUTCOME:-skipped}"

STATUS_DIR="$DIAGNOSTIC_DIR/status"
mkdir -p "$DIAGNOSTIC_DIR" "$STATUS_DIR"

# Clear any prior status files individually (no recursive delete).
for check_name in \
  gitleaks \
  lint \
  semgrep_sast \
  lizard \
  jscpd \
  large_file_classification \
  negated_test_assertions \
  lifecycle_callsites; do
  rm -f "$STATUS_DIR/$check_name.status"
done

write_status() {
  local name="$1"
  local status="$2"
  printf '%s\n' "$status" > "$STATUS_DIR/$name.status"
}

run_gitleaks() {
  local rc=0
  "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/gitleaks.log" bash -euo pipefail -c '
    cd "$1"
    gitleaks_bin="$2"
    event_name="$3"
    base_sha="$4"
    head_sha="$5"
    if [ "$event_name" = "pull_request" ]; then
      "$gitleaks_bin" git . \
        --config config/tooling/gitleaks.toml \
        --gitleaks-ignore-path config/tooling/gitleaksignore \
        --redact \
        --no-banner \
        --log-opts "--no-merges --first-parent ${base_sha}^..${head_sha}"
    else
      "$gitleaks_bin" git . \
        --config config/tooling/gitleaks.toml \
        --gitleaks-ignore-path config/tooling/gitleaksignore \
        --redact \
        --no-banner \
        --log-opts -1
    fi
    export GITLEAKS_BIN="$gitleaks_bin"
    bash scripts/gitleaks-tracked-tree.sh
  ' _ "$WORKSPACE" "$GITLEAKS_BIN" "$EVENT_NAME" "$BASE_SHA" "$HEAD_SHA" || rc="$?"
  write_status gitleaks "$rc"
}

run_lint() {
  local rc=0
  "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/lint.log" \
    "$SCRIPT_DIR/with-runner-lock.sh" node-toolchain \
    bash "$SCRIPT_DIR/run-quality-lint.sh" || rc="$?"
  write_status lint "$rc"
}

run_semgrep() {
  local rc=0
  "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/semgrep-baseline.log" bash -euo pipefail -c '
    cd "$1"
    "$1/scripts/ci/run-in-isolated-workspace.sh" semgrep bash -euo pipefail <<'\''SEMGREP_SUBJECT'\''
export SANCTUARY_CI_TEMP_DIR_OVERRIDE="$PWD/.tmp/semgrep-tools"
export PIP_CACHE_DIR="${QUALITY_PIP_CACHE_DIR:-$PWD/.tmp/pip-cache}"
mkdir -p "$SANCTUARY_CI_TEMP_DIR_OVERRIDE" "$PIP_CACHE_DIR"
semgrep_env="$PWD/.tmp/semgrep.env"
: > "$semgrep_env"
SANCTUARY_CI_ENV_FILE="$semgrep_env" scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/install-semgrep.log" \
  bash "scripts/ci/install-semgrep.sh"
set -a
source "$semgrep_env"
set +a
SEMGREP_REPORT_DIR="reports/semgrep"
mkdir -p "$SEMGREP_REPORT_DIR"

semgrep_status=0
for attempt in 1 2 3; do
  echo "semgrep scan, attempt $attempt"
  set +e
  "$SEMGREP_BIN" scan \
    --config p/default \
    --severity ERROR \
    --error \
    --json \
    --output "$SEMGREP_REPORT_DIR/semgrep.json" \
    --exclude node_modules \
    --exclude dist \
    --exclude build \
    --exclude coverage \
    --exclude reports \
    --exclude playwright-report \
    --exclude test-results \
    --exclude .tmp \
    --exclude .tmp-gh \
    --exclude server/src/generated \
    .
  semgrep_status="$?"
  set -e

  if [ "$semgrep_status" -le 1 ]; then
    break
  fi
  if [ "$attempt" -eq 3 ]; then
    break
  fi
  sleep $((attempt * 10))
done

baseline_status=0
if [ "$semgrep_status" -gt 1 ]; then
  baseline_status="$semgrep_status"
else
  node scripts/quality/check-semgrep-baseline.mjs \
    "$SEMGREP_REPORT_DIR/semgrep.json" scripts/quality/semgrep-baseline.json || baseline_status="$?"
fi

upload_status=0
scripts/ci/upload-artifact-from-subject.sh semgrep-report \
  "$SEMGREP_REPORT_DIR" || upload_status="$?"
[ "$baseline_status" -ne 0 ] && exit "$baseline_status"
exit "$upload_status"
SEMGREP_SUBJECT
  ' _ "$WORKSPACE" || rc="$?"
  write_status semgrep_sast "$rc"
}

run_lizard() {
  local rc=0
  QUALITY_BOOTSTRAP_TOOLS=1 "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/lizard.log" bash -euo pipefail -c '
    cd "$1"
    "$1/scripts/ci/run-in-isolated-workspace.sh" lizard bash -euo pipefail <<'\''LIZARD_SUBJECT'\''
export PIP_CACHE_DIR="${QUALITY_PIP_CACHE_DIR:-$PWD/.tmp/pip-cache}"
mkdir -p "$PIP_CACHE_DIR"
bash scripts/quality/lizard-only.sh
LIZARD_SUBJECT
  ' _ "$WORKSPACE" || rc="$?"
  write_status lizard "$rc"
}

run_jscpd() {
  local rc=0
  "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/jscpd.log" bash -euo pipefail -c '
    cd "$1"
    "$1/scripts/ci/run-in-isolated-workspace.sh" jscpd bash -euo pipefail <<'\''JSCPD_SUBJECT'\''
export SANCTUARY_CI_TEMP_DIR_OVERRIDE="$PWD/.tmp/jscpd-tools"
mkdir -p "$SANCTUARY_CI_TEMP_DIR_OVERRIDE"
jscpd_status=0
QUALITY_JSCPD_OUTPUT_DIR=reports/jscpd \
  scripts/ci/retry-command.sh "quality jscpd" scripts/quality/jscpd-only.sh || jscpd_status="$?"

upload_status=0
if [ -d reports/jscpd ]; then
  scripts/ci/upload-artifact-from-subject.sh jscpd-report reports/jscpd \
    || upload_status="$?"
fi
[ "$jscpd_status" -ne 0 ] && exit "$jscpd_status"
exit "$upload_status"
JSCPD_SUBJECT
  ' _ "$WORKSPACE" || rc="$?"
  write_status jscpd "$rc"
}

run_repo_fast_checks() {
  if [ "$RUN_REPO_QUALITY" = "true" ]; then
    local rc=0
    (cd "$WORKSPACE" && "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/large-file-classification.log" \
      node scripts/quality/check-large-files.mjs) || rc="$?"
    write_status large_file_classification "$rc"

    rc=0
    (cd "$WORKSPACE" && "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/negated-test-assertions.log" \
      node scripts/ci/check-negated-test-assertions.mjs) || rc="$?"
    write_status negated_test_assertions "$rc"
  fi

  if [ "$RUN_LIFECYCLE_CALLSITES" = "true" ]; then
    local rc=0
    (cd "$WORKSPACE" && "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/lifecycle-callsites.log" \
      npm run check:resource-ownership-contract) || rc="$?"
    write_status lifecycle_callsites "$rc"
  fi
}

pids=()

if [ "$INSTALL_GITLEAKS_OUTCOME" = "success" ]; then
  run_gitleaks &
  pids+=("$!")
fi

if [ "$RUN_SOURCE_QUALITY" = "true" ]; then
  run_lint &
  pids+=("$!")
fi

if [ "$RUN_SOURCE_QUALITY" = "true" ] || [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_WORKFLOW_QUALITY" = "true" ]; then
  run_semgrep &
  pids+=("$!")
fi

if [ "$RUN_SOURCE_QUALITY" = "true" ] && [ "$PYTHON_TOOLCHAIN_OUTCOME" = "success" ]; then
  run_lizard &
  pids+=("$!")
fi

if [ "$RUN_SOURCE_QUALITY" = "true" ]; then
  run_jscpd &
  pids+=("$!")
fi

if [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_LIFECYCLE_CALLSITES" = "true" ]; then
  run_repo_fast_checks &
  pids+=("$!")
fi

for pid in "${pids[@]}"; do
  wait "$pid" || true
done

resolve_outcome() {
  local name="$1"
  local expected_run="$2"
  local status_file="$STATUS_DIR/$name.status"

  if [ "$expected_run" != "true" ]; then
    printf 'skipped'
    return 0
  fi
  if [ ! -f "$status_file" ]; then
    printf 'failure'
    return 0
  fi
  if [ "$(cat "$status_file")" = "0" ]; then
    printf 'success'
  else
    printf 'failure'
  fi
}

gitleaks_outcome="$(resolve_outcome gitleaks "$([ "$INSTALL_GITLEAKS_OUTCOME" = "success" ] && echo true || echo false)")"
lint_outcome="$(resolve_outcome lint "$RUN_SOURCE_QUALITY")"
semgrep_expected=false
if [ "$RUN_SOURCE_QUALITY" = "true" ] || [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_WORKFLOW_QUALITY" = "true" ]; then
  semgrep_expected=true
fi
semgrep_outcome="$(resolve_outcome semgrep_sast "$semgrep_expected")"
lizard_expected=false
if [ "$RUN_SOURCE_QUALITY" = "true" ] && [ "$PYTHON_TOOLCHAIN_OUTCOME" = "success" ]; then
  lizard_expected=true
fi
lizard_outcome="$(resolve_outcome lizard "$lizard_expected")"
jscpd_outcome="$(resolve_outcome jscpd "$RUN_SOURCE_QUALITY")"
large_files_outcome="$(resolve_outcome large_file_classification "$RUN_REPO_QUALITY")"
negated_outcome="$(resolve_outcome negated_test_assertions "$RUN_REPO_QUALITY")"
lifecycle_outcome="$(resolve_outcome lifecycle_callsites "$RUN_LIFECYCLE_CALLSITES")"

ci_emit_output \
  "gitleaks=$gitleaks_outcome" \
  "lint=$lint_outcome" \
  "semgrep_sast=$semgrep_outcome" \
  "lizard=$lizard_outcome" \
  "jscpd=$jscpd_outcome" \
  "large_file_classification=$large_files_outcome" \
  "negated_test_assertions=$negated_outcome" \
  "lifecycle_callsites=$lifecycle_outcome"

echo "static-analysis outcomes: gitleaks=$gitleaks_outcome lint=$lint_outcome semgrep_sast=$semgrep_outcome lizard=$lizard_outcome jscpd=$jscpd_outcome large_file_classification=$large_files_outcome negated_test_assertions=$negated_outcome lifecycle_callsites=$lifecycle_outcome"

for outcome in \
  "$gitleaks_outcome" \
  "$lint_outcome" \
  "$semgrep_outcome" \
  "$lizard_outcome" \
  "$jscpd_outcome" \
  "$large_files_outcome" \
  "$negated_outcome" \
  "$lifecycle_outcome"; do
  if [ "$outcome" = "failure" ]; then
    exit 1
  fi
done
