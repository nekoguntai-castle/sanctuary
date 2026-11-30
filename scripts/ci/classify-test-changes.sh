#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/provider-context.sh
. "$SCRIPT_DIR/provider-context.sh"
# shellcheck source=scripts/ci/classify-files-lib.sh
. "$SCRIPT_DIR/classify-files-lib.sh"

event_name="$(ci_event_name)"
workflow_sha="$(ci_event_head_sha)"
origin_main_ref="${ORIGIN_MAIN_REF:-origin/main}"

full_scan=false
test_suite_changed=false
frontend_changed=false
backend_changed=false
backend_integration_changed=false
critical_mutation_changed=false
# Fails closed: only a fully classified diff can lower this to false.
critical_mutation_required=true
# Fails closed: always a non-empty valid JSON array; only a scoped pull_request
# diff can narrow this below all shards.
critical_mutation_shards='[1,2,3,4]'
gateway_changed=false
llm_egress_proxy_changed=false
e2e_changed=false
browser_smoke_changed=false
render_changed=false
build_changed=false
shared_changed=false

frontend_files=''
backend_files=''
critical_mutation_files=''
gateway_files=''
llm_egress_proxy_files=''
test_files=''

append_file() {
  local var_name="$1"
  local file="$2"
  local current_value="${!var_name}"

  if [ -z "$current_value" ]; then
    printf -v "$var_name" '%s' "$file"
  else
    printf -v "$var_name" '%s %s' "$current_value" "$file"
  fi
}

emit_outputs() {
  ci_emit_output \
    "full_scan=$full_scan" \
    "test_suite_changed=$test_suite_changed" \
    "frontend_changed=$frontend_changed" \
    "frontend_files=$frontend_files" \
    "backend_changed=$backend_changed" \
    "backend_integration_changed=$backend_integration_changed" \
    "backend_files=$backend_files" \
    "critical_mutation_changed=$critical_mutation_changed" \
    "critical_mutation_files=$critical_mutation_files" \
    "critical_mutation_required=$critical_mutation_required" \
    "critical_mutation_shards=$critical_mutation_shards" \
    "gateway_changed=$gateway_changed" \
    "gateway_files=$gateway_files" \
    "llm_egress_proxy_changed=$llm_egress_proxy_changed" \
    "llm_egress_proxy_files=$llm_egress_proxy_files" \
    "e2e_changed=$e2e_changed" \
    "browser_smoke_changed=$browser_smoke_changed" \
    "render_changed=$render_changed" \
    "build_changed=$build_changed" \
    "shared_changed=$shared_changed" \
    "test_files=$test_files"
}

mark_full_scan() {
  full_scan=true
}

classify_full_scan_trigger_file() {
  local file="$1"

  if is_llm_egress_proxy_file "$file"; then
    llm_egress_proxy_changed=true
    append_file llm_egress_proxy_files "$file"
  fi

  if is_frontend_file "$file"; then
    frontend_changed=true
    append_file frontend_files "$file"
  fi

  if is_backend_file "$file" || is_backend_vitest_input_file "$file"; then
    backend_changed=true
    append_file backend_files "$file"
  fi

  if is_backend_integration_file "$file"; then
    backend_integration_changed=true
  fi

  if is_critical_mutation_file "$file"; then
    critical_mutation_changed=true
    append_file critical_mutation_files "$file"
  fi

  if is_gateway_file "$file"; then
    gateway_changed=true
    append_file gateway_files "$file"
  fi

  if is_build_file "$file"; then
    build_changed=true
  fi

  if is_e2e_file "$file"; then
    e2e_changed=true
  fi

  if is_browser_smoke_file "$file"; then
    browser_smoke_changed=true
  fi

  if is_render_file "$file"; then
    render_changed=true
  fi
}

if [ "$event_name" = "schedule" ] || [ "$event_name" = "workflow_dispatch" ]; then
  mark_full_scan
  emit_outputs
  exit 0
fi

zero_sha='0000000000000000000000000000000000000000'
base_sha=''
head_sha="$workflow_sha"

case "$event_name" in
  pull_request|merge_group)
    base_sha="$(ci_event_base_sha)"
    head_sha="$(ci_event_head_sha)"
    ;;
  push)
    base_sha="$(ci_event_base_sha)"
    head_sha="$workflow_sha"
    if [ "$base_sha" = "$zero_sha" ]; then
      base_sha="$(git rev-list --max-parents=0 "$head_sha")"
    fi
    ;;
  *)
    mark_full_scan
    emit_outputs
    exit 0
    ;;
esac

if [ -z "$base_sha" ]; then
  base_sha="$(git merge-base "$origin_main_ref" "$head_sha")"
fi

ensure_commit() {
  local sha="$1"
  if ! git rev-parse --verify "$sha^{commit}" >/dev/null 2>&1; then
    git fetch --no-tags --depth=1 origin "$sha" || true
  fi
}

ensure_commit "$head_sha"

if [ -n "$base_sha" ]; then
  ensure_commit "$base_sha"
fi

if [ "$event_name" = "pull_request" ] &&
   [ -n "$base_sha" ] &&
   ! git merge-base --is-ancestor "$base_sha" "$head_sha" >/dev/null 2>&1; then
  fallback_base="$(git merge-base "$origin_main_ref" "$head_sha" 2>/dev/null || true)"
  if [ -n "$fallback_base" ]; then
    base_sha="$fallback_base"
  fi
fi

ensure_commit "$base_sha"

git rev-parse --verify "$base_sha^{commit}" >/dev/null
git rev-parse --verify "$head_sha^{commit}" >/dev/null

# The lane loop below stops at the first full-scan trigger, so decide the
# mutation gate over the complete diff first. A failed diff aborts the script.
changed_files="$(git diff --no-renames --name-only "$base_sha" "$head_sha")"
critical_mutation_required=false
if diff_requires_critical_mutation_gate <<< "$changed_files"; then
  critical_mutation_required=true
fi

# File-classification predicates live in scripts/ci/classify-files-lib.sh
# (sourced above). This is CI's scalar-output adapter; plan-test-run.sh is the
# local/developer JSON adapter over the same predicate owner.

while IFS= read -r file; do
  [ -n "$file" ] || continue

  if is_docs_only_file "$file"; then
    # Wallet-safety critical documentation still gets a full scan. Hardware
    # emulator proof-source docs do not: the proofs run in verify-vectors.yml,
    # whose own classifier (classify-verify-vectors-scope.sh) runs them.
    if is_wallet_safety_critical_file "$file"; then
      classify_full_scan_trigger_file "$file"
      mark_full_scan
      break
    fi
    # Docs read by Vitest suites (README, generated docs) are frontend inputs.
    is_frontend_file "$file" || continue
  fi

  if is_full_scan_trigger_file "$file"; then
    classify_full_scan_trigger_file "$file"
    mark_full_scan
    break
  fi

  if is_llm_egress_proxy_file "$file"; then
    llm_egress_proxy_changed=true
    append_file llm_egress_proxy_files "$file"
    if is_test_file "$file"; then
      append_file test_files "$file"
    fi
    continue
  fi

  if is_test_suite_file "$file"; then
    test_suite_changed=true
    browser_smoke_changed=true
    render_changed=true
    build_changed=true
  fi

  if is_frontend_file "$file"; then
    frontend_changed=true
    append_file frontend_files "$file"
  fi

  # Lane flags only; see is_shared_workspace_file for why no file list.
  if is_shared_workspace_file "$file"; then
    shared_changed=true
    backend_changed=true
    backend_integration_changed=true
    gateway_changed=true
    render_changed=true
    build_changed=true
  fi

  if is_backend_file "$file" || is_backend_vitest_input_file "$file"; then
    backend_changed=true
    append_file backend_files "$file"
  fi

  if is_backend_integration_file "$file"; then
    backend_integration_changed=true
  fi

  if is_critical_mutation_file "$file"; then
    critical_mutation_changed=true
    append_file critical_mutation_files "$file"
  fi

  if is_gateway_file "$file"; then
    gateway_changed=true
    append_file gateway_files "$file"
  fi

  if is_e2e_file "$file"; then
    e2e_changed=true
  fi

  if is_browser_smoke_file "$file"; then
    browser_smoke_changed=true
  fi

  if is_render_file "$file"; then
    render_changed=true
  fi

  if is_build_file "$file"; then
    build_changed=true
  fi

  if is_test_file "$file"; then
    append_file test_files "$file"
  fi
done <<< "$changed_files"

if [ "$critical_mutation_required" = "true" ] || [ "$critical_mutation_changed" = "true" ]; then
  repo_root="$(git rev-parse --show-toplevel)"
  resolved_shards=''
  if resolved_shards="$(
    node "$SCRIPT_DIR/classify-critical-mutation-shards.mjs" \
      --repo-root "$repo_root" \
      --event-name "$event_name" \
      --full-scan "$full_scan" \
      --test-suite-changed "$test_suite_changed" \
      --shared-changed "$shared_changed" \
      --critical-files "$critical_mutation_files" \
      <<< "$changed_files"
  )" && [[ "$resolved_shards" =~ ^\[[0-9]+(,[0-9]+)*\]$ ]]; then
    critical_mutation_shards="$resolved_shards"
  else
    critical_mutation_shards='[1,2,3,4]'
  fi
fi

emit_outputs
