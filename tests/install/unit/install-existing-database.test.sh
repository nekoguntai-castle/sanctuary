#!/usr/bin/env bash
# Regression: install.sh decides whether to take a pre-upgrade backup by asking
# whether this installation has a database volume.
#
# It used to grep `docker volume ls` for any name containing "postgres_data",
# so another application's volume on the same host counted. The upgrade then
# demanded --yes and ran the backup helper against a database that is not
# there. The check must look at this Compose project's volume only, and must
# say so when it sets other projects' volumes aside.
#
# has_existing_database is extracted from install.sh and run against a fake
# docker that implements `volume ls` label and name filters.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
INSTALL_SCRIPT="$PROJECT_ROOT/install.sh"
TEST_ROOT="$(mktemp -d)"

cleanup() {
  find "$TEST_ROOT" -depth -type f -delete
  find "$TEST_ROOT" -depth -type d -empty -delete
}
trap cleanup EXIT

PASS=0
FAIL=0
FAILURES=()

ok()  { PASS=$((PASS + 1)); echo "PASS: $1"; }
bad() { FAIL=$((FAIL + 1)); FAILURES+=("$1"); echo "FAIL: $1" >&2; }

# FIXTURE_VOLUMES holds one "name project volume-key" line per volume; "-"
# stands for a missing Compose label.
mkdir -p "$TEST_ROOT/bin"
cat > "$TEST_ROOT/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
[ "${FIXTURE_DOCKER_DOWN:-false}" = true ] && exit 1
[ "${1:-}" = volume ] && [ "${2:-}" = ls ] || exit 0
shift 2
want_project="" want_volume="" want_name=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --filter)
      case "$2" in
        label=com.docker.compose.project=*) want_project="${2#label=com.docker.compose.project=}" ;;
        label=com.docker.compose.volume=*) want_volume="${2#label=com.docker.compose.volume=}" ;;
        name=*) want_name="${2#name=}" ;;
      esac
      shift 2 ;;
    *) shift ;;
  esac
done
while read -r name project volume; do
  [ -n "$name" ] || continue
  [ -z "$want_project" ] || [ "$project" = "$want_project" ] || continue
  [ -z "$want_volume" ] || [ "$volume" = "$want_volume" ] || continue
  [ -z "$want_name" ] || [[ "$name" =~ $want_name ]] || continue
  printf '%s\n' "$name"
done <<< "${FIXTURE_VOLUMES:-}"
DOCKER
chmod +x "$TEST_ROOT/bin/docker"

function_source="$(awk '/^has_existing_database\(\) *\{/ { printing=1 } printing { print } printing && /^}$/ { exit }' "$INSTALL_SCRIPT")"
if [ -z "$function_source" ]; then
  echo "FAIL: has_existing_database not found in install.sh" >&2
  exit 1
fi

# check <label> <expected: yes|no> <project> <volumes>; stderr lands in $TEST_ROOT/stderr
check() {
  local label="$1" expected="$2" project="$3" volumes="$4" actual=no
  if (
    PATH="$TEST_ROOT/bin:$PATH"
    export FIXTURE_VOLUMES="$volumes"
    YELLOW="" NC=""
    SANCTUARY_PROJECT="$project"
    eval "$function_source"
    has_existing_database
  ) 2> "$TEST_ROOT/stderr"; then
    actual=yes
  fi
  if [ "$actual" = "$expected" ]; then
    ok "$label"
  else
    bad "$label (expected $expected, got $actual)"
  fi
}

check "this project's Compose volume counts" yes sanctuary \
  "sanctuary_postgres_data sanctuary postgres_data"

check "a custom project's Compose volume counts for that project" yes wallet-prod \
  "wallet-prod_postgres_data wallet-prod postgres_data"

check "an unlabelled volume with this project's exact name counts" yes sanctuary \
  "sanctuary_postgres_data - -"

check "no volumes at all means no database" no sanctuary ""

check "another application's postgres_data volume does not count" no sanctuary \
  "nextcloud_postgres_data nextcloud postgres_data"
if grep -q "nextcloud_postgres_data" "$TEST_ROOT/stderr" && grep -q "sanctuary" "$TEST_ROOT/stderr"; then
  ok "the volume that was set aside is named, with the project that was checked"
else
  bad "setting another project's volume aside must be reported"
  sed 's/^/    /' "$TEST_ROOT/stderr" >&2
fi

check "a longer name that merely contains this project's volume name does not count" no sanctuary \
  "old-sanctuary_postgres_data_copy - -"

check "another Sanctuary project does not count for this one" no sanctuary \
  "sanctuary-canary_postgres_data sanctuary-canary postgres_data"

check "this project's volume counts beside another project's" yes sanctuary \
  "nextcloud_postgres_data nextcloud postgres_data
sanctuary_postgres_data sanctuary postgres_data"
if [ -s "$TEST_ROOT/stderr" ]; then
  bad "no notice is expected when this project's database exists"
else
  ok "no notice when this project's database exists"
fi

if (
  PATH="$TEST_ROOT/bin:$PATH"
  export FIXTURE_DOCKER_DOWN=true
  YELLOW="" NC=""
  SANCTUARY_PROJECT=sanctuary
  eval "$function_source"
  has_existing_database
) 2>/dev/null; then
  bad "an unreachable Docker must not report a database"
else
  ok "an unreachable Docker reports no database, as before"
fi

echo ""
echo "install-existing-database: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf '  - %s\n' "${FAILURES[@]}" >&2
  exit 1
fi
