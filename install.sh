#!/usr/bin/env bash
# ============================================
# Sanctuary Bitcoin Wallet - Install Script
# ============================================
#
# One-liner installation:
#   curl -fsSL https://raw.githubusercontent.com/nekoguntai-castle/sanctuary/main/install.sh | bash
#
# Or download and run:
#   ./install.sh
#
# This script handles repository management (clone/update/version checkout),
# then delegates to scripts/setup.sh for configuration and startup.
#
# GitHub is the canonical online source for repository and release distribution.
# Offline bundle installation remains available without GitHub connectivity.
#
# ============================================

# Requires bash 4.4+; macOS ships 3.2, so fail fast. Keep this the first
# command at top level so it stays parse-safe on bash 3.2.
if [ -z "${BASH_VERSINFO:-}" ] || [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 4 ]; }; then echo "Sanctuary requires bash 4.4+ (found ${BASH_VERSION:-unknown}). On macOS: brew install bash, then re-run." >&2; exit 1; fi

set -e

INSTALL_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd 2>/dev/null || pwd)"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Configuration
INSTALL_DIR="${SANCTUARY_DIR:-$HOME/sanctuary}"
SKIP_GIT_CHECKOUT="${SKIP_GIT_CHECKOUT:-false}"  # Set to 'true' in CI to skip version checkout
DEFAULT_RUNTIME_DIR="${SANCTUARY_RUNTIME_DIR:-$HOME/.config/sanctuary}"
DEFAULT_ENV_FILE="$DEFAULT_RUNTIME_DIR/sanctuary.env"
OFFLINE_BUNDLE="${SANCTUARY_OFFLINE_BUNDLE:-}"
OFFLINE_STAGE_DIR=""
OFFLINE_PREPARED=false
OFFLINE_PUBLIC_KEY="${SANCTUARY_OFFLINE_PUBLIC_KEY:-}"
ALLOW_UNSIGNED_DEV_BUNDLE=false
ALLOW_DOWNGRADE="${SANCTUARY_ALLOW_DOWNGRADE:-false}"
ASSUME_YES="${SANCTUARY_ASSUME_YES:-false}"
SKIP_UPGRADE_BACKUP="${SANCTUARY_SKIP_UPGRADE_BACKUP:-false}"
OFFLINE_TARGET_VERSION=""
OFFLINE_MODE=false
SOURCE_OPTION=""
REPO_URL="https://github.com/nekoguntai-castle/sanctuary.git"
RELEASE_API_URL="https://api.github.com/repos/nekoguntai-castle/sanctuary/releases/latest"
PLATFORM_NAME="GitHub"
INSTALL_DEPLOYMENT_LOCK_ACTIVE=false

install_cleanup() {
    local status=$?
    if [ "$INSTALL_DEPLOYMENT_LOCK_ACTIVE" = true ]; then
        install_deployment_lock_release || true
    fi
    if [ -n "$OFFLINE_STAGE_DIR" ] && [ -d "$OFFLINE_STAGE_DIR" ]; then
        rm -rf -- "$OFFLINE_STAGE_DIR"
    fi
    return "$status"
}
trap install_cleanup EXIT

resolve_install_project_identity() {
    local compose_project="${COMPOSE_PROJECT_NAME:-}"
    local sanctuary_project="${SANCTUARY_PROJECT:-}"
    if [ -n "$compose_project" ] && [ -n "$sanctuary_project" ] \
        && [ "$compose_project" != "$sanctuary_project" ]; then
        echo "SANCTUARY_PROJECT and COMPOSE_PROJECT_NAME must match" >&2
        return 1
    fi
    local selected="${compose_project:-${sanctuary_project:-sanctuary}}"
    if [[ ! "$selected" =~ ^[A-Za-z0-9_.-]{1,128}$ ]] \
        || [ "$selected" = . ] || [ "$selected" = .. ]; then
        echo "project identity has an invalid format" >&2
        return 1
    fi
    SANCTUARY_PROJECT="$selected"
}

load_persisted_install_ownership_identity() {
    local env_file="$1"
    [ -f "$env_file" ] || return 0
    local identity_output persisted_project persisted_deployment
    identity_output="$(node --input-type=module - "$env_file" <<'NODE'
import { readFileSync } from 'node:fs';

const values = new Map();
for (const line of readFileSync(process.argv[2], 'utf8').split(/\r?\n/u)) {
  const match = line.match(/^\s*(?:export\s+)?(SANCTUARY_PROJECT|SANCTUARY_DEPLOYMENT_ID)=(.*?)\s*$/u);
  if (!match) {
    if (/^\s*(?:export\s+)?(?:SANCTUARY_PROJECT|SANCTUARY_DEPLOYMENT_ID)\s*=/u.test(line)) {
      throw new Error('persisted ownership identity has an invalid assignment');
    }
    continue;
  }
  let value = match[2];
  if ((value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  const prior = values.get(match[1]);
  if (prior !== undefined && prior !== value) {
    throw new Error(`persisted ${match[1]} has conflicting assignments`);
  }
  values.set(match[1], value);
}
const project = values.get('SANCTUARY_PROJECT') ?? '';
const deployment = values.get('SANCTUARY_DEPLOYMENT_ID') ?? '';
if (project && (!/^[A-Za-z0-9_.-]{1,128}$/u.test(project) || ['.', '..'].includes(project))) {
  throw new Error('persisted SANCTUARY_PROJECT has an invalid format');
}
if (deployment && !/^[a-z0-9][a-z0-9._:-]{0,127}$/u.test(deployment)) {
  throw new Error('persisted SANCTUARY_DEPLOYMENT_ID has an invalid format');
}
process.stdout.write(`${project}|${deployment}`);
NODE
)"
    IFS='|' read -r persisted_project persisted_deployment <<< "$identity_output"
    if [ -n "$persisted_project" ]; then
        if { [ -n "${SANCTUARY_PROJECT:-}" ] && [ "$SANCTUARY_PROJECT" != "$persisted_project" ]; } \
            || { [ -n "${COMPOSE_PROJECT_NAME:-}" ] && [ "$COMPOSE_PROJECT_NAME" != "$persisted_project" ]; }; then
            echo "persisted and requested project identities must match" >&2
            return 1
        fi
        SANCTUARY_PROJECT="$persisted_project"
    fi
    if [ -n "$persisted_deployment" ]; then
        if [ -n "${SANCTUARY_DEPLOYMENT_ID:-}" ] \
            && [ "$SANCTUARY_DEPLOYMENT_ID" != "$persisted_deployment" ]; then
            echo "persisted and requested deployment identities must match" >&2
            return 1
        fi
        SANCTUARY_DEPLOYMENT_ID="$persisted_deployment"
    fi
}

install_deployment_lock_runtime() {
    node --input-type=module - "$1" <<'NODE'
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const action = process.argv[2];
const runtimeDirectory = process.env.SANCTUARY_RUNTIME_DIR;
const deploymentId = process.env.SANCTUARY_DEPLOYMENT_ID;
const operationRunId = process.env.SANCTUARY_OPERATION_RUN_ID;
const project = process.env.SANCTUARY_PROJECT;
const controllerPid = Number(process.env.SANCTUARY_LOCK_CONTROLLER_PID);
if (!runtimeDirectory || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(deploymentId ?? '')
  || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(operationRunId ?? '')
  || !/^[A-Za-z0-9_.-]{1,128}$/.test(project ?? '') || ['.', '..'].includes(project)
  || !Number.isSafeInteger(controllerPid) || controllerPid < 1) {
  throw new Error('installer deployment lock identity is invalid');
}

const deploymentRoot = path.join(path.resolve(runtimeDirectory), 'ownership', 'deployments', deploymentId);
const testRoot = process.env.SANCTUARY_TEST_PROJECT_LOCK_ROOT;
if (testRoot && process.env.SANCTUARY_ALLOW_TEST_PROJECT_LOCK_ROOT !== 'true') {
  throw new Error('test project lock root requires an explicit test-only guard');
}
const uid = typeof process.getuid === 'function' ? process.getuid() : null;
if (uid === null) throw new Error('project mutation locks require a stable numeric user identity');
const projectLockRoot = testRoot
  ? (testRoot === '@runtime'
      ? path.join(path.resolve(runtimeDirectory), 'ownership', 'test-project-locks')
      : path.resolve(testRoot))
  : path.join('/tmp', `sanctuary-ownership-${uid}`, 'project-locks');
const projectDigest = createHash('sha256')
  .update(JSON.stringify({ composeProjectName: project })).digest('hex');
const projectRoot = path.join(projectLockRoot, projectDigest);
const deploymentLockPath = path.join(deploymentRoot, 'mutation-lock');
const projectLockPath = path.join(projectRoot, 'mutation-lock');
const processStartIdentity = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    if (fields[19]) return `linux-boot-ticks:${fields[19]}`;
  } catch {}
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  const start = result.status === 0 ? result.stdout.trim() : '';
  if (!start) throw new Error(`cannot determine process start identity for PID ${pid}`);
  return `ps-lstart:${start}`;
};
const canonical = (value) => JSON.stringify(value, Object.keys(value).sort());
const fsyncDirectory = (directory) => {
  const descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
};
const ensureOwnerDirectory = (directory, label) => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (realpathSync(directory) !== path.resolve(directory)) throw new Error(`${label} path traverses a symlink`);
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()
    || (typeof process.getuid === 'function' && info.uid !== process.getuid())
    || (info.mode & 0o077) !== 0) {
    throw new Error(`${label} directory must be owner-only`);
  }
};
const removeTempSiblings = (directory) => {
  for (const name of readdirSync(directory)) {
    if (/\.tmp-\d+-[0-9a-f-]+$/.test(name)) {
      try { unlinkSync(path.join(directory, name)); } catch {}
    }
  }
};
const writeLock = (lockPath, owner) => {
  const parent = path.dirname(lockPath);
  ensureOwnerDirectory(parent, 'installer mutation lock');
  try { mkdirSync(lockPath, { mode: 0o700 }); } catch (error) {
    if (error.code === 'EEXIST') throw new Error('deployment mutation lock is already held');
    throw error;
  }
  const ownerPath = path.join(lockPath, 'owner.json');
  const tempPath = `${ownerPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tempPath, canonical(owner), { flag: 'wx', mode: 0o600 });
    const descriptor = openSync(tempPath, constants.O_RDONLY);
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    linkSync(tempPath, ownerPath);
    unlinkSync(tempPath);
    fsyncDirectory(lockPath);
    fsyncDirectory(parent);
  } catch (error) {
    try { unlinkSync(tempPath); } catch {}
    try { unlinkSync(ownerPath); } catch {}
    try { removeTempSiblings(lockPath); rmdirSync(lockPath); } catch {}
    throw error;
  }
};
const assertOwned = (lockPath, token) => {
  const owner = JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
  if (owner.token !== token || owner.operationRunId !== operationRunId || owner.pid !== controllerPid
    || owner.processStartIdentity !== processStartIdentity(controllerPid)) {
    throw new Error('installer mutation lock ownership changed');
  }
};
const removeLock = (lockPath) => {
  const ownerPath = path.join(lockPath, 'owner.json');
  unlinkSync(ownerPath);
  removeTempSiblings(lockPath);
  fsyncDirectory(lockPath);
  rmdirSync(lockPath);
  fsyncDirectory(path.dirname(lockPath));
};

if (action === 'acquire') {
  const now = new Date().toISOString();
  const owner = {
    acquiredAt: now,
    generation: null,
    heartbeatAt: now,
    journalPath: null,
    lockVersion: 1,
    operationRunId,
    pid: controllerPid,
    processStartIdentity: processStartIdentity(controllerPid),
    token: randomUUID(),
  };
  writeLock(projectLockPath, owner);
  try {
    writeLock(deploymentLockPath, owner);
  } catch (error) {
    removeLock(projectLockPath);
    throw error;
  }
  process.stdout.write(owner.token);
} else if (action === 'release') {
  const deploymentToken = process.env.SANCTUARY_DEPLOYMENT_LOCK_TOKEN;
  const projectToken = process.env.SANCTUARY_PROJECT_LOCK_TOKEN;
  if (!deploymentToken || deploymentToken !== projectToken) {
    throw new Error('installer deployment and project lock tokens differ');
  }
  assertOwned(deploymentLockPath, deploymentToken);
  assertOwned(projectLockPath, projectToken);
  removeLock(deploymentLockPath);
  removeLock(projectLockPath);
} else {
  throw new Error('installer deployment lock action is invalid');
}
NODE
}

install_deployment_lock_release() {
    [ "${DEPLOYMENT_LOCK_OWNERSHIP:-}" = owned ] || return 0
    [ -n "${SANCTUARY_DEPLOYMENT_LOCK_TOKEN:-}" ] || return 0
    install_deployment_lock_runtime release
    DEPLOYMENT_LOCK_OWNERSHIP=released
    SANCTUARY_PROJECT_LOCK_OWNERSHIP=released
    INSTALL_DEPLOYMENT_LOCK_ACTIVE=false
}

ensure_install_deployment_lock() {
    [ "$INSTALL_DEPLOYMENT_LOCK_ACTIVE" = true ] && return 0
    local node_major
    node_major="$(node --version 2>/dev/null | sed -n 's/^v\([0-9][0-9]*\).*/\1/p')"
    if [ -z "$node_major" ] || [ "$node_major" -lt 24 ]; then
        echo -e "${RED}✗${NC} Node.js 24 or newer is required before upgrading Sanctuary."
        return 1
    fi
    SANCTUARY_PROJECT_DIR="$INSTALL_DIR"
    SANCTUARY_RUNTIME_DIR="$DEFAULT_RUNTIME_DIR"
    SANCTUARY_ENV_FILE="$(resolve_runtime_env_file)"
    load_persisted_install_ownership_identity "$SANCTUARY_ENV_FILE"
    resolve_install_project_identity
    SANCTUARY_DEPLOYMENT_ID="${SANCTUARY_DEPLOYMENT_ID:-deploy-$SANCTUARY_PROJECT}"
    SANCTUARY_OPERATION_RUN_ID="${SANCTUARY_OPERATION_RUN_ID:-run-$(date -u +%Y%m%d-%H%M%S)-$$-$(node -e 'process.stdout.write(crypto.randomUUID().slice(0, 8))')}"
    SANCTUARY_LOCK_CONTROLLER_PID="${SANCTUARY_LOCK_CONTROLLER_PID:-$$}"
    export SANCTUARY_PROJECT_DIR SANCTUARY_RUNTIME_DIR SANCTUARY_ENV_FILE SANCTUARY_PROJECT
    export SANCTUARY_DEPLOYMENT_ID SANCTUARY_OPERATION_RUN_ID SANCTUARY_LOCK_CONTROLLER_PID
    SANCTUARY_DEPLOYMENT_LOCK_TOKEN="$(install_deployment_lock_runtime acquire)"
    SANCTUARY_PROJECT_LOCK_TOKEN="$SANCTUARY_DEPLOYMENT_LOCK_TOKEN"
    SANCTUARY_PROJECT_LOCK_OWNERSHIP=owned
    DEPLOYMENT_LOCK_OWNERSHIP=owned
    export SANCTUARY_DEPLOYMENT_LOCK_TOKEN SANCTUARY_PROJECT_LOCK_TOKEN
    export SANCTUARY_PROJECT_LOCK_OWNERSHIP DEPLOYMENT_LOCK_OWNERSHIP
    INSTALL_DEPLOYMENT_LOCK_ACTIVE=true
}

resolve_runtime_env_file() {
    local resolver="$INSTALL_SCRIPT_DIR/scripts/lib/runtime-env.sh"
    if [ -f "$resolver" ]; then
        # shellcheck source=scripts/lib/runtime-env.sh
        source "$resolver"
        sanctuary_resolve_env_file "$INSTALL_DIR"
        return 0
    fi
    local candidate="${SANCTUARY_ENV_FILE:-$DEFAULT_ENV_FILE}"
    local legacy="$INSTALL_DIR/.env"
    local legacy_local="$INSTALL_DIR/.env.local"

    if [ -z "${SANCTUARY_ENV_FILE:-}" ] && [ ! -f "$candidate" ]; then
        if [ -f "$legacy" ]; then
            echo "$legacy"
        elif [ -f "$legacy_local" ]; then
            echo "$legacy_local"
        else
            echo "$candidate"
        fi
    else
        echo "$candidate"
    fi
}

parse_install_options() {
    while [[ $# -gt 0 ]]; do
        case $1 in
            --offline-bundle)
                OFFLINE_BUNDLE="$2"
                OFFLINE_MODE=true
                shift 2
                ;;
            --offline-bundle=*)
                OFFLINE_BUNDLE="${1#*=}"
                OFFLINE_MODE=true
                shift
                ;;
            --offline-prepared)
                OFFLINE_PREPARED=true
                OFFLINE_MODE=true
                SKIP_GIT_CHECKOUT=true
                shift
                ;;
            --offline-public-key)
                OFFLINE_PUBLIC_KEY="$2"
                shift 2
                ;;
            --offline-public-key=*)
                OFFLINE_PUBLIC_KEY="${1#*=}"
                shift
                ;;
            --allow-unsigned-dev-bundle)
                ALLOW_UNSIGNED_DEV_BUNDLE=true
                shift
                ;;
            --allow-downgrade)
                ALLOW_DOWNGRADE=true
                shift
                ;;
            --yes|-y)
                ASSUME_YES=true
                shift
                ;;
            --skip-upgrade-backup)
                SKIP_UPGRADE_BACKUP=true
                shift
                ;;
            --source)
                if [ $# -lt 2 ] || [ -z "$2" ]; then
                    echo -e "${RED}✗${NC} --source requires a value."
                    exit 1
                fi
                SOURCE_OPTION="$2"
                shift 2
                ;;
            --source=*)
                SOURCE_OPTION="${1#*=}"
                if [ -z "$SOURCE_OPTION" ]; then
                    echo -e "${RED}✗${NC} --source requires a value."
                    exit 1
                fi
                shift
                ;;
            *)
                shift
                ;;
        esac
    done

    if [ -n "$OFFLINE_BUNDLE" ]; then
        OFFLINE_MODE=true
    fi
}

validate_online_source_option() {
    [ "$OFFLINE_MODE" = true ] && return 0
    [ -z "$SOURCE_OPTION" ] && return 0

    case "$SOURCE_OPTION" in
        github|GitHub)
            return 0
            ;;
        *)
            echo -e "${RED}✗${NC} Online installation is GitHub-only; source '$SOURCE_OPTION' is not supported."
            echo "Remove --source and retry. GitHub source: $REPO_URL"
            exit 1
            ;;
    esac
}

prepare_offline_bundle() {
    [ -n "$OFFLINE_BUNDLE" ] || return 0

    local apply_script="$INSTALL_SCRIPT_DIR/scripts/offline/apply-bundle.sh"
    if [ ! -x "$apply_script" ]; then
        apply_script="$INSTALL_DIR/scripts/offline/apply-bundle.sh"
    fi
    [ -x "$apply_script" ] || {
        echo -e "${RED}✗${NC} Offline bundle helper not found"
        echo "Run this from a bundle-aware Sanctuary checkout, or use the bundle's install-offline.sh bootstrap after verifying the signature."
        exit 1
    }

    OFFLINE_STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sanctuary-offline-bundle.XXXXXX")"
    local args=(--bundle "$OFFLINE_BUNDLE" --stage-dir "$OFFLINE_STAGE_DIR" --prepare-only)
    [ -n "$OFFLINE_PUBLIC_KEY" ] && args+=(--public-key "$OFFLINE_PUBLIC_KEY")
    [ "$ALLOW_UNSIGNED_DEV_BUNDLE" = true ] && args+=(--allow-unsigned-dev-bundle)

    "$apply_script" "${args[@]}"
    # shellcheck disable=SC1091
    source "$OFFLINE_STAGE_DIR/manifest.env"
    RELEASE_TAG="${SANCTUARY_GIT_TAG:-}"
    OFFLINE_TARGET_VERSION="${SANCTUARY_VERSION:-$RELEASE_TAG}"
    [ -n "$RELEASE_TAG" ] || {
        echo -e "${RED}✗${NC} Offline bundle manifest is missing SANCTUARY_GIT_TAG"
        exit 1
    }
}

apply_offline_bundle() {
    [ -n "$OFFLINE_BUNDLE" ] || return 0

    local apply_script="$INSTALL_SCRIPT_DIR/scripts/offline/apply-bundle.sh"
    if [ ! -x "$apply_script" ]; then
        apply_script="$INSTALL_DIR/scripts/offline/apply-bundle.sh"
    fi

    local args=(--staged-dir "$OFFLINE_STAGE_DIR" --install-dir "$INSTALL_DIR" --apply)
    [ -n "$OFFLINE_PUBLIC_KEY" ] && args+=(--public-key "$OFFLINE_PUBLIC_KEY")
    [ "$ALLOW_UNSIGNED_DEV_BUNDLE" = true ] && args+=(--allow-unsigned-dev-bundle)

    # Pass the override through the environment: the fallback above can run an
    # older installed apply-bundle.sh that rejects an unknown downgrade option.
    SANCTUARY_ALLOW_DOWNGRADE="$ALLOW_DOWNGRADE" "$apply_script" "${args[@]}"
}

semver_parts() {
    local version="${1#v}"
    if [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)([-+].*)?$ ]]; then
        echo "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
        return 0
    fi
    return 1
}

is_semver_downgrade() {
    local current="$1"
    local target="$2"
    local current_parts target_parts current_major current_minor current_patch target_major target_minor target_patch

    current_parts="$(semver_parts "$current")" || return 1
    target_parts="$(semver_parts "$target")" || return 1

    read -r current_major current_minor current_patch <<< "$current_parts"
    read -r target_major target_minor target_patch <<< "$target_parts"

    if [ "$target_major" -lt "$current_major" ]; then
        return 0
    elif [ "$target_major" -gt "$current_major" ]; then
        return 1
    fi

    if [ "$target_minor" -lt "$current_minor" ]; then
        return 0
    elif [ "$target_minor" -gt "$current_minor" ]; then
        return 1
    fi

    [ "$target_patch" -lt "$current_patch" ]
}

reject_downgrade_unless_allowed() {
    local current_version="$1"
    local target_version="$2"

    if [ "$ALLOW_DOWNGRADE" = "true" ]; then
        return 0
    fi

    if is_semver_downgrade "$current_version" "$target_version"; then
        echo -e "${RED}✗${NC} Refusing downgrade from $current_version to $target_version."
        echo "Database migrations may be irreversible. Restore from a backup or rerun with --allow-downgrade only for explicit recovery."
        exit 1
    fi
}

find_upgrade_backup_script() {
    if [ -x "$INSTALL_SCRIPT_DIR/scripts/create-upgrade-backup.sh" ]; then
        echo "$INSTALL_SCRIPT_DIR/scripts/create-upgrade-backup.sh"
    elif [ -x "$INSTALL_DIR/scripts/create-upgrade-backup.sh" ]; then
        echo "$INSTALL_DIR/scripts/create-upgrade-backup.sh"
    else
        echo ""
    fi
}

# True when this installation's Compose project has a database volume. Another
# application's "postgres_data" volume on the same host is not this database:
# the backup helper works on this project only and could not dump it.
has_existing_database() {
    local project="${SANCTUARY_PROJECT:-${COMPOSE_PROJECT_NAME:-sanctuary}}"
    local owned others

    owned="$(docker volume ls -q \
        --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.volume=postgres_data" 2>/dev/null)" || return 1
    # A volume restored by hand has the name but not the Compose labels.
    [ -n "$owned" ] || owned="$(docker volume ls -q --filter "name=^${project}_postgres_data\$" 2>/dev/null)" || return 1
    [ -z "$owned" ] || return 0

    others="$(docker volume ls -q --filter "label=com.docker.compose.volume=postgres_data" 2>/dev/null | tr '\n' ' ')" || true
    if [ -n "${others// /}" ]; then
        echo -e "${YELLOW}Note:${NC} no database volume found for Compose project '$project'; no pre-upgrade backup will be taken." >&2
        echo "  Volumes of other projects were set aside: $others" >&2
        echo "  If one of them is this installation's database, stop now and run again with COMPOSE_PROJECT_NAME set to its project." >&2
    fi
    return 1
}

create_upgrade_backup_or_prompt() {
    local target_version="$1"

    if ! has_existing_database; then
        return 0
    fi

    echo ""
    echo -e "${YELLOW}Existing database detected.${NC}"

    if [ "$SKIP_UPGRADE_BACKUP" = "true" ]; then
        echo -e "${YELLOW}Warning: skipping pre-upgrade backup by explicit request.${NC}"
        return 0
    fi

    if [ "$ASSUME_YES" != "true" ] && [ ! -t 0 ]; then
        echo -e "${RED}✗${NC} Non-interactive upgrade requires --yes or SANCTUARY_ASSUME_YES=true."
        echo "To skip the local backup explicitly, also set SANCTUARY_SKIP_UPGRADE_BACKUP=true."
        exit 1
    fi

    local make_backup=true
    if [ -t 0 ]; then
        echo ""
        echo "Create a local pre-upgrade backup before continuing? [Y/n] "
        read -r REPLY
        if [[ $REPLY =~ ^[Nn]$ ]]; then
            make_backup=false
            echo ""
            read -p "Continue without a backup? [y/N] " -n 1 -r
            echo ""
            if [[ ! $REPLY =~ ^[Yy]$ ]]; then
                echo "Upgrade cancelled. Run again after backing up."
                exit 0
            fi
        fi
    fi

    if [ "$make_backup" = true ]; then
        local backup_script
        backup_script="$(find_upgrade_backup_script)"
        if [ -n "$backup_script" ]; then
            "$backup_script" --install-dir "$INSTALL_DIR" --target-version "$target_version"
        else
            echo -e "${YELLOW}Warning: automatic backup helper is not available.${NC}"
            echo "Before upgrading, we recommend backing up your database:"
            echo -e "  ${GREEN}docker exec \$(cd \"$INSTALL_DIR\" && docker compose ps -q postgres) pg_dump -U sanctuary sanctuary > backup-\$(date +%Y%m%d).sql${NC}"
            if [ -t 0 ]; then
                read -p "Continue with upgrade? [Y/n] " -n 1 -r
                echo ""
                if [[ $REPLY =~ ^[Nn]$ ]]; then
                    echo "Upgrade cancelled. Run again after backing up."
                    exit 0
                fi
            fi
        fi
    fi
}

parse_install_options "$@"
validate_online_source_option

if [ "$OFFLINE_MODE" = true ]; then
    REPO_URL="${OFFLINE_BUNDLE:-preloaded offline bundle}"
    RELEASE_API_URL=""
    PLATFORM_NAME="Offline bundle"
fi

# ============================================
# Get latest release tag
# ============================================
git_no_prompt() {
    GIT_TERMINAL_PROMPT=0 git "$@"
}

get_latest_release() {
    local tag=""
    if command -v curl &> /dev/null; then
        tag=$(curl -fsSL "$RELEASE_API_URL" 2>/dev/null \
            | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
            | head -1)

        if [ -n "$tag" ]; then
            echo "$tag"
            return 0
        fi
    fi

    tag=$(
        git_no_prompt ls-remote --tags --sort=-v:refname "$REPO_URL" 2>/dev/null \
            | awk '$2 ~ /^refs\/tags\/v[0-9]+\.[0-9]+\.[0-9]+$/ {
                sub(/^refs\/tags\//, "", $2)
                print $2
                exit
            }'
    )
    if [ -n "$tag" ]; then
        echo "$tag"
        return 0
    fi

    return 1
}

resolve_latest_release() {
    RELEASE_TAG=""
    RELEASE_TAG="$(get_latest_release || true)"
    [ -n "$RELEASE_TAG" ]
}

ensure_origin_url() {
    local repo_url="$1"

    if git remote get-url origin >/dev/null 2>&1; then
        git remote set-url origin "$repo_url"
    else
        git remote add origin "$repo_url"
    fi
}

fetch_existing_installation() {
    local fetch_output

    ensure_origin_url "$REPO_URL" || {
        echo -e "${RED}✗${NC} Could not configure the GitHub origin: $REPO_URL"
        exit 1
    }
    if fetch_output="$(git_no_prompt fetch --tags origin 2>&1)"; then
        return 0
    fi

    if [[ "$fetch_output" == *"would clobber existing tag"* ]]; then
        echo -e "${YELLOW}Local release tags differ from GitHub. Refreshing tags from the canonical source...${NC}" >&2
        if git_no_prompt fetch --tags --force origin >/dev/null 2>&1; then
            return 0
        fi
    fi

    echo -e "${RED}✗${NC} Could not fetch updates from GitHub."
    echo "Check GitHub connectivity and repository access: $REPO_URL"
    exit 1
}

# Check out the announced release, or stop. Carrying on with whatever commit the
# checkout is on would rebuild the stack from code the operator did not ask for
# and still end with the success banner.
checkout_release_tag() {
    local tag="$1"
    local current checkout_output local_changes

    current="$(git describe --tags 2>/dev/null || git rev-parse --short HEAD 2>/dev/null || echo "unknown")"

    if ! git rev-parse --quiet --verify "refs/tags/${tag}^{commit}" >/dev/null 2>&1; then
        echo -e "${RED}✗${NC} Release $tag does not exist in $INSTALL_DIR."
        echo "  Requested: $tag. The checkout is on: $current."
        echo "  Setup did not run, so the deployment was not changed."
        echo "  Check that $REPO_URL has the tag, then run the installer again."
        exit 1
    fi

    if checkout_output="$(git checkout "$tag" 2>&1)"; then
        return 0
    fi

    echo -e "${RED}✗${NC} Could not check out release $tag in $INSTALL_DIR."
    echo "  Requested: $tag. The checkout is on: $current."
    echo "  Setup did not run, so the deployment was not changed."
    local_changes="$(git status --porcelain 2>/dev/null || true)"
    if [ -n "$local_changes" ]; then
        echo "  The checkout has local changes:"
        printf '%s\n' "$local_changes" | head -n 20 | sed 's/^/    /'
        echo "  Commit, move or discard them, then run the installer again."
    fi
    echo "  git reported:"
    printf '%s\n' "$checkout_output" | sed 's/^/    /'
    echo "  To install the checkout exactly as it is: cd \"$INSTALL_DIR\" && SKIP_GIT_CHECKOUT=true ./install.sh"
    exit 1
}

clone_repository() {
    local parent_dir temp_dir
    parent_dir="$(dirname "$INSTALL_DIR")"
    mkdir -p "$parent_dir" || {
        echo -e "${RED}✗${NC} Could not create the installation parent directory: $parent_dir"
        exit 1
    }
    temp_dir="$(mktemp -d "$parent_dir/.sanctuary-clone.XXXXXX")" || {
        echo -e "${RED}✗${NC} Could not create a temporary clone directory under: $parent_dir"
        exit 1
    }

    if git_no_prompt clone "$REPO_URL" "$temp_dir" >/dev/null 2>&1; then
        mv "$temp_dir" "$INSTALL_DIR"
        return 0
    fi

    rm -rf "$temp_dir"
    echo -e "${RED}✗${NC} Could not clone Sanctuary from GitHub."
    echo "Check GitHub connectivity and repository access: $REPO_URL"
    exit 1
}

# ============================================
# Pre-flight resource checks (warnings only)
# ============================================
check_disk_space() {
    local required_gb=6
    local install_dir="${1:-$HOME}"

    if command -v df &> /dev/null; then
        local available_kb=$(df -k "$install_dir" 2>/dev/null | tail -1 | awk '{print $4}')
        if [ -n "$available_kb" ] && [ "$available_kb" -gt 0 ] 2>/dev/null; then
            local available_gb=$((available_kb / 1024 / 1024))
            if [ "$available_kb" -lt $((required_gb * 1024 * 1024)) ]; then
                echo -e "${YELLOW}Warning: Low disk space detected.${NC}"
                echo "  Available: ${available_gb}GB (recommended: ${required_gb}GB+)"
                echo "  Docker images and build cache require significant space."
                echo ""
            else
                echo -e "${GREEN}✓${NC} Disk space: ${available_gb}GB available"
            fi
        fi
    fi
}

check_memory() {
    local required_gb=4

    # Linux: read from /proc/meminfo
    if [ -f /proc/meminfo ]; then
        local total_kb=$(grep MemTotal /proc/meminfo 2>/dev/null | awk '{print $2}')
        if [ -n "$total_kb" ] && [ "$total_kb" -gt 0 ] 2>/dev/null; then
            local total_gb=$((total_kb / 1024 / 1024))
            if [ "$total_kb" -lt $((required_gb * 1024 * 1024)) ]; then
                echo -e "${YELLOW}Warning: Low memory detected.${NC}"
                echo "  Available: ${total_gb}GB RAM (recommended: ${required_gb}GB+)"
                echo "  Sanctuary containers require approximately 4GB RAM."
                echo ""
            else
                echo -e "${GREEN}✓${NC} Memory: ${total_gb}GB RAM available"
            fi
        fi
    # macOS: use sysctl
    elif command -v sysctl &> /dev/null; then
        local total_bytes=$(sysctl -n hw.memsize 2>/dev/null)
        if [ -n "$total_bytes" ] && [ "$total_bytes" -gt 0 ] 2>/dev/null; then
            local total_gb=$((total_bytes / 1024 / 1024 / 1024))
            if [ "$total_gb" -lt "$required_gb" ]; then
                echo -e "${YELLOW}Warning: Low memory detected.${NC}"
                echo "  Available: ${total_gb}GB RAM (recommended: ${required_gb}GB+)"
                echo ""
            else
                echo -e "${GREEN}✓${NC} Memory: ${total_gb}GB RAM available"
            fi
        fi
    fi
}

check_wsl() {
    if uname -r 2>/dev/null | grep -qi "wsl\|microsoft"; then
        echo -e "${BLUE}ℹ${NC} WSL detected - ensure Docker Desktop for Windows is running"
    fi
}

check_architecture() {
    local arch=$(uname -m 2>/dev/null)
    case "$arch" in
        arm64|aarch64)
            echo -e "${BLUE}ℹ${NC} ARM64 architecture detected"
            if [ "$(uname -s)" = "Darwin" ]; then
                echo "  Apple Silicon Mac - Docker Desktop includes Rosetta for x86 images"
            else
                echo "  Some images may need ARM64 variants or emulation"
            fi
            ;;
        x86_64|amd64)
            # Standard architecture, no message needed
            ;;
        *)
            echo -e "${YELLOW}ℹ${NC} Unusual architecture detected: $arch"
            echo "  Some Docker images may not be available for this platform"
            ;;
    esac
}

# ============================================
# Main installation
# ============================================
main() {
    # Show welcome banner
    echo ""
    echo -e "${BLUE}╔═══════════════════════════════════════════════════════════╗${NC}"
    echo -e "${BLUE}║${NC}                                                           ${BLUE}║${NC}"
    echo -e "${BLUE}║${NC}              ${GREEN}Sanctuary Bitcoin Wallet${NC}                    ${BLUE}║${NC}"
    echo -e "${BLUE}║${NC}           Your keys, your coins, your server.             ${BLUE}║${NC}"
    echo -e "${BLUE}║${NC}                                                           ${BLUE}║${NC}"
    echo -e "${BLUE}╚═══════════════════════════════════════════════════════════╝${NC}"
    echo ""
    echo -e "${GREEN}✓${NC} Source: ${PLATFORM_NAME} (${REPO_URL})"
    echo ""

    # Check git is installed (required for cloning)
    if ! command -v git &> /dev/null; then
        echo -e "${RED}✗${NC} Git is not installed"
        echo ""
        echo "Git is required to download Sanctuary."
        echo "Install Git:"
        echo "  - Windows: https://git-scm.com/download/win"
        echo "  - Mac: brew install git"
        echo "  - Linux: sudo apt install git"
        exit 1
    fi
    echo -e "${GREEN}✓${NC} Git is installed"

    # Run optional resource/environment checks (warnings only)
    check_disk_space "$HOME"
    check_memory
    check_wsl
    check_architecture

    echo ""

    # Track if this is an upgrade
    IS_UPGRADE=false
    SETUP_FLAGS="--from-install"
    if [ "$OFFLINE_MODE" = true ]; then
        SETUP_FLAGS="$SETUP_FLAGS --offline"
    fi
    UPGRADE_ENV_FILE="$(resolve_runtime_env_file)"

    # Get the latest release tag (skip in CI to test current code)
    if [ -n "$OFFLINE_BUNDLE" ]; then
        echo "Verifying offline bundle..."
        prepare_offline_bundle
        echo -e "${GREEN}✓${NC} Offline bundle target: ${RELEASE_TAG}"

        if [ -d "$INSTALL_DIR" ] || [ -f "$UPGRADE_ENV_FILE" ]; then
            IS_UPGRADE=true
            ensure_install_deployment_lock
            echo -e "${YELLOW}Existing installation detected.${NC}"
            if [ -d "$INSTALL_DIR/.git" ]; then
                CURRENT_VERSION=$(git -C "$INSTALL_DIR" describe --tags 2>/dev/null || git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || echo "unknown")
                echo ""
                echo "  Current version: $CURRENT_VERSION"
                echo "  New version:     $RELEASE_TAG"
                reject_downgrade_unless_allowed "$CURRENT_VERSION" "$RELEASE_TAG"
            fi
            create_upgrade_backup_or_prompt "$RELEASE_TAG"
        fi

        echo ""
        echo "Applying offline bundle..."
        apply_offline_bundle
        cd "$INSTALL_DIR"
    elif [ "$SKIP_GIT_CHECKOUT" = "true" ]; then
        echo -e "${GREEN}✓${NC} Skipping git checkout (SKIP_GIT_CHECKOUT=true)"
        RELEASE_TAG=""
        cd "$INSTALL_DIR"
        if [ -f "$UPGRADE_ENV_FILE" ]; then
            IS_UPGRADE=true
            ensure_install_deployment_lock
            echo -e "${GREEN}✓${NC} Existing runtime env detected: $UPGRADE_ENV_FILE"
        fi
    else
        echo "Fetching latest release..."
        resolve_latest_release || true
        if [ -n "$RELEASE_TAG" ]; then
            echo -e "${GREEN}✓${NC} Latest release: $RELEASE_TAG"
        else
            echo -e "${YELLOW}⚠${NC} Could not determine latest release, using main branch"
        fi

        # Clone or update repository
        if [ -d "$INSTALL_DIR" ]; then
            IS_UPGRADE=true
            ensure_install_deployment_lock
            echo -e "${YELLOW}Directory $INSTALL_DIR already exists.${NC}"

            # Show version information
            cd "$INSTALL_DIR"
            CURRENT_VERSION=$(git describe --tags 2>/dev/null || git rev-parse --short HEAD 2>/dev/null || echo "unknown")
            echo ""
            echo "  Current version: $CURRENT_VERSION"
            if [ -n "$RELEASE_TAG" ]; then
                echo "  New version:     $RELEASE_TAG"
            fi

            create_upgrade_backup_or_prompt "${RELEASE_TAG:-latest}"

            echo ""
            echo "Updating existing installation..."
            fetch_existing_installation
            if [ -n "$RELEASE_TAG" ]; then
                checkout_release_tag "$RELEASE_TAG"
            fi
        else
            echo "Cloning Sanctuary to $INSTALL_DIR..."
            clone_repository
            cd "$INSTALL_DIR"
            if [ -n "$RELEASE_TAG" ]; then
                checkout_release_tag "$RELEASE_TAG"
            fi
        fi
    fi

    echo -e "${GREEN}✓${NC} Repository ready"
    echo ""

    # For upgrades, load existing secrets so setup.sh preserves them.
    # Prefer the operator-owned runtime env, with repo-root .env kept as
    # a backwards-compatible fallback for older installations.
    if [ "$IS_UPGRADE" = true ] && [ -f "$UPGRADE_ENV_FILE" ]; then
        echo -e "${GREEN}✓${NC} Loading existing configuration..."
        set -a
        source "$UPGRADE_ENV_FILE"
        set +a
        # Force overwrite since we're upgrading, and force clean rebuild
        SETUP_FLAGS="$SETUP_FLAGS --force --upgrade"
    fi

    # Pass through optional feature flags if set via environment
    if [ -n "$ENABLE_MONITORING" ]; then
        if [ "$ENABLE_MONITORING" = "yes" ] || [ "$ENABLE_MONITORING" = "true" ]; then
            SETUP_FLAGS="$SETUP_FLAGS --enable-monitoring"
        fi
    fi
    if [ -n "$ENABLE_TOR" ]; then
        if [ "$ENABLE_TOR" = "yes" ] || [ "$ENABLE_TOR" = "true" ]; then
            SETUP_FLAGS="$SETUP_FLAGS --enable-tor"
        fi
    fi
    if [ -n "$ENABLE_MCP" ]; then
        if [ "$ENABLE_MCP" = "yes" ] || [ "$ENABLE_MCP" = "true" ]; then
            SETUP_FLAGS="$SETUP_FLAGS --enable-mcp"
        fi
    fi

    # Delegate to setup.sh for the rest
    echo "Running setup..."
    echo ""

    # Export secrets so setup.sh can use them (but NOT feature flags - let setup.sh prompt)
    export JWT_SECRET ENCRYPTION_KEY ENCRYPTION_SALT GATEWAY_SECRET WORKER_DIAGNOSTICS_SECRET POSTGRES_PASSWORD GRAFANA_PASSWORD LLM_EGRESS_PROXY_SECRET REDIS_PASSWORD
    export LLM_EGRESS_PROXY_ALLOWED_HOSTS LLM_EGRESS_PROXY_ALLOWED_CIDRS LLM_EGRESS_PROXY_ALLOW_PUBLIC_HTTPS
    export HTTPS_PORT HTTP_PORT GATEWAY_PORT
    if [ "$OFFLINE_MODE" = true ]; then
        export SANCTUARY_INSTALL_MODE=offline
        export SANCTUARY_OFFLINE_VERSION="${OFFLINE_TARGET_VERSION:-${SANCTUARY_OFFLINE_VERSION:-$RELEASE_TAG}}"
        export SANCTUARY_COMMIT="${SANCTUARY_GIT_COMMIT:-${SANCTUARY_COMMIT:-}}"
    fi

    # Run setup.sh
    # Run through the interpreter running install.sh so a Homebrew bash carries over.
    "${BASH:-bash}" "$INSTALL_DIR/scripts/setup.sh" $SETUP_FLAGS
}

# Run main function
main "$@"
