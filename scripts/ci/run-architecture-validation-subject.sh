#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
# shellcheck source=scripts/ci/provider-context.sh
. "$SCRIPT_DIR/provider-context.sh"
ORIGINAL_WORKSPACE="${SANCTUARY_CI_ORIGINAL_WORKSPACE:?original workspace is required}"
DIAGNOSTIC_DIR="$ORIGINAL_WORKSPACE/.tmp/ci-diagnostics/architecture"
CORE_SCOPE="${SANCTUARY_ARCHITECTURE_CORE_SCOPE:-false}"
DOCS_SCOPE="${SANCTUARY_ARCHITECTURE_DOCS_SCOPE:-false}"

is_boolean() { [[ ${1:-} == true || ${1:-} == false ]]; }

run_logged() {
  local log_name=$1
  shift
  "$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/$log_name.log" "$@"
}

run_locked_retry() {
  local log_name=$1 retry_label=$2
  shift 2
  run_logged "$log_name" "$SCRIPT_DIR/with-runner-lock.sh" node-toolchain \
    "$SCRIPT_DIR/retry-command.sh" "$retry_label" "$@"
}

collect_failure_diagnostics() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    set +e
    git diff -- docs/architecture/generated > "$DIAGNOSTIC_DIR/full-diff.txt" 2>&1
    local graph source
    for graph in frontend server gateway; do
      source="docs/architecture/generated/${graph}.md"
      [[ ! -f $source ]] || cp "$source" "$DIAGNOSTIC_DIR/${graph}.regenerated.md"
    done
    {
      ls -la "$DIAGNOSTIC_DIR" 2>&1
      echo '---'
      node --version
      npm --version
      uname -a
      pwd
    } > "$DIAGNOSTIC_DIR/env.txt" 2>&1
  fi
  exit "$status"
}

copy_cached_tree() {
  local src=$1 dst=$2
  mkdir -p "$(dirname "$dst")"
  # Use independent deep copies (never hardlinks) so isolated build steps cannot
  # mutate cached inodes under $ORIGINAL_WORKSPACE.
  cp -a "$src" "$dst"
}

restore_core_node_modules() {
  if [[ ${SANCTUARY_ARCHITECTURE_CORE_CACHE_HIT:-} != true ]]; then
    return 1
  fi
  if [[ ! -d $ORIGINAL_WORKSPACE/node_modules ]]; then
    return 1
  fi
  if ! node "$SCRIPT_DIR/check-workspace-dep-sync.mjs" --require-stamp \
    --node-modules-root "$ORIGINAL_WORKSPACE" "$WORKSPACE"; then
    echo 'architecture: workspace package.json or manifest stamp drifted from package-lock.json; invalidating cache hit' >&2
    return 1
  fi
  copy_cached_tree "$ORIGINAL_WORKSPACE/node_modules" "$WORKSPACE/node_modules"
  local member
  for member in server gateway; do
    if [[ -d $ORIGINAL_WORKSPACE/$member/node_modules ]]; then
      copy_cached_tree "$ORIGINAL_WORKSPACE/$member/node_modules" "$WORKSPACE/$member/node_modules"
    fi
  done
  return 0
}

restore_docs_node_modules() {
  local cache_dir="$ORIGINAL_WORKSPACE/docs/site/node_modules"
  if [[ ${SANCTUARY_ARCHITECTURE_DOCS_CACHE_HIT:-} != true || ! -d $cache_dir ]]; then
    return 1
  fi
  if ! node "$SCRIPT_DIR/check-workspace-dep-sync.mjs" --require-stamp \
    --node-modules-root "$ORIGINAL_WORKSPACE/docs/site" "$WORKSPACE/docs/site"; then
    echo 'architecture: docs/site/package.json or manifest stamp drifted from docs/site/package-lock.json; invalidating cache hit' >&2
    return 1
  fi
  copy_cached_tree "$cache_dir" "$WORKSPACE/docs/site/node_modules"
  return 0
}

run_core_foreground_checks() {
  run_logged lint-diagrams npm run arch:lint || return $?
  run_logged runtime-boundaries npm run check:architecture-boundaries || return $?
  run_logged wallet-sync-lifecycle-contract bash -euo pipefail -c \
    'npm run check:wallet-sync-lifecycle-contract && node --test tests/ci/check-wallet-sync-lifecycle-contract.test.mjs' || return $?
  run_logged wallet-sync-mutation-boundaries bash -euo pipefail -c \
    'npm run check:wallet-sync-mutation-boundaries && node --test tests/ci/check-wallet-sync-mutation-boundaries.test.mjs' || return $?
  run_logged prisma-imports npm --workspace server run check:prisma-imports || return $?
  run_logged server-cycle-baseline npm run check:server-cycle-baseline || return $?
  if [[ $(ci_event_name) == pull_request ]]; then
    node scripts/architecture/detect-drift.mjs "${SANCTUARY_ARCHITECTURE_BASE_SHA:?base SHA is required}" || return $?
  fi
  run_locked_retry dependency-graphs 'architecture dependency graphs' npm run arch:graphs || return $?
  run_locked_retry call-graphs 'architecture call graphs' npm run arch:calls || return $?
  run_logged stale-generated-graphs bash -euo pipefail -c '
    if ! git diff --exit-code -- docs/architecture/generated; then
      echo "::error::Generated architecture graphs are stale. Run npm run arch:graphs and npm run arch:calls locally and commit the result."
      git diff -- docs/architecture/generated/ | head -300
      exit 1
    fi
  ' || return $?
}

run_core_checks() {
  if restore_core_node_modules; then
    run_logged install-dependencies echo "architecture: workspace node_modules cache hit; skipping root npm ci"
    run_logged build-shared npm --workspace shared run build
    run_logged prisma-generate npm --workspace server run prisma:generate
  else
    run_locked_retry install-dependencies 'root npm ci' npm ci --strict-allow-scripts \
      --audit=false --fund=false --cache "$WORKSPACE/.npm-cache/root"
  fi
  # Run the slow read-only ownership suite (~40s) concurrently with the
  # remaining read-only boundary, cycle, and graph generation checks.
  run_logged resource-ownership-contract bash -euo pipefail -c \
    'npm run check:resource-ownership-contract && npm run test:ownership' &
  local ownership_pid=$!

  local core_status=0
  run_core_foreground_checks || core_status=$?

  local ownership_status=0
  wait "$ownership_pid" || ownership_status=$?
  if [ "$core_status" -ne 0 ]; then
    return "$core_status"
  fi
  return "$ownership_status"
}

run_docs_checks() {
  if restore_docs_node_modules; then
    run_logged install-docs-dependencies echo "architecture: docs-site node_modules cache hit; skipping docs-site npm ci"
  else
    run_locked_retry install-docs-dependencies 'docs-site npm ci' npm --prefix docs/site ci --strict-allow-scripts \
      --audit=false --fund=false --cache "$WORKSPACE/.npm-cache/docs-site"
    node "$SCRIPT_DIR/check-workspace-dep-sync.mjs" --write-stamp "$WORKSPACE/docs/site"
    if [[ ${SANCTUARY_ARCHITECTURE_DOCS_CACHE_HIT:-} != true && ! -e $ORIGINAL_WORKSPACE/docs/site/node_modules ]]; then
      copy_cached_tree "$WORKSPACE/docs/site/node_modules" "$ORIGINAL_WORKSPACE/docs/site/node_modules"
    fi
  fi
  SANCTUARY_RETRY_ATTEMPTS=5 run_locked_retry docs-typecheck 'docs typecheck' \
    "$SCRIPT_DIR/time-command.sh" 'docs typecheck' npm --prefix docs/site run typecheck
  run_locked_retry docs-build 'docs build' npm --prefix docs/site run build
}

main() {
  is_boolean "$CORE_SCOPE" || { echo 'core scope must be true or false' >&2; return 2; }
  is_boolean "$DOCS_SCOPE" || { echo 'docs scope must be true or false' >&2; return 2; }
  mkdir -p "$DIAGNOSTIC_DIR"
  cd "$WORKSPACE"
  trap collect_failure_diagnostics EXIT
  [[ $CORE_SCOPE != true ]] || run_core_checks
  [[ $DOCS_SCOPE != true ]] || run_docs_checks
}

main "$@"
