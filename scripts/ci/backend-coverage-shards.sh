#!/usr/bin/env bash
# Run every backend unit coverage shard as a concurrent process inside one job.
#
# Each shard keeps backend-coverage-shard.sh's single-worker contract; only the
# shard processes overlap inside one job so runner queueing does not erase the
# speedup. Every shard writes its own report directory, log directory, blob and
# log, and every shard is awaited even after another fails, so each failure is
# reported. Mirrors scripts/ci/frontend-coverage-shards.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SHARD_TOTAL=4
log_dir="${DIAGNOSTIC_DIR:-.tmp/ci-diagnostics/backend-unit-coverage}"
base_coverage_log_dir="${SANCTUARY_BACKEND_COVERAGE_LOG_DIR:-.tmp/backend-coverage}"

# The shard processes stay in this step's process group, so a signal the
# runner sends to the step reaches them cleanly.
pids=()
for shard in $(seq 1 "$SHARD_TOTAL"); do
  # Per-shard report and log parents isolate crash-retry stashes and
  # attempt logs from sibling shards.
  SANCTUARY_BACKEND_COVERAGE_REPORTS_DIR="coverage-shards/shard-${shard}-${SHARD_TOTAL}/reports" \
    SANCTUARY_BACKEND_COVERAGE_LOG_DIR="${base_coverage_log_dir}/shard-${shard}-${SHARD_TOTAL}" \
    "$SCRIPT_DIR/run-with-log.sh" "$log_dir/backend-coverage-shard-${shard}.log" \
    "$SCRIPT_DIR/time-command.sh" "backend unit coverage shard ${shard}/${SHARD_TOTAL}" \
    bash "$SCRIPT_DIR/backend-coverage-shard.sh" "$shard" "$SHARD_TOTAL" &
  pids+=("$!")
done

status=0
for index in "${!pids[@]}"; do
  shard_status=0
  wait "${pids[$index]}" || shard_status=$?
  if [ "$shard_status" -ne 0 ]; then
    echo "backend-coverage-shards: shard $((index + 1))/${SHARD_TOTAL} failed with exit ${shard_status}; see ${log_dir}/backend-coverage-shard-$((index + 1)).log" >&2
    status=1
  fi
done
exit "$status"
