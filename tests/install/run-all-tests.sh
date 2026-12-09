#!/bin/bash
# ============================================
# Run All Install Tests
# ============================================
#
# This script runs all install-related tests in sequence.
#
# Usage:
#   ./run-all-tests.sh [options]
#
# Options:
#   --unit-only        Run only unit tests
#   --e2e-only         Run only E2E tests
#   --skip-cleanup     Refused for E2E: incompatible with receipt-bound cleanup
#   --verbose          Show detailed output
#   --fast             Skip slow tests
#   --upgrade-fixture  Fixture list to pass to upgrade-install.test.sh
#
# ============================================

set -e

# Get the directory of this script
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Source helpers
source "$SCRIPT_DIR/utils/helpers.sh"
# ============================================
# Configuration
# ============================================

RUN_UNIT=true
RUN_E2E=true
SKIP_CLEANUP=false
VERBOSE=""
FAST_MODE=false
UPGRADE_FIXTURE="${SANCTUARY_UPGRADE_FIXTURE:-baseline}"

# Parse arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        --unit-only)
            RUN_E2E=false
            shift
            ;;
        --e2e-only)
            RUN_UNIT=false
            shift
            ;;
        --skip-cleanup)
            SKIP_CLEANUP=true
            shift
            ;;
        --verbose|-v)
            VERBOSE="--verbose"
            export DEBUG=true
            shift
            ;;
        --fast)
            FAST_MODE=true
            shift
            ;;
        --upgrade-fixture)
            UPGRADE_FIXTURE="$2"
            shift 2
            ;;
        --upgrade-fixture=*)
            UPGRADE_FIXTURE="${1#*=}"
            shift
            ;;
        --help|-h)
            echo "Usage: $0 [options]"
            echo ""
            echo "Options:"
            echo "  --unit-only      Run only unit tests"
            echo "  --e2e-only       Run only E2E tests"
            echo "  --skip-cleanup   Refused for E2E: cleanup is receipt-bound"
            echo "  --verbose        Show detailed output"
            echo "  --fast           Skip slow tests (upgrade)"
            echo "  --upgrade-fixture FIXTURE[,FIXTURE...]"
            echo "                   Fixture list for upgrade tests"
            echo "  --help           Show this help"
            exit 0
            ;;
        *)
            log_error "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Track results
TOTAL_SUITES=0
PASSED_SUITES=0
FAILED_SUITES=0
declare -a SUITE_RESULTS

# ============================================
# Test Runner
# ============================================

run_test_suite() {
    local name="$1"
    local script="$2"
    local extra_args="${3:-}"

    TOTAL_SUITES=$((TOTAL_SUITES + 1))

    echo ""
    echo -e "${BLUE}============================================${NC}"
    echo -e "${BLUE} Running: $name${NC}"
    echo -e "${BLUE}============================================${NC}"
    echo ""

    set +e
    $script $VERBOSE $extra_args
    local exit_code=$?
    set -e

    if [ $exit_code -eq 0 ]; then
        PASSED_SUITES=$((PASSED_SUITES + 1))
        SUITE_RESULTS+=("PASS: $name")
        log_success "$name completed successfully"
    else
        FAILED_SUITES=$((FAILED_SUITES + 1))
        SUITE_RESULTS+=("FAIL: $name")
        log_error "$name failed"
    fi

    return $exit_code
}

run_unit_suites() {
    local suite_failed=false

    if ! run_test_suite "Unit Tests" "$SCRIPT_DIR/unit/install-script.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Setup Upgrade State Tests" "$SCRIPT_DIR/unit/setup-upgrade-state.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Migration Compose Contract Tests" "$SCRIPT_DIR/unit/migration-compose-contract.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Backup Volume Compose Contract Tests" "$SCRIPT_DIR/unit/backup-volume-compose-contract.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Grafana Password Migration Tests" "$SCRIPT_DIR/unit/grafana-password-migration.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Grafana Quiescence Tests" "$SCRIPT_DIR/unit/grafana-quiescence.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Reset 2FA Script Unit Tests" "$SCRIPT_DIR/unit/reset-user-2fa-script.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Upgrade Backup Script Unit Tests" "$SCRIPT_DIR/unit/upgrade-backup-script.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Offline Bundle Script Unit Tests" "$SCRIPT_DIR/unit/offline-bundle-script.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Offline Compose Image Contract Tests" "$SCRIPT_DIR/unit/offline-compose-images.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Upgrade Helper Unit Tests" "$SCRIPT_DIR/unit/upgrade-helpers.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Purge Image Scope Unit Tests" "$SCRIPT_DIR/unit/purge-image-scope.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Cleanup Containers Guard Unit Tests" "$SCRIPT_DIR/unit/cleanup-containers-guard.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Upgrade Staleness Unit Tests" "$SCRIPT_DIR/unit/upgrade-staleness.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Install Release Checkout Unit Tests" "$SCRIPT_DIR/unit/install-release-checkout.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Install Existing Database Unit Tests" "$SCRIPT_DIR/unit/install-existing-database.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Uninstall Truthfulness Unit Tests" "$SCRIPT_DIR/unit/uninstall-truthfulness.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Install Scope Classifier Unit Tests" "$SCRIPT_DIR/unit/install-scope.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Image Tag Isolation Unit Tests" "$SCRIPT_DIR/unit/image-tag-isolation.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Optional Stack Lifecycle Unit Tests" "$SCRIPT_DIR/unit/optional-stack-lifecycle.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Install Unit Suite Runner Isolation Tests" "$SCRIPT_DIR/unit/install-unit-suite-runner.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Host Shell Portability Unit Tests" "$SCRIPT_DIR/unit/host-shell-portability.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Upgrade TOTP Step Guard Unit Tests" "$SCRIPT_DIR/unit/upgrade-totp-step-guard.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Compose Operator Env Forwarding Unit Tests" "$SCRIPT_DIR/unit/compose-operator-env.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "One-Shot Container Re-run Unit Tests" "$SCRIPT_DIR/unit/oneshot-container-rerun.test.sh"; then
        suite_failed=true
    fi
    if ! run_test_suite "Install Assertion Tracking Unit Tests" "$SCRIPT_DIR/unit/install-assertion-tracking.test.sh"; then
        suite_failed=true
    fi

    [ "$suite_failed" = "false" ]
}

run_e2e_suites() {
    local suite_failed=false

    if [ "$SKIP_CLEANUP" = "true" ]; then
        log_error "--skip-cleanup is incompatible with receipt-bound E2E cleanup"
        return 2
    fi

    if ! run_test_suite "Fresh Install, Container Health, and Auth Flow" \
        "$SCRIPT_DIR/e2e/run-fresh-install-stack.sh"; then
        suite_failed=true
    fi

    if [ "$FAST_MODE" = "false" ]; then
        local upgrade_args="--fixture $UPGRADE_FIXTURE"
        if ! run_test_suite "Upgrade Install" "$SCRIPT_DIR/e2e/upgrade-install.test.sh" "$upgrade_args"; then
            suite_failed=true
        fi
    else
        log_info "Skipping upgrade test (fast mode)"
    fi

    [ "$suite_failed" = "false" ]
}

# ============================================
# Main
# ============================================

main() {
    echo ""
    echo -e "${BLUE}============================================${NC}"
    echo -e "${BLUE} Sanctuary Install Test Suite${NC}"
    echo -e "${BLUE}============================================${NC}"
    echo ""
    echo "Configuration:"
    echo "  Run Unit Tests:  $RUN_UNIT"
    echo "  Run E2E Tests:   $RUN_E2E"
    echo "  Skip Cleanup:    $SKIP_CLEANUP"
    echo "  Fast Mode:       $FAST_MODE"
    echo "  Upgrade Fixture: $UPGRADE_FIXTURE"
    echo ""

    # Docker is required only for E2E suites; unit-only runs are host-script checks.
    if [ "$RUN_E2E" = "true" ]; then
        if ! check_docker_available; then
            log_error "Docker is not available"
            exit 1
        fi
    fi

    local start_time=$(date +%s)
    local failed=false

    if [ "$RUN_UNIT" = "true" ]; then
        if ! run_unit_suites; then
            failed=true
        fi
    fi

    if [ "$RUN_E2E" = "true" ]; then
        if ! run_e2e_suites; then
            failed=true
        fi
    fi

    local end_time=$(date +%s)
    local duration=$((end_time - start_time))

    # Summary
    echo ""
    echo -e "${BLUE}============================================${NC}"
    echo -e "${BLUE} Test Suite Summary${NC}"
    echo -e "${BLUE}============================================${NC}"
    echo ""
    echo "Duration: ${duration}s"
    echo ""
    echo "Results:"
    for result in "${SUITE_RESULTS[@]}"; do
        if [[ "$result" == PASS* ]]; then
            echo -e "  ${GREEN}$result${NC}"
        else
            echo -e "  ${RED}$result${NC}"
        fi
    done
    echo ""
    echo "Total:  $TOTAL_SUITES"
    echo -e "${GREEN}Passed: $PASSED_SUITES${NC}"
    echo -e "${RED}Failed: $FAILED_SUITES${NC}"
    echo ""

    if [ "$failed" = "true" ]; then
        echo -e "${RED}Some tests failed!${NC}"
        exit 1
    else
        echo -e "${GREEN}All tests passed!${NC}"
        exit 0
    fi
}

main "$@"
