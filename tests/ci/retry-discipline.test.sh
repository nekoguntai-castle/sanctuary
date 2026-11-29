#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

require_text() {
  local file="$1"
  local text="$2"
  grep -Fq -- "$text" "$file" || fail "$file is missing: $text"
}

reject_text() {
  local file="$1"
  local text="$2"
  if grep -Fq -- "$text" "$file"; then
    fail "$file retains forbidden blanket retry: $text"
  fi
}

for document in "$ROOT_DIR/.github/CONTRIBUTING.md"; do
  relative_document="${document#"$ROOT_DIR/"}"
  git -C "$ROOT_DIR" ls-files --error-unmatch "$relative_document" >/dev/null 2>&1 \
    || fail "$relative_document must be tracked before CI can enforce its retry contract"
  require_text "$document" 'exact 40-character commit SHA'
  require_text "$document" 'Failure signature'
  require_text "$document" 'New hypothesis'
  require_text "$document" 'Cheap discriminator'
done

strategy="$ROOT_DIR/docs/reference/ci-cd-strategy.md"
require_text "$strategy" 'Expensive failure and rerun control'
require_text "$strategy" 'actions/runs/{run_id}/rerun'
require_text "$strategy" 'actions/jobs/{job_id}/rerun'
require_text "$strategy" 'The job route was used once, on PR #1526'
require_text "$strategy" 'route has not been exercised on this repository'
require_text "$strategy" 'require the new aggregate job'
require_text "$strategy" 'no single-emulator'
require_text "$strategy" 'workflow-dispatch input'
require_text "$strategy" 'UI/API reruns remain procedural'

workflow="$ROOT_DIR/.github/workflows/test.yml"
require_text "$workflow" 'retry-vitest-infrastructure-failure.sh" \'
require_text "$workflow" 'retry-vitest-infrastructure-failure.sh "frontend coverage merge"'
require_text "$workflow" 'retry-vitest-infrastructure-failure.sh "LLM egress proxy coverage"'
reject_text "$workflow" 'retry-command.sh "backend integration"'
reject_text "$workflow" 'retry-command.sh "frontend coverage merge"'
reject_text "$workflow" 'retry-command.sh "LLM egress proxy coverage"'

quality="$ROOT_DIR/.github/workflows/quality.yml"
require_text "$quality" 'bash -n tests/ci/retry-discipline.test.sh'
require_text "$quality" 'bash tests/ci/retry-discipline.test.sh'

echo 'Retry discipline contract is valid'
