#!/usr/bin/env bash
# Shell controller bridge for immutable deployment generations.

# Requires bash 4.4+; macOS ships 3.2, so fail fast. Keep this the first
# command at top level so it stays parse-safe on bash 3.2. It matters when this file is sourced directly.
if [ -z "${BASH_VERSINFO:-}" ] || [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 4 ]; }; then echo "Sanctuary requires bash 4.4+ (found ${BASH_VERSION:-unknown}). On macOS: brew install bash, then re-run." >&2; exit 1; fi

DEPLOYMENT_LIFECYCLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

deployment_lifecycle_initialize() {
  SANCTUARY_LOCK_CONTROLLER_PID="${SANCTUARY_LOCK_CONTROLLER_PID:-$$}"
  export SANCTUARY_LOCK_CONTROLLER_PID
  DEPLOYMENT_SESSION_SCRIPT="$DEPLOYMENT_LIFECYCLE_DIR/deployment-session.mjs"
}

deployment_begin() {
  local monitoring="$1" tor="$2" mcp="$3" upgrade="${4:-false}" result lock_ownership_result
  deployment_lifecycle_initialize
  result="$(SANCTUARY_INCLUDE_MONITORING="$monitoring" SANCTUARY_INCLUDE_TOR="$tor" \
    SANCTUARY_INCLUDE_MCP="$mcp" SANCTUARY_UPGRADE_MODE="$upgrade" node "$DEPLOYMENT_SESSION_SCRIPT" begin)"
  IFS=$'\t' read -r SANCTUARY_DEPLOYMENT_STATE SANCTUARY_DEPLOYMENT_GENERATION \
    SANCTUARY_PENDING_DIGEST SANCTUARY_DEPLOYMENT_LOCK_TOKEN lock_ownership_result \
    SANCTUARY_DEPLOYMENT_STAGE <<< "$result"
  if [ "${DEPLOYMENT_LOCK_OWNERSHIP:-}" != owned ]; then
    DEPLOYMENT_LOCK_OWNERSHIP="$lock_ownership_result"
  fi
  [ -n "$SANCTUARY_DEPLOYMENT_LOCK_TOKEN" ] || return 1
  SANCTUARY_PROJECT_LOCK_TOKEN="$SANCTUARY_DEPLOYMENT_LOCK_TOKEN"
  SANCTUARY_PROJECT_LOCK_OWNERSHIP="${SANCTUARY_PROJECT_LOCK_OWNERSHIP:-owned}"
  export SANCTUARY_DEPLOYMENT_STATE SANCTUARY_DEPLOYMENT_GENERATION SANCTUARY_PENDING_DIGEST
  export SANCTUARY_DEPLOYMENT_STAGE
  export SANCTUARY_DEPLOYMENT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_OWNERSHIP DEPLOYMENT_LOCK_OWNERSHIP
  deployment_load_compose_args
}

deployment_verify_legacy_upgrade() {
  deployment_lifecycle_initialize
  node "$DEPLOYMENT_SESSION_SCRIPT" verify-legacy-upgrade >/dev/null
}

deployment_verify_legacy_preconditions() {
  deployment_lifecycle_initialize
  node "$DEPLOYMENT_SESSION_SCRIPT" verify-legacy-preconditions >/dev/null
}

deployment_verify_legacy_compose_volume() {
  deployment_lifecycle_initialize
  node "$DEPLOYMENT_SESSION_SCRIPT" verify-legacy-compose-volume "$1" "$2"
}

deployment_lock_only_acquire() {
  local result
  deployment_lifecycle_initialize
  result="$(node "$DEPLOYMENT_SESSION_SCRIPT" lock-only)"
  IFS=$'\t' read -r SANCTUARY_DEPLOYMENT_LOCK_TOKEN DEPLOYMENT_LOCK_OWNERSHIP <<< "$result"
  [ -n "$SANCTUARY_DEPLOYMENT_LOCK_TOKEN" ] || return 1
  SANCTUARY_PROJECT_LOCK_TOKEN="$SANCTUARY_DEPLOYMENT_LOCK_TOKEN"
  SANCTUARY_PROJECT_LOCK_OWNERSHIP="${SANCTUARY_PROJECT_LOCK_OWNERSHIP:-owned}"
  export SANCTUARY_DEPLOYMENT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_OWNERSHIP DEPLOYMENT_LOCK_OWNERSHIP
}

deployment_assert_lock() {
  deployment_lifecycle_initialize
  node "$DEPLOYMENT_SESSION_SCRIPT" assert-lock >/dev/null
}

deployment_locked_project() {
  local result state project
  deployment_lifecycle_initialize
  result="$(node "$DEPLOYMENT_SESSION_SCRIPT" assert-lock)" || return 1
  IFS=$'\t' read -r state project <<< "$result"
  if [ "$state" != locked ] || [ -z "$project" ]; then
    echo "deployment lock does not name a Compose project" >&2
    return 1
  fi
  printf '%s\n' "$project"
}

deployment_use_active() {
  local result lock_ownership_result
  deployment_lifecycle_initialize
  result="$(node "$DEPLOYMENT_SESSION_SCRIPT" use-active)"
  IFS=$'\t' read -r SANCTUARY_DEPLOYMENT_STATE SANCTUARY_DEPLOYMENT_GENERATION \
    SANCTUARY_PENDING_DIGEST SANCTUARY_DEPLOYMENT_LOCK_TOKEN lock_ownership_result \
    SANCTUARY_DEPLOYMENT_STAGE <<< "$result"
  if [ "${DEPLOYMENT_LOCK_OWNERSHIP:-}" != owned ]; then
    DEPLOYMENT_LOCK_OWNERSHIP="$lock_ownership_result"
  fi
  export SANCTUARY_DEPLOYMENT_STATE SANCTUARY_DEPLOYMENT_GENERATION SANCTUARY_PENDING_DIGEST
  export SANCTUARY_DEPLOYMENT_STAGE
  SANCTUARY_PROJECT_LOCK_TOKEN="$SANCTUARY_DEPLOYMENT_LOCK_TOKEN"
  SANCTUARY_PROJECT_LOCK_OWNERSHIP="${SANCTUARY_PROJECT_LOCK_OWNERSHIP:-owned}"
  export SANCTUARY_DEPLOYMENT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_OWNERSHIP DEPLOYMENT_LOCK_OWNERSHIP
  deployment_load_compose_args
}

deployment_load_compose_args() {
  local args_file
  args_file="$(mktemp "${TMPDIR:-/tmp}/sanctuary-compose-args.XXXXXX")" || return 1
  if ! node "$DEPLOYMENT_SESSION_SCRIPT" compose-args "$SANCTUARY_DEPLOYMENT_GENERATION" > "$args_file"; then
    rm -f "$args_file"
    return 1
  fi
  mapfile -d '' -t COMPOSE_FILE_ARGS < "$args_file"
  rm -f "$args_file"
  [ "${#COMPOSE_FILE_ARGS[@]}" -gt 0 ]
}

# Docker labels are fixed at creation, while the ownership anchor carries this
# run's provenance. Re-declaring each existing volume and network with its own
# labels keeps its Compose config hash unchanged, so Compose neither offers to
# recreate (and empty) a data volume nor recreates a network that running
# containers still use. Call it right before each `up`: resources removed since
# (the previous generation's networks) must take this run's labels instead.
deployment_pin_resource_labels() {
  local project overlay index pinned=()
  project="$(deployment_locked_project)" || return 1
  overlay="${SANCTUARY_RUNTIME_DIR:?SANCTUARY_RUNTIME_DIR is required}/compose-resource-labels.$project.yml"
  for ((index = 0; index < ${#COMPOSE_FILE_ARGS[@]}; index++)); do
    if [ "${COMPOSE_FILE_ARGS[index]}" = -f ] && [ "${COMPOSE_FILE_ARGS[index + 1]:-}" = "$overlay" ]; then
      index=$((index + 1))
    else
      pinned+=("${COMPOSE_FILE_ARGS[index]}")
    fi
  done
  COMPOSE_FILE_ARGS=("${pinned[@]}")
  # Every profile, so resources only a profiled service uses are pinned too.
  docker compose "${COMPOSE_FILE_ARGS[@]}" --profile '*' config --format json \
    | node "$DEPLOYMENT_LIFECYCLE_DIR/compose-resource-labels.mjs" "$project" > "$overlay" || {
    echo "cannot re-declare the existing volume and network labels for $project" >&2
    return 1
  }
  [ ! -s "$overlay" ] || COMPOSE_FILE_ARGS+=(-f "$overlay")
}

deployment_transition() {
  [ "$SANCTUARY_DEPLOYMENT_STATE" = pending ] || return 0
  local current_rank next_rank
  current_rank="$(deployment_stage_rank "$SANCTUARY_DEPLOYMENT_STAGE")" || return 1
  next_rank="$(deployment_stage_rank "$1")" || return 1
  [ "$current_rank" -lt "$next_rank" ] || return 0
  SANCTUARY_PENDING_DIGEST="$(node "$DEPLOYMENT_SESSION_SCRIPT" transition "$1")"
  SANCTUARY_DEPLOYMENT_STAGE="$1"
  export SANCTUARY_PENDING_DIGEST SANCTUARY_DEPLOYMENT_STAGE
}

deployment_stage_rank() {
  case "$1" in
    prepared) echo 0 ;;
    build_started) echo 1 ;;
    build_completed) echo 2 ;;
    postgres_started) echo 3 ;;
    password_reconciled) echo 4 ;;
    stack_started) echo 5 ;;
    health_verified) echo 6 ;;
    activating) echo 7 ;;
    *) echo "unknown deployment stage: $1" >&2; return 1 ;;
  esac
}

deployment_stage_before() {
  # Only a pending revision has completed stages to skip. An active revision
  # (unchanged definition) replays every operator stage: `up` is idempotent and
  # `--rebuild` must really rebuild. Stage "active" has no rank on purpose.
  [ "${SANCTUARY_DEPLOYMENT_STATE:-}" = pending ] || return 0
  [ "$(deployment_stage_rank "$SANCTUARY_DEPLOYMENT_STAGE")" -lt "$(deployment_stage_rank "$1")" ]
}

# A new generation can change a project network's Compose definition (the
# resource label overlay only pins labels). Starting postgres alone would then
# make Compose remove a network the previous generation's other containers
# still use ("has active endpoints"), so callers take that generation down
# first. Only a pending generation that has not reached postgres_started and
# still has project containers needs it; an active revision is unchanged.
deployment_previous_generation_running() {
  [ "${SANCTUARY_DEPLOYMENT_STATE:-}" = pending ] || return 1
  deployment_stage_before postgres_started || return 1
  local project containers
  project="$(deployment_locked_project)" || {
    echo "cannot resolve the Compose project whose previous generation must stop" >&2
    return 1
  }
  containers="$(docker container ls -aq --filter "label=com.docker.compose.project=$project")" || {
    echo "cannot list the previous generation's containers for $project" >&2
    return 1
  }
  [ -n "$containers" ]
}

deployment_activate() {
  [ "$SANCTUARY_DEPLOYMENT_STATE" = pending ] || return 0
  node "$DEPLOYMENT_SESSION_SCRIPT" activate >/dev/null
  SANCTUARY_DEPLOYMENT_STATE=active
  SANCTUARY_DEPLOYMENT_STAGE=active
  export SANCTUARY_DEPLOYMENT_STATE SANCTUARY_DEPLOYMENT_STAGE
}

deployment_finalize_prepared() {
  [ "$SANCTUARY_DEPLOYMENT_STATE" = pending ] || return 0
  node "$DEPLOYMENT_SESSION_SCRIPT" finalize-prepared >/dev/null
  SANCTUARY_DEPLOYMENT_STATE=prepared
  export SANCTUARY_DEPLOYMENT_STATE
}

deployment_abort_pending() {
  deployment_lifecycle_initialize
  node "$DEPLOYMENT_SESSION_SCRIPT" abort-pending
}

deployment_discard_prepared() {
  deployment_lifecycle_initialize
  node "$DEPLOYMENT_SESSION_SCRIPT" discard-prepared
}

deployment_lock_release() {
  [ "${DEPLOYMENT_LOCK_OWNERSHIP:-}" = owned ] || return 0
  [ -n "${SANCTUARY_DEPLOYMENT_LOCK_TOKEN:-}" ] || return 0
  node "$DEPLOYMENT_SESSION_SCRIPT" release >/dev/null
  DEPLOYMENT_LOCK_OWNERSHIP=released
  unset SANCTUARY_DEPLOYMENT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_OWNERSHIP
}
