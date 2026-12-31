#!/usr/bin/env bash
# ============================================
# Sanctuary Bitcoin Wallet - Uninstall Script
# ============================================
#
# This script removes the exact active Sanctuary deployment. Data deletion is
# separately confirmed; shared or name-only image/volume cleanup is forbidden.
#
# Usage:
#   ./uninstall.sh                 # Remove containers and preserve all data
#   ./uninstall.sh --delete-data   # Separately confirm active-deployment data deletion
#   ./uninstall.sh --force         # Skip the keep-data confirmation prompt
#
# ============================================

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
# shellcheck source=scripts/ownership/producer-hooks.sh
. "$SCRIPT_DIR/scripts/ownership/producer-hooks.sh"

# Colors
RED='\033[0;31m'
YELLOW='\033[1;33m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

# Options
FORCE=false
KEEP_DATA=true
DATA_OPTION=""

# Parse arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        --force|-f)
            FORCE=true
            shift
            ;;
        --keep-data)
            [ -z "$DATA_OPTION" ] || { echo "Choose only one data option." >&2; exit 1; }
            KEEP_DATA=true
            DATA_OPTION=keep
            shift
            ;;
        --delete-data)
            [ -z "$DATA_OPTION" ] || { echo "Choose only one data option." >&2; exit 1; }
            KEEP_DATA=false
            DATA_OPTION=delete
            shift
            ;;
        --help|-h)
            echo "Usage: ./uninstall.sh [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  --force, -f    Skip confirmation prompts"
            echo "  --keep-data    Remove containers and preserve all volumes (default)"
            echo "  --delete-data  Delete non-external volumes managed by the exact active deployment"
            echo "  --help, -h     Show this help message"
            exit 0
            ;;
        *)
            echo "Unknown option: $1"
            echo "Run ./uninstall.sh --help for usage"
            exit 1
            ;;
    esac
done

ownership_prepare_operator_compose "$SCRIPT_DIR"

# Files from installations that kept secrets inside the checkout. They are the
# only host files --delete-data removes. This list and print_kept_host_state
# follow config/deployment-state-manifest.json;
# tests/config/deploymentStateManifest.test.ts compares them.
LEGACY_CHECKOUT_FILES=(
    ".env"
    ".env.local"
    "docker/nginx/ssl/fullchain.pem"
    "docker/nginx/ssl/privkey.pem"
)

same_file() {
    [ -e "$1" ] && [ -e "$2" ] && [ "$1" -ef "$2" ]
}

# Print the legacy checkout files that exist, one per line.
legacy_checkout_files_present() {
    local legacy_file
    for legacy_file in "${LEGACY_CHECKOUT_FILES[@]}"; do
        if [ -e "$SCRIPT_DIR/$legacy_file" ]; then
            printf '%s\n' "$SCRIPT_DIR/$legacy_file"
        fi
    done
}

# Host state that uninstall never removes, with or without --delete-data.
print_kept_host_state() {
    local runtime_dir="$SANCTUARY_RUNTIME_DIR"
    local entry kept_path
    local -a entries=(
        "$runtime_dir/sanctuary.env|secrets, including the encryption key that a database backup needs"
        "$runtime_dir/ssl/|TLS certificate and private key"
        "$runtime_dir/ownership/|deployment records, registrations and locks"
        "$runtime_dir/recovery/|2FA reset recovery backups"
        "$runtime_dir/compose-resource-labels.$SANCTUARY_PROJECT.yml|generated Compose label overlay"
        "$runtime_dir/backups/|pre-upgrade backup archives"
    )
    # An env file or TLS directory moved with SANCTUARY_ENV_FILE or
    # SANCTUARY_SSL_DIR is kept as well.
    if [ -e "$SANCTUARY_ENV_FILE" ] \
        && ! same_file "$SANCTUARY_ENV_FILE" "$runtime_dir/sanctuary.env" \
        && ! same_file "$SANCTUARY_ENV_FILE" "$SCRIPT_DIR/.env" \
        && ! same_file "$SANCTUARY_ENV_FILE" "$SCRIPT_DIR/.env.local"; then
        entries+=("$SANCTUARY_ENV_FILE|the env file this deployment uses")
    fi
    if [ -e "$SANCTUARY_SSL_DIR" ] \
        && ! same_file "$SANCTUARY_SSL_DIR" "$runtime_dir/ssl" \
        && ! same_file "$SANCTUARY_SSL_DIR" "$SCRIPT_DIR/docker/nginx/ssl"; then
        entries+=("$SANCTUARY_SSL_DIR|the TLS directory this deployment uses")
    fi
    for entry in "${entries[@]}"; do
        kept_path="${entry%%|*}"
        if [ -e "$kept_path" ]; then
            echo "  - $kept_path"
            echo "      ${entry#*|}"
        else
            echo "  - $kept_path (not present)"
        fi
    done
    echo "  - Docker images and the shared build cache"
    echo "  - Volumes that are external or were adopted from an older installation"
    echo "  - Host database dumps and their systemd timer, if you installed them"
    echo "      (the sanctuary-backup systemd user timer keeps running until you disable it)"
}

echo ""
echo -e "${RED}╔═══════════════════════════════════════════════════════════╗${NC}"
echo -e "${RED}║              SANCTUARY UNINSTALL                          ║${NC}"
echo -e "${RED}╚═══════════════════════════════════════════════════════════╝${NC}"
echo ""

if [ "$KEEP_DATA" = true ]; then
    echo -e "${YELLOW}This will remove:${NC}"
    echo "  - All Docker containers"
    echo ""
    echo -e "${GREEN}This will KEEP:${NC}"
    echo "  - All Docker volumes, including database and Redis data"
    print_kept_host_state
    echo ""
else
    echo -e "${YELLOW}This will permanently delete:${NC}"
    echo "  - All Docker containers"
    echo "  - Non-external volumes managed by the exact active deployment:"
    echo "      the database, Redis data, the in-app scheduled backups and support-capture files;"
    echo "      monitoring data and the Tor onion-service key when those stacks are enabled"
    legacy_present="$(legacy_checkout_files_present)"
    if [ -n "$legacy_present" ]; then
        echo "  - Secrets and certificates that an older installation kept inside this checkout:"
        while IFS= read -r legacy_path; do
            if same_file "$legacy_path" "$SANCTUARY_ENV_FILE"; then
                echo -e "      $legacy_path ${RED}(the env file this deployment uses; its encryption key goes with it)${NC}"
            else
                echo "      $legacy_path"
            fi
        done <<< "$legacy_present"
    fi
    echo ""
    echo -e "${GREEN}This will NOT delete (remove these by hand if you want them gone):${NC}"
    print_kept_host_state
    echo ""
    echo -e "${RED}YOUR WALLET DATA WILL BE PERMANENTLY LOST!${NC}"
    echo ""
    echo "Consider backing up first:"
    echo -e "  ${GREEN}docker exec \$(./scripts/ownership/run-operator-compose.sh ps -q postgres) pg_dump -U sanctuary sanctuary > backup.sql${NC}"
    echo "Keep a copy of $SANCTUARY_ENV_FILE with it. Encrypted columns in a database"
    echo "backup cannot be read without the ENCRYPTION_KEY and ENCRYPTION_SALT in that file."
    echo ""
fi

if [ "$FORCE" = false ]; then
    if [ "$KEEP_DATA" = true ]; then
        read -p "Continue with uninstall (keeping data)? [y/N] " -n 1 -r
    else
        read -p "Type 'DELETE' to confirm complete uninstallation: " confirm
    fi
    echo ""

    if [ "$KEEP_DATA" = true ]; then
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            echo "Uninstall cancelled."
            exit 0
        fi
    else
        if [ "$confirm" != "DELETE" ]; then
            echo "Uninstall cancelled."
            exit 0
        fi
    fi
fi

echo ""
echo "Stopping and removing containers..."

operator_compose=("$SCRIPT_DIR/scripts/ownership/run-operator-compose.sh")
if [ "$KEEP_DATA" = false ]; then
    operator_compose+=(--confirm-data-delete)
fi
operator_compose+=(down --remove-orphans)
if [ "$KEEP_DATA" = false ]; then
    operator_compose+=(--volumes)
fi
if ! "${operator_compose[@]}"; then
    echo -e "${RED}Failed to stop the Sanctuary Compose project; uninstall aborted before data removal.${NC}" >&2
    exit 1
fi

echo "Docker images, external or unregistered legacy volumes, and shared build cache were preserved."

REMOVED_LEGACY_FILES=()
if [ "$KEEP_DATA" = false ]; then
    echo "Removing legacy secrets and certificates from this checkout..."
    for legacy_file in "${LEGACY_CHECKOUT_FILES[@]}"; do
        [ -e "$SCRIPT_DIR/$legacy_file" ] || continue
        if rm -f -- "$SCRIPT_DIR/$legacy_file" 2>/dev/null; then
            REMOVED_LEGACY_FILES+=("$SCRIPT_DIR/$legacy_file")
        else
            echo -e "${YELLOW}Could not remove $SCRIPT_DIR/$legacy_file${NC}" >&2
        fi
    done

    LEFTOVER_VOLUMES=""
    if command -v docker >/dev/null 2>&1; then
        LEFTOVER_VOLUMES="$(docker volume ls -q \
            --filter "label=com.docker.compose.project=$SANCTUARY_PROJECT" 2>/dev/null || true)"
    fi
    if [ -n "$LEFTOVER_VOLUMES" ]; then
        echo ""
        echo -e "${YELLOW}Leftover Docker volumes for project '$SANCTUARY_PROJECT' (from previously enabled optional stacks or external/adopted volumes):${NC}"
        while IFS= read -r vol; do
            [ -n "$vol" ] || continue
            echo "  - $vol"
        done <<< "$LEFTOVER_VOLUMES"
    fi
fi

echo ""
echo -e "${GREEN}╔═══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║              UNINSTALL COMPLETE                           ║${NC}"
echo -e "${GREEN}╚═══════════════════════════════════════════════════════════╝${NC}"
echo ""

if [ "$KEEP_DATA" = true ]; then
    echo "Containers removed. Your database and configuration are preserved."
    echo ""
    echo "Left in place:"
    echo "  - All Docker volumes, including database and Redis data"
    print_kept_host_state
    echo ""
    echo "To reinstall: ./install.sh"
    echo "To delete active-deployment data: ./uninstall.sh --delete-data"
else
    echo "Deployment-managed data was removed; external or legacy volumes were preserved."
    echo ""
    echo "Removed:"
    echo "  - Containers, and the volumes the active deployment created"
    for removed_file in "${REMOVED_LEGACY_FILES[@]}"; do
        echo "  - $removed_file"
    done
    echo ""
    echo "Left in place (remove these by hand if you want them gone):"
    print_kept_host_state
    echo ""
    echo "docs/reference/deployment-state.md describes each item."
    echo ""
    echo "The checkout was preserved. Review it and any external volumes separately before"
    echo "using your operating system's recoverable trash action."
    echo ""
    echo "To reinstall: ./install.sh"
fi
echo ""
