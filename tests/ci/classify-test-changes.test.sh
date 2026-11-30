#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLASSIFIER_SCRIPT="$ROOT_DIR/scripts/ci/classify-test-changes.sh"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_exact_output() {
  local output_file="$1"
  local key="$2"
  local expected="$3"
  local actual

  actual="$(sed -n "s/^${key}=//p" "$output_file")"
  [ "$actual" = "$expected" ] || fail "expected ${key}=${expected}, got ${key}=${actual}"
}

assert_contains_output() {
  local output_file="$1"
  local key="$2"
  local expected_substring="$3"
  local actual

  actual="$(sed -n "s/^${key}=//p" "$output_file")"
  case "$actual" in
    *"$expected_substring"*) ;;
    *) fail "expected ${key} to contain ${expected_substring}, got ${actual}" ;;
  esac
}

assert_not_contains_output() {
  local output_file="$1"
  local key="$2"
  local unexpected_substring="$3"
  local actual

  actual="$(sed -n "s/^${key}=//p" "$output_file")"
  case "$actual" in
    *"$unexpected_substring"*) fail "expected ${key} not to contain ${unexpected_substring}, got ${actual}" ;;
  esac
}

create_repo() {
  local repo_dir="$1"

  git init -q "$repo_dir"
  git -C "$repo_dir" config user.name "Codex Test"
  git -C "$repo_dir" config user.email "codex@example.com"
  printf '{ "name": "fixture" }\n' > "$repo_dir/package.json"
  git -C "$repo_dir" add package.json
  git -C "$repo_dir" commit -qm "base"
}

run_classifier() {
  local repo_dir="$1"
  local base_sha="$2"
  local head_sha="$3"
  local output_file="$4"
  local event_name="${5:-push}"

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME="$event_name"
    export GITHUB_OUTPUT="$output_file"
    export PUSH_BEFORE_SHA="$base_sha"
    export PR_BASE_SHA="$base_sha"
    export PR_HEAD_SHA="$head_sha"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
}

# Drift guard: every file that test.yml or a composite action executes, and
# every file those transitively call, source or import, must be classified,
# either as a full-scan trigger or by the dedicated predicate of one of the
# narrower lanes. Adding a helper (or a dependency of one) without classifying
# it fails here.
#
# The walk follows `$SCRIPT_DIR/NAME` / `$script_dir/NAME` (a single path
# segment, never `../`, so `../`-relative inputs such as
# scripts/verify-addresses/implementations/go.mod are not walked: verify-vectors
# has its own provenance pin for those), `scripts/ci/NAME`, relative ESM
# imports, and JSON config reads under .github.
#
# It neither reports nor descends into is_test_lane_excluded_file scripts (a
# narrower lane owns them) or scripts/ownership (quality/architecture own it).
transitive_dependencies() {
  local rel="$1" dir
  # The predicate library names paths as case-pattern data (including proof
  # scripts that only Vitest suites read); it calls or sources none of them.
  [ "$rel" != "scripts/ci/classify-files-lib.sh" ] || return 0
  dir="$(dirname "$rel")"
  # Each grep may legitimately match nothing, so tolerate exit 1 under set -e.
  {
    { grep -Eo '\$\{?(script_dir|SCRIPT_DIR)\}?/[A-Za-z0-9_.-]+' "$ROOT_DIR/$rel" || true; } \
      | sed -E 's|^.*\}?/||; s|^|'"$dir"'/|'
    grep -Eo 'scripts/ci/[A-Za-z0-9_.-]+' "$ROOT_DIR/$rel" || true
    { grep -Eo "from '\.\.?/[^']+'" "$ROOT_DIR/$rel" || true; } \
      | sed -E "s|^from '||; s|'\$||; s|^|$dir/|"
    grep -Eo '\.github/[A-Za-z0-9_.-]+\.json' "$ROOT_DIR/$rel" || true
  } | while IFS= read -r dep; do
    realpath -m --relative-to="$ROOT_DIR" "$ROOT_DIR/$dep"
  done
}

# A Vitest-input exact path is not a classification for a script test.yml runs:
# it selects only the lane of the reader suite, not every lane the script wraps.
is_lane_frontend_file() {
  is_frontend_file "$1" && ! is_root_vitest_input_file "$1"
}

assert_every_test_workflow_script_is_classified() {
  local path dep
  # shellcheck source=scripts/ci/classify-files-lib.sh
  . "$ROOT_DIR/scripts/ci/classify-files-lib.sh"

  local -a queue=()
  local -A seen=()
  while IFS= read -r path; do
    queue+=("$path")
  done < <(
    {
      # Already-classified lane helpers seed the walk too: some are only reached
      # through other helpers, and their own imports must be classified as well.
      for path in $(cd "$ROOT_DIR" && find scripts/ci -maxdepth 1 -type f | sort); do
        ! is_test_lane_infrastructure_file "$path" || printf '%s\n' "$path"
      done
      grep -ho 'scripts/ci/[A-Za-z0-9_.-]*' "$ROOT_DIR/.github/workflows/test.yml"
      find "$ROOT_DIR/.github/actions" -name action.yml -exec grep -ho 'scripts/ci/[A-Za-z0-9_.-]*' {} +
    } | sort -u
  )

  while [ "${#queue[@]}" -gt 0 ]; do
    path="${queue[0]}"
    queue=("${queue[@]:1}")
    [ -z "${seen[$path]:-}" ] || continue
    seen[$path]=1
    [ -f "$ROOT_DIR/$path" ] || continue
    [[ "$path" != "scripts/ownership/"* ]] || continue
    ! is_test_lane_excluded_file "$path" || continue
    if ! { is_full_scan_trigger_file "$path" || is_lane_frontend_file "$path" || is_test_suite_file "$path" \
      || is_critical_mutation_file "$path" || is_backend_file "$path"; }; then
      fail "test.yml reaches $path but no classifier predicate covers it"
    fi
    while IFS= read -r dep; do
      [ -n "$dep" ] && queue+=("$dep")
    done < <(transitive_dependencies "$path")
  done
}

# Drift guard for is_mutation_irrelevant_full_scan_trigger_file: nothing the
# critical mutation jobs execute, or that those files transitively call, source
# or import, may be on the mutation-irrelevant list. Listing a file the gate
# reads would let a change to it skip the gate.
assert_mutation_irrelevant_list_is_unreachable() {
  local path dep job action
  # shellcheck source=scripts/ci/classify-files-lib.sh
  . "$ROOT_DIR/scripts/ci/classify-files-lib.sh"

  local job_bodies
  job_bodies="$(
    for job in full-critical-mutation-shards quick-critical-mutation full-test-summary; do
      awk -v job="  $job:" '
        $0 == job { inside = 1; print; next }
        inside && /^  [A-Za-z0-9_-]+:$/ { inside = 0 }
        inside { print }
      ' "$ROOT_DIR/.github/workflows/test.yml"
    done
  )"
  [ -n "$job_bodies" ] || fail "could not read the critical mutation jobs from test.yml"
  # Use a here-string rather than a pipe into `grep -q` under `set -o pipefail`:
  # `grep -q` exits on its first match and can leave `printf` reporting SIGPIPE
  # (141) once `$job_bodies` exceeds a single stdio write buffer.
  grep -q 'npm run test:mutation:critical:shard' <<< "$job_bodies" \
    || fail "critical mutation shard job body was not extracted from test.yml"

  local -a queue=(
    server/stryker.critical.config.mjs
    server/vitest.config.ts
    .github/ci-performance-budget.json
  )
  local -A seen=()
  while IFS= read -r path; do
    [ -n "$path" ] && queue+=("$path")
  done < <(
    {
      printf '%s\n' "$job_bodies" | grep -o 'scripts/ci/[A-Za-z0-9_.-]*' || true
      for action in $(printf '%s\n' "$job_bodies" | grep -o '\./\.github/actions/[A-Za-z0-9_/-]*' | sed 's|^\./||' | sort -u); do
        printf '%s/action.yml\n' "$action"
        grep -ho 'scripts/ci/[A-Za-z0-9_.-]*' "$ROOT_DIR/$action/action.yml" || true
      done
      (cd "$ROOT_DIR" && find server/scripts/mutation -type f | sort)
    } | sort -u
  )

  # Cache-key inputs of those actions: a change to one alters what the job
  # installs. They are checked but not walked, because a manifest's script
  # table names helpers the mutation jobs never run.
  local hashed=0
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    hashed=$((hashed + 1))
    if is_mutation_irrelevant_full_scan_trigger_file "$path"; then
      fail "a mutation job cache key hashes $path, so it must not be mutation-irrelevant"
    fi
  done < <(
    for action in $(printf '%s\n' "$job_bodies" | grep -o '\./\.github/actions/[A-Za-z0-9_/-]*' | sed 's|^\./||' | sort -u); do
      { grep -o "hashFiles([^)]*)" "$ROOT_DIR/$action/action.yml" || true; } \
        | { grep -o "'[^']*'" || true; } | tr -d "'"
    done | sort -u
  )
  [ "$hashed" -ge 3 ] || fail "found only $hashed cache-key inputs for the mutation jobs; the extraction is broken"

  local reached=0
  while [ "${#queue[@]}" -gt 0 ]; do
    path="${queue[0]}"
    queue=("${queue[@]:1}")
    [ -z "${seen[$path]:-}" ] || continue
    seen[$path]=1
    [ -f "$ROOT_DIR/$path" ] || continue
    reached=$((reached + 1))
    if is_mutation_irrelevant_full_scan_trigger_file "$path"; then
      fail "the critical mutation gate reaches $path, so it must not be mutation-irrelevant"
    fi
    while IFS= read -r dep; do
      [ -n "$dep" ] && queue+=("$dep")
    done < <(transitive_dependencies "$path")
  done
  [ "$reached" -ge 8 ] || fail "mutation gate input walk reached only $reached files; the seed extraction is broken"

  # Every listed path must be a full-scan trigger; anything else is dead text.
  for path in \
    gateway/vitest.config.ts llm-egress-proxy/package.json scripts/verify-addresses/package.json \
    config/tooling/eslint.config.js config/tooling/jscpd.json config/tooling/playwright.config.ts \
    config/tooling/vite.config.ts config/tooling/vitest.trezor-emulator.config.ts \
    scripts/ci/prepare-integration-db.sh scripts/ci/run-browser-e2e-subject.sh \
    scripts/lib/browser-sandbox-contract.mjs; do
    is_full_scan_trigger_file "$path" || fail "$path is mutation-irrelevant but is not a full-scan trigger"
    is_mutation_irrelevant_full_scan_trigger_file "$path" || fail "$path should be mutation-irrelevant"
    ! is_critical_mutation_gate_input_file "$path" || fail "$path must not require the mutation gate"
  done

  # Inputs the gate does read stay required.
  for path in \
    package.json server/package.json gateway/package.json server/tsconfig.json server/vitest.config.ts \
    config/tooling/tsconfig.json config/tooling/stryker.config.mjs config/tooling/vitest.config.ts \
    .github/workflows/test.yml .github/actions/setup-server-deps/action.yml \
    .github/ci-performance-budget.json scripts/ci/time-command.sh scripts/ci/with-runner-lock.sh \
    scripts/ci/classify-files-lib.sh server/src/middleware/auth.ts; do
    is_critical_mutation_gate_input_file "$path" || fail "$path must require the mutation gate"
  done
}

main() {
  local temp_dir repo_dir output_file base_sha head_sha

  temp_dir="$(mktemp -d)"
  trap 'rm -rf "'"$temp_dir"'"' EXIT
  repo_dir="$temp_dir/repo"
  output_file="$temp_dir/output"

  create_repo "$repo_dir"
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  git -C "$repo_dir" update-ref refs/remotes/origin/main "$base_sha"

  mkdir -p "$repo_dir/tests/install"
  cat <<'EOF_DOC' > "$repo_dir/tests/install/README.md"
# Install Tests
EOF_DOC
  git -C "$repo_dir" add tests/install/README.md
  git -C "$repo_dir" commit -qm "docs only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"
  assert_exact_output "$output_file" "test_files" ""

  base_sha="$head_sha"
  local release_base_sha="$base_sha"
  mkdir -p "$repo_dir/tests/release"
  printf 'export const releaseContract = true;\n' > "$repo_dir/tests/release/contract.test.ts"
  git -C "$repo_dir" add tests/release/contract.test.ts
  git -C "$repo_dir" commit -qm "release contract test"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "frontend_files" ""
  assert_exact_output "$output_file" "full_scan" "false"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "test_files" ""

  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/.husky"
  printf '#!/bin/sh\n' > "$repo_dir/server/.husky/pre-commit"
  git -C "$repo_dir" add server/.husky/pre-commit
  git -C "$repo_dir" commit -qm "pre-commit hook only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_files" ""
  assert_exact_output "$output_file" "full_scan" "false"

  mkdir -p "$repo_dir/src/components/ReleaseMixed"
  printf 'export const ReleaseMixed = () => null;\n' > "$repo_dir/src/components/ReleaseMixed/ReleaseMixed.tsx"
  git -C "$repo_dir" add src/components/ReleaseMixed/ReleaseMixed.tsx
  git -C "$repo_dir" commit -qm "mixed release and frontend range"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$release_base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_contains_output "$output_file" "frontend_files" "src/components/ReleaseMixed/ReleaseMixed.tsx"
  assert_not_contains_output "$output_file" "frontend_files" "tests/release/contract.test.ts"
  base_sha="$head_sha"

  mkdir -p "$repo_dir/src/components/ForcePush"
  printf 'export const ForcePushed = () => null;\n' > "$repo_dir/src/components/ForcePush/ForcePushed.tsx"
  git -C "$repo_dir" add src/components/ForcePush/ForcePushed.tsx
  git -C "$repo_dir" commit -qm "old pr head"
  local old_pr_head
  old_pr_head="$(git -C "$repo_dir" rev-parse HEAD)"

  git -C "$repo_dir" reset -q --soft "$base_sha"
  printf '# Follow-up\n' > "$repo_dir/tasks.md"
  git -C "$repo_dir" add src/components/ForcePush/ForcePushed.tsx tasks.md
  git -C "$repo_dir" commit -qm "amended pr head"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$old_pr_head" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_contains_output "$output_file" "frontend_files" "src/components/ForcePush/ForcePushed.tsx"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/src/services"
  printf '# Server Notes\n' > "$repo_dir/server/src/services/DEPENDENCIES.md"
  git -C "$repo_dir" add server/src/services/DEPENDENCIES.md
  git -C "$repo_dir" commit -qm "server docs only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"
  assert_exact_output "$output_file" "test_files" ""

  # A wallet-safety critical doc (proof input) is never skipped as docs-only.
  base_sha="$head_sha"
  mkdir -p "$repo_dir/docs/adr"
  printf '# ADR\n' > "$repo_dir/docs/adr/0003-jade-plus-authentication-boundary.md"
  git -C "$repo_dir" add docs/adr/0003-jade-plus-authentication-boundary.md
  git -C "$repo_dir" commit -qm "wallet-safety ADR only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "critical_mutation_required" "true"

  # A documentation path hashed into the hardware emulator proof sources is
  # proof input for verify-vectors.yml only. Here it does not force a full
  # scan; shared/** docs select lanes as shared sources, like any shared file.
  base_sha="$head_sha"
  mkdir -p "$repo_dir/shared/utils"
  printf '# Shared utils\n' > "$repo_dir/shared/utils/README.md"
  git -C "$repo_dir" add shared/utils/README.md
  git -C "$repo_dir" commit -qm "hardware proof-source doc only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "false"
  assert_exact_output "$output_file" "critical_mutation_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/gateway"
  printf '# Gateway Notes\n' > "$repo_dir/gateway/README.md"
  git -C "$repo_dir" add gateway/README.md
  git -C "$repo_dir" commit -qm "gateway docs only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"
  assert_exact_output "$output_file" "test_files" ""

  base_sha="$head_sha"
  mkdir -p "$repo_dir/llm-egress-proxy"
  printf '# LLM Egress Proxy Notes\n' > "$repo_dir/llm-egress-proxy/README.md"
  git -C "$repo_dir" add llm-egress-proxy/README.md
  git -C "$repo_dir" commit -qm "ai proxy docs only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"
  assert_exact_output "$output_file" "test_files" ""

  base_sha="$head_sha"
  mkdir -p "$repo_dir/llm-egress-proxy/src"
  printf 'export const schema = true;\n' > "$repo_dir/llm-egress-proxy/src/requestSchemas.ts"
  git -C "$repo_dir" add llm-egress-proxy/src/requestSchemas.ts
  git -C "$repo_dir" commit -qm "ai proxy source"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "true"
  assert_contains_output "$output_file" "llm_egress_proxy_files" "llm-egress-proxy/src/requestSchemas.ts"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"
  assert_exact_output "$output_file" "test_files" ""

  base_sha="$head_sha"
  mkdir -p "$repo_dir/tests/llm-egress-proxy"
  printf 'import { schema } from "../../llm-egress-proxy/src/requestSchemas"; test("schema", () => schema);\n' > "$repo_dir/tests/llm-egress-proxy/requestSchemas.test.ts"
  git -C "$repo_dir" add tests/llm-egress-proxy/requestSchemas.test.ts
  git -C "$repo_dir" commit -qm "ai proxy test"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "true"
  assert_contains_output "$output_file" "llm_egress_proxy_files" "tests/llm-egress-proxy/requestSchemas.test.ts"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"
  assert_contains_output "$output_file" "test_files" "tests/llm-egress-proxy/requestSchemas.test.ts"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/scripts/ci"
  printf '#!/usr/bin/env bash\necho classifier\n' > "$repo_dir/scripts/ci/classify-quality-scope.sh"
  git -C "$repo_dir" add scripts/ci/classify-quality-scope.sh
  git -C "$repo_dir" commit -qm "ci classifier script"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  printf '#!/usr/bin/env bash\necho integration groups\n' > "$repo_dir/scripts/ci/backend-integration-groups.sh"
  git -C "$repo_dir" add scripts/ci/backend-integration-groups.sh
  git -C "$repo_dir" commit -qm "backend integration groups script"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "true"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "true"

  base_sha="$head_sha"
  printf '#!/usr/bin/env bash\necho browser groups\n' > "$repo_dir/scripts/ci/browser-e2e-groups.sh"
  git -C "$repo_dir" add scripts/ci/browser-e2e-groups.sh
  git -C "$repo_dir" commit -qm "browser e2e groups script"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "true"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/scripts"
  printf 'export const seedBrowserE2E = true;\n' > "$repo_dir/server/scripts/seed-browser-e2e.ts"
  git -C "$repo_dir" add server/scripts/seed-browser-e2e.ts
  git -C "$repo_dir" commit -qm "browser e2e seeder"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "false"

  base_sha="$head_sha"
  printf '#!/usr/bin/env bash\necho shard\n' > "$repo_dir/scripts/ci/frontend-coverage-shard.sh"
  git -C "$repo_dir" add scripts/ci/frontend-coverage-shard.sh
  git -C "$repo_dir" commit -qm "frontend coverage shard script"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "false"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/config/tooling"
  printf 'export default {};\n' > "$repo_dir/config/tooling/vitest.coverage-shard.config.ts"
  git -C "$repo_dir" add config/tooling/vitest.coverage-shard.config.ts
  git -C "$repo_dir" commit -qm "frontend coverage shard config"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_contains_output "$output_file" "frontend_files" "config/tooling/vitest.coverage-shard.config.ts"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "critical_mutation_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/llm-egress-proxy"
  printf 'export default {};\n' > "$repo_dir/llm-egress-proxy/vitest.config.ts"
  git -C "$repo_dir" add llm-egress-proxy/vitest.config.ts
  git -C "$repo_dir" commit -qm "ai proxy vitest config"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "true"
  assert_exact_output "$output_file" "critical_mutation_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/.github/workflows"
  printf 'name: Test Suite\non: pull_request\njobs: {}\n' > "$repo_dir/.github/workflows/test.yml"
  git -C "$repo_dir" add .github/workflows/test.yml
  git -C "$repo_dir" commit -qm "test workflow"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "critical_mutation_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/.github/actions/upload-artifact"
  printf 'name: Upload\nruns:\n  using: composite\n  steps: []\n' > "$repo_dir/.github/actions/upload-artifact/action.yml"
  git -C "$repo_dir" add .github/actions/upload-artifact/action.yml
  git -C "$repo_dir" commit -qm "artifact action wrapper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "gateway_changed" "false"
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "critical_mutation_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  # A nested vendored composite must behave like a top-level one: `*` matches `/`
  # in a bash case pattern, so `.github/actions/*/action.yml` covers both depths.
  base_sha="$head_sha"
  mkdir -p "$repo_dir/.github/actions/vendor/forgejo-artifact-v4/upload"
  printf 'name: Upload\nruns:\n  using: composite\n  steps: []\n' \
    > "$repo_dir/.github/actions/vendor/forgejo-artifact-v4/upload/action.yml"
  git -C "$repo_dir" add .github/actions/vendor/forgejo-artifact-v4/upload/action.yml
  git -C "$repo_dir" commit -qm "vendored artifact action"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"

  # Only test.yml shapes the Test Suite lanes; every other workflow owns separate
  # lanes with their own triggers, so editing one must not force a full test scan.
  base_sha="$head_sha"
  printf 'name: Install Tests\non: push\njobs: {}\n' > "$repo_dir/.github/workflows/install-test.yml"
  git -C "$repo_dir" add .github/workflows/install-test.yml
  git -C "$repo_dir" commit -qm "install workflow"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "false"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "critical_mutation_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  # Every test-tree input of the critical entries selects the critical lane, so
  # editing a killing contracts file or shared helper re-proves the gate (D-12.C4).
  for critical_input in \
    server/tests/unit/services/bitcoin/psbtValidation/psbtValidation.payjoin.contracts.ts \
    server/tests/unit/middleware/auth/auth.authenticate.contracts.ts \
    server/tests/unit/services/bitcoin/transactionServiceBroadcast/transactionServiceBroadcast.errors.contracts.ts \
    server/tests/unit/api/transactionsSigningIntentBroadcast.retry.test.ts \
    server/tests/mocks/prisma.ts \
    server/tests/setup.ts; do
    base_sha="$head_sha"
    mkdir -p "$repo_dir/$(dirname "$critical_input")"
    printf 'export const criticalInput = 1;\n' > "$repo_dir/$critical_input"
    git -C "$repo_dir" add "$critical_input"
    git -C "$repo_dir" commit -qm "critical test input $critical_input"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
    assert_exact_output "$output_file" "critical_mutation_changed" "true"
    assert_exact_output "$output_file" "critical_mutation_required" "true"
  done

  # The mutation gate follows its own inputs, not the generic full-scan flag.
  # A lint-config change is a full scan for the other lanes but cannot change
  # what Stryker proves.
  base_sha="$head_sha"
  mkdir -p "$repo_dir/config/tooling"
  printf 'export default [];\n' > "$repo_dir/config/tooling/eslint.config.js"
  git -C "$repo_dir" add config/tooling/eslint.config.js
  git -C "$repo_dir" commit -qm "lint config only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "critical_mutation_required" "false"

  # The lane loop stops at the first full-scan trigger (the lint config sorts
  # first), so the mutation decision must still see the critical file after it.
  # Because full_scan=true, shard scoping fails closed to all four shards.
  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/src/middleware"
  printf 'export default [1];\n' > "$repo_dir/config/tooling/eslint.config.js"
  printf 'export const auth = 2;\n' > "$repo_dir/server/src/middleware/auth.ts"
  git -C "$repo_dir" add config/tooling/eslint.config.js server/src/middleware/auth.ts
  git -C "$repo_dir" commit -qm "lint config and critical source"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "full_scan" "true"
  assert_exact_output "$output_file" "critical_mutation_required" "true"
  assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"

  # In a minimal repo without server/scripts/mutation/shards.mjs, shard scoping
  # must fail closed to [1,2,3,4] rather than reading another checkout's files.
  base_sha="$head_sha"
  printf 'export const auth = 3;\n' > "$repo_dir/server/src/middleware/auth.ts"
  git -C "$repo_dir" add server/src/middleware/auth.ts
  git -C "$repo_dir" commit -qm "auth middleware without shards config"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" "full_scan" "false"
  assert_exact_output "$output_file" "critical_mutation_required" "true"
  assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"

  # Seed a minimal valid shards.mjs + four shard source files inside the temp
  # repo so classify-test-changes.sh (--repo-root) proves PR narrowing and
  # non-PR / global-trigger fail-closed against the target repo itself.
  local scoped_repo="$temp_dir/scoped-repo"
  create_repo "$scoped_repo"
  mkdir -p \
    "$scoped_repo/server/scripts/mutation" \
    "$scoped_repo/server/src/middleware" \
    "$scoped_repo/server/src/services/bitcoin" \
    "$scoped_repo/server/src/services/bitcoin/signingIntent" \
    "$scoped_repo/server/tests"
  cat <<'EOF_SHARDS' > "$scoped_repo/server/scripts/mutation/shards.mjs"
const SHARDS = {
  1: { label: 's1', mutate: ['src/services/bitcoin/psbtValidation.ts'] },
  2: { label: 's2', mutate: ['src/services/bitcoin/addressDerivation.ts'] },
  3: { label: 's3', mutate: ['src/middleware/auth.ts'] },
  4: { label: 's4', mutate: ['src/services/bitcoin/signingIntent/broadcastReconciliation.ts'] },
};
export const CRITICAL_TEST_FILES = [];
export const SHARD_IDS = Object.keys(SHARDS).map(Number);
export function resolveShard(id) { return { id: Number(id), ...SHARDS[Number(id)] }; }
EOF_SHARDS
  printf 'export const psbt = 0;\n' > "$scoped_repo/server/src/services/bitcoin/psbtValidation.ts"
  printf 'export const addr = 0;\n' > "$scoped_repo/server/src/services/bitcoin/addressDerivation.ts"
  printf 'export const auth = 0;\n' > "$scoped_repo/server/src/middleware/auth.ts"
  printf 'export const rec = 0;\n' > "$scoped_repo/server/src/services/bitcoin/signingIntent/broadcastReconciliation.ts"
  git -C "$scoped_repo" add server/
  git -C "$scoped_repo" commit -qm "seed four critical shards"
  local scoped_base scoped_head
  scoped_base="$(git -C "$scoped_repo" rev-parse HEAD)"
  git -C "$scoped_repo" update-ref refs/remotes/origin/main "$scoped_base"

  printf 'export const auth = 1;\n' > "$scoped_repo/server/src/middleware/auth.ts"
  git -C "$scoped_repo" add server/src/middleware/auth.ts
  git -C "$scoped_repo" commit -qm "auth middleware only"
  scoped_head="$(git -C "$scoped_repo" rev-parse HEAD)"

  run_classifier "$scoped_repo" "$scoped_base" "$scoped_head" "$output_file" "pull_request"
  assert_exact_output "$output_file" "full_scan" "false"
  assert_exact_output "$output_file" "critical_mutation_required" "true"
  assert_exact_output "$output_file" "critical_mutation_shards" "[3]"

  for exhaustive_event in push merge_group; do
    run_classifier "$scoped_repo" "$scoped_base" "$scoped_head" "$output_file" "$exhaustive_event"
    assert_exact_output "$output_file" "critical_mutation_required" "true"
    assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"
  done

  scoped_base="$scoped_head"
  printf 'export const psbt = 1;\n' > "$scoped_repo/server/src/services/bitcoin/psbtValidation.ts"
  printf 'export const auth = 2;\n' > "$scoped_repo/server/src/middleware/auth.ts"
  git -C "$scoped_repo" add server/src/services/bitcoin/psbtValidation.ts server/src/middleware/auth.ts
  git -C "$scoped_repo" commit -qm "shard 1 and shard 3 critical sources"
  scoped_head="$(git -C "$scoped_repo" rev-parse HEAD)"

  run_classifier "$scoped_repo" "$scoped_base" "$scoped_head" "$output_file" "pull_request"
  assert_exact_output "$output_file" "critical_mutation_required" "true"
  assert_exact_output "$output_file" "critical_mutation_shards" "[1,3]"

  scoped_base="$scoped_head"
  printf 'export const setup = 2;\n' > "$scoped_repo/server/tests/setup.ts"
  git -C "$scoped_repo" add server/tests/setup.ts
  git -C "$scoped_repo" commit -qm "global mutation test setup"
  scoped_head="$(git -C "$scoped_repo" rev-parse HEAD)"

  run_classifier "$scoped_repo" "$scoped_base" "$scoped_head" "$output_file" "pull_request"
  assert_exact_output "$output_file" "critical_mutation_required" "true"
  assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"

  # Full-scan triggers the gate reads keep running it.
  local mutation_input
  for mutation_input in server/package.json .github/ci-performance-budget.json config/tooling/tsconfig.json scripts/ci/classify-critical-mutation-shards.mjs; do
    base_sha="$head_sha"
    mkdir -p "$repo_dir/$(dirname "$mutation_input")"
    printf '{"marker":"%s"}\n' "$mutation_input" > "$repo_dir/$mutation_input"
    git -C "$repo_dir" add "$mutation_input"
    git -C "$repo_dir" commit -qm "mutation gate input $mutation_input"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
    assert_exact_output "$output_file" "full_scan" "true"
    assert_exact_output "$output_file" "critical_mutation_required" "true"
    assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"
  done

  # Events without a diff stay exhaustive.
  local exhaustive_event
  for exhaustive_event in schedule workflow_dispatch; do
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "$exhaustive_event"
    assert_exact_output "$output_file" "full_scan" "true"
    assert_exact_output "$output_file" "critical_mutation_required" "true"
    assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"
  done

  base_sha="$head_sha"
  mkdir -p "$repo_dir/tests/components"
  printf 'export const example = 1;\n' > "$repo_dir/tests/components/example.test.tsx"
  git -C "$repo_dir" add tests/components/example.test.tsx
  git -C "$repo_dir" commit -qm "frontend test"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_contains_output "$output_file" "frontend_files" "tests/components/example.test.tsx"
  assert_exact_output "$output_file" "critical_mutation_required" "false"
  assert_exact_output "$output_file" "critical_mutation_shards" "[1,2,3,4]"
  assert_contains_output "$output_file" "test_files" "tests/components/example.test.tsx"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/scripts/verify-addresses"
  printf '{}\n' > "$repo_dir/scripts/verify-addresses/package-lock.json"
  git -C "$repo_dir" add scripts/verify-addresses/package-lock.json
  git -C "$repo_dir" commit -qm "verifier dependency lock"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "full_scan" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/scripts/ci"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$repo_dir/scripts/ci/setup-verifier-test-dependencies.sh"
  git -C "$repo_dir" add scripts/ci/setup-verifier-test-dependencies.sh
  git -C "$repo_dir" commit -qm "verifier test dependency setup"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "test_suite_changed" "true"
  assert_exact_output "$output_file" "frontend_changed" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/src/services/hardwareWallet"
  printf 'export const helper = true;\n' > "$repo_dir/src/services/hardwareWallet/service.ts"
  git -C "$repo_dir" add src/services/hardwareWallet/service.ts
  git -C "$repo_dir" commit -qm "frontend service helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  # src/services runs inside the app the render spec drives (iteration 20).
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  printf '<script type="module" src="/main.tsx"></script>\n' > "$repo_dir/src/index.html"
  git -C "$repo_dir" add src/index.html
  git -C "$repo_dir" commit -qm "frontend html entry"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/src/api"
  printf 'export const login = true;\n' > "$repo_dir/src/api/auth.ts"
  git -C "$repo_dir" add src/api/auth.ts
  git -C "$repo_dir" commit -qm "auth api client"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  # src/api clients run against the render spec's mocked fetch (iteration 20).
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/src/components/Dashboard"
  printf 'export const Dashboard = () => null;\n' > "$repo_dir/src/components/Dashboard/Dashboard.tsx"
  git -C "$repo_dir" add src/components/Dashboard/Dashboard.tsx
  git -C "$repo_dir" commit -qm "visual component"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "false"

  # Every browser spec boots src/main.tsx -> App.tsx and drives flows through
  # hash routes, and the render spec drives the same built app against a
  # mocked API, so any runtime frontend tree selects both Full Browser E2E and
  # Full Render E2E. src/types holds runtime code (enums, wallet-type labels,
  # quorum helpers); src/api and src/services run against the mocked fetch.
  local flow_file
  for flow_file in src/components/send/x.tsx src/components/Settings/x.tsx src/hooks/x.ts src/types/index.ts \
    src/api/client.ts src/services/x.ts src/public/manifest.webmanifest shared/x.ts; do
    base_sha="$head_sha"
    mkdir -p "$repo_dir/$(dirname "$flow_file")"
    printf 'export const flow = true;\n' > "$repo_dir/$flow_file"
    git -C "$repo_dir" add "$flow_file"
    git -C "$repo_dir" commit -qm "flow input $flow_file"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
    assert_exact_output "$output_file" "frontend_changed" "true"
    assert_exact_output "$output_file" "browser_smoke_changed" "true"
    assert_exact_output "$output_file" "render_changed" "true"
  done

  base_sha="$head_sha"
  mkdir -p "$repo_dir/config/tooling"
  printf 'export default {};\n' > "$repo_dir/config/tooling/vite.config.ts"
  git -C "$repo_dir" add config/tooling/vite.config.ts
  git -C "$repo_dir" commit -qm "build config"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "true"

  # A render-regression file no browser spec imports stays render-lane only.
  base_sha="$head_sha"
  mkdir -p "$repo_dir/tests/e2e/render-regression"
  printf 'export const fixture = true;\n' > "$repo_dir/tests/e2e/render-regression/renderRegressionCore.contracts.ts"
  git -C "$repo_dir" add tests/e2e/render-regression/renderRegressionCore.contracts.ts
  git -C "$repo_dir" commit -qm "render e2e"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "e2e_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "false"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "false"

  # network-sync-toggle-dark.spec.ts (browser lane) imports the render harness,
  # so the harness selects both lanes (D-19.C1a).
  base_sha="$head_sha"
  printf 'export const harness = true;\n' > "$repo_dir/tests/e2e/render-regression/renderRegressionHarness.ts"
  git -C "$repo_dir" add tests/e2e/render-regression/renderRegressionHarness.ts
  git -C "$repo_dir" commit -qm "shared render harness"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "e2e_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/config/tooling"
  printf 'export default {};\n' > "$repo_dir/config/tooling/playwright.config.ts"
  git -C "$repo_dir" add config/tooling/playwright.config.ts
  git -C "$repo_dir" commit -qm "playwright config"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_exact_output "$output_file" "e2e_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "true"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/tests/e2e/fixtures"
  printf 'export const browserFixture = true;\n' > "$repo_dir/tests/e2e/fixtures/browserFixture.ts"
  git -C "$repo_dir" add tests/e2e/fixtures/browserFixture.ts
  git -C "$repo_dir" commit -qm "browser e2e fixture"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "false"
  assert_exact_output "$output_file" "backend_changed" "false"
  assert_exact_output "$output_file" "e2e_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "render_changed" "false"
  assert_exact_output "$output_file" "build_changed" "false"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/src/services/notifications"
  printf 'export const normalize = true;\n' > "$repo_dir/server/src/services/notifications/normalizeNotification.ts"
  git -C "$repo_dir" add server/src/services/notifications/normalizeNotification.ts
  git -C "$repo_dir" commit -qm "backend unit scoped helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "backend_changed" "true"
  assert_exact_output "$output_file" "backend_integration_changed" "false"
  assert_contains_output "$output_file" "backend_files" "server/src/services/notifications/normalizeNotification.ts"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/src/api/wallets"
  printf 'export const route = true;\n' > "$repo_dir/server/src/api/wallets/settings.ts"
  git -C "$repo_dir" add server/src/api/wallets/settings.ts
  git -C "$repo_dir" commit -qm "backend api route"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "backend_changed" "true"
  assert_exact_output "$output_file" "backend_integration_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/server/prisma/migrations/20260425000000_example"
  printf 'SELECT 1;\n' > "$repo_dir/server/prisma/migrations/20260425000000_example/migration.sql"
  git -C "$repo_dir" add server/prisma/migrations/20260425000000_example/migration.sql
  git -C "$repo_dir" commit -qm "backend migration"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "backend_changed" "true"
  assert_exact_output "$output_file" "backend_integration_changed" "true"
  assert_exact_output "$output_file" "browser_smoke_changed" "true"
  assert_exact_output "$output_file" "build_changed" "true"

  base_sha="$head_sha"
  mkdir -p "$repo_dir/src/components/RenameSource"
  printf 'export const RenameSource = () => null;\n' > "$repo_dir/src/components/RenameSource/RenameSource.tsx"
  git -C "$repo_dir" add src/components/RenameSource/RenameSource.tsx
  git -C "$repo_dir" commit -qm "add frontend source before rename"
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  mkdir -p "$repo_dir/docs"
  git -C "$repo_dir" mv src/components/RenameSource/RenameSource.tsx docs/RenameSource.md
  git -C "$repo_dir" commit -qm "rename frontend source to docs"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_exact_output "$output_file" "frontend_changed" "true"
  assert_contains_output "$output_file" "frontend_files" "src/components/RenameSource/RenameSource.tsx"

  # Code whose tests run in the frontend lane: the Jade JUnit verifier (vitest
  # suite), replay driver, browser ownership declaration, and exact canonical
  # contract surfaces imported by the browser ownership validator. These select
  # frontend coverage/typechecks without promoting them to full-scan inputs.
  for frontend_tested in scripts/ci/verify-jade-junit.mjs scripts/perf/wallet-sync-high-fanout-replay.mjs \
    scripts/ci/lib/browser-container-ownership.d.mts \
    .github/workflows/podman-socket-canary.yml \
    .github/workflows/release-candidate.yml \
    scripts/ci/observe-runtime-image-cves.sh \
    scripts/ci/run-extended-upgrade-fixtures.sh \
    scripts/ci/run-install-e2e-isolated-subject.sh \
    scripts/ci/run-upgrade-baseline-isolated-subject.sh \
    scripts/ops/grafana-quiescence-records.sh \
    scripts/ops/run-grafana-password-migration.sh \
    scripts/ownership/operator-recovery-cli.mjs \
    scripts/run-integration-tests.sh \
    scripts/setup.sh \
    start.sh; do
    base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    mkdir -p "$repo_dir/$(dirname "$frontend_tested")"
    printf '// %s\n' "$frontend_tested" > "$repo_dir/$frontend_tested"
    git -C "$repo_dir" add "$frontend_tested"
    git -C "$repo_dir" commit -qm "touch $frontend_tested"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
    assert_exact_output "$output_file" "frontend_changed" "true"
    assert_contains_output "$output_file" "frontend_files" "$frontend_tested"
    assert_exact_output "$output_file" "full_scan" "false"
  done

  # shared/ is consumed by every workspace through shared/dist, so a shared-only
  # diff must select the backend, gateway, render, browser and build lanes without
  # appending to any related-file list (vitest related would no-op on them).
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  mkdir -p "$repo_dir/shared/schemas"
  printf 'export const walletSchema = {};\n' > "$repo_dir/shared/schemas/wallet.ts"
  git -C "$repo_dir" add shared/schemas/wallet.ts
  git -C "$repo_dir" commit -qm "shared schema only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  for shared_output in backend_changed backend_integration_changed gateway_changed render_changed browser_smoke_changed build_changed frontend_changed shared_changed; do
    assert_exact_output "$output_file" "$shared_output" "true"
  done
  assert_exact_output "$output_file" "llm_egress_proxy_changed" "false"
  assert_exact_output "$output_file" "full_scan" "false"
  assert_exact_output "$output_file" "backend_files" ""
  assert_exact_output "$output_file" "gateway_files" ""

  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  mkdir -p "$repo_dir/server/src/services" "$repo_dir/gateway/src" "$repo_dir/shared/schemas"
  printf 'export const s = 1;\n' > "$repo_dir/server/src/services/sharedMixed.ts"
  printf 'export const g = 1;\n' > "$repo_dir/gateway/src/sharedMixed.ts"
  printf 'export const w = 2;\n' > "$repo_dir/shared/schemas/wallet.ts"
  git -C "$repo_dir" add server/src/services/sharedMixed.ts gateway/src/sharedMixed.ts shared/schemas/wallet.ts
  git -C "$repo_dir" commit -qm "mixed server gateway shared"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "shared_changed" "true"
  assert_exact_output "$output_file" "backend_files" "server/src/services/sharedMixed.ts"
  assert_exact_output "$output_file" "gateway_files" "gateway/src/sharedMixed.ts"

  # Lane-infrastructure helpers that test.yml executes wrap every lane, so a
  # diff that touches only one of them must force a full scan.
  local infra_script
  for infra_script in backend-coverage-shard.sh backend-coverage-shards.sh prepare-integration-db.sh with-runner-lock.sh \
    subject-budget.mjs record-command-timing.mjs create-isolated-workspace.sh; do
    base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    printf '#!/usr/bin/env bash\necho %s\n' "$infra_script" > "$repo_dir/scripts/ci/$infra_script"
    git -C "$repo_dir" add "scripts/ci/$infra_script"
    git -C "$repo_dir" commit -qm "lane infrastructure $infra_script"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    assert_exact_output "$output_file" "full_scan" "true"
  done

  # Both browser and render workflow gates run on full_scan for sandbox infrastructure changes.
  local sandbox_input
  for sandbox_input in config/ci/browser-seccomp/podman-chromium.json \
    scripts/ci/browser-server.mjs scripts/ci/lib/browser-container-security.mjs \
    scripts/ci/run-sandboxed-playwright.mjs scripts/lib/browser-sandbox-contract.mjs \
    scripts/ci/lib/browser-container-ownership.mjs \
    scripts/ownership/canonical-json.mjs \
    scripts/ownership/ci-cleanup-state.mjs \
    scripts/ownership/ci-cleanup-coordinator.mjs \
    scripts/ownership/cleanup-inventory.mjs \
    scripts/ownership/cleanup-command.mjs \
    scripts/ownership/cleanup-execution-context.mjs \
    scripts/ownership/cleanup-schema-contract.mjs \
    scripts/ownership/cleanup-terminal-state.mjs \
    scripts/ownership/contracts.mjs \
    scripts/ownership/coordination-receipt-schema.mjs \
    scripts/ownership/crypto.mjs \
    scripts/ownership/deployment-lock.mjs \
    scripts/ownership/deployment-store-io.mjs \
    scripts/ownership/execution-receipt-schema.mjs \
    scripts/ownership/manifest-schema-validators.mjs \
    scripts/ownership/privacy.mjs \
    scripts/ownership/registration.mjs \
    scripts/ownership/safe-file.mjs \
    scripts/ownership/schemas.mjs \
    scripts/ownership/validation.mjs; do
    base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    mkdir -p "$repo_dir/$(dirname "$sandbox_input")"
    printf 'sandbox input changed\n' > "$repo_dir/$sandbox_input"
    git -C "$repo_dir" add "$sandbox_input"
    git -C "$repo_dir" commit -qm "sandbox infrastructure $sandbox_input"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    assert_exact_output "$output_file" "full_scan" "true"
  done

  # The time-command.sh budget file is read by every wrapped lane too.
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  printf '{}\n' > "$repo_dir/.github/ci-performance-budget.json"
  git -C "$repo_dir" add .github/ci-performance-budget.json
  git -C "$repo_dir" commit -qm "lane performance budget"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "full_scan" "true"

  # README / generated docs are read by Vitest suites, so they are frontend inputs.
  local suite_doc
  for suite_doc in \
    README.md \
    scripts/templates/README.template.md \
    docs/architecture/generated/frontend.md \
    docs/reference/generated/hardware-wallet-compatibility.md \
    docs/reference/generated/hardware-wallet-compatibility.json \
    docs/architecture/generated/server.md; do
    base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    mkdir -p "$repo_dir/$(dirname "$suite_doc")"
    printf 'doc %s\n' "$suite_doc" > "$repo_dir/$suite_doc"
    git -C "$repo_dir" add "$suite_doc"
    git -C "$repo_dir" commit -qm "suite doc $suite_doc"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    if [ "$suite_doc" = "docs/architecture/generated/server.md" ]; then
      assert_exact_output "$output_file" "frontend_changed" "false"
    else
      assert_exact_output "$output_file" "frontend_changed" "true"
      assert_contains_output "$output_file" "frontend_files" "$suite_doc"
    fi
    assert_exact_output "$output_file" "backend_changed" "false"
    assert_exact_output "$output_file" "test_suite_changed" "false"
    assert_exact_output "$output_file" "shared_changed" "false"
  done

  # Repo files a Vitest suite reads select the lane of that suite by exact path
  # (tests/ci/vitestRepoInputsClassified.test.ts keeps the list complete), and
  # none forces a full scan. Entries are path:frontend_changed:backend_changed.
  local vitest_input input_path expect_frontend expect_backend
  for vitest_input in \
    docker/nginx/default.conf.template:true:false \
    docker-compose.yml:true:false \
    docker/compose/tor.yml:true:false \
    docker/monitoring/alert_rules.yml:true:false \
    scripts/diagnose-wallet-sync.sh:true:false \
    scripts/generate-readme.sh:true:false \
    scripts/release/canary/fleet-manifest.json:true:false \
    scripts/quality/safety-catch-allowlist.json:true:false \
    .github/workflows/verify-vectors.yml:true:false \
    config/jade-emulator-proof.json:true:true \
    config/hardware-physical-evidence-trust.json:true:true \
    .nvmrc:true:false \
    docs/site/package.json:true:false \
    docs/site/package-lock.json:true:false \
    server/Dockerfile:true:true \
    .github/workflows/quality.yml:false:false; do
    IFS=: read -r input_path expect_frontend expect_backend <<< "$vitest_input"
    base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    mkdir -p "$repo_dir/$(dirname "$input_path")"
    printf 'input %s\n' "$input_path" > "$repo_dir/$input_path"
    git -C "$repo_dir" add "$input_path"
    git -C "$repo_dir" commit -qm "vitest input $input_path"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    assert_exact_output "$output_file" "full_scan" "false"
    assert_exact_output "$output_file" "frontend_changed" "$expect_frontend"
    assert_exact_output "$output_file" "backend_changed" "$expect_backend"
    [ "$expect_frontend" = "false" ] || assert_contains_output "$output_file" "frontend_files" "$input_path"
    [ "$expect_backend" = "false" ] || assert_contains_output "$output_file" "backend_files" "$input_path"
  done

  # Shared e2e helpers the render-regression harness imports select the render
  # lane (D-11.17); browser-only fixtures such as browserFixture.ts do not.
  for render_input in tests/e2e/helpers.ts tests/e2e/apiSimulator.ts \
    tests/e2e/fixtures/apiBaseline.ts tests/e2e/fixtures/balanceHistory.ts; do
    base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    mkdir -p "$repo_dir/$(dirname "$render_input")"
    printf 'export const renderInput = %s;\n' "'$render_input'" > "$repo_dir/$render_input"
    git -C "$repo_dir" add "$render_input"
    git -C "$repo_dir" commit -qm "render harness input $render_input"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    assert_exact_output "$output_file" "render_changed" "true"
  done

  assert_every_test_workflow_script_is_classified
  assert_mutation_irrelevant_list_is_unreachable

  echo "classify-test-changes regression checks passed"
}

main "$@"
