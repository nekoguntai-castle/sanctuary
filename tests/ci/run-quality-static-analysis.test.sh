#!/usr/bin/env bash
# Regression tests for scripts/ci/run-quality-static-analysis.sh:
# - Proves independent tracks overlap concurrently rather than running serially.
# - Proves a failure in one track does not abort sibling tracks and reports
#   exact per-check outcomes to GITHUB_OUTPUT.
# - Proves out-of-scope checks are skipped cleanly.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNNER_SRC="$ROOT_DIR/scripts/ci/run-quality-static-analysis.sh"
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

assert_output() {
  local file="$1"
  local key="$2"
  local expected="$3"
  local actual
  actual="$(sed -n "s/^${key}=//p" "$file")"
  [ "$actual" = "$expected" ] || fail "expected ${key}=${expected}, got '${actual}'"
}

build_fixture_repo() {
  local repo="$1"
  local markers="$2"
  mkdir -p "$repo/scripts/ci" "$repo/scripts/quality" "$repo/bin" "$markers"
  cp "$RUNNER_SRC" "$repo/scripts/ci/run-quality-static-analysis.sh"
  cp "$ROOT_DIR/scripts/ci/provider-context.sh" "$repo/scripts/ci/provider-context.sh"
  chmod +x "$repo/scripts/ci/run-quality-static-analysis.sh"

  cat >"$repo/scripts/ci/run-with-log.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log_path="$1"
shift
mkdir -p "$(dirname "$log_path")"
"$@" >"$log_path" 2>&1
EOF

  cat >"$repo/scripts/ci/with-runner-lock.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
shift
"$@"
EOF

  # lint and gitleaks coordinate via markers to prove concurrent overlap.
  cat >"$repo/scripts/ci/run-quality-lint.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
: >"$markers/lint.started"
for _ in \$(seq 100); do [ -e "$markers/gitleaks.started" ] && break; sleep 0.05; done
[ -e "$markers/gitleaks.started" ] || { echo "lint did not overlap with gitleaks" >&2; exit 1; }
echo "lint ok"
exit "\${MOCK_LINT_EXIT:-0}"
EOF

  cat >"$repo/bin/gitleaks" <<EOF
#!/usr/bin/env bash
set -euo pipefail
: >"$markers/gitleaks.started"
for _ in \$(seq 100); do [ -e "$markers/lint.started" ] && break; sleep 0.05; done
[ -e "$markers/lint.started" ] || { echo "gitleaks did not overlap with lint" >&2; exit 1; }
echo "gitleaks git ok"
EOF

  cat >"$repo/scripts/gitleaks-tracked-tree.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "gitleaks tracked ok"
exit "${MOCK_GITLEAKS_EXIT:-0}"
EOF

  cat >"$repo/scripts/ci/run-in-isolated-workspace.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
label="$1"
shift
cat >/dev/null
echo "isolated $label ok"
case "$label" in
  semgrep) exit "${MOCK_SEMGREP_EXIT:-0}" ;;
  lizard) exit "${MOCK_LIZARD_EXIT:-0}" ;;
  jscpd) exit "${MOCK_JSCPD_EXIT:-0}" ;;
  *) exit 0 ;;
esac
EOF

  cat >"$repo/scripts/quality/check-large-files.mjs" <<'EOF'
process.exit(Number(process.env.MOCK_LARGE_FILES_EXIT || 0));
EOF

  cat >"$repo/scripts/ci/check-negated-test-assertions.mjs" <<'EOF'
process.exit(Number(process.env.MOCK_NEGATED_EXIT || 0));
EOF

  cat >"$repo/bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "npm $*"
exit "${MOCK_LIFECYCLE_EXIT:-0}"
EOF

  chmod +x \
    "$repo/scripts/ci/run-with-log.sh" \
    "$repo/scripts/ci/with-runner-lock.sh" \
    "$repo/scripts/ci/run-quality-lint.sh" \
    "$repo/scripts/gitleaks-tracked-tree.sh" \
    "$repo/scripts/ci/run-in-isolated-workspace.sh" \
    "$repo/bin/gitleaks" \
    "$repo/bin/npm"
}

main() {
  TEST_TEMP_DIR="$(mktemp -d)"
  trap cleanup EXIT

  bash -n "$RUNNER_SRC"

  local repo="$TEST_TEMP_DIR/repo"
  local markers="$TEST_TEMP_DIR/markers"
  local diag="$TEST_TEMP_DIR/diag"
  local out="$TEST_TEMP_DIR/github_output"
  build_fixture_repo "$repo" "$markers"

  # 1. All checks in scope: lint and gitleaks must overlap concurrently and all pass.
  : >"$out"
  PATH="$repo/bin:$PATH" \
    DIAGNOSTIC_DIR="$diag" \
    GITHUB_OUTPUT="$out" \
    GITLEAKS_BIN="$repo/bin/gitleaks" \
    EVENT_NAME=push \
    RUN_REPO_QUALITY=true \
    RUN_SOURCE_QUALITY=true \
    RUN_WORKFLOW_QUALITY=true \
    RUN_LIFECYCLE_CALLSITES=true \
    INSTALL_GITLEAKS_OUTCOME=success \
    PYTHON_TOOLCHAIN_OUTCOME=success \
    bash "$repo/scripts/ci/run-quality-static-analysis.sh"

  assert_output "$out" gitleaks success
  assert_output "$out" lint success
  assert_output "$out" semgrep_sast success
  assert_output "$out" lizard success
  assert_output "$out" jscpd success
  assert_output "$out" large_file_classification success
  assert_output "$out" negated_test_assertions success
  assert_output "$out" lifecycle_callsites success

  # 2. Failure isolation: lizard and negated_test_assertions fail while siblings succeed.
  rm -f "$markers/lint.started" "$markers/gitleaks.started"
  : >"$out"
  if PATH="$repo/bin:$PATH" \
    DIAGNOSTIC_DIR="$diag" \
    GITHUB_OUTPUT="$out" \
    GITLEAKS_BIN="$repo/bin/gitleaks" \
    EVENT_NAME=push \
    RUN_REPO_QUALITY=true \
    RUN_SOURCE_QUALITY=true \
    RUN_WORKFLOW_QUALITY=false \
    RUN_LIFECYCLE_CALLSITES=true \
    INSTALL_GITLEAKS_OUTCOME=success \
    PYTHON_TOOLCHAIN_OUTCOME=success \
    MOCK_LIZARD_EXIT=1 \
    MOCK_NEGATED_EXIT=1 \
    bash "$repo/scripts/ci/run-quality-static-analysis.sh"; then
    fail 'expected runner to exit non-zero when lizard and negated checks fail'
  fi

  assert_output "$out" gitleaks success
  assert_output "$out" lint success
  assert_output "$out" semgrep_sast success
  assert_output "$out" lizard failure
  assert_output "$out" jscpd success
  assert_output "$out" large_file_classification success
  assert_output "$out" negated_test_assertions failure
  assert_output "$out" lifecycle_callsites success

  # 3. Docs-only / skipped scope: out-of-scope checks emit skipped cleanly.
  : >"$out"
  PATH="$repo/bin:$PATH" \
    DIAGNOSTIC_DIR="$diag" \
    GITHUB_OUTPUT="$out" \
    GITLEAKS_BIN="$repo/bin/gitleaks" \
    EVENT_NAME=push \
    RUN_REPO_QUALITY=false \
    RUN_SOURCE_QUALITY=false \
    RUN_WORKFLOW_QUALITY=false \
    RUN_LIFECYCLE_CALLSITES=false \
    INSTALL_GITLEAKS_OUTCOME=skipped \
    PYTHON_TOOLCHAIN_OUTCOME=skipped \
    bash "$repo/scripts/ci/run-quality-static-analysis.sh"

  assert_output "$out" gitleaks skipped
  assert_output "$out" lint skipped
  assert_output "$out" semgrep_sast skipped
  assert_output "$out" lizard skipped
  assert_output "$out" jscpd skipped
  assert_output "$out" large_file_classification skipped
  assert_output "$out" negated_test_assertions skipped
  assert_output "$out" lifecycle_callsites skipped

  echo 'run-quality-static-analysis regression checks passed'
}

main "$@"
