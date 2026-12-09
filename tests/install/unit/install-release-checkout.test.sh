#!/usr/bin/env bash
# Regression: install.sh must not finish an install or upgrade on a different
# commit than the release it announced.
#
# The online path printed "New version: <tag>", ran `git checkout <tag>
# 2>/dev/null`, and on failure printed one yellow line and carried on into
# setup.sh with `--force --upgrade`. A local edit that the checkout would
# overwrite, or a tag that never arrived, therefore produced a rebuilt stack on
# the old code and the usual "Sanctuary is running" banner.
#
# The installer runs here against real git repositories in a temp directory.
# Only the network verbs (fetch, remote, clone, ls-remote) are faked.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
INSTALL_SCRIPT="$PROJECT_ROOT/install.sh"
TEST_ROOT="$(mktemp -d)"

cleanup() {
  find "$TEST_ROOT" -depth \( -type f -o -type l \) -delete
  find "$TEST_ROOT" -depth -type d -empty -delete
}
trap cleanup EXIT

PASS=0
FAIL=0
FAILURES=()

ok()  { PASS=$((PASS + 1)); echo "PASS: $1"; }
bad() { FAIL=$((FAIL + 1)); FAILURES+=("$1"); echo "FAIL: $1" >&2; }

REAL_GIT="$(command -v git)"
export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

# A repository with two releases. scripts/setup.sh records the version it ran
# from, so a test can tell whether setup ran and on which commit.
make_origin() {
  local origin="$1"
  mkdir -p "$origin/scripts"
  "$REAL_GIT" -C "$origin" init -q -b main
  cat > "$origin/scripts/setup.sh" <<'SETUP'
#!/usr/bin/env bash
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
cat VERSION > "$FIXTURE_SETUP_MARKER"
SETUP
  chmod +x "$origin/scripts/setup.sh"
  echo v1.0.0 > "$origin/VERSION"
  "$REAL_GIT" -C "$origin" add -A
  "$REAL_GIT" -C "$origin" commit -q -m v1.0.0
  "$REAL_GIT" -C "$origin" tag v1.0.0
  echo v2.0.0 > "$origin/VERSION"
  "$REAL_GIT" -C "$origin" commit -q -am v2.0.0
  "$REAL_GIT" -C "$origin" tag v2.0.0
}

make_fakebin() {
  local fakebin="$1"
  mkdir -p "$fakebin"
  cat > "$fakebin/git" <<'GIT'
#!/usr/bin/env bash
# Network verbs are faked; everything else is real git.
case "${1:-}" in
  fetch|remote|ls-remote) exit 0 ;;
  clone) exec "$FIXTURE_REAL_GIT" clone -q "$FIXTURE_ORIGIN" "$3" ;;
esac
exec "$FIXTURE_REAL_GIT" "$@"
GIT
  cat > "$fakebin/curl" <<'CURL'
#!/usr/bin/env bash
printf '{"tag_name":"%s"}\n' "$FIXTURE_LATEST_RELEASE"
CURL
  cat > "$fakebin/docker" <<'DOCKER'
#!/usr/bin/env bash
exit 0
DOCKER
  chmod +x "$fakebin/git" "$fakebin/curl" "$fakebin/docker"
}

# run_installer <case-dir> <latest-release>; output lands in <case-dir>/output.log
run_installer() {
  local case_dir="$1" latest="$2"
  mkdir -p "$case_dir/home" "$case_dir/run"
  (
    cd "$case_dir/run" || exit 1
    PATH="$case_dir/fakebin:$PATH" \
      HOME="$case_dir/home" \
      FIXTURE_REAL_GIT="$REAL_GIT" \
      FIXTURE_ORIGIN="$case_dir/origin" \
      FIXTURE_LATEST_RELEASE="$latest" \
      FIXTURE_SETUP_MARKER="$case_dir/setup-ran" \
      SANCTUARY_DIR="$case_dir/install" \
      SANCTUARY_ASSUME_YES=true \
      SANCTUARY_SKIP_UPGRADE_BACKUP=true \
      SANCTUARY_ENV_FILE="$case_dir/runtime/sanctuary.env" \
      SANCTUARY_RUNTIME_DIR="$case_dir/runtime" \
      SANCTUARY_ALLOW_TEST_PROJECT_LOCK_ROOT=true \
      SANCTUARY_TEST_PROJECT_LOCK_ROOT="$case_dir/project-locks" \
      bash "$INSTALL_SCRIPT" > "$case_dir/output.log" 2>&1
  )
}

# prepare_case <name> -> sets CASE_DIR with an origin and a v1.0.0 installation
prepare_case() {
  CASE_DIR="$TEST_ROOT/$1"
  mkdir -p "$CASE_DIR"
  make_origin "$CASE_DIR/origin"
  make_fakebin "$CASE_DIR/fakebin"
}

install_existing_v1() {
  "$REAL_GIT" clone -q "$CASE_DIR/origin" "$CASE_DIR/install"
  "$REAL_GIT" -C "$CASE_DIR/install" checkout -q v1.0.0
}

installed_version() {
  "$REAL_GIT" -C "$CASE_DIR/install" describe --tags 2>/dev/null
}

expect_refused() {
  local label="$1" status="$2"
  shift 2
  local output needle
  output="$(cat "$CASE_DIR/output.log")"
  if [ "$status" -eq 0 ]; then
    bad "$label: installer exited 0"
    sed 's/^/    /' "$CASE_DIR/output.log" >&2
    return
  fi
  ok "$label: installer exits non-zero ($status)"
  if [ -e "$CASE_DIR/setup-ran" ]; then
    bad "$label: setup.sh ran on $(cat "$CASE_DIR/setup-ran") after the failed checkout"
  else
    ok "$label: setup.sh did not run"
  fi
  for needle in "$@"; do
    if [[ "$output" == *"$needle"* ]]; then
      ok "$label: output names '$needle'"
    else
      bad "$label: output does not name '$needle'"
      sed 's/^/    /' "$CASE_DIR/output.log" >&2
    fi
  done
}

# ----- 1. a clean upgrade still checks out the release and runs setup ------
prepare_case clean-upgrade
install_existing_v1
run_installer "$CASE_DIR" v2.0.0
status=$?
if [ "$status" -eq 0 ] && [ "$(cat "$CASE_DIR/setup-ran" 2>/dev/null)" = v2.0.0 ] \
    && [ "$(installed_version)" = v2.0.0 ]; then
  ok "clean upgrade: checks out v2.0.0 and runs its setup.sh"
else
  bad "clean upgrade: expected setup on v2.0.0 (exit $status, setup '$(cat "$CASE_DIR/setup-ran" 2>/dev/null)')"
  sed 's/^/    /' "$CASE_DIR/output.log" >&2
fi

# ----- 2. a local edit the checkout would overwrite stops the upgrade ------
prepare_case dirty-tree
install_existing_v1
echo locally-edited > "$CASE_DIR/install/VERSION"
run_installer "$CASE_DIR" v2.0.0
expect_refused "dirty tree" "$?" "v2.0.0" "v1.0.0" "local changes" "VERSION"
if [ "$(cat "$CASE_DIR/install/VERSION")" = locally-edited ]; then
  ok "dirty tree: the local edit is left untouched"
else
  bad "dirty tree: the local edit was overwritten"
fi

# ----- 3. a release tag that never arrived stops the upgrade ---------------
prepare_case missing-tag
install_existing_v1
run_installer "$CASE_DIR" v3.0.0
expect_refused "missing tag" "$?" "v3.0.0" "v1.0.0" "does not exist in"

# ----- 4. a fresh clone without the release tag does not install main ------
prepare_case fresh-clone-missing-tag
run_installer "$CASE_DIR" v3.0.0
expect_refused "fresh clone, missing tag" "$?" "v3.0.0" "does not exist in"

# ----- 5. a fresh clone still checks out the release and runs setup --------
prepare_case fresh-clone
run_installer "$CASE_DIR" v1.0.0
status=$?
if [ "$status" -eq 0 ] && [ "$(cat "$CASE_DIR/setup-ran" 2>/dev/null)" = v1.0.0 ]; then
  ok "fresh clone: checks out v1.0.0 and runs its setup.sh"
else
  bad "fresh clone: expected setup on v1.0.0 (exit $status, setup '$(cat "$CASE_DIR/setup-ran" 2>/dev/null)')"
  sed 's/^/    /' "$CASE_DIR/output.log" >&2
fi

echo ""
echo "install-release-checkout: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf '  - %s\n' "${FAILURES[@]}" >&2
  exit 1
fi
