#!/usr/bin/env bash
# Canonical runtime-env and TLS directory resolver shared across host shell
# entry points (aligned with scripts/ops/runtime-environment.mjs).

# Requires bash 4.4+; macOS ships 3.2, so fail fast. Keep this the first
# command at top level so it stays parse-safe on bash 3.2. It matters when this file is sourced directly.
if [ -z "${BASH_VERSINFO:-}" ] || [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 4 ]; }; then echo "Sanctuary requires bash 4.4+ (found ${BASH_VERSION:-unknown}). On macOS: brew install bash, then re-run." >&2; exit 1; fi

sanctuary_default_runtime_dir() {
  printf '%s\n' "${SANCTUARY_RUNTIME_DIR:-$HOME/.config/sanctuary}"
}

sanctuary_resolve_env_file() {
  local checkout_root="${1:-$(pwd -P)}"
  local runtime_dir external_env
  runtime_dir="$(sanctuary_default_runtime_dir)"
  if [ -n "${SANCTUARY_ENV_FILE:-}" ]; then
    printf '%s\n' "$SANCTUARY_ENV_FILE"
    return 0
  fi
  external_env="$runtime_dir/sanctuary.env"
  if [ -f "$external_env" ]; then
    printf '%s\n' "$external_env"
  elif [ -f "$checkout_root/.env" ]; then
    printf '%s\n' "$checkout_root/.env"
  elif [ -f "$checkout_root/.env.local" ]; then
    printf '%s\n' "$checkout_root/.env.local"
  else
    printf '%s\n' "$external_env"
  fi
}

sanctuary_resolve_ssl_dir() {
  local checkout_root="${1:-$(pwd -P)}"
  local runtime_dir external_ssl legacy_ssl
  runtime_dir="$(sanctuary_default_runtime_dir)"
  external_ssl="$runtime_dir/ssl"
  legacy_ssl="$checkout_root/docker/nginx/ssl"
  if [ -n "${SANCTUARY_SSL_DIR:-}" ]; then
    printf '%s\n' "$SANCTUARY_SSL_DIR"
  elif [ -f "$external_ssl/fullchain.pem" ] || [ -f "$external_ssl/privkey.pem" ]; then
    printf '%s\n' "$external_ssl"
  elif [ -f "$legacy_ssl/fullchain.pem" ] || [ -f "$legacy_ssl/privkey.pem" ]; then
    printf '%s\n' "$legacy_ssl"
  else
    printf '%s\n' "$external_ssl"
  fi
}
