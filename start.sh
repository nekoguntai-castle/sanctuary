#!/usr/bin/env bash
# ============================================
# Sanctuary Bitcoin Wallet - Start Script
# ============================================
# Use this script to start Sanctuary after initial installation.
#
# Usage:
#   ./start.sh                  # Start with defaults
#   ./start.sh --with-ai        # Deprecated: starts Sanctuary and prints external AI setup guidance
#   ./start.sh --with-monitoring # Start with monitoring (Grafana/Loki)
#   ./start.sh --without-monitoring # Disable monitoring and persist preference
#   ./start.sh --with-tor       # Start with Tor proxy
#   ./start.sh --without-tor    # Disable Tor proxy and persist preference
#   ./start.sh --with-mcp       # Start read-only MCP server for local LLMs
#   ./start.sh --without-mcp    # Disable MCP server and persist preference
#   ./start.sh --rebuild        # Rebuild containers (after updates)
#   ./start.sh --stop           # Stop all services
#   ./start.sh --logs           # View logs
#   ./start.sh --status         # Show effective config, ownership revision, and service status
#   ./start.sh --abort-pending  # Discard an unfinished pending revision and return to active
#   ./start.sh --discard-prepared # Discard an unactivated prepared revision and return to active
# ============================================

# Requires bash 4.4+; macOS ships 3.2, so fail fast. Keep this the first
# command at top level so it stays parse-safe on bash 3.2.
if [ -z "${BASH_VERSINFO:-}" ] || [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 4 ]; }; then echo "Sanctuary requires bash 4.4+ (found ${BASH_VERSION:-unknown}). On macOS: brew install bash, then re-run." >&2; exit 1; fi

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
# shellcheck source=scripts/lib/runtime-env.sh
. "$SCRIPT_DIR/scripts/lib/runtime-env.sh"
# shellcheck source=scripts/ownership/producer-hooks.sh
. "$SCRIPT_DIR/scripts/ownership/producer-hooks.sh"
# shellcheck source=scripts/ownership/deployment-lifecycle.sh
. "$SCRIPT_DIR/scripts/ownership/deployment-lifecycle.sh"
SANCTUARY_PROJECT="${SANCTUARY_PROJECT:-${COMPOSE_PROJECT_NAME:-sanctuary}}"
SANCTUARY_PROJECT_DIR="$SCRIPT_DIR"
export SANCTUARY_PROJECT_DIR
ownership_initialize_build_identity

DEFAULT_RUNTIME_DIR="$(sanctuary_default_runtime_dir)"
SANCTUARY_RUNTIME_DIR="$DEFAULT_RUNTIME_DIR"
export SANCTUARY_RUNTIME_DIR
ENV_FILE="$(sanctuary_resolve_env_file "$SCRIPT_DIR")"

# Default ports
HTTPS_PORT="${HTTPS_PORT:-8443}"
HTTP_PORT="${HTTP_PORT:-8080}"

# Load environment from the operator-owned runtime env file first, with
# root .env/.env.local kept as backwards-compatible fallbacks.
if [ -f "$ENV_FILE" ]; then
    set -a  # Export all variables
    source "$ENV_FILE"
    set +a
fi
ownership_refresh_checkout_build_identity
SSL_DIR="$(sanctuary_resolve_ssl_dir "$SCRIPT_DIR")"

persist_runtime_env_value() {
    local key="$1"
    local value="$2"

    if [ -z "$key" ] || [ -z "$value" ]; then
        return 0
    fi

    local env_dir
    env_dir="$(dirname "$ENV_FILE")"
    mkdir -p "$env_dir"
    touch "$ENV_FILE"
    chmod 600 "$ENV_FILE" 2>/dev/null || true

    if grep -q "^${key}=" "$ENV_FILE"; then
        # Key and value travel through the environment (awk -v would interpret
        # backslashes), and no GNU-only `sed -i` is needed.
        local tmp="$ENV_FILE.tmp.$$"
        (umask 077; K="$key" V="$value" awk 'BEGIN { FS = OFS = "=" } $1 == ENVIRON["K"] { print ENVIRON["K"] "=" ENVIRON["V"]; next } { print }' "$ENV_FILE" > "$tmp") \
            || { rm -f "$tmp"; return 1; }
        # Copied in place, not renamed (see write_env_file in scripts/setup.sh);
        # the backup restores the file if the truncating copy fails half-way.
        local bak="$ENV_FILE.bak.$$"
        (umask 077; cp -p "$ENV_FILE" "$bak") || { rm -f "$tmp" "$bak"; return 1; }
        if ! (umask 077; cat "$tmp" > "$ENV_FILE"); then
            (umask 077; cat "$bak" > "$ENV_FILE") || true
            rm -f "$tmp" "$bak"
            return 1
        fi
        rm -f "$tmp" "$bak"
    else
        printf '\n%s=%s\n' "$key" "$value" >> "$ENV_FILE"
    fi
}

IS_OFFLINE_INSTALL=false
if [ "${SANCTUARY_INSTALL_MODE:-}" = "offline" ]; then
    IS_OFFLINE_INSTALL=true
fi

if [ -n "${SANCTUARY_SSL_DIR:-}" ]; then
    SSL_DIR="$SANCTUARY_SSL_DIR"
fi

export SANCTUARY_ENV_FILE="$ENV_FILE"
export SANCTUARY_SSL_DIR="$SSL_DIR"
SANCTUARY_COMPOSE_SSL_DIR="${SANCTUARY_COMPOSE_SSL_DIR:-$SSL_DIR}"
export SANCTUARY_COMPOSE_SSL_DIR

# Check for required secrets
MISSING_SECRETS=""
[ -z "$JWT_SECRET" ] && MISSING_SECRETS="$MISSING_SECRETS JWT_SECRET"
[ -z "$ENCRYPTION_KEY" ] && MISSING_SECRETS="$MISSING_SECRETS ENCRYPTION_KEY"
[ -z "$GATEWAY_SECRET" ] && MISSING_SECRETS="$MISSING_SECRETS GATEWAY_SECRET"
[ -z "$POSTGRES_PASSWORD" ] && MISSING_SECRETS="$MISSING_SECRETS POSTGRES_PASSWORD"

if [ -n "$MISSING_SECRETS" ]; then
    echo "Error: Missing required secrets:$MISSING_SECRETS"
    echo ""
    echo "Run install.sh first for initial setup, or run:"
    echo "  ./scripts/setup.sh"
    exit 1
fi

ensure_runtime_generated_secrets() {
    if [ -z "$LLM_EGRESS_PROXY_SECRET" ]; then
        export LLM_EGRESS_PROXY_SECRET
        LLM_EGRESS_PROXY_SECRET=$(openssl rand -hex 32)
        persist_runtime_env_value "LLM_EGRESS_PROXY_SECRET" "$LLM_EGRESS_PROXY_SECRET"
    fi
    if [ -z "$WORKER_DIAGNOSTICS_SECRET" ]; then
        export WORKER_DIAGNOSTICS_SECRET
        WORKER_DIAGNOSTICS_SECRET=$(openssl rand -hex 32)
        persist_runtime_env_value "WORKER_DIAGNOSTICS_SECRET" "$WORKER_DIAGNOSTICS_SECRET"
    fi
    if [ -z "$GRAFANA_PASSWORD" ]; then
        export GRAFANA_PASSWORD
        GRAFANA_PASSWORD=$(openssl rand -hex 24)
        persist_runtime_env_value "GRAFANA_PASSWORD" "$GRAFANA_PASSWORD"
    fi
}

# Export for docker compose
export JWT_SECRET ENCRYPTION_KEY GATEWAY_SECRET WORKER_DIAGNOSTICS_SECRET POSTGRES_PASSWORD GRAFANA_PASSWORD LLM_EGRESS_PROXY_SECRET REDIS_PASSWORD
export LLM_EGRESS_PROXY_ALLOWED_HOSTS LLM_EGRESS_PROXY_ALLOWED_CIDRS LLM_EGRESS_PROXY_ALLOW_PUBLIC_HTTPS
export RATE_LIMIT_LOGIN RATE_LIMIT_2FA RATE_LIMIT_PASSWORD_CHANGE RATE_LIMIT_2FA_ACCOUNT
export CORS_ALLOWED_ORIGINS RATE_LIMIT_API_DEFAULT JWT_REFRESH_EXPIRES_IN SLOW_QUERY_THRESHOLD_MS
export AUDIT_LOG_RETENTION_DAYS PRICE_DATA_RETENTION_DAYS FEE_ESTIMATE_RETENTION_DAYS DISK_WARNING_THRESHOLD_PERCENT
export WORKER_HEALTH_TIMEOUT_MS WORKER_HEALTH_CHECK_INTERVAL_MS WORKER_DIAGNOSTICS_TIMEOUT_MS
export GRAFANA_PORT PROMETHEUS_PORT JAEGER_UI_PORT
export WEBHOOK_ALLOW_HTTP WEBHOOK_ALLOWED_HOSTS WEBHOOK_ALLOWED_CIDRS
export HTTPS_PORT HTTP_PORT ENABLE_MONITORING ENABLE_TOR ENABLE_MCP SANCTUARY_ENV_FILE SANCTUARY_SSL_DIR SANCTUARY_COMPOSE_SSL_DIR
export MCP_BIND_ADDRESS MCP_PORT MCP_ALLOWED_HOSTS MCP_RATE_LIMIT_PER_MINUTE MCP_DEFAULT_PAGE_SIZE MCP_MAX_PAGE_SIZE MCP_MAX_DATE_RANGE_DAYS

# Check SSL certificate expiry
SSL_CERT_RENEWED=false
check_ssl_expiry() {
    local cert_file="$SSL_DIR/fullchain.pem"

    if [ -f "$cert_file" ] && command -v openssl &> /dev/null; then
        local expiry_date
        expiry_date=$(openssl x509 -enddate -noout -in "$cert_file" 2>/dev/null | cut -d= -f2)
        if [ -n "$expiry_date" ]; then
            # Calculate days until expiry (works on Linux and macOS)
            local expiry_epoch
            if date --version 2>/dev/null | grep -q GNU; then
                # GNU date (Linux)
                expiry_epoch=$(date -d "$expiry_date" +%s 2>/dev/null || echo "0")
            else
                # BSD date (macOS)
                expiry_epoch=$(date -j -f "%b %d %T %Y %Z" "$expiry_date" +%s 2>/dev/null || echo "0")
            fi

            if [ "$expiry_epoch" != "0" ]; then
                local now_epoch days_left
                now_epoch=$(date +%s)
                days_left=$(( (expiry_epoch - now_epoch) / 86400 ))

                if [ "$days_left" -lt 30 ]; then
                    # Only auto-regenerate Sanctuary's default CN=localhost self-signed cert.
                    # Custom-domain self-signed certs and CA-signed certs are warned, never overwritten.
                    local issuer_dn subject_dn is_self_signed is_default_localhost_cert
                    issuer_dn=$(openssl x509 -issuer -noout -in "$cert_file" 2>/dev/null | sed 's/^issuer= *//')
                    subject_dn=$(openssl x509 -subject -noout -in "$cert_file" 2>/dev/null | sed 's/^subject= *//')
                    is_self_signed=false
                    is_default_localhost_cert=false
                    if [ "$issuer_dn" = "$subject_dn" ]; then
                        is_self_signed=true
                        if printf '%s\n' "$subject_dn" | grep -Eq '(^|, *|/)CN *= *localhost($|,|/)'; then
                            is_default_localhost_cert=true
                        fi
                    fi

                    if [ "$days_left" -le 0 ]; then
                        echo ""
                        if [ "$is_default_localhost_cert" = true ]; then
                            echo -e "\033[0;31mSSL certificate (CN=localhost) has expired — auto-regenerating...\033[0m"
                        elif [ "$is_self_signed" = true ]; then
                            echo -e "\033[0;31mWarning: custom self-signed SSL certificate ($subject_dn) has expired!\033[0m"
                            echo "  Refusing to overwrite your custom certificate with CN=localhost. Renew it manually."
                            echo ""
                        else
                            echo -e "\033[0;31mWarning: SSL certificate has expired!\033[0m"
                            echo "  This is a CA-signed certificate — renew it with your certificate provider."
                            echo ""
                        fi
                    elif [ "$days_left" -lt 30 ]; then
                        echo ""
                        if [ "$is_default_localhost_cert" = true ]; then
                            echo -e "\033[1;33mSSL certificate (CN=localhost) expires in $days_left days — auto-regenerating...\033[0m"
                        elif [ "$is_self_signed" = true ]; then
                            echo -e "\033[1;33mWarning: custom self-signed SSL certificate ($subject_dn) expires in $days_left days.\033[0m"
                            echo "  Refusing to overwrite your custom certificate with CN=localhost. Renew it manually."
                            echo ""
                        else
                            echo -e "\033[1;33mWarning: SSL certificate expires in $days_left days.\033[0m"
                            echo "  This is a CA-signed certificate — renew it with your certificate provider."
                            echo ""
                        fi
                    fi

                    if [ "$is_default_localhost_cert" = true ]; then
                        local before_fp after_fp
                        before_fp=$(openssl x509 -noout -fingerprint -sha256 -in "$cert_file" 2>/dev/null || true)
                        SANCTUARY_SSL_DIR="$SSL_DIR" bash "$SCRIPT_DIR/docker/nginx/ssl/generate-certs.sh" localhost
                        after_fp=$(openssl x509 -noout -fingerprint -sha256 -in "$cert_file" 2>/dev/null || true)
                        if [ -n "$after_fp" ] && [ "$after_fp" != "$before_fp" ]; then
                            SSL_CERT_RENEWED=true
                        fi
                        echo -e "\033[0;32mSSL certificate regenerated.\033[0m"
                        echo ""
                    fi
                fi
            fi
        fi
    fi
}

reload_tls_consumers_if_renewed() {
    [ "$SSL_CERT_RENEWED" = true ] || return 0
    echo "Reloading TLS consumers with renewed certificate..."
    if [ -n "$(docker compose "${COMPOSE_FILE_ARGS[@]}" ps -q frontend 2>/dev/null || true)" ]; then
        docker compose "${COMPOSE_FILE_ARGS[@]}" exec -T frontend nginx -s reload
    fi
    if [ -n "$(docker compose "${COMPOSE_FILE_ARGS[@]}" ps -q gateway 2>/dev/null || true)" ]; then
        docker compose "${COMPOSE_FILE_ARGS[@]}" restart gateway
    fi
}

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Check Docker prerequisites
check_docker_prerequisites() {
    local has_errors=false

    # Check if docker command exists
    if ! command -v docker &>/dev/null; then
        echo -e "${RED}✗${NC} Docker is not installed"
        echo ""
        echo "  Install Docker:"
        echo "    - Windows/Mac: https://www.docker.com/products/docker-desktop"
        echo "    - Linux: curl -fsSL https://get.docker.com | sh"
        echo ""
        exit 1
    fi

    # Check if we can connect to Docker
    if ! docker info &>/dev/null; then
        if [ -e "${SANCTUARY_DOCKER_SOCKET:-/var/run/docker.sock}" ]; then
            # Socket exists but no permission
            echo -e "${RED}✗${NC} Cannot access Docker (permission denied)"
            echo ""

            # Check if user is in docker group
            if groups 2>/dev/null | grep -qw docker; then
                # User is in docker group but still can't access - group not active
                echo "  You are in the 'docker' group but it hasn't taken effect yet."
                echo ""
                echo "  Fix: Log out and back in, or run:"
                echo "    newgrp docker"
                echo ""
            else
                # User is not in docker group
                echo "  Your user '$(whoami)' is not in the 'docker' group."
                echo ""
                echo "  Fix: Run these commands:"
                echo "    sudo usermod -aG docker \$USER"
                echo "    newgrp docker   # Or log out and back in"
                echo ""
            fi
            echo "  Then run this script again."
            echo ""
        else
            # Socket doesn't exist - daemon not running
            echo -e "${RED}✗${NC} Docker daemon is not running"
            echo ""
            echo "  Fix: Start Docker:"
            echo "    sudo systemctl start docker"
            echo "    sudo systemctl enable docker  # Optional: start on boot"
            echo ""
        fi
        exit 1
    fi

    # Check Docker Compose v2
    if ! docker compose version &>/dev/null; then
        echo -e "${RED}✗${NC} Docker Compose v2 is not available"
        echo ""
        echo "  Sanctuary requires Docker Compose v2 (the 'docker compose' command)."
        echo "  Fix: Update Docker Desktop, or install the compose plugin:"
        echo "    sudo apt-get update && sudo apt-get install docker-compose-plugin"
        echo ""
        exit 1
    fi
}

# Run Docker checks only for commands that require Docker
show_help() {
    echo "Usage: ./start.sh [options]"
    echo ""
    echo "Options:"
    echo "  (none)               Start Sanctuary"
    echo "  --with-ai            Deprecated: start Sanctuary and print external AI setup guidance"
    echo "  --with-monitoring    Start with monitoring (Grafana/Loki/Promtail)"
    echo "  --without-monitoring Disable monitoring and persist preference"
    echo "  --with-tor           Start with Tor proxy for privacy"
    echo "  --without-tor        Disable Tor proxy and persist preference"
    echo "  --with-mcp           Start read-only MCP server for local LLM clients"
    echo "  --without-mcp        Disable MCP server and persist preference"
    echo "  --rebuild            Rebuild containers (use after updates)"
    echo "  --stop               Stop all services"
    echo "  --logs               View container logs"
    echo "  --status             Print effective config, ownership revision, and service status"
    echo "  --abort-pending      Discard an unfinished pending revision and return to active"
    echo "  --discard-prepared   Discard an unactivated prepared revision and return to active"
    echo "  --help, -h           Show this help"
    echo ""
    echo "Flags --with-*, --without-*, and --rebuild may be combined."
    echo ""
    echo "Environment variables:"
    echo "  HTTPS_PORT       HTTPS port (default: 8443)"
    echo "  HTTP_PORT        HTTP redirect port (default: 8080)"
    echo "  GRAFANA_PORT     Grafana port (default: 3000)"
    echo "  MCP_PORT         MCP host port (default: 3003)"
    echo "  MCP_BIND_ADDRESS Host bind address for MCP (default: 127.0.0.1)"
}

ACTION="start"
OPT_WITH_AI=false
OPT_REBUILD=false
OPT_MONITORING=""
OPT_TOR=""
OPT_MCP=""

set_exclusive_action() {
    local requested="$1"
    if [ "$ACTION" != "start" ] && [ "$ACTION" != "$requested" ]; then
        echo "Error: cannot combine --${ACTION} with --${requested}." >&2
        exit 1
    fi
    ACTION="$requested"
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --help|-h)
            show_help
            exit 0
            ;;
        --stop)
            set_exclusive_action stop
            shift
            ;;
        --logs)
            set_exclusive_action logs
            shift
            ;;
        --status)
            set_exclusive_action status
            shift
            ;;
        --abort-pending)
            set_exclusive_action abort-pending
            shift
            ;;
        --discard-prepared)
            set_exclusive_action discard-prepared
            shift
            ;;
        --with-ai)
            OPT_WITH_AI=true
            shift
            ;;
        --with-monitoring)
            OPT_MONITORING="yes"
            shift
            ;;
        --without-monitoring)
            OPT_MONITORING="no"
            shift
            ;;
        --with-tor)
            OPT_TOR="yes"
            shift
            ;;
        --without-tor)
            OPT_TOR="no"
            shift
            ;;
        --with-mcp)
            OPT_MCP="yes"
            shift
            ;;
        --without-mcp)
            OPT_MCP="no"
            shift
            ;;
        --rebuild)
            OPT_REBUILD=true
            shift
            ;;
        *)
            echo "Error: Unknown option: $1" >&2
            echo "Run './start.sh --help' for usage." >&2
            exit 1
            ;;
    esac
done

if [ "$ACTION" != "start" ] && { [ -n "$OPT_MONITORING" ] || [ -n "$OPT_TOR" ] || [ -n "$OPT_MCP" ] || [ "$OPT_REBUILD" = true ] || [ "$OPT_WITH_AI" = true ]; }; then
    echo "Error: --${ACTION} cannot be combined with stack or rebuild flags." >&2
    exit 1
fi

case "$ACTION" in
    status|abort-pending|discard-prepared)
        ;;
    *)
        check_docker_prerequisites
        ;;
esac

# Check if local images exist - if not, we need to build
NEED_BUILD="no"
if [ "$ACTION" = "start" ]; then
    if ! docker image inspect sanctuary-backend:${SANCTUARY_IMAGE_TAG:-local} &>/dev/null; then
        NEED_BUILD="yes"
    fi
    if ! docker image inspect sanctuary-migrate:${SANCTUARY_IMAGE_TAG:-local} &>/dev/null; then
        NEED_BUILD="yes"
    fi
    if ! docker image inspect sanctuary-frontend:${SANCTUARY_IMAGE_TAG:-local} &>/dev/null; then
        NEED_BUILD="yes"
    fi
    if ! docker image inspect sanctuary-gateway:${SANCTUARY_IMAGE_TAG:-local} &>/dev/null; then
        NEED_BUILD="yes"
    fi
fi

set_start_flags() {
    BUILD_MODE="none"
    UP_FLAGS="-d --no-build"

    if [ "$NEED_BUILD" = "yes" ]; then
        if [ "$IS_OFFLINE_INSTALL" = true ]; then
            echo "Error: local Sanctuary images are missing on an offline install."
            echo "Apply a signed offline bundle instead of rebuilding or pulling images."
            exit 1
        fi
        echo "Local images not found - building..."
        BUILD_MODE="build"
    fi

    if [ "$IS_OFFLINE_INSTALL" = true ]; then
        if docker compose up --help 2>&1 | grep -q -- '--pull'; then
            UP_FLAGS="$UP_FLAGS --pull never"
        fi
    else
        UP_FLAGS="-d --no-build"
    fi
}

configure_compose_files() {
    local include_monitoring="${1:-no}"
    local include_tor="${2:-no}"

    COMPOSE_FILE_ARGS=(--project-directory "$SCRIPT_DIR" -f "$SCRIPT_DIR/docker-compose.yml")
    [ "$IS_OFFLINE_INSTALL" = true ] && COMPOSE_FILE_ARGS+=(-f "$SCRIPT_DIR/docker/compose/offline-core.yml")
    if [ "$include_monitoring" = "yes" ]; then
        COMPOSE_FILE_ARGS+=(-f "$SCRIPT_DIR/docker/compose/monitoring.yml")
        [ "$IS_OFFLINE_INSTALL" = true ] \
            && COMPOSE_FILE_ARGS+=(-f "$SCRIPT_DIR/docker/compose/offline-monitoring.yml")
    fi
    if [ "$include_tor" = "yes" ]; then
        COMPOSE_FILE_ARGS+=(-f "$SCRIPT_DIR/docker/compose/tor.yml")
        [ "$IS_OFFLINE_INSTALL" = true ] \
            && COMPOSE_FILE_ARGS+=(-f "$SCRIPT_DIR/docker/compose/offline-tor.yml")
    fi
    return 0
}

detect_enabled_stacks() {
    local include_stopped="${1:-no}"
    local project_name="$SANCTUARY_PROJECT"
    local service
    local -a docker_ps_args=(ps)

    [ "$include_stopped" = "yes" ] && docker_ps_args+=(-a)

    HAS_MONITORING="no"
    HAS_TOR="no"
    HAS_MCP="no"
    [ "${ENABLE_MONITORING:-}" = "yes" ] && HAS_MONITORING="yes"
    [ "${ENABLE_TOR:-}" = "yes" ] && HAS_TOR="yes"
    [ "${ENABLE_MCP:-}" = "yes" ] && HAS_MCP="yes"

    # Explicit ENABLE_*=no disables a stack even if a leftover container is running.
    # Auto-detect from running containers only when the preference is unset (or during
    # unregistered --logs inspection where include_stopped=yes).
    if command -v docker >/dev/null 2>&1; then
        while IFS= read -r service; do
            case "$service" in
                grafana|loki|promtail|prometheus|alertmanager|jaeger)
                    if [ "$include_stopped" = "yes" ] || [ -z "${ENABLE_MONITORING:-}" ]; then
                        HAS_MONITORING="yes"
                    fi
                    ;;
                tor|tor-ingress)
                    if [ "$include_stopped" = "yes" ] || [ -z "${ENABLE_TOR:-}" ]; then
                        HAS_TOR="yes"
                    fi
                    ;;
                mcp)
                    if [ "$include_stopped" = "yes" ] || [ -z "${ENABLE_MCP:-}" ]; then
                        HAS_MCP="yes"
                    fi
                    ;;
            esac
        done < <(docker "${docker_ps_args[@]}" \
            --filter "label=com.docker.compose.project=$project_name" \
            --format '{{.Label "com.docker.compose.service"}}' 2>/dev/null || true)
    fi
}

configure_enabled_stacks() {
    configure_compose_files "$HAS_MONITORING" "$HAS_TOR"
    MCP_PROFILE=""
    if [ "$HAS_MCP" = "yes" ]; then
        MCP_PROFILE="--profile mcp"
    fi
    return 0
}

ensure_grafana_migration_image() {
    local image="sanctuary-grafana-migration:${SANCTUARY_IMAGE_TAG:-local}"
    docker image inspect "$image" >/dev/null 2>&1 && return 0
    if [ "$IS_OFFLINE_INSTALL" = true ]; then
        echo "Error: packaged Grafana migration image is missing on an offline install." >&2
        echo "Apply the official full offline bundle before starting monitoring." >&2
        exit 1
    fi
    echo "Packaged Grafana migration image not found - building..."
    docker compose "${COMPOSE_FILE_ARGS[@]}" build grafana-password-migration
}

ensure_tor_image() {
    local image="sanctuary-tor:${SANCTUARY_IMAGE_TAG:-local}"
    docker image inspect "$image" >/dev/null 2>&1 && return 0
    if [ "$IS_OFFLINE_INSTALL" = true ]; then
        echo "Error: packaged Tor image is missing on an offline install." >&2
        echo "Apply the official full offline bundle before starting Tor." >&2
        exit 1
    fi
    echo "Tor image not found - building..."
    docker compose "${COMPOSE_FILE_ARGS[@]}" build tor
}

# Existing volumes and networks keep their creation labels (see
# deployment_pin_resource_labels), so Compose sees them unchanged. Compose up
# still reads stdin from /dev/null: if a volume's definition ever differs, a
# terminal would get "Recreate (data will be lost)? [y/N]", while without one
# Compose keeps the volume and carries on.
# Idempotent: re-running it leaves an already-running postgres untouched.
start_postgres_service() {
    local profiles="$1"
    local postgres_up_flags="$2"
    deployment_pin_resource_labels || return 1
    docker compose "${COMPOSE_FILE_ARGS[@]}" $profiles up $postgres_up_flags postgres < /dev/null
}

start_compose_stack() {
    local profiles="$1"
    local up_flags="$2"
    local build_mode="${3:-none}"
    local postgres_up_flags="-d"

    if [ "$IS_OFFLINE_INSTALL" = true ] && docker compose up --help 2>&1 | grep -q -- '--pull'; then
        postgres_up_flags="$postgres_up_flags --pull never"
    fi

    if deployment_stage_before build_completed; then
        deployment_transition build_started
        if [ "$build_mode" = rebuild ]; then
            echo "Building fresh images (no cache)..."
            docker compose "${COMPOSE_FILE_ARGS[@]}" build --no-cache
        elif [ "$build_mode" = build ]; then
            docker compose "${COMPOSE_FILE_ARGS[@]}" build
        fi

        if docker compose "${COMPOSE_FILE_ARGS[@]}" config --services | grep -qx grafana; then
            ensure_grafana_migration_image
        fi
        if docker compose "${COMPOSE_FILE_ARGS[@]}" config --services | grep -qx tor; then
            ensure_tor_image
        fi
        deployment_transition build_completed
    fi

    if deployment_stage_before postgres_started; then
        deployment_verify_legacy_preconditions
        if docker compose "${COMPOSE_FILE_ARGS[@]}" config --services | grep -qx grafana; then
            bash "$SCRIPT_DIR/scripts/ops/run-grafana-password-migration.sh" \
                "$SCRIPT_DIR" "${COMPOSE_FILE_ARGS[@]}"
        fi
        # Every profile and orphaned overlay service goes, never a volume.
        if deployment_previous_generation_running; then
            echo "Stopping the previous deployment generation (volumes are kept)..."
            docker compose "${COMPOSE_FILE_ARGS[@]}" --profile '*' down --remove-orphans
        fi
        start_postgres_service "$profiles" "$postgres_up_flags"
        deployment_transition postgres_started
    fi
    if deployment_stage_before password_reconciled; then
        start_postgres_service "$profiles" "$postgres_up_flags"
        SANCTUARY_PROJECT_DIR="$SCRIPT_DIR" bash "$SCRIPT_DIR/scripts/reconcile-postgres-password.sh"
        deployment_transition password_reconciled
    fi
    if deployment_stage_before stack_started; then
        deployment_pin_resource_labels || return 1
        docker compose "${COMPOSE_FILE_ARGS[@]}" $profiles up $up_flags < /dev/null
        deployment_transition stack_started
    fi
    reload_tls_consumers_if_renewed
    if deployment_stage_before health_verified; then
        wait_for_routed_api
        deployment_transition health_verified
    fi
    deployment_verify_legacy_upgrade
    deployment_activate
}

prepare_start_lock() {
    deployment_lock_only_acquire
    trap deployment_lock_release EXIT
    ensure_runtime_generated_secrets
    check_ssl_expiry
}

resolve_start_deployment() {
    deployment_begin "$HAS_MONITORING" "$HAS_TOR" "$HAS_MCP"
    deployment_verify_legacy_preconditions
    MCP_PROFILE=""
}

wait_for_routed_api() {
    local deadline=$((SECONDS + 60)) api_url
    # The probe runs inside the frontend container, so it must target nginx's
    # internal listen ports (docker/nginx/docker-entrypoint.sh), not the
    # published HTTPS_PORT/HTTP_PORT that map onto them from the host.
    if [ -f "$SSL_DIR/fullchain.pem" ]; then
        api_url="https://localhost:${NGINX_HTTPS_PORT:-8443}/api/v1/health"
    else
        api_url="http://localhost:${NGINX_HTTP_PORT:-8080}/api/v1/health"
    fi
    echo "Verifying the browser-routed backend API..."
    while [ "$SECONDS" -lt "$deadline" ]; do
        if docker compose "${COMPOSE_FILE_ARGS[@]}" exec -T frontend \
            wget -q -O /dev/null --no-check-certificate "$api_url" 2>/dev/null; then
            return 0
        fi
        sleep 2
    done
    echo "Error: browser-routed backend API is unavailable at $api_url" >&2
    return 1
}

print_deployment_status() {
    local deploy_dir="$SANCTUARY_RUNTIME_DIR/ownership/deployments/$SANCTUARY_DEPLOYMENT_ID"
    local active_gen="none" pending_gen="none" prepared_gen="none"
    if [ -f "$deploy_dir/active-revision.json" ]; then
        active_gen="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(d.generation ?? "none"));' "$deploy_dir/active-revision.json" 2>/dev/null || echo unknown)"
    fi
    if [ -f "$deploy_dir/pending-revision.json" ]; then
        pending_gen="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(`${d.generation ?? "unknown"} (${d.stage ?? "unknown"})`);' "$deploy_dir/pending-revision.json" 2>/dev/null || echo unknown)"
    fi
    if [ -f "$deploy_dir/prepared-revision.json" ]; then
        prepared_gen="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(d.generation ?? "none"));' "$deploy_dir/prepared-revision.json" 2>/dev/null || echo unknown)"
    fi

    detect_enabled_stacks
    echo "Sanctuary Deployment Status"
    echo "  Env file:       $ENV_FILE"
    echo "  SSL dir:        $SSL_DIR"
    echo "  Project:        $SANCTUARY_PROJECT"
    echo "  Deployment ID:  $SANCTUARY_DEPLOYMENT_ID"
    echo "  Revisions:      active=$active_gen pending=$pending_gen prepared=$prepared_gen"
    echo "  Stacks:         monitoring=$HAS_MONITORING tor=$HAS_TOR mcp=$HAS_MCP"
    echo "  Services:"
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
        local services
        services="$(docker ps -a \
            --filter "label=com.docker.compose.project=$SANCTUARY_PROJECT" \
            --format '    {{.Label "com.docker.compose.service"}}: {{.Status}}' 2>/dev/null || true)"
        if [ -n "$services" ]; then
            printf '%s\n' "$services"
        else
            echo "    (no containers found for project '$SANCTUARY_PROJECT')"
        fi
    else
        echo "    (Docker unavailable)"
    fi
}

configure_compose_files

case "$ACTION" in
    stop)
        echo "Stopping Sanctuary..."
        "$SCRIPT_DIR/scripts/ownership/run-operator-compose.sh" down
        echo "Sanctuary stopped."
        ;;
    abort-pending)
        echo "Aborting pending deployment revision..."
        IFS=$'\t' read -r _ aborted_gen active_gen <<< "$(deployment_abort_pending)"
        echo "Aborted pending generation ${aborted_gen}. Active generation: ${active_gen}."
        ;;
    discard-prepared)
        echo "Discarding prepared deployment revision..."
        IFS=$'\t' read -r _ discarded_gen active_gen <<< "$(deployment_discard_prepared)"
        echo "Discarded prepared generation ${discarded_gen}. Active generation: ${active_gen}."
        ;;
    logs)
        active_pointer="$SANCTUARY_RUNTIME_DIR/ownership/deployments/$SANCTUARY_DEPLOYMENT_ID/active-revision.json"
        if [ -f "$active_pointer" ]; then
            "$SCRIPT_DIR/scripts/ownership/run-operator-compose.sh" logs -f
        else
            detect_enabled_stacks yes
            configure_enabled_stacks
            docker compose -p "$SANCTUARY_PROJECT" --env-file "$ENV_FILE" "${COMPOSE_FILE_ARGS[@]}" $MCP_PROFILE logs -f
        fi
        ;;
    status)
        print_deployment_status
        ;;
    start)
        if [ "$OPT_REBUILD" = true ] && [ "$IS_OFFLINE_INSTALL" = true ] && [ "${SANCTUARY_ALLOW_OFFLINE_REBUILD:-false}" != "true" ]; then
            echo "Error: --rebuild is disabled for offline installs."
            echo "Apply a newer signed offline bundle with ./install.sh --offline-bundle <bundle.tar.gz>."
            echo "Set SANCTUARY_ALLOW_OFFLINE_REBUILD=true only for deliberate development recovery."
            exit 1
        fi

        if [ "$OPT_REBUILD" = true ]; then
            echo "Rebuilding and starting Sanctuary..."
        else
            echo "Starting Sanctuary..."
        fi

        if [ "$OPT_WITH_AI" = true ]; then
            echo ""
            echo "Note: --with-ai no longer starts a bundled model container."
            echo "      Run Ollama, LM Studio, or another trusted provider outside Sanctuary,"
            echo "      then configure its endpoint in Admin → AI Settings."
            echo ""
        fi

        detect_enabled_stacks
        if [ -n "$OPT_MONITORING" ]; then
            HAS_MONITORING="$OPT_MONITORING"
            ENABLE_MONITORING="$OPT_MONITORING"
            export ENABLE_MONITORING
        fi
        if [ -n "$OPT_TOR" ]; then
            HAS_TOR="$OPT_TOR"
            ENABLE_TOR="$OPT_TOR"
            export ENABLE_TOR
        fi
        if [ -n "$OPT_MCP" ]; then
            HAS_MCP="$OPT_MCP"
            ENABLE_MCP="$OPT_MCP"
            export ENABLE_MCP
        fi

        configure_enabled_stacks
        prepare_start_lock
        [ -n "$OPT_MONITORING" ] && persist_runtime_env_value "ENABLE_MONITORING" "$OPT_MONITORING"
        [ -n "$OPT_TOR" ] && persist_runtime_env_value "ENABLE_TOR" "$OPT_TOR"
        [ -n "$OPT_MCP" ] && persist_runtime_env_value "ENABLE_MCP" "$OPT_MCP"
        resolve_start_deployment

        if [ "$OPT_REBUILD" = true ]; then
            # Generate SSL certificates if missing and openssl is available
            if [ ! -f "$SSL_DIR/fullchain.pem" ] || [ ! -f "$SSL_DIR/privkey.pem" ]; then
                if command -v openssl &>/dev/null; then
                    echo "Generating SSL certificates..."
                    mkdir -p "$SSL_DIR"
                    chmod +x "$SCRIPT_DIR/docker/nginx/ssl/generate-certs.sh" 2>/dev/null || true
                    if SANCTUARY_SSL_DIR="$SSL_DIR" bash "$SCRIPT_DIR/docker/nginx/ssl/generate-certs.sh" localhost; then
                        echo "SSL certificates generated successfully"
                    else
                        echo "Warning: Failed to generate SSL certificates"
                    fi
                else
                    echo "Warning: SSL certificates missing and openssl not available"
                    echo "  Install openssl to enable HTTPS: sudo apt install openssl"
                fi
            fi
            start_compose_stack "$MCP_PROFILE" "-d --no-build" rebuild
        else
            set_start_flags
            start_compose_stack "$MCP_PROFILE" "$UP_FLAGS" "$BUILD_MODE"
        fi

        echo ""
        echo "Sanctuary is running at https://localhost:${HTTPS_PORT}"
        if [ "$OPT_MCP" = "yes" ]; then
            echo "MCP endpoint: http://${MCP_BIND_ADDRESS:-127.0.0.1}:${MCP_PORT:-3003}/mcp"
        fi
        if [ "$OPT_MONITORING" = "yes" ]; then
            echo ""
            echo "Monitoring:"
            echo "  Grafana: http://localhost:${GRAFANA_PORT:-3000}"
            echo "    Username: admin"
            echo "    Password: (your GRAFANA_PASSWORD)"
        fi
        if [ "$OPT_TOR" = "yes" ]; then
            echo ""
            echo "Tor hidden service address:"
            echo "  docker exec ${TOR_CONTAINER_NAME:-${SANCTUARY_PROJECT:-sanctuary}-tor} cat /var/lib/tor/hidden_service/hostname"
        fi
        ;;
esac
