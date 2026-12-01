#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLASSIFIER_SCRIPT="$ROOT_DIR/scripts/ci/classify-verify-vectors-scope.sh"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_exact_output() {
  local output_file="$1"
  local expected_verify="$2"
  local expected_mutation="${3:-$expected_verify}"
  local actual_verify actual_mutation

  actual_verify="$(sed -n 's/^run_verify_vectors=//p' "$output_file")"
  [ "$actual_verify" = "$expected_verify" ] || fail "expected run_verify_vectors=${expected_verify}, got run_verify_vectors=${actual_verify}"

  actual_mutation="$(sed -n 's/^run_wallet_safety_mutation=//p' "$output_file")"
  [ "$actual_mutation" = "$expected_mutation" ] || fail "expected run_wallet_safety_mutation=${expected_mutation}, got run_wallet_safety_mutation=${actual_mutation}"
}

create_repo() {
  local repo_dir="$1"

  git init -q "$repo_dir"
  git -C "$repo_dir" config user.name "Codex Test"
  git -C "$repo_dir" config user.email "codex@example.com"
  git -C "$repo_dir" config gc.auto 0
  git -C "$repo_dir" config gc.autoDetach false
  git -C "$repo_dir" config maintenance.auto false
  git -C "$repo_dir" config maintenance.autoDetach false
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
  local include_base_sha="${6:-true}"

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME="$event_name"
    export GITHUB_OUTPUT="$output_file"
    export MERGE_GROUP_BASE_SHA="$base_sha"
    export MERGE_GROUP_HEAD_SHA="$head_sha"
    if [ "$include_base_sha" = true ]; then
      export PUSH_BEFORE_SHA="$base_sha"
      export PR_BASE_SHA="$base_sha"
    else
      unset PUSH_BEFORE_SHA PR_BASE_SHA MERGE_GROUP_BASE_SHA
    fi
    export PR_HEAD_SHA="$head_sha"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
}

commit_file() {
  local repo_dir="$1"
  local path="$2"
  local content="$3"
  local message="$4"

  mkdir -p "$repo_dir/$(dirname "$path")"
  printf '%s\n' "$content" > "$repo_dir/$path"
  git -C "$repo_dir" add "$path"
  git -C "$repo_dir" commit -qm "$message"
}

main() {
  local temp_dir repo_dir output_file base_sha head_sha

  temp_dir="$(mktemp -d)"
  trap 'rm -rf "'"$temp_dir"'"' EXIT
  repo_dir="$temp_dir/repo"
  output_file="$temp_dir/output"

  create_repo "$repo_dir"
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  # schedule / workflow_dispatch / merge_group / unknown event: fail closed.
  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file" "schedule"
  assert_exact_output "$output_file" true

  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file" "workflow_dispatch"
  assert_exact_output "$output_file" true

  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file" "merge_group"
  assert_exact_output "$output_file" true

  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file" "repository_dispatch"
  assert_exact_output "$output_file" true

  # Unresolvable base: fail closed.
  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file" "push" false
  assert_exact_output "$output_file" true

  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file" "pull_request" false
  assert_exact_output "$output_file" true

  # Zero-sha push (first commit on a ref): fail closed.
  (
    cd "$repo_dir"
    export EVENT_NAME="push"
    export GITHUB_OUTPUT="$output_file"
    export PUSH_BEFORE_SHA="0000000000000000000000000000000000000000"
    export WORKFLOW_SHA="$base_sha"
    : > "$output_file"
    bash "$CLASSIFIER_SCRIPT"
  )
  assert_exact_output "$output_file" true

  # Empty diff: fail closed.
  run_classifier "$repo_dir" "$base_sha" "$base_sha" "$output_file"
  assert_exact_output "$output_file" true

  # Docs-only push.
  commit_file "$repo_dir" README.md '# Docs only' "docs only"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" false

  # Docs-only PR (three-dot semantics collapse to the same result here since
  # base is an ancestor of head).
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" false

  base_sha="$head_sha"

  # docs/** and tasks/** also count as docs-only.
  commit_file "$repo_dir" docs/reference/example.md '# Reference' "docs dir change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" false
  base_sha="$head_sha"

  commit_file "$repo_dir" tasks/plan.md '# Plan' "tasks dir change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" false
  base_sha="$head_sha"

  # A documentation path listed in the wallet-safety manifest is proof input
  # (hashed into the Jade proof sources): it must run the proofs.
  commit_file "$repo_dir" docs/adr/0003-jade-plus-authentication-boundary.md '# ADR only' "wallet-safety ADR change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  # A documentation path hashed into the hardware emulator proof sources
  # (config/hardware-emulator-source-inventory.json) must run the proofs. The
  # only such docs are matched by the shared/** inventory pattern; the
  # reference docs once listed under the Jade proof skip like any other doc.
  commit_file "$repo_dir" docs/reference/release-gates.md '# Release gates' "former proof-source doc change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" false
  base_sha="$head_sha"

  commit_file "$repo_dir" shared/utils/README.md '# Shared utils' "shared pattern doc change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  commit_file "$repo_dir" docs/reference/unrelated.md '# Unrelated' "ordinary reference doc change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" false
  base_sha="$head_sha"

  # Mixed docs+code: run.
  mkdir -p "$repo_dir/docs" "$repo_dir/server/src"
  printf '# more docs\n' > "$repo_dir/docs/more.md"
  printf 'export const x = 1;\n' > "$repo_dir/server/src/example.ts"
  git -C "$repo_dir" add docs/more.md server/src/example.ts
  git -C "$repo_dir" commit -qm "mixed docs and code"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  # Single .ts change: run.
  commit_file "$repo_dir" server/src/other.ts 'export const y = 2;' "ts only change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  # Wallet-safety critical-paths manifest change: run.
  commit_file "$repo_dir" config/wallet-safety-critical-paths.json '{"schemaVersion":1}' "manifest change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  # verify-vectors.yml itself: run.
  commit_file "$repo_dir" .github/workflows/verify-vectors.yml 'name: Verify Bitcoin Vectors' "workflow change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  # The classifier script itself: run.
  commit_file "$repo_dir" scripts/ci/classify-verify-vectors-scope.sh 'echo classifier' "classifier change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true
  base_sha="$head_sha"

  # scripts/verify-psbt/**: run.
  commit_file "$repo_dir" scripts/verify-psbt/index.mjs 'export {};' "verify-psbt change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true true
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" true true
  base_sha="$head_sha"

  # Non-wallet-safety UI/ancillary PRs: run vectors + emulators, skip mutation proofs.
  # On push (e.g. forgejo-mq/**), the exact same diff must still run mutation proofs.
  for safe_path in \
    src/components/Button.tsx \
    src/styles/app.css \
    src/assets/logo.svg \
    src/hooks/useTheme.ts \
    src/contexts/ThemeContext.tsx \
    src/pages/Settings.tsx \
    src/utils/formatDate.ts \
    tests/components/Button.test.tsx \
    tests/hooks/useTheme.test.ts \
    tests/contexts/ThemeContext.test.tsx \
    tests/pages/Settings.test.tsx \
    tests/utils/formatDate.test.ts \
    tests/e2e/login.spec.ts \
    tests/install/example.test.sh \
    gateway/src/index.ts \
    llm-egress-proxy/src/index.ts \
    server/src/services/price/coingecko.ts \
    server/src/services/telegram/bot.ts \
    server/src/services/push/apns.ts \
    server/src/services/webhooks/sender.ts \
    server/src/services/email/mailer.ts \
    server/src/api/admin/users.ts \
    server/src/api/labels.ts \
    server/src/api/prices.ts \
    server/src/api/notifications.ts \
    server/src/api/webhooks.ts \
    server/tests/unit/services/price/coingecko.test.ts \
    server/tests/unit/services/telegram/bot.test.ts \
    server/tests/unit/services/push/apns.test.ts \
    server/tests/unit/services/webhooks/sender.test.ts \
    server/tests/unit/services/email/mailer.test.ts; do
    commit_file "$repo_dir" "$safe_path" "// non-wallet-safety change $safe_path" "safe change: $safe_path"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
    assert_exact_output "$output_file" true false
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
    assert_exact_output "$output_file" true true
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "merge_group"
    assert_exact_output "$output_file" true true
    base_sha="$head_sha"
  done

  # Mixed docs + non-wallet-safety UI on PR: vectors run, mutation proofs skipped.
  mkdir -p "$repo_dir/docs" "$repo_dir/src/components"
  printf '# UI doc\n' > "$repo_dir/docs/ui-note.md"
  printf 'export const Badge = () => null;\n' > "$repo_dir/src/components/Badge.tsx"
  git -C "$repo_dir" add docs/ui-note.md src/components/Badge.tsx
  git -C "$repo_dir" commit -qm "docs plus non-wallet-safety component"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" true false
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "push"
  assert_exact_output "$output_file" true true
  base_sha="$head_sha"

  # Wallet-safety critical paths INSIDE allowlisted UI/test prefixes MUST fail closed
  # and run mutation proofs even on pull_request.
  for critical_in_allowlisted_prefix in \
    src/components/send/SendForm.tsx \
    src/components/WalletDetail/Overview.tsx \
    src/components/CreateWallet/Step1.tsx \
    src/components/ImportWallet/ImportStep.tsx \
    src/components/ConnectDevice/ConnectModal.tsx \
    src/components/DeviceDetail/accounts/AccountsList.tsx \
    src/components/AgentManagement/Agents.tsx \
    src/components/qr/QrScanner.tsx \
    src/hooks/send/useSendTransaction.ts \
    src/hooks/qr/useQrScanner.ts \
    src/hooks/useDeviceConnection.ts \
    src/hooks/useHardwareWallet.ts \
    src/contexts/send/SendContext.tsx \
    src/utils/psbtFormat.ts \
    src/utils/validateAddress.ts \
    src/utils/logger.ts \
    src/utils/bufferUtils.ts \
    tests/e2e/wallet-remediation.spec.ts; do
    commit_file "$repo_dir" "$critical_in_allowlisted_prefix" "// critical change" "critical change: $critical_in_allowlisted_prefix"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
    assert_exact_output "$output_file" true true
    base_sha="$head_sha"
  done

  # Mixed non-wallet-safety UI + wallet-safety critical path on PR: fail closed.
  mkdir -p "$repo_dir/src/components/send"
  printf 'export const Chip = () => null;\n' > "$repo_dir/src/components/Chip.tsx"
  printf 'export const FeeStep = () => null;\n' > "$repo_dir/src/components/send/FeeStep.tsx"
  git -C "$repo_dir" add src/components/Chip.tsx src/components/send/FeeStep.tsx
  git -C "$repo_dir" commit -qm "mixed safe UI and send critical component"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
  assert_exact_output "$output_file" true true
  base_sha="$head_sha"

  # Non-allowlisted / unknown paths on PR MUST fail closed to running mutation proofs.
  for fail_closed_path in \
    package.json \
    gateway/package.json \
    llm-egress-proxy/package.json \
    server/src/services/notifications/telemetry.ts \
    server/src/services/notifications/outcomes.ts \
    shared/constants/walletPolicy.ts \
    server/src/services/bitcoin/feePolicy.ts \
    server/src/repositories/walletRepository.ts \
    src/services/api.ts \
    scripts/some-helper.sh \
    .github/workflows/test.yml \
    config/some-config.json \
    docker/frontend/Dockerfile \
    unknown-root-file.txt; do
    commit_file "$repo_dir" "$fail_closed_path" "// fail-closed change" "fail-closed: $fail_closed_path"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file" "pull_request"
    assert_exact_output "$output_file" true true
    base_sha="$head_sha"
  done

  echo "classify-verify-vectors-scope regression checks passed"
}

main "$@"
