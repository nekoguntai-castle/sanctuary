#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CLASSIFIER_SCRIPT="$ROOT_DIR/tests/install/utils/classify-install-scope.sh"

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

create_repo() {
  local repo_dir="$1"

  git init -q "$repo_dir"
  git -C "$repo_dir" config user.name "Codex Test"
  git -C "$repo_dir" config user.email "codex@example.com"
  printf '# Fixture\n' > "$repo_dir/README.md"
  git -C "$repo_dir" add README.md
  git -C "$repo_dir" commit -qm "base"
}

commit_file() {
  local repo_dir="$1"
  local path="$2"
  local content="$3"
  local message="$4"

  mkdir -p "$(dirname "$repo_dir/$path")"
  printf '%s\n' "$content" > "$repo_dir/$path"
  git -C "$repo_dir" add "$path"
  git -C "$repo_dir" commit -qm "$message"
}

run_classifier_for_event() {
  local repo_dir="$1"
  local base_sha="$2"
  local head_sha="$3"
  local output_file="$4"
  local event_name="$5"

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME="$event_name"
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    case "$event_name" in
      pull_request)
        export PR_BASE_SHA="$base_sha"
        export PR_HEAD_SHA="$head_sha"
        ;;
      push)
        export PUSH_BEFORE_SHA="$base_sha"
        ;;
    esac
    bash "$CLASSIFIER_SCRIPT"
  )
}

run_classifier() {
  run_classifier_for_event "$1" "$2" "$3" "$4" push
}

assert_scope() {
  local output_file="$1"
  local should_run="$2"
  local run_unit="$3"
  local run_fresh_install="$4"
  local run_install_script="$5"
  local run_container_health="$6"
  local run_auth_flow="$7"
  local run_upgrade="$8"
  local run_upgrade_baseline="$9"
  local run_upgrade_extended="${10}"
  local run_reuse_stack="${11}"
  local run_ownership_cleanup="${12:-false}"

  assert_exact_output "$output_file" "should_run" "$should_run"
  assert_exact_output "$output_file" "run_unit" "$run_unit"
  assert_exact_output "$output_file" "run_fresh_install" "$run_fresh_install"
  assert_exact_output "$output_file" "run_install_script" "$run_install_script"
  assert_exact_output "$output_file" "run_container_health" "$run_container_health"
  assert_exact_output "$output_file" "run_auth_flow" "$run_auth_flow"
  assert_exact_output "$output_file" "run_upgrade" "$run_upgrade"
  assert_exact_output "$output_file" "run_upgrade_baseline" "$run_upgrade_baseline"
  assert_exact_output "$output_file" "run_upgrade_extended" "$run_upgrade_extended"
  assert_exact_output "$output_file" "run_reuse_stack" "$run_reuse_stack"
  assert_exact_output "$output_file" "run_ownership_cleanup" "$run_ownership_cleanup"
}

assert_release_critical_scope() {
  local output_file="$1"
  assert_scope "$output_file" "true" "true" "true" "true" "true" "true" "true" "true" "true" "true"
}

assert_release_smoke_scope() {
  local output_file="$1"
  assert_scope "$output_file" "true" "true" "true" "true" "true" "true" "false" "false" "false" "true"
  assert_upgrade_selection "$output_file" "" ""
}

assert_upgrade_selection() {
  local output_file="$1"
  local expected_baseline_refs="$2"
  local expected_extended_fixtures="$3"

  assert_exact_output "$output_file" "upgrade_baseline_refs" "$expected_baseline_refs"
  assert_exact_output "$output_file" "upgrade_extended_fixtures" "$expected_extended_fixtures"
}

assert_static_workflow_scope() {
  local output_file="$1"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_exact_output "$output_file" "scope" "workflow-static"
}

assert_unit_only_scope() {
  local output_file="$1"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_exact_output "$output_file" "scope" "unit-only"
  assert_upgrade_selection "$output_file" "" ""
}

workflow_variant() {
  local variant="${1:-base}"
  local permission=read
  local concurrency_group=install-tests
  local run_line='echo unit'

  case "$variant" in
    permission)
      permission=write
      ;;
    concurrency)
      concurrency_group=install-tests-changed
      ;;
    run-change)
      run_line='echo changed'
      ;;
  esac

  cat <<'EOF'
name: Install Tests

EOF

  if [ "$variant" = comment ]; then
    echo '# Workflow-only comment.'
  fi

  cat <<'EOF'
on:
  push:
    branches:
      - main
EOF

  if [ "$variant" = path-filter ]; then
    cat <<'EOF'
    paths:
      - install.sh
EOF
  fi

  if [ "$variant" = blank ]; then
    echo
  fi

  cat <<EOF

permissions:
  contents: $permission

concurrency:
  group: $concurrency_group
  cancel-in-progress: false

jobs:
  unit-tests:
    name: Install Script Unit Tests
    runs-on: ubuntu-latest
    steps:
EOF

  if [ "$variant" = uses ]; then
    echo '      - uses: actions/checkout@v4'
  fi

  cat <<'EOF'
      - name: Run unit tests
        run: |
EOF

  if [ "$variant" = run-comment ]; then
    echo '          # shell comment inside executable run block'
  fi

  echo "          $run_line"
}

commit_workflow_variant() {
  local repo_dir="$1"
  local message="$2"
  local variant="${3:-base}"

  mkdir -p "$repo_dir/.github/workflows"
  workflow_variant "$variant" > "$repo_dir/.github/workflows/install-test.yml"
  git -C "$repo_dir" add .github/workflows/install-test.yml
  git -C "$repo_dir" commit -qm "$message"
}

main() {
  local temp_dir repo_dir output_file base_sha head_sha

  unset GITHUB_REF GITHUB_EVENT_NAME GITHUB_SHA \
    WORKFLOW_INPUT_TEST_SUITE WORKFLOW_INPUT_UPGRADE_FIXTURE WORKFLOW_INPUT_UPGRADE_SOURCE_REF \
    PR_BASE_SHA PR_HEAD_SHA

  temp_dir="$(mktemp -d)"
  trap 'rm -rf "'"$temp_dir"'"' EXIT
  repo_dir="$temp_dir/repo"
  output_file="$temp_dir/output"

  create_repo "$repo_dir"
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  commit_file "$repo_dir" "docs/install.md" "# docs" "irrelevant docs"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "false" "false" "false" "false" "false" "false" "false" "false" "false" "false"

  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/README.md" "# install docs" "install docs"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "false" "false" "false" "false" "false" "false" "false" "false" "false" "false"

  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/utils/README.md" "# utility docs" "install utility docs"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "false" "false" "false" "false" "false" "false" "false" "false" "false" "false"

  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/utils/classify-install-workflow-diff.sh" "#!/usr/bin/env bash" "workflow diff helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"

  for unit_dependency_path in \
    "scripts/ci/run-install-unit-tests.sh" \
    "scripts/ci/retry-command.sh" \
    ".github/actions/setup-node-toolchain/action.yml" \
    "tests/ci/lib/package.json" \
    "tests/ci/check-workflow-composition.test.sh"; do
    base_sha="$head_sha"
    commit_file "$repo_dir" "$unit_dependency_path" "# unit dependency" "unit dependency: $unit_dependency_path"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
    assert_unit_only_scope "$output_file"
  done

  base_sha="$head_sha"
  commit_file "$repo_dir" "start.sh" "#!/usr/bin/env bash" "runtime entrypoint"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "true" "true" "false" "false" "false" "true"
  assert_exact_output "$output_file" "scope" "runtime-entrypoint"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ops/migrate-grafana-password.sh" "#!/usr/bin/env bash" "Grafana migration payload"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""
  assert_exact_output "$output_file" "scope" "grafana-migration"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ops/run-grafana-password-migration.sh" "#!/usr/bin/env bash" "Grafana migration coordinator"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""
  assert_exact_output "$output_file" "scope" "grafana-migration"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ops/grafana-quiescence-records.sh" "#!/usr/bin/env bash" "Grafana control records"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""
  assert_exact_output "$output_file" "scope" "grafana-migration"

  base_sha="$head_sha"
  commit_file "$repo_dir" "install.sh" "#!/usr/bin/env bash" "installer"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "true" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""
  # install.sh is also the release surface from issue #1020 item 1: on a PR
  # it now additionally enables install-stack-smoke (run_reuse_stack +
  # run_container_health) and the upgrade baseline core lane (one source
  # ref), on top of staying deferred for fresh install/install script E2E.
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_scope "$output_file" "true" "true" "false" "false" "true" "false" "true" "true" "false" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "scope" "installer,upgrade-deferred,docker-e2e-deferred,release-surface-pr-smoke"

  # Installer helper scripts invoked by the entrypoints: editing one must pick
  # the installer arm (not fall through to scope=none).
  for installer_helper in \
    "scripts/reconcile-postgres-password.sh" \
    "uninstall.sh" \
    "scripts/secrets/migrate-runtime-secrets.sh" \
    "scripts/lib/is-main-module.mjs"; do
    base_sha="$head_sha"
    commit_file "$repo_dir" "$installer_helper" "#!/usr/bin/env bash" "installer helper: $installer_helper"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
    assert_scope "$output_file" "true" "true" "false" "true" "false" "false" "false" "false" "false" "false"
    assert_exact_output "$output_file" "scope" "installer,upgrade-deferred"
  done

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/offline/apply-bundle.sh" "#!/usr/bin/env bash" "offline bundle"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "true" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ci/with-runner-lock.sh" "#!/usr/bin/env bash" "install CI helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ci/wait-for-docker.sh" "#!/usr/bin/env bash" "docker readiness helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ci/subject-budget.mjs" "// Shared job deadline" "subject budget helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ci/run-extended-upgrade-fixtures.sh" "#!/usr/bin/env bash" "upgrade fixture helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""

  base_sha="$head_sha"
  commit_file "$repo_dir" "docker-compose.yml" "services: {}" "compose"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "true" "false" "false" "false" "false" "true"
  # docker-compose.yml is also the release surface from issue #1020 item 1: on
  # a PR it additionally enables install-stack-smoke and the upgrade baseline
  # core lane, same as install.sh above.
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_scope "$output_file" "true" "true" "false" "false" "true" "false" "true" "true" "false" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "scope" "compose-docker,docker-e2e-deferred,release-surface-pr-smoke"

  base_sha="$head_sha"
  commit_file "$repo_dir" "docker/compose/monitoring.yml" "services: {}" "compose overlay"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "true" "false" "false" "false" "false" "true"

  base_sha="$head_sha"
  commit_file "$repo_dir" "docker/grafana-migration/Dockerfile" "FROM scratch" "Grafana migration image"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "true" "false" "false" "false" "false" "true"

  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/e2e/auth-flow.test.sh" "echo auth" "auth"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "false" "true" "false" "false" "false" "true"
  # tests/install/e2e/auth-flow.test.sh is not an upgrade-harness path (the
  # narrower enable_pr_upgrade_baseline_for_harness_changes rule does not fire
  # for it), but it IS under tests/install/** -- the release surface from
  # issue #1020 item 1 -- so the broader enable_pr_release_surface_smoke rule
  # runs the baseline upgrade lane and install-stack-smoke on this PR anyway.
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "run_container_health" "true"
  assert_exact_output "$output_file" "run_reuse_stack" "true"
  assert_exact_output "$output_file" "run_auth_flow" "false"

  # install-script.test.sh exercises only the installer lane and is not an
  # upgrade-harness path either, but the same release-surface rule applies:
  # it is under tests/install/**, so a PR touching it also runs the baseline
  # upgrade lane and install-stack-smoke (#1020 item 1). This no longer
  # demonstrates isolation from the upgrade runner -- it demonstrates that the
  # release-surface carve-out, not file adjacency to the upgrade harness, is
  # what enables it.
  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/e2e/install-script.test.sh" "echo install script" "install script test"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "run_container_health" "true"
  assert_exact_output "$output_file" "run_reuse_stack" "true"
  assert_exact_output "$output_file" "run_install_script" "false"

  # A change that enables the upgrade scope without touching the upgrade
  # harness or the release surface must keep deferring on a PR -- the harness
  # carve-out is for PRs that change the thing under test, not every PR that
  # happens to enable upgrade, and server/prisma/* is neither an
  # upgrade-harness path nor a release-surface path (#1020 item 1).
  base_sha="$head_sha"
  commit_file "$repo_dir" "server/prisma/20260601000000_example/migration.sql" "select 1;" "another migration"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "false"
  assert_upgrade_selection "$output_file" "" ""
  assert_exact_output "$output_file" "run_reuse_stack" "false"

  base_sha="$head_sha"
  commit_file "$repo_dir" "server/prisma/schema.prisma" "datasource db {}" "migration"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""

  # The migration entrypoint (server/Dockerfile CMD, compose `migrate` service)
  # runs on every install and upgrade, so it carries the Prisma migration scope.
  base_sha="$head_sha"
  commit_file "$repo_dir" "server/scripts/migrate.sh" "#!/bin/sh" "migration entrypoint"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""

  # The assertion-tracking runner is sourced by helpers.sh and the install
  # suites, so it routes exactly like the shared helpers.
  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/utils/assertion-tracking.sh" "# tracking" "assertion tracking runner"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "true" "true" "true" "false" "false" "false" "true"
  case ",$(sed -n 's/^scope=//p' "$output_file")," in
    *,install-helpers,*) ;;
    *) fail "expected install-helpers in scope for tests/install/utils/assertion-tracking.sh" ;;
  esac

  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/e2e/upgrade-install.test.sh" "echo upgrade" "upgrade harness"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""

  # A rename away from the upgrade-spec naming convention still removes the
  # old harness path. Classification must inspect both sides of the rename so
  # the deletion cannot bypass the bounded PR baseline.
  base_sha="$head_sha"
  git -C "$repo_dir" mv \
    "tests/install/e2e/upgrade-install.test.sh" \
    "tests/install/e2e/renamed-install.test.sh"
  git -C "$repo_dir" commit -qm "rename upgrade harness"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""

  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/fixtures/upgrade/browser-origin-ip.sh" "echo fixture" "upgrade fixture file"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""

  # A pull request that changes the upgrade harness runs the baseline lane.
  #
  # defer_automatic_upgrade_e2e used to drop the upgrade scope on every event, so
  # the lanes were reachable only from a release tag or a manual dispatch: #723
  # changed tests/install/utils/upgrade-* and went green on all three required
  # checks without executing any of it. The lane is bounded -- baseline only, one
  # source ref -- so the release gate stays the exhaustive run.
  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/utils/upgrade-staleness.sh" "echo staleness" "upgrade harness helper"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  # It is also under tests/install/** -- the release surface from issue #1020
  # item 1 -- so run_container_health and run_reuse_stack come from
  # enable_pr_release_surface_smoke, on top of the harness carve-out enabling
  # the upgrade baseline lane.
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_scope "$output_file" "true" "true" "false" "false" "true" "false" "true" "true" "false" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""

  # The same change on a push still defers: the carve-out is pull-request only.
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "false" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""

  # install.sh is release surface (#1020 item 1), so a second, independent PR
  # touching it again enables the upgrade baseline lane through that carve-out
  # -- confirming the earlier install.sh assertion (line ~311 above) is not an
  # artifact of this particular diff.
  base_sha="$head_sha"
  commit_file "$repo_dir" "install.sh" "#!/usr/bin/env bash\n# installer revisited" "installer touched again"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_exact_output "$output_file" "run_reuse_stack" "true"

  # A PR that changes the classifier itself qualifies. This one caught a real
  # gap: the first cut keyed only on tests/install/utils/upgrade-*, so #737 --
  # the change that introduced this whole carve-out -- did not trigger its own
  # rule and its Upgrade Baseline was skipped. The classifier is a shared
  # upgrade-harness helper; unrelated e2e specs are not.
  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/utils/classify-install-scope.sh" "echo classifier" "classifier change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  # It is also under tests/install/** (release surface, #1020 item 1).
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "run_reuse_stack" "true"
  assert_exact_output "$output_file" "run_container_health" "true"

  # tests/install/unit/* stays excluded from the narrower upgrade-harness
  # carve-out (self-contained, cannot alter the upgrade lane's behavior), but
  # it IS inside tests/install/** -- the coarser release-surface carve-out
  # from issue #1020 item 1, matching release-candidate.yml's pull_request
  # path filter, which does not sub-scope by file within that tree either. A
  # PR touching a unit test file now also runs install-stack-smoke and the
  # upgrade baseline lane.
  base_sha="$head_sha"
  commit_file "$repo_dir" "tests/install/unit/upgrade-staleness.test.sh" "echo unit" "unit-only change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_exact_output "$output_file" "run_upgrade_baseline" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "run_reuse_stack" "true"

  base_sha="$head_sha"
  commit_file "$repo_dir" "scripts/ownership/cleanup-fixture.mjs" "export {};" "ownership cleanup change"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  # scripts/ownership/* is also release surface (#1020 item 1): on top of
  # run_ownership_cleanup, this PR now also gets install-stack-smoke and the
  # upgrade baseline core lane.
  assert_scope "$output_file" "true" "true" "false" "false" "true" "false" \
    "true" "true" "false" "true" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "scope" "ownership-cleanup,release-surface-pr-smoke"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow base" base
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"

  commit_workflow_variant "$repo_dir" "install workflow comment" comment
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_static_workflow_scope "$output_file"
  assert_exact_output "$output_file" "reason" "Install workflow static-only change"

  # .github/workflows/install-test.yml is also release surface (#1020 item
  # 1): even a static (comment-only) change to the workflow file now also
  # enables install-stack-smoke and the upgrade baseline lane on a PR, on top
  # of the workflow-diff classifier's own static-only unit scope.
  run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
  assert_scope "$output_file" "true" "true" "false" "false" "true" "false" "true" "true" "false" "true"
  assert_upgrade_selection "$output_file" "latest-stable" ""
  assert_exact_output "$output_file" "scope" "workflow-static,release-surface-pr-smoke"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow blank line" blank
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_static_workflow_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow run-block comment" run-comment
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow run block" run-change
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow uses" uses
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow permissions" permission
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow concurrency" concurrency
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow path filter" path-filter
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  git -C "$repo_dir" rm -q .github/workflows/install-test.yml
  git -C "$repo_dir" commit -qm "delete install workflow"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_release_smoke_scope "$output_file"

  base_sha="$head_sha"
  commit_workflow_variant "$repo_dir" "install workflow reset base" base
  base_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  commit_workflow_variant "$repo_dir" "install workflow static again" comment
  commit_file "$repo_dir" "server/prisma/20260513000000_example/migration.sql" "select 1;" "migration plus workflow"
  head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
  run_classifier "$repo_dir" "$base_sha" "$head_sha" "$output_file"
  assert_scope "$output_file" "true" "true" "true" "false" "false" "false" "false" "false" "false" "false"
  assert_upgrade_selection "$output_file" "" ""

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME=workflow_dispatch
    export WORKFLOW_INPUT_TEST_SUITE=all
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
  assert_scope "$output_file" "true" "true" "true" "true" "true" "true" "true" "true" "true" "true"
  assert_upgrade_selection "$output_file" \
    "latest-stable,n-2" \
    "browser-origin-ip,legacy-runtime-env,notification-delivery,optional-profiles"

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME=workflow_dispatch
    export WORKFLOW_INPUT_TEST_SUITE=upgrade
    export WORKFLOW_INPUT_UPGRADE_FIXTURE=baseline
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
  assert_scope "$output_file" "true" "false" "false" "false" "false" "false" "true" "true" "false" "false"
  assert_upgrade_selection "$output_file" "latest-stable,n-2" ""

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME=workflow_dispatch
    export WORKFLOW_INPUT_TEST_SUITE=upgrade
    export WORKFLOW_INPUT_UPGRADE_FIXTURE=optional-profiles
    export WORKFLOW_INPUT_UPGRADE_SOURCE_REF=release/v0.8.39
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
  assert_scope "$output_file" "true" "false" "false" "false" "false" "false" "true" "true" "true" "false"
  assert_upgrade_selection "$output_file" "release/v0.8.39" "optional-profiles"

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME=workflow_dispatch
    export WORKFLOW_INPUT_TEST_SUITE=upgrade
    export WORKFLOW_INPUT_UPGRADE_FIXTURE=not-a-fixture
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    if bash "$CLASSIFIER_SCRIPT"; then
      fail "invalid manual upgrade fixture should fail classification"
    fi
  )

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME=push
    export GITHUB_REF=refs/tags/v0.9.0
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
  assert_exact_output "$output_file" "is_release" "true"
  assert_exact_output "$output_file" "test_suite" "release-critical"
  assert_release_critical_scope "$output_file"
  assert_upgrade_selection "$output_file" \
    "latest-stable,n-2" \
    "browser-origin-ip,legacy-runtime-env,notification-delivery,optional-profiles"

  : > "$output_file"
  (
    cd "$repo_dir"
    export EVENT_NAME=schedule
    export GITHUB_OUTPUT="$output_file"
    export WORKFLOW_SHA="$head_sha"
    bash "$CLASSIFIER_SCRIPT"
  )
  assert_exact_output "$output_file" "test_suite" "unit"
  assert_unit_only_scope "$output_file"

  # --- #1020 item 1: release-surface PR smoke coverage, remaining paths -----
  # Representative members of the narrowed release surface not already exercised
  # above (exact install/release CI scripts, actions, workflows, Dockerfiles,
  # docker/compose/* on a PR), plus negative controls confirming unrelated CI
  # scripts/workflows/actions do not pick up the carve-out.
  for release_surface_path in \
    "scripts/ci/aggregate-runner-locks.sh" \
    "scripts/ci/forgejo-report-api.sh" \
    "scripts/ci/observe-runtime-image-cves.sh" \
    "scripts/ci/run-compose-e2e-subject.sh" \
    "scripts/ci/run-install-e2e-isolated-subject.sh" \
    "scripts/ci/run-upgrade-baseline-isolated-subject.sh" \
    "scripts/ownership/future-owner-driver.mjs" \
    "tests/install/e2e/future-install-flow.test.sh" \
    ".github/actions/upload-artifact/action.yml" \
    ".github/actions/verify-cleanup-receipt/action.yml" \
    ".github/actions/upload-cleanup-evidence/action.yml" \
    "Dockerfile" \
    "server/Dockerfile" \
    "gateway/Dockerfile" \
    "docker/nested/Dockerfile" \
    "future-component/nested/Dockerfile" \
    "docker-compose.production.yml" \
    "scripts/setup.sh" \
    "scripts/reconcile-postgres-password.sh" \
    "scripts/create-upgrade-backup.sh" \
    "uninstall.sh" \
    "scripts/secrets/migrate-runtime-secrets.sh" \
    "scripts/lib/is-main-module.mjs" \
    "docker/frontend/Dockerfile" \
    "docker/compose/tor.yml" \
    "docker/compose/future-overlay.yml" \
    "start.sh" \
    "install.sh" \
    "server/scripts/migrate.sh"; do
    base_sha="$head_sha"
    commit_file "$repo_dir" "$release_surface_path" "# release surface fixture" "release surface: $release_surface_path"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    assert_exact_output "$output_file" "run_reuse_stack" "true"
    assert_exact_output "$output_file" "run_container_health" "true"
    assert_exact_output "$output_file" "run_upgrade_baseline" "true"
    assert_upgrade_selection "$output_file" "latest-stable" ""
    case ",$(sed -n 's/^scope=//p' "$output_file")," in
      *,release-surface-pr-smoke,*) ;;
      *) fail "expected release-surface-pr-smoke in scope for $release_surface_path" ;;
    esac
  done

  # PRs touching unrelated files (including non-install CI scripts, other
  # workflows, and non-install composite actions) must not pick up the
  # release-surface smoke carve-out.
  for unrelated_path in \
    "scripts/perf/unrelated-benchmark.mjs" \
    "scripts/ci/browser-e2e-groups.sh" \
    "scripts/ci/frontend-coverage-shards.sh" \
    "scripts/ci/wallet-sync-replay-image.sh" \
    ".github/workflows/release-candidate.yml" \
    ".github/workflows/test.yml" \
    ".github/actions/setup-go-toolchain/action.yml"; do
    base_sha="$head_sha"
    commit_file "$repo_dir" "$unrelated_path" "# unrelated fixture" "unrelated: $unrelated_path"
    head_sha="$(git -C "$repo_dir" rev-parse HEAD)"
    run_classifier_for_event "$repo_dir" "$base_sha" "$head_sha" "$output_file" pull_request
    assert_exact_output "$output_file" "run_reuse_stack" "false"
    assert_exact_output "$output_file" "run_upgrade_baseline" "false"
    case ",$(sed -n 's/^scope=//p' "$output_file")," in
      *,release-surface-pr-smoke,*) fail "unexpected release-surface-pr-smoke in scope for $unrelated_path" ;;
      *) ;;
    esac
  done

  # Keep the actual parsed outer workflow filters aligned with the paths that
  # the classifier accepts. This prevents the classifier's promised bounded
  # stack-smoke and latest-stable baseline lanes from being skipped entirely.
  node "$ROOT_DIR/tests/install/unit/install-workflow-trigger-contract.test.mjs"

  echo "install scope classifier regression checks passed"
}

main "$@"
