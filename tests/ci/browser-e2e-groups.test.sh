#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GROUP_SCRIPT="$ROOT_DIR/scripts/ci/browser-e2e-groups.sh"
SUBJECT_SCRIPT="$ROOT_DIR/scripts/ci/run-browser-e2e-subject.sh"
BUDGET_FILE="$ROOT_DIR/.github/ci-performance-budget.json"
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_group_specs() {
  local group="$1"
  shift
  local expected actual

  expected="$(printf '%s\n' "$@")"
  actual="$("$GROUP_SCRIPT" "$group")"
  [ "$actual" = "$expected" ] ||
    fail "group $group has specs: $(tr '\n' ' ' <<< "$actual")"
}

assert_not_contains() {
  local content="$1"
  local unexpected="$2"

  if grep -Fxq "$unexpected" <<< "$content"; then
    fail "expected output not to contain ${unexpected}"
  fi
}

# Runs the browser E2E subject in a fixture checkout holding every assigned
# spec plus the given extra specs. A stub `node` records whether the subject
# got as far as starting the backend, then fails so the run stops there.
run_subject_fixture() {
  local fixture_dir="$1"
  shift
  local spec group

  mkdir -p "$fixture_dir/scripts/ci" "$fixture_dir/tests/e2e" "$fixture_dir/bin"
  cp "$GROUP_SCRIPT" "$SUBJECT_SCRIPT" "$fixture_dir/scripts/ci/"
  while IFS= read -r group; do
    while IFS= read -r spec; do
      : > "$fixture_dir/$spec"
    done < <("$GROUP_SCRIPT" "$group")
  done < <("$GROUP_SCRIPT" --groups)
  for spec in "$@"; do
    : > "$fixture_dir/$spec"
  done
  # Stub node: the subject's first node call (the backend start token) comes only
  # after the group-coverage check, so this marker proves the check let it through.
  printf '#!/usr/bin/env bash\n: > "%s/node-invoked"\nexit 1\n' "$fixture_dir" > "$fixture_dir/bin/node"
  chmod +x "$fixture_dir/bin/node"

  PATH="$fixture_dir/bin:$PATH" SANCTUARY_CLEANUP_COORDINATED=1 BROWSER_E2E_API_PORT=1 \
    bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" > "$fixture_dir/subject.log" 2>&1
}

# --check must discover specs as Playwright does (config/tooling/playwright.config.ts sets no
# testMatch): recursively under tests/e2e with the default '**/*.@(spec|test).?(c|m)[jt]s?(x)',
# skipping node_modules. A nested spec, a *.test.ts or a *.spec.tsx left out of every group
# would otherwise be skipped silently by both browser lanes.
assert_check_discovers_playwright_specs() {
  local fixture_dir="$1"
  local spec group output

  mkdir -p "$fixture_dir/scripts/ci" "$fixture_dir/tests/e2e/admin" "$fixture_dir/tests/e2e/node_modules/pkg"
  cp "$GROUP_SCRIPT" "$fixture_dir/scripts/ci/"
  while IFS= read -r group; do
    while IFS= read -r spec; do
      : > "$fixture_dir/$spec"
    done < <("$GROUP_SCRIPT" "$group")
  done < <("$GROUP_SCRIPT" --groups)
  for spec in tests/e2e/render-regression.spec.ts tests/e2e/admin/new-flow.spec.ts \
    tests/e2e/payjoin-flow.test.ts tests/e2e/wallet-tx.spec.tsx tests/e2e/helpers.ts \
    tests/e2e/node_modules/pkg/vendored.spec.ts; do
    : > "$fixture_dir/$spec"
  done

  if output="$(cd "$fixture_dir" && bash scripts/ci/browser-e2e-groups.sh --check 2>&1)"; then
    fail "--check passed with specs Playwright would run outside every group: ${output}"
  fi
  for spec in tests/e2e/admin/new-flow.spec.ts tests/e2e/payjoin-flow.test.ts tests/e2e/wallet-tx.spec.tsx; do
    grep -Fxq "$spec" <<< "$output" || fail "--check did not report ${spec} as unassigned: ${output}"
  done
  for spec in tests/e2e/render-regression.spec.ts tests/e2e/helpers.ts tests/e2e/node_modules/pkg/vendored.spec.ts; do
    assert_not_contains "$output" "$spec"
  done
}

# A spec missing from every group would be skipped silently by the group
# loop, so the subject must refuse to run before it starts the backend.
assert_subject_refuses_unassigned_spec() {
  local fixture_root
  fixture_root="$(mktemp -d)"
  trap 'rm -rf "'"$fixture_root"'"' EXIT

  assert_check_discovers_playwright_specs "$fixture_root/discovery"

  if run_subject_fixture "$fixture_root/orphan" tests/e2e/orphan-flow.spec.ts; then
    fail 'subject should fail when a browser spec is not assigned to a group'
  fi
  grep -Fq 'Missing browser E2E group assignments:' "$fixture_root/orphan/subject.log" ||
    fail "subject did not report the unassigned spec: $(cat "$fixture_root/orphan/subject.log")"
  grep -Fxq 'tests/e2e/orphan-flow.spec.ts' "$fixture_root/orphan/subject.log" ||
    fail 'subject did not name the unassigned spec'
  [ ! -e "$fixture_root/orphan/node-invoked" ] ||
    fail 'subject invoked node before checking group coverage'

  # Complete coverage passes the check and reaches the first node call.
  run_subject_fixture "$fixture_root/complete" tests/e2e/render-regression.spec.ts || true
  [ -e "$fixture_root/complete/node-invoked" ] ||
    fail "subject did not reach node with complete coverage: $(cat "$fixture_root/complete/subject.log")"

  assert_run_groups_worker_and_reuse_contract "$fixture_root/run-groups"
}

assert_run_groups_worker_and_reuse_contract() {
  local fixture_dir="$1"
  local fixture_real spec group output calls_file bad_workers completed_file

  mkdir -p "$fixture_dir/scripts/ci" "$fixture_dir/tests/e2e" "$fixture_dir/bin"
  fixture_real="$(cd "$fixture_dir" && pwd -P)"
  cp "$GROUP_SCRIPT" "$SUBJECT_SCRIPT" "$fixture_dir/scripts/ci/"
  while IFS= read -r group; do
    while IFS= read -r spec; do
      : > "$fixture_dir/$spec"
    done < <("$GROUP_SCRIPT" "$group")
  done < <("$GROUP_SCRIPT" --groups)

  cat > "$fixture_dir/scripts/ci/retry-playwright-infrastructure-failure.sh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
shift
exec "$@"
STUB
  cat > "$fixture_dir/scripts/ci/time-command.sh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
label="$1"
shift
printf 'LABEL=%s TIMING=%s OUT=%s HTML=%s JUNIT=%s WS=%s CMD=%s\n' \
  "$label" \
  "${PLAYWRIGHT_TIMING_OUTPUT_DIR:-}" \
  "${PLAYWRIGHT_OUTPUT_DIR:-}" \
  "${PLAYWRIGHT_HTML_REPORT:-}" \
  "${PLAYWRIGHT_JUNIT_OUTPUT_FILE:-}" \
  "${SANCTUARY_PLAYWRIGHT_WS_ENDPOINT:-}" \
  "$*" \
  >> "${STUB_CALLS_FILE:?}"
exec "$@"
STUB
  cat > "$fixture_dir/bin/node" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
group_name="$(basename "${PLAYWRIGHT_OUTPUT_DIR:-unknown}")"
if [ -n "${STUB_OVERLAP_DIR:-}" ]; then
  : > "${STUB_OVERLAP_DIR}/started-${group_name}"
  if [ "$group_name" = 'auth-wallet-live' ]; then
    # Live group must finish before any mocked group starts.
    sleep 0.15
    if [ -e "${STUB_OVERLAP_DIR}/started-wallet-settings" ] \
      || [ -e "${STUB_OVERLAP_DIR}/started-wallet-create-import" ]; then
      echo 'live group overlapped a mocked group' >&2
      exit 91
    fi
  elif [ "$group_name" = 'wallet-settings' ] || [ "$group_name" = 'wallet-create-import' ]; then
    for _ in $(seq 100); do
      if [ -e "${STUB_OVERLAP_DIR}/started-wallet-settings" ] \
        && [ -e "${STUB_OVERLAP_DIR}/started-wallet-create-import" ]; then
        break
      fi
      sleep 0.05
    done
    if [ ! -e "${STUB_OVERLAP_DIR}/started-wallet-settings" ] \
      || [ ! -e "${STUB_OVERLAP_DIR}/started-wallet-create-import" ]; then
      echo "mocked group ${group_name} did not overlap sibling" >&2
      exit 90
    fi
  fi
fi
if [ -n "${STUB_HANG_GROUP:-}" ] && [ "$group_name" = "$STUB_HANG_GROUP" ]; then
  echo "partial diagnostic before SIGTERM in ${group_name}"
  : > "${STUB_OVERLAP_DIR}/hanging-${group_name}"
  sleep 30
  exit 0
fi
if [ "$group_name" = "${STUB_FAIL_GROUP:-}" ]; then
  echo "simulated failure in ${group_name}" >&2
  exit 17
fi
if [ -n "${STUB_FAIL_GROUP:-}" ] && [ "$group_name" = 'wallet-create-import' ]; then
  # Keep the sibling running briefly so the failing group exits first.
  sleep 0.2
fi
if [ -n "${STUB_OVERLAP_DIR:-}" ]; then
  : > "${STUB_OVERLAP_DIR}/finished-${group_name}"
fi
exit 0
STUB
  chmod +x \
    "$fixture_dir/scripts/ci/retry-playwright-infrastructure-failure.sh" \
    "$fixture_dir/scripts/ci/time-command.sh" \
    "$fixture_dir/bin/node"

  # --run-groups refuses to run without the shared browser server endpoint.
  if output="$(PATH="$fixture_dir/bin:$PATH" SANCTUARY_CLEANUP_COORDINATED=1 \
    BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
    bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups 2>&1)"; then
    fail "--run-groups should fail without SANCTUARY_PLAYWRIGHT_WS_ENDPOINT"
  fi
  grep -Fq 'SANCTUARY_PLAYWRIGHT_WS_ENDPOINT' <<< "$output" ||
    fail "--run-groups did not report missing endpoint: $output"

  # Invalid SANCTUARY_BROWSER_E2E_WORKERS values fail closed.
  for bad_workers in 0 -1 abc; do
    if PATH="$fixture_dir/bin:$PATH" SANCTUARY_CLEANUP_COORDINATED=1 \
      SANCTUARY_BROWSER_E2E_WORKERS="$bad_workers" \
      SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
      BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
      bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >/dev/null 2>&1; then
      fail "--run-groups accepted invalid SANCTUARY_BROWSER_E2E_WORKERS=${bad_workers}"
    fi
  done

  # Invalid SANCTUARY_BROWSER_E2E_GROUP_CONCURRENCY values fail closed.
  for bad_workers in 0 -1 abc; do
    if PATH="$fixture_dir/bin:$PATH" SANCTUARY_CLEANUP_COORDINATED=1 \
      SANCTUARY_BROWSER_E2E_GROUP_CONCURRENCY="$bad_workers" \
      SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
      BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
      bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >/dev/null 2>&1; then
      fail "--run-groups accepted invalid SANCTUARY_BROWSER_E2E_GROUP_CONCURRENCY=${bad_workers}"
    fi
  done

  # Default worker counts and concurrency: --workers=1 alone for live-backend
  # groups, 2 concurrent mocked groups at --workers=3 each, with isolated
  # per-group timing, output, HTML, and JUnit paths.
  local overlap_dir="$fixture_dir/overlap-default"
  mkdir -p "$overlap_dir"
  calls_file="$fixture_dir/calls-default.log"
  : > "$calls_file"
  PATH="$fixture_dir/bin:$PATH" \
    STUB_CALLS_FILE="$calls_file" \
    STUB_OVERLAP_DIR="$overlap_dir" \
    SANCTUARY_CLEANUP_COORDINATED=1 \
    SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
    BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
    bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >/dev/null

  group=auth-wallet-live
  grep -Fq "LABEL=browser-flow E2E ${group} TIMING=${fixture_real}/.tmp/ci-timing/browser/${group} OUT=${fixture_real}/test-results/${group} HTML=${fixture_real}/playwright-report/${group} JUNIT=${fixture_real}/test-results/${group}/playwright-results.xml WS=ws://127.0.0.1:42000/token CMD=node ${fixture_real}/scripts/ci/run-sandboxed-playwright.mjs -- npx playwright test --config config/tooling/playwright.config.ts --project=chromium --workers=1 " "$calls_file" ||
    fail "live-backend group ${group} did not keep --workers=1 and isolated output dirs: $(cat "$calls_file")"
  for group in admin-operations wallet-create-import wallet-journeys wallet-error-recovery wallet-send wallet-dashboard wallet-settings; do
    grep -Fq "LABEL=browser-flow E2E ${group} TIMING=${fixture_real}/.tmp/ci-timing/browser/${group} OUT=${fixture_real}/test-results/${group} HTML=${fixture_real}/playwright-report/${group} JUNIT=${fixture_real}/test-results/${group}/playwright-results.xml WS=ws://127.0.0.1:42000/token CMD=node ${fixture_real}/scripts/ci/run-sandboxed-playwright.mjs -- npx playwright test --config config/tooling/playwright.config.ts --project=chromium --workers=3 " "$calls_file" ||
      fail "mocked group ${group} did not run with --workers=3 and isolated output dirs: $(cat "$calls_file")"
  done

  # Failure in one concurrent mocked group stops launching remaining groups,
  # awaits its running sibling, records only completed groups, and fails.
  local fail_overlap_dir="$fixture_dir/overlap-fail"
  local fail_completed="$fixture_dir/completed-fail.txt"
  mkdir -p "$fail_overlap_dir"
  : > "$fail_completed"
  calls_file="$fixture_dir/calls-fail.log"
  : > "$calls_file"
  if PATH="$fixture_dir/bin:$PATH" \
    STUB_CALLS_FILE="$calls_file" \
    STUB_OVERLAP_DIR="$fail_overlap_dir" \
    STUB_FAIL_GROUP='wallet-settings' \
    SANCTUARY_CLEANUP_COORDINATED=1 \
    SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
    SANCTUARY_BROWSER_E2E_COMPLETED_GROUPS_FILE="$fail_completed" \
    BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
    bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >/dev/null 2>&1; then
    fail 'expected failing concurrent mocked group to exit non-zero'
  fi
  [ -e "$fail_overlap_dir/finished-wallet-create-import" ] ||
    fail 'sibling mocked group was not awaited after wallet-settings failed'
  grep -Fxq 'auth-wallet-live' "$fail_completed" ||
    fail 'completed_groups_file missed auth-wallet-live after concurrent failure'
  grep -Fxq 'wallet-create-import' "$fail_completed" ||
    fail 'completed_groups_file missed passing sibling wallet-create-import'
  ! grep -Fxq 'wallet-settings' "$fail_completed" ||
    fail 'completed_groups_file wrongly recorded failing group wallet-settings'
  ! grep -Eq '^LABEL=browser-flow E2E wallet-error-recovery ' "$calls_file" ||
    fail 'unstarted tail group should not launch after concurrent failure'

  # Process-group SIGTERM (how the runner cancels a step) during concurrent
  # mocked execution exits 143, lets active children exit cleanly, and flushes
  # buffered partial group logs so crash diagnostics survive.
  local sig_dir="$fixture_dir/overlap-sigterm"
  local sig_out="$fixture_dir/sigterm.out"
  mkdir -p "$sig_dir"
  calls_file="$fixture_dir/calls-sigterm.log"
  : > "$calls_file"
  if command -v setsid >/dev/null 2>&1; then
    PATH="$fixture_dir/bin:$PATH" \
      STUB_CALLS_FILE="$calls_file" \
      STUB_OVERLAP_DIR="$sig_dir" \
      STUB_HANG_GROUP='wallet-settings' \
      SANCTUARY_CLEANUP_COORDINATED=1 \
      SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
      BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
      setsid bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >"$sig_out" 2>&1 &
    local sig_pid=$!
    for _ in $(seq 100); do
      [ -e "$sig_dir/hanging-wallet-settings" ] && break
      sleep 0.05
    done
    [ -e "$sig_dir/hanging-wallet-settings" ] || fail 'sigterm fixture never reached wallet-settings'
    kill -TERM -- "-$sig_pid"
    local sig_status=0
    wait "$sig_pid" || sig_status=$?
    [ "$sig_status" -eq 143 ] || fail "expected SIGTERM exit 143, got ${sig_status}: $(cat "$sig_out")"
    grep -Fq 'partial diagnostic before SIGTERM in wallet-settings' "$sig_out" ||
      fail "SIGTERM cleanup did not flush buffered group log: $(cat "$sig_out")"
  fi

  # A mocked group that starts referencing BROWSER_E2E_FIXTURES automatically
  # falls back to --workers=1, and SANCTUARY_BROWSER_E2E_WORKERS overrides the
  # default mocked worker count.
  printf 'import { BROWSER_E2E_FIXTURES } from "./support/browserE2EFixtures";\n' \
    > "$fixture_dir/tests/e2e/send-transaction-flow.spec.ts"
  calls_file="$fixture_dir/calls-override.log"
  : > "$calls_file"
  PATH="$fixture_dir/bin:$PATH" \
    STUB_CALLS_FILE="$calls_file" \
    SANCTUARY_CLEANUP_COORDINATED=1 \
    SANCTUARY_BROWSER_E2E_WORKERS=2 \
    SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
    BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
    bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >/dev/null

  grep -Eq '^LABEL=browser-flow E2E wallet-send .*--workers=1 ' "$calls_file" ||
    fail "group using BROWSER_E2E_FIXTURES did not fall back to --workers=1"
  grep -Eq '^LABEL=browser-flow E2E wallet-dashboard .*--workers=2 ' "$calls_file" ||
    fail "mocked group did not honor SANCTUARY_BROWSER_E2E_WORKERS=2"

  # Resume checkpoint skips already-completed groups and appends remaining ones.
  completed_file="$fixture_dir/completed-groups.txt"
  printf 'admin-operations\nauth-wallet-live\n' > "$completed_file"
  calls_file="$fixture_dir/calls-resume.log"
  : > "$calls_file"
  PATH="$fixture_dir/bin:$PATH" \
    STUB_CALLS_FILE="$calls_file" \
    SANCTUARY_CLEANUP_COORDINATED=1 \
    SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:42000/token' \
    SANCTUARY_BROWSER_E2E_COMPLETED_GROUPS_FILE="$completed_file" \
    BROWSER_E2E_API_URL='http://localhost:3999/api/v1' \
    bash "$fixture_dir/scripts/ci/run-browser-e2e-subject.sh" --run-groups >/dev/null

  ! grep -Eq '^LABEL=browser-flow E2E (admin-operations|auth-wallet-live) ' "$calls_file" ||
    fail "resume checkpoint re-ran already-completed groups"
  grep -Eq '^LABEL=browser-flow E2E wallet-create-import ' "$calls_file" ||
    fail "resume checkpoint did not run remaining groups"
  [ "$(wc -l < "$calls_file" | tr -d ' ')" = "6" ] ||
    fail "expected 6 remaining groups after skipping 2 completed groups"
  [ "$(wc -l < "$completed_file" | tr -d ' ')" = "8" ] ||
    fail "expected all 8 groups recorded in completed_groups_file after resume"

  # Single work-stealing pass mode: auth-wallet-live runs first (--workers=1),
  # followed by one mocked pass (--workers=6) covering all remaining mocked specs.
  : > "$calls_file"
  : > "$completed_file"
  (
    cd "$fixture_dir"
    PATH="$fixture_dir/bin:$PATH" \
      STUB_CALLS_FILE="$calls_file" \
      SANCTUARY_CLEANUP_COORDINATED=1 \
      BROWSER_E2E_API_URL='http://localhost:3001/api/v1' \
      SANCTUARY_PLAYWRIGHT_WS_ENDPOINT='ws://127.0.0.1:43123/token' \
      SANCTUARY_BROWSER_E2E_SINGLE_MOCKED_PASS=1 \
      SANCTUARY_BROWSER_E2E_MOCKED_TOTAL_WORKERS=6 \
      SANCTUARY_BROWSER_E2E_COMPLETED_GROUPS_FILE="$completed_file" \
      bash scripts/ci/run-browser-e2e-subject.sh --run-groups
  ) >/dev/null
  [ "$(wc -l < "$calls_file" | tr -d ' ')" = "3" ] ||
    fail "expected 3 invocations (2 fixture live groups + 1 single mocked pass), got: $(cat "$calls_file")"
  grep -Eq '^LABEL=browser-flow E2E auth-wallet-live .*--workers=1 ' "$calls_file" ||
    fail "single-pass mode did not isolate auth-wallet-live with --workers=1"
  grep -Eq '^LABEL=browser-flow mocked E2E .*--workers=6 .*tests/e2e/admin-operations\.spec\.ts' "$calls_file" ||
    fail "single-pass mode did not run consolidated mocked pass with --workers=6"
  [ "$(wc -l < "$completed_file" | tr -d ' ')" = "8" ] ||
    fail "single-pass mode must record all 8 completed groups"
}

main() {
  local groups specs repo_count assigned_count budget_groups stale_groups

  "$GROUP_SCRIPT" --check
  groups="$("$GROUP_SCRIPT" --groups)"

  [ "$groups" = $'admin-operations\nauth-wallet-live\nwallet-create-import\nwallet-journeys\nwallet-error-recovery\nwallet-send\nwallet-dashboard\nwallet-settings' ] ||
    fail "unexpected browser E2E groups: $(tr '\n' ' ' <<< "$groups")"

  # The splits follow spec time measured in docs/plans/browser-e2e-group-split.md
  # (step 2) so each group keeps headroom under the same hard budget on a
  # co-scheduled host.
  assert_group_specs admin-operations \
    tests/e2e/admin-drafts-smoke.spec.ts tests/e2e/admin-operations.spec.ts
  assert_group_specs auth-wallet-live \
    tests/e2e/auth.spec.ts tests/e2e/wallet.spec.ts
  assert_group_specs wallet-create-import \
    tests/e2e/create-wallet-flow.spec.ts tests/e2e/import-wallet-flow.spec.ts
  assert_group_specs wallet-journeys \
    tests/e2e/user-journeys.spec.ts tests/e2e/wallet-remediation.spec.ts
  assert_group_specs wallet-error-recovery tests/e2e/error-recovery.spec.ts
  assert_group_specs wallet-send tests/e2e/send-transaction-flow.spec.ts
  assert_group_specs wallet-dashboard \
    tests/e2e/console-drawer-smoke.spec.ts tests/e2e/dashboard-price-blocks.spec.ts \
    tests/e2e/network-sync-toggle-dark.spec.ts tests/e2e/wallet-sync-tooltip.spec.ts
  assert_group_specs wallet-settings \
    tests/e2e/accessibility.spec.ts tests/e2e/node-status-card-responsive.spec.ts \
    tests/e2e/settings-persistence.spec.ts tests/e2e/wallet-sharing-privacy.spec.ts

  # time-command.sh treats a label with no budget entry as unbudgeted, so a
  # group without one would silently lose its hard limit.
  while IFS= read -r group; do
    jq -e --arg name "browser-flow E2E $group" \
      '.budgets[$name] | .warnSeconds == 120 and .hardSeconds == 240' \
      "$BUDGET_FILE" >/dev/null ||
      fail "browser E2E group $group needs a 120 s / 240 s budget entry"
  done <<< "$groups"
  # Assigned outside any condition so a jq error aborts the test instead of
  # silently passing the check.
  budget_groups="$(jq -r '.budgets | keys[] | select(startswith("browser-flow E2E "))' "$BUDGET_FILE" |
    sed 's/^browser-flow E2E //')"
  stale_groups="$(grep -Fxv -f <(printf '%s\n' "$groups") <<< "$budget_groups" || true)"
  [ -z "$stale_groups" ] ||
    fail "budget file has browser-flow E2E entries for removed groups: $(tr '\n' ' ' <<< "$stale_groups")"

  specs="$({
  while IFS= read -r group; do
    "$GROUP_SCRIPT" "$group"
    done <<< "$groups"
  } | sort)"

  assert_not_contains "$specs" 'tests/e2e/render-regression.spec.ts'

  if grep -Eq 'SKIP_AUTH_TESTS|test\.skip' \
    "$ROOT_DIR/tests/e2e/auth.spec.ts" \
    "$ROOT_DIR/tests/e2e/wallet.spec.ts"; then
    fail 'auth and wallet browser evidence must not contain conditional skips'
  fi

  grep -Fq "page.goto('/#/wallets')" "$ROOT_DIR/tests/e2e/wallet.spec.ts" ||
    fail 'wallet browser evidence must navigate through the HashRouter'
  grep -Fq 'new RegExp(`#/wallets/${BROWSER_E2E_FIXTURES.wallet.id}$`)' \
    "$ROOT_DIR/tests/e2e/wallet.spec.ts" ||
    fail 'wallet browser evidence must assert the hash-routed detail URL'
  if grep -Fq 'toHaveURL(/dashboard|wallets|home/i)' \
    "$ROOT_DIR/tests/e2e/auth.spec.ts" \
    "$ROOT_DIR/tests/e2e/wallet.spec.ts"; then
    fail 'login evidence must assert authenticated UI instead of a nonexistent redirect'
  fi

  repo_count="$(find "$ROOT_DIR/tests/e2e" -type d -name node_modules -prune -o -type f -regextype posix-extended \
    -regex '.*\.(spec|test)\.(c|m)?[jt]sx?' ! -name 'render-regression.spec.ts' -print | wc -l | tr -d ' ')"
  assigned_count="$(grep -c . <<< "$specs")"
  [ "$repo_count" = "$assigned_count" ] || fail "expected ${repo_count} assigned browser specs, got ${assigned_count}"

  if "$GROUP_SCRIPT" unknown-group >/dev/null 2>&1; then
    fail 'unknown group should fail'
  fi

  assert_subject_refuses_unassigned_spec

  echo 'browser E2E group regression checks passed'
}

main "$@"
