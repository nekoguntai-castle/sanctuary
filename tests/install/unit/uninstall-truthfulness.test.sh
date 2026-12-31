#!/usr/bin/env bash
# Regression: uninstall.sh must say exactly what it removes and what it leaves.
#
# The --delete-data banner promised to delete "Your .env file with secrets" and
# "SSL certificates". The script removed only the legacy copies inside the
# checkout. The runtime directory (env file with the encryption key, TLS key,
# ownership store, label overlay, pre-upgrade backups) stayed on disk and was
# not mentioned, and the in-app backups and the Tor onion key, which do go with
# the volumes, were not mentioned either.
#
# uninstall.sh runs here from a copy in a temp checkout, with a temp HOME and
# runtime directory. The real producer hooks resolve the env file; the Compose
# wrapper is a stub that records its arguments, so no container tool runs.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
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

LEGACY_ENV=".env"
LEGACY_LOCAL_ENV=".env.local"

# make_case <name>: a temp checkout with uninstall.sh, the real producer hooks
# and a stub Compose wrapper, plus a populated runtime directory.
make_case() {
  CASE_DIR="$TEST_ROOT/$1"
  CHECKOUT="$CASE_DIR/checkout"
  RUNTIME="$CASE_DIR/home/.config/sanctuary"
  COMPOSE_LOG="$CASE_DIR/compose.log"
  mkdir -p "$CHECKOUT/scripts/ownership" "$CHECKOUT/scripts/ci" "$CHECKOUT/config" \
    "$CHECKOUT/docker/nginx/ssl" "$RUNTIME/ssl" "$RUNTIME/ownership/deployments/deploy-sanctuary" \
    "$RUNTIME/recovery" "$RUNTIME/backups/offline-upgrades/20260101-v1"
  install -m 0755 "$PROJECT_ROOT/uninstall.sh" "$CHECKOUT/uninstall.sh"
  install -m 0644 "$PROJECT_ROOT/scripts/ownership/producer-hooks.sh" "$CHECKOUT/scripts/ownership/"
  install -m 0644 "$PROJECT_ROOT/scripts/ownership/compose-image-registration.sh" "$CHECKOUT/scripts/ownership/"
  install -m 0644 "$PROJECT_ROOT/scripts/ci/provider-context.sh" "$CHECKOUT/scripts/ci/"
  install -m 0644 "$PROJECT_ROOT/config/container-image-lock.json" "$CHECKOUT/config/"
  install -m 0644 "$PROJECT_ROOT/package.json" "$CHECKOUT/package.json"
  cat > "$CHECKOUT/scripts/ownership/run-operator-compose.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FIXTURE_COMPOSE_LOG"
exit "${FIXTURE_COMPOSE_STATUS:-0}"
STUB
  chmod +x "$CHECKOUT/scripts/ownership/run-operator-compose.sh"

  printf 'ENCRYPTION_KEY=fixture-key\n' > "$RUNTIME/sanctuary.env"
  printf 'cert\n' > "$RUNTIME/ssl/fullchain.pem"
  printf 'key\n' > "$RUNTIME/ssl/privkey.pem"
  printf '{}\n' > "$RUNTIME/ownership/deployments/deploy-sanctuary/active-revision.json"
  printf 'volumes: {}\n' > "$RUNTIME/compose-resource-labels.sanctuary.yml"
  printf 'archive\n' > "$RUNTIME/backups/offline-upgrades/20260101-v1/backup.tar.gz"
  : > "$COMPOSE_LOG"
}

runtime_state_files() {
  printf '%s\n' \
    "$RUNTIME/sanctuary.env" \
    "$RUNTIME/ssl/fullchain.pem" \
    "$RUNTIME/ssl/privkey.pem" \
    "$RUNTIME/ownership/deployments/deploy-sanctuary/active-revision.json" \
    "$RUNTIME/compose-resource-labels.sanctuary.yml" \
    "$RUNTIME/backups/offline-upgrades/20260101-v1/backup.tar.gz"
}

# The paths the output must name for the operator.
runtime_state_listing() {
  printf '%s\n' \
    "$RUNTIME/sanctuary.env" \
    "$RUNTIME/ssl/" \
    "$RUNTIME/ownership/" \
    "$RUNTIME/recovery/" \
    "$RUNTIME/compose-resource-labels.sanctuary.yml" \
    "$RUNTIME/backups/"
}

# run_uninstall <args...>; output in $CASE_DIR/output.log, status returned
run_uninstall() {
  env -i PATH="$PATH" HOME="$CASE_DIR/home" \
    FIXTURE_COMPOSE_LOG="$COMPOSE_LOG" \
    FIXTURE_COMPOSE_STATUS="${FIXTURE_COMPOSE_STATUS:-0}" \
    SANCTUARY_COMMIT=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    SANCTUARY_RELEASE=v0.0.0-fixture \
    SANCTUARY_CLEANUP_CREATED_AT=2026-01-01T00:00:00.000Z \
    bash "$CHECKOUT/uninstall.sh" "$@" > "$CASE_DIR/output.log" 2>&1
}

output_has() {
  grep -qF -- "$1" "$CASE_DIR/output.log"
}

expect_output() {
  local label="$1" needle="$2"
  if output_has "$needle"; then ok "$label"; else bad "$label (missing: $needle)"; fi
}

expect_no_output() {
  local label="$1" needle="$2"
  if output_has "$needle"; then bad "$label (found: $needle)"; else ok "$label"; fi
}

expect_runtime_untouched() {
  local label="$1" file missing=""
  while IFS= read -r file; do
    [ -f "$file" ] || missing="$missing $file"
  done < <(runtime_state_files)
  if [ -z "$missing" ]; then ok "$label"; else bad "$label (gone:$missing)"; fi
}

# The text after the last line matching <start> up to the end of the output.
output_after() {
  awk -v start="$1" 'index($0, start) { buffer = ""; found = 1; next } found { buffer = buffer $0 "\n" } END { printf "%s", buffer }' \
    "$CASE_DIR/output.log"
}

# ----- 1. --delete-data: runtime state stays and the output says so --------
make_case delete-data
printf 'OLD=1\n' > "$CHECKOUT/$LEGACY_LOCAL_ENV"
printf 'cert\n' > "$CHECKOUT/docker/nginx/ssl/fullchain.pem"
printf 'key\n' > "$CHECKOUT/docker/nginx/ssl/privkey.pem"
run_uninstall --delete-data --force
status=$?
if [ "$status" -eq 0 ]; then ok "delete-data: exits 0"; else bad "delete-data: exit $status"; sed 's/^/    /' "$CASE_DIR/output.log" >&2; fi
if [ "$(cat "$COMPOSE_LOG")" = "--confirm-data-delete down --remove-orphans --volumes" ]; then
  ok "delete-data: volumes are removed through the operator wrapper only"
else
  bad "delete-data: unexpected wrapper call: $(cat "$COMPOSE_LOG")"
fi
expect_runtime_untouched "delete-data: no file in the runtime directory is removed"
for gone in "$CHECKOUT/$LEGACY_LOCAL_ENV" "$CHECKOUT/docker/nginx/ssl/fullchain.pem" "$CHECKOUT/docker/nginx/ssl/privkey.pem"; do
  if [ -e "$gone" ]; then bad "delete-data: legacy file still present: $gone"; else ok "delete-data: removes legacy ${gone#"$CHECKOUT"/}"; fi
done
expect_no_output "delete-data: does not claim to delete the env file with secrets" "Your .env file with secrets"
expect_no_output "delete-data: does not claim to delete SSL certificates wholesale" "  - SSL certificates"
expect_output "delete-data: says the in-app backups go with the volumes" "in-app scheduled backups"
expect_output "delete-data: says the Tor onion-service key goes with the volumes" "Tor onion-service key"
expect_output "delete-data: says a backup needs the env file" "ENCRYPTION_KEY"

banner="$(awk '/Stopping and removing containers/ { exit } { print }' "$CASE_DIR/output.log")"
summary="$(output_after "UNINSTALL COMPLETE")"
while IFS= read -r listed; do
  if [[ "$banner" == *"$listed"* ]]; then ok "delete-data: banner names $listed"; else bad "delete-data: banner does not name $listed"; fi
  if [[ "$summary" == *"$listed"* ]]; then ok "delete-data: summary names $listed"; else bad "delete-data: summary does not name $listed"; fi
done < <(runtime_state_listing)
if [[ "$summary" == *"Left in place"* && "$summary" == *"Removed:"* ]]; then
  ok "delete-data: summary separates what was removed from what was left"
else
  bad "delete-data: summary must have Removed and Left in place sections"
fi
for removed in "$CHECKOUT/$LEGACY_LOCAL_ENV" "$CHECKOUT/docker/nginx/ssl/privkey.pem"; do
  if [[ "$summary" == *"$removed"* ]]; then ok "delete-data: summary lists removed ${removed#"$CHECKOUT"/}"; else bad "delete-data: summary does not list removed $removed"; fi
done
if [[ "$summary" == *"$CHECKOUT/$LEGACY_ENV"$'\n'* ]]; then
  bad "delete-data: summary lists a legacy file that never existed"
else
  ok "delete-data: summary lists only files that were removed"
fi
expect_no_output "delete-data: output never suggests a recursive delete" "rm -rf"

# ----- 2. default (keep data): nothing on the host is removed --------------
make_case keep-data
printf 'OLD=1\n' > "$CHECKOUT/$LEGACY_LOCAL_ENV"
run_uninstall --force
status=$?
if [ "$status" -eq 0 ] && [ "$(cat "$COMPOSE_LOG")" = "down --remove-orphans" ]; then
  ok "keep-data: removes containers only"
else
  bad "keep-data: exit $status, wrapper call: $(cat "$COMPOSE_LOG")"
fi
expect_runtime_untouched "keep-data: runtime directory untouched"
if [ -f "$CHECKOUT/$LEGACY_LOCAL_ENV" ]; then ok "keep-data: legacy files untouched"; else bad "keep-data: removed a legacy file"; fi
summary="$(output_after "UNINSTALL COMPLETE")"
while IFS= read -r listed; do
  if [[ "$summary" == *"$listed"* ]]; then ok "keep-data: summary names $listed"; else bad "keep-data: summary does not name $listed"; fi
done < <(runtime_state_listing)

# ----- 3. a failed Compose down removes nothing ----------------------------
make_case compose-failure
printf 'OLD=1\n' > "$CHECKOUT/$LEGACY_LOCAL_ENV"
FIXTURE_COMPOSE_STATUS=1 run_uninstall --delete-data --force
status=$?
if [ "$status" -ne 0 ] && [ -f "$CHECKOUT/$LEGACY_LOCAL_ENV" ]; then
  ok "compose failure: aborts before removing any file"
else
  bad "compose failure: exit $status, legacy file present: $([ -f "$CHECKOUT/$LEGACY_LOCAL_ENV" ] && echo yes || echo no)"
fi
expect_no_output "compose failure: does not print the completion summary" "UNINSTALL COMPLETE"

# ----- 4. an installation whose only env file is the legacy one ------------
make_case legacy-env-in-use
find "$RUNTIME/sanctuary.env" -delete
printf 'ENCRYPTION_KEY=legacy-key\n' > "$CHECKOUT/$LEGACY_ENV"
run_uninstall --delete-data --force
banner="$(awk '/Stopping and removing containers/ { exit } { print }' "$CASE_DIR/output.log")"
if [[ "$banner" == *"$CHECKOUT/$LEGACY_ENV"*"the env file this deployment uses"* ]]; then
  ok "legacy env in use: banner warns that the env file in use will be deleted"
else
  bad "legacy env in use: banner must warn that the env file in use will be deleted"
  sed 's/^/    /' "$CASE_DIR/output.log" >&2
fi
if [[ "$banner" == *"$RUNTIME/sanctuary.env (not present)"* ]]; then
  ok "legacy env in use: the absent runtime env file is marked not present"
else
  bad "legacy env in use: the absent runtime env file must be marked not present"
fi

# ----- 5. a relocated env file and TLS directory are listed as kept --------
make_case relocated
mkdir -p "$CASE_DIR/elsewhere/tls"
printf 'ENCRYPTION_KEY=moved\n' > "$CASE_DIR/elsewhere/custom.env"
printf 'SANCTUARY_SSL_DIR=%s\n' "$CASE_DIR/elsewhere/tls" >> "$CASE_DIR/elsewhere/custom.env"
find "$RUNTIME/sanctuary.env" -delete
env -i PATH="$PATH" HOME="$CASE_DIR/home" FIXTURE_COMPOSE_LOG="$COMPOSE_LOG" \
  SANCTUARY_ENV_FILE="$CASE_DIR/elsewhere/custom.env" \
  SANCTUARY_COMMIT=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa SANCTUARY_RELEASE=v0.0.0-fixture \
  SANCTUARY_CLEANUP_CREATED_AT=2026-01-01T00:00:00.000Z \
  bash "$CHECKOUT/uninstall.sh" --delete-data --force > "$CASE_DIR/output.log" 2>&1
summary="$(output_after "UNINSTALL COMPLETE")"
if [[ "$summary" == *"$CASE_DIR/elsewhere/custom.env"* && "$summary" == *"$CASE_DIR/elsewhere/tls"* ]] \
    && [ -f "$CASE_DIR/elsewhere/custom.env" ]; then
  ok "relocated: the env file and TLS directory in use are kept and listed"
else
  bad "relocated: the env file and TLS directory in use must be kept and listed"
  sed 's/^/    /' "$CASE_DIR/output.log" >&2
fi

echo ""
echo "uninstall-truthfulness: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf '  - %s\n' "${FAILURES[@]}" >&2
  exit 1
fi
