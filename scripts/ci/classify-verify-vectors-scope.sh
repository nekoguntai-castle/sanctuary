#!/usr/bin/env bash
# Per-run scope classifier for .github/workflows/verify-vectors.yml.
#
# This is NOT a positive path filter. verify-vectors.yml's own trigger block
# (and scripts/ci/check-wallet-safety-classifier.mjs's
# validateWorkflowPathFilters, enforced by node scripts/ci/check-wallet-safety-classifier.mjs)
# forbid gating the funds-safety proof jobs by which paths changed, because a
# positive filter can silently omit a newly introduced address, wallet-policy,
# or hardware integration boundary. This script instead computes, per run:
#
#   1. run_verify_vectors=true|false
#      Whether the changed-file set is PROVABLY LIMITED to documentation — every
#      changed file must match the small documentation allowlist below and must
#      not match the wallet-safety manifest or hardware proof source inventory.
#      Any unrecognized file, git failure, unresolved context, or non-PR/push
#      event fails CLOSED to "run_verify_vectors=true".
#
#   2. run_wallet_safety_mutation=true|false
#      Fail-closed scope for the two wallet-safety Stryker mutation jobs.
#      Always emits "true" on schedule, workflow_dispatch, merge_group, push
#      (including forgejo-mq/**) for non-docs diffs, missing/empty/failed git
#      diffs, or unknown events. Emits "false" on docs-only changes
#      (run_verify_vectors=false) and on pull_request diffs where EVERY changed
#      file is outside both the wallet-safety manifest and the hardware proof
#      source inventory AND matches the explicit non-wallet-safety allowlist
#      below. Any other file fails CLOSED to "run_wallet_safety_mutation=true".
#
# Emits two outputs:
#   run_verify_vectors=true|false
#   run_wallet_safety_mutation=true|false

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/provider-context.sh
. "$SCRIPT_DIR/provider-context.sh"
# shellcheck source=scripts/ci/classify-files-lib.sh
. "$SCRIPT_DIR/classify-files-lib.sh"

event_name="$(ci_event_name)"
workflow_sha="$(ci_event_head_sha)"

emit_outputs() {
  ci_emit_output \
    "run_verify_vectors=$1" \
    "run_wallet_safety_mutation=$2"
}

emit_run_all() {
  emit_outputs true true
}

emit_run_without_mutation() {
  emit_outputs true false
}

emit_skip() {
  emit_outputs false false
}

case "$event_name" in
  schedule|workflow_dispatch|merge_group)
    emit_run_all
    exit 0
    ;;
esac

zero_sha='0000000000000000000000000000000000000000'
base_sha=''
head_sha="$workflow_sha"
diff_mode='three-dot'

case "$event_name" in
  pull_request)
    base_sha="$(ci_event_base_sha)"
    head_sha="$(ci_event_head_sha)"
    diff_mode='three-dot'
    ;;
  push)
    base_sha="$(ci_event_base_sha)"
    head_sha="$workflow_sha"
    diff_mode='two-dot'
    if [ "$base_sha" = "$zero_sha" ]; then
      # First push of a branch/ref: nothing to diff against, fail closed.
      emit_run_all
      exit 0
    fi
    ;;
  *)
    # Unknown event: fail closed.
    emit_run_all
    exit 0
    ;;
esac

if [ -z "$base_sha" ] || [ -z "$head_sha" ]; then
  emit_run_all
  exit 0
fi

ensure_commit() {
  local sha="$1"
  if ! git rev-parse --verify "$sha^{commit}" >/dev/null 2>&1; then
    git fetch --no-tags --depth=1 origin "$sha" || true
  fi
}

ensure_commit "$base_sha"
ensure_commit "$head_sha"

if ! git rev-parse --verify "$base_sha^{commit}" >/dev/null 2>&1 \
  || ! git rev-parse --verify "$head_sha^{commit}" >/dev/null 2>&1; then
  emit_run_all
  exit 0
fi

diff_range="$base_sha $head_sha"
if [ "$diff_mode" = 'three-dot' ]; then
  diff_range="$base_sha...$head_sha"
fi

changed_files=""
if ! changed_files="$(git diff --no-renames --name-only $diff_range 2>/dev/null)"; then
  emit_run_all
  exit 0
fi

if [ -z "$changed_files" ]; then
  emit_run_all
  exit 0
fi

# These paths intentionally fail the allowlists even though they are control
# plane rather than runtime code: a change to them must always re-run every
# funds-safety proof (including mutation proofs). Listed here as an explanatory
# comment; both allowlists below already reject them:
#   config/wallet-safety-critical-paths.json
#   scripts/verify-psbt/**
#   .github/workflows/verify-vectors.yml
#   scripts/ci/classify-verify-vectors-scope.sh (this script)

# Documentation listed in the wallet-safety manifest (for example an ADR hashed
# into the Jade proof sources) or in the hardware emulator source inventory is
# proof input, not documentation. A missing manifest or inventory makes every
# path critical, so the result is "run".
is_documentation_only_file() {
  if is_wallet_safety_critical_file "$1" || is_hardware_proof_source_file "$1"; then
    return 1
  fi
  case "$1" in
    *.md|*.mdx)
      return 0
      ;;
    docs/*)
      return 0
      ;;
    tasks/*)
      return 0
      ;;
  esac
  return 1
}

# Strict fail-closed allowlist of provably non-wallet-safety paths for
# pull_request mutation-proof scoping. Always rejects any file listed in
# config/wallet-safety-critical-paths.json or
# config/hardware-emulator-source-inventory.json before checking the explicit
# non-wallet-safety trees below. Any other path (package*.json, shared/**,
# server/src/services/bitcoin/**, server/src/repositories/**, src/services/**,
# scripts/**, .github/**, config/**, docker/**, unknown root files, etc.) fails
# closed so the wallet-safety mutation proofs still run.
is_mutation_proof_skippable_file() {
  if is_wallet_safety_critical_file "$1" || is_hardware_proof_source_file "$1"; then
    return 1
  fi
  case "$1" in
    *.md|*.mdx|docs/*|tasks/*)
      return 0
      ;;
    src/styles/*|src/assets/*|src/components/*|src/hooks/*|src/contexts/*|src/pages/*|src/utils/*)
      return 0
      ;;
    tests/components/*|tests/hooks/*|tests/contexts/*|tests/pages/*|tests/utils/*|tests/e2e/*|tests/install/*)
      return 0
      ;;
    gateway/src/*|gateway/tests/*|gateway/vitest.config.*|gateway/tsconfig*.json)
      return 0
      ;;
    llm-egress-proxy/src/*|llm-egress-proxy/tests/*|llm-egress-proxy/vitest.config.*|llm-egress-proxy/tsconfig*.json)
      return 0
      ;;
    server/src/services/price/*|server/src/services/telegram/*|server/src/services/push/*|server/src/services/webhooks/*|server/src/services/email/*)
      return 0
      ;;
    server/src/api/admin/*|server/src/api/labels.ts|server/src/api/prices.ts|server/src/api/notifications.ts|server/src/api/webhooks.ts)
      return 0
      ;;
    server/tests/unit/services/price/*|server/tests/unit/services/telegram/*|server/tests/unit/services/push/*|server/tests/unit/services/webhooks/*|server/tests/unit/services/email/*)
      return 0
      ;;
  esac
  return 1
}

docs_only=true
mutation_skippable=true
if [ "$event_name" != "pull_request" ]; then
  # Non-PR events (such as push on forgejo-mq/**) never narrow away mutation
  # proofs for non-docs diffs; docs-only diffs still skip the whole workflow.
  mutation_skippable=false
fi

while IFS= read -r file; do
  [ -n "$file" ] || continue
  if ! is_documentation_only_file "$file"; then
    docs_only=false
  fi
  if [ "$mutation_skippable" = "true" ] && ! is_mutation_proof_skippable_file "$file"; then
    mutation_skippable=false
  fi
  if [ "$docs_only" = "false" ] && [ "$mutation_skippable" = "false" ]; then
    emit_run_all
    exit 0
  fi
done <<< "$changed_files"

if [ "$docs_only" = "true" ]; then
  emit_skip
elif [ "$mutation_skippable" = "true" ]; then
  emit_run_without_mutation
else
  emit_run_all
fi
