#!/usr/bin/env bash
# Workflow command-composition regression.
#
# Asserts that every lock-protected step in the install/release-candidate
# workflows invokes the diagnostic wrapper stack in the canonical order:
#
#   scripts/ci/run-with-log.sh ... \
#     scripts/ci/with-runner-lock.sh ... \
#     scripts/ci/time-command.sh ... \
#     <command body>
#
# This guards the eighth-round design correction: with-runner-lock.sh
# emits its "Waiting for runner lock" line BEFORE invoking the child
# command, so wrapping the lock with the logger (logger outermost) is
# the only way that wait line lands in the diagnostic artifact log. A
# future edit that reshuffles the wrapper order would silently lose
# lock wait/timeout diagnostics; this test catches that drift.
#
# The check is grep-based and tolerant of whitespace and YAML line
# continuations: it normalizes the file to a single line of tokens
# before searching, so trivial reformatting does not break the contract.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

PASS=0
FAIL=0
FAILURES=()
declare -A NORMALIZED_FILE_CACHE=()

escape_ere_needle() {
  local s="$1"
  local out=""
  local i ch
  for ((i = 0; i < ${#s}; i++)); do
    ch="${s:i:1}"
    case "$ch" in
      '.'|'['|'\'|'*'|'^'|'$'|'('|')'|'+'|'?'|'{'|'|')
        out+="\\$ch"
        ;;
      *)
        out+="$ch"
        ;;
    esac
  done
  REPLY="$out"
}

assert_contains_in_order() {
  local file="$1"
  local label="$2"
  shift 2
  local needles=("$@")

  if [ ! -f "$file" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: file not found: $file")
    return 1
  fi

  # Normalize once per file: strip YAML comments, collapse all whitespace
  # (including newlines) into single spaces.
  local normalized
  if [ -v "NORMALIZED_FILE_CACHE[$file]" ]; then
    normalized="${NORMALIZED_FILE_CACHE[$file]}"
  else
    normalized="$(sed 's/#.*$//' "$file" | tr '\n' ' ' | tr -s ' ')"
    NORMALIZED_FILE_CACHE["$file"]="$normalized"
  fi

  # Build a regex that requires the wrappers in order on the same logical
  # invocation chain. We allow any non-newline characters (already absent
  # after normalization) between the tokens.
  local pattern=""
  local first=1
  for needle in "${needles[@]}"; do
    escape_ere_needle "$needle"
    local escaped="$REPLY"
    if [ "$first" -eq 1 ]; then
      pattern="$escaped"
      first=0
    else
      pattern="$pattern.*$escaped"
    fi
  done

  # Do not pipe a large value into grep -q under pipefail: grep exits after a
  # match and can leave the producer reporting SIGPIPE, inverting the result.
  if grep -Eq -- "$pattern" <<<"$normalized"; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: composition order not found in $file (looking for: ${needles[*]})")
    echo "FAIL: $label" >&2
  fi
}

assert_not_contains() {
  local file="$1"
  local label="$2"
  local forbidden="$3"

  if [ ! -f "$file" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: file not found: $file")
    return 1
  fi

  if grep -Fq "$forbidden" "$file"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: forbidden text found in $file: $forbidden")
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: $label"
  fi
}

assert_occurrence_count() {
  local file="$1"
  local label="$2"
  local needle="$3"
  local expected="$4"
  local actual

  if [ ! -f "$file" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: file not found: $file")
    return 1
  fi

  actual="$(awk -v needle="$needle" 'index($0, needle) { count += 1 } END { print count + 0 }' "$file")"
  if [ "$actual" -eq "$expected" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected $expected occurrences of $needle in $file, found $actual")
    echo "FAIL: $label" >&2
  fi
}

# Print the `paths:` entries of one `on:` event in a workflow, as written.
workflow_event_paths() {
  awk -v event_name="$2" '
    $0 == "  " event_name ":" { in_event = 1; next }
    in_event && /^  [[:alnum:]_-]+:/ { exit }
    in_event && $0 == "    paths:" { in_paths = 1; next }
    in_paths && /^      - / { sub(/^      - /, ""); print; next }
    in_paths { exit }
  ' "$1"
}

assert_event_paths_equal() {
  local file="$1"
  local label="$2"
  local first_event="$3"
  local second_event="$4"
  local first_paths second_paths

  first_paths="$(workflow_event_paths "$file" "$first_event")"
  second_paths="$(workflow_event_paths "$file" "$second_event")"
  if [ -n "$first_paths" ] && [ "$first_paths" = "$second_paths" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: $first_event and $second_event path lists differ or are empty in $file")
    echo "FAIL: $label" >&2
  fi
}

# Pass when a workflow's parsed `on:` block has no push trigger that a push to
# main would fire (CI speed-up plan section 6, option 2). A push trigger
# limited to tags or to explicit non-main branch patterns (such as `forgejo-mq/**`)
# passes.
assert_no_push_to_main() {
  local file="$1"
  local label="$2"
  local verdict
  verdict="$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const { default: YAML } = await import(process.argv[1] + "/tests/ci/lib/yaml.mjs");
    const on = YAML.parse(readFileSync(process.argv[2], "utf8")).on ?? {};
    const push = on.push;
    if (push === undefined) { console.log("ok"); process.exit(0); }
    if (push === null || typeof push !== "object") { console.log("push has no filters"); process.exit(0); }
    const branches = push.branches ?? push["branches-ignore"];
    if (branches === undefined && push.tags !== undefined) { console.log("ok"); process.exit(0); }
    if (
      Array.isArray(push.branches) &&
      push.branches.length > 0 &&
      push["branches-ignore"] === undefined &&
      push.branches.every((b) => typeof b === "string" && b.startsWith("forgejo-mq/"))
    ) {
      console.log("ok");
      process.exit(0);
    }
    console.log("push trigger can fire for main");
  ' "$REPO_ROOT" "$file" 2>&1)"
  if [ "$verdict" = ok ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: $verdict in $file")
    echo "FAIL: $label" >&2
  fi
}

assert_active_yaml_line_count() {
  local file="$1"
  local label="$2"
  local needle="$3"
  local expected="$4"
  local actual

  actual="$(
    awk -v needle="$needle" '
      {
        trimmed = $0
        sub(/^[[:space:]]*/, "", trimmed)
        sub(/[[:space:]]+$/, "", trimmed)
        if (trimmed == needle) {
          count += 1
        }
      }
      END { print count + 0 }
    ' "$file"
  )"

  if [ "$actual" -eq "$expected" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected $expected active lines for $needle, found $actual")
    echo "FAIL: $label" >&2
  fi
}

extract_named_job_step() {
  local file="$1"
  local job_name="$2"
  local step_name="$3"

  awk -v job="$job_name" -v step="$step_name" '
      {
        trimmed = $0
        sub(/^[[:space:]]*/, "", trimmed)
        first_non_space = match($0, /[^ ]/)
        indent = first_non_space > 0 ? first_non_space - 1 : length($0)
      }
      !in_job && $0 == "  " job ":" {
        in_job = 1
        next
      }
      in_job && $0 ~ /^  [[:alnum:]_-]+:$/ {
        exit
      }
      in_job && !in_step && trimmed == "- name: " step {
        in_step = 1
        step_indent = indent
        print
        next
      }
      in_step && indent == step_indent && trimmed ~ /^- / {
        exit
      }
      in_step {
        print
      }
      END {
        if (!in_job || !in_step) {
          exit 2
        }
      }
    ' "$file"
}

extract_named_job() {
  local file="$1"
  local job_name="$2"

  awk -v job="$job_name" '
      !in_job && $0 == "  " job ":" {
        in_job = 1
      }
      in_job && $0 ~ /^  [[:alnum:]_-]+:$/ && $0 != "  " job ":" {
        exit
      }
      in_job { print }
    ' "$file"
}

assert_named_job_contains() {
  local file="$1"
  local job_name="$2"
  local label="$3"
  local needle="$4"
  local job

  job="$(extract_named_job "$file" "$job_name")"
  if [ -n "$job" ] && [[ "$job" == *"$needle"* ]]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: $job_name does not contain: $needle")
    echo "FAIL: $label" >&2
  fi
}

assert_named_job_not_contains() {
  local file="$1"
  local job_name="$2"
  local label="$3"
  local needle="$4"
  local job

  job="$(extract_named_job "$file" "$job_name")"
  if [ -z "$job" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: job not found: $job_name")
    echo "FAIL: $label" >&2
  elif [[ "$job" == *"$needle"* ]]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: $job_name contains forbidden text: $needle")
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: $label"
  fi
}

assert_named_job_occurrence_count() {
  local file="$1"
  local job_name="$2"
  local label="$3"
  local needle="$4"
  local expected="$5"
  local job actual

  job="$(extract_named_job "$file" "$job_name")"
  if [ -z "$job" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: job not found: $job_name")
    echo "FAIL: $label" >&2
    return
  fi

  actual="$(awk -v needle="$needle" 'index($0, needle) { count += 1 } END { print count + 0 }' <<<"$job")"
  if [ "$actual" -eq "$expected" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected $expected occurrences of $needle in $job_name, found $actual")
    echo "FAIL: $label" >&2
  fi
}

assert_named_job_contains_in_order() {
  local file="$1"
  local job_name="$2"
  local label="$3"
  shift 3
  local needles=("$@")
  local job normalized pattern needle escaped first

  job="$(extract_named_job "$file" "$job_name")"
  if [ -z "$job" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: job not found: $job_name")
    echo "FAIL: $label" >&2
    return
  fi

  # Scoped variant of assert_contains_in_order: normalizes and orders within
  # the extracted job body only, so a checkout (or other needle) satisfied by
  # a different job in the same file cannot make this pass.
  normalized="$(sed 's/#.*$//' <<<"$job" | tr '\n' ' ' | tr -s ' ')"

  pattern=""
  first=1
  for needle in "${needles[@]}"; do
    escaped="$(printf '%s' "$needle" | sed -e 's/[.[\*^$()+?{|]/\\&/g')"
    if [ "$first" -eq 1 ]; then
      pattern="$escaped"
      first=0
    else
      pattern="$pattern.*$escaped"
    fi
  done

  if grep -Eq -- "$pattern" <<<"$normalized"; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: composition order not found in $job_name of $file (looking for: ${needles[*]})")
    echo "FAIL: $label" >&2
  fi
}

assert_named_job_if_equals() {
  local file="$1"
  local job_name="$2"
  local label="$3"
  local expected="$4"
  local job actual

  job="$(extract_named_job "$file" "$job_name")"
  actual="$(
    awk '
      /^    if: \|$/ { in_if = 1; next }
      in_if && /^      / {
        line = $0
        sub(/^[[:space:]]+/, "", line)
        parts[++count] = line
        next
      }
      in_if { exit }
      END {
        for (i = 1; i <= count; i++) {
          printf "%s%s", (i > 1 ? " " : ""), parts[i]
        }
      }
    ' <<< "$job"
  )"

  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected $job_name if expression '$expected', got '$actual'")
    echo "FAIL: $label" >&2
  fi
}

assert_named_job_step_contains() {
  local file="$1"
  local job_name="$2"
  local step_name="$3"
  local label="$4"
  local needle="$5"
  local step_body

  if ! step_body="$(extract_named_job_step "$file" "$job_name" "$step_name")"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: could not extract $job_name/$step_name from $file")
    echo "FAIL: $label" >&2
  elif grep -Fq -- "$needle" <<< "$step_body"; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected $job_name/$step_name to contain: $needle")
    echo "FAIL: $label" >&2
  fi
}

assert_named_job_step_not_contains() {
  local file="$1"
  local job_name="$2"
  local step_name="$3"
  local label="$4"
  local needle="$5"
  local step_body

  if ! step_body="$(extract_named_job_step "$file" "$job_name" "$step_name")"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: could not extract $job_name/$step_name from $file")
    echo "FAIL: $label" >&2
  elif grep -Fq -- "$needle" <<< "$step_body"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: forbidden text found in $job_name/$step_name: $needle")
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: $label"
  fi
}

assert_named_job_step_contains_in_order() {
  local file="$1"
  local job_name="$2"
  local step_name="$3"
  local label="$4"
  shift 4
  local step_body remaining needle

  if ! step_body="$(extract_named_job_step "$file" "$job_name" "$step_name")"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: could not extract $job_name/$step_name from $file")
    echo "FAIL: $label" >&2
    return
  fi

  remaining="$step_body"
  for needle in "$@"; do
    case "$remaining" in
      *"$needle"*) remaining="${remaining#*"$needle"}" ;;
      *)
        FAIL=$((FAIL + 1))
        FAILURES+=("$label: missing or out-of-order token in $job_name/$step_name: $needle")
        echo "FAIL: $label" >&2
        return
        ;;
    esac
  done

  PASS=$((PASS + 1))
  echo "PASS: $label"
}

extract_step_with_mapping() {
  awk '
    {
      trimmed = $0
      sub(/^[[:space:]]*/, "", trimmed)
      first_non_space = match($0, /[^ ]/)
      indent = first_non_space > 0 ? first_non_space - 1 : length($0)
    }
    !in_with && trimmed == "with:" {
      in_with = 1
      with_indent = indent
      next
    }
    in_with && indent <= with_indent {
      exit
    }
    in_with {
      print
    }
    END {
      if (!in_with) {
        exit 2
      }
    }
  '
}

contains_active_yaml_line() {
  local needle="$1"
  awk -v needle="$needle" '
    {
      trimmed = $0
      sub(/^[[:space:]]*/, "", trimmed)
      sub(/[[:space:]]+$/, "", trimmed)
      if (trimmed == needle) {
        found = 1
      }
    }
    END { exit found ? 0 : 1 }
  '
}

named_job_step_has_config() {
  local file="$1"
  local job_name="$2"
  local step_name="$3"
  local action_line="$4"
  shift 4
  local with_lines=("$@")
  local step
  local with_mapping

  [ -f "$file" ] || return 1
  step="$(extract_named_job_step "$file" "$job_name" "$step_name")" || return 1
  printf '%s\n' "$step" | contains_active_yaml_line "$action_line" || return 1
  with_mapping="$(printf '%s\n' "$step" | extract_step_with_mapping)" || return 1

  local line
  for line in "${with_lines[@]}"; do
    printf '%s\n' "$with_mapping" | contains_active_yaml_line "$line" || return 1
  done
}

assert_named_job_step_config() {
  local file="$1"
  local label="$2"
  shift 2

  if named_job_step_has_config "$file" "$@"; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected active action and with configuration not found")
    echo "FAIL: $label" >&2
  fi
}

assert_named_job_step_config_rejected() {
  local file="$1"
  local label="$2"
  shift 2

  if named_job_step_has_config "$file" "$@"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: invalid fixture unexpectedly satisfied active configuration")
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: $label"
  fi
}

assert_cache_calls_use_wrapper() {
  local matches

  matches="$(
    git -C "$REPO_ROOT" grep -n 'uses: actions/cache@' -- \
      .github ':(exclude).github/actions/cache/action.yml' || true
  )"
  if [ -z "$matches" ]; then
    PASS=$((PASS + 1))
    echo "PASS: action cache calls use repository wrapper"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("raw actions/cache calls found outside .github/actions/cache/action.yml: $matches")
    echo "FAIL: action cache calls use repository wrapper" >&2
  fi
}

assert_no_unsupported_workflow_permissions() {
  local matches

  matches="$(
    git -C "$REPO_ROOT" grep -nE '^[[:space:]]*permissions:' -- \
      .github/workflows || true
  )"
  if [ -z "$matches" ]; then
    PASS=$((PASS + 1))
    echo "PASS: shared workflows omit unsupported Forgejo permissions"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("unsupported permissions fields found in shared workflows: $matches")
    echo "FAIL: shared workflows omit unsupported Forgejo permissions" >&2
  fi
}

node24_runner_report() {
  awk '
      function finish_job() {
        if (job != "" && !selected) {
          print job
        }
        job = ""
        docker_socket = 0
      }

      /^jobs:$/ {
        in_jobs = 1
        next
      }

      in_jobs && /^[^ ]/ {
        if ($0 ~ /^#/) {
          next
        }
        finish_job()
        in_jobs = 0
      }

      in_jobs && /^  [[:alnum:]_-]+:$/ {
        finish_job()
        job = $0
        sub(/^  /, "", job)
        sub(/:$/, "", job)
        selected = 0
        count += 1
        next
      }

      in_jobs && /^    runs-on: ubuntu-22\.04$/ {
        selected = 1
      }

      # docker-socket is a capability, not an image (see
      # docs/reference/ci-cd-strategy.md, the CI job images note, and
      # runner-infra docs/how-to/runner-job-images.md, Prefer container:
      # for new images). A job runs-on: docker-socket + container.image:
      # sanctuary-ci-playwright is equally Node 24-capable: that image is
      # built FROM the same digest-pinned act-ubuntu-node base as
      # ubuntu-22.04 (see scripts/ci/images/playwright-runner.Dockerfile).
      # The two E2E jobs use it instead of ubuntu-22.04 to get the prebaked
      # Chromium without a per-host runner-label rollout.
      in_jobs && /^    runs-on: docker-socket$/ {
        docker_socket = 1
      }

      in_jobs && docker_socket && /^      image: nexus\.tabineko\.dev\/nekoguntai-castle\/sanctuary-ci-playwright:pw[0-9]+\.[0-9]+\.[0-9]+-chrome[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+-sandbox[1-9][0-9]*@sha256:[a-f0-9]{64}$/ {
        selected = 1
      }

      END {
        finish_job()
        print "__COUNT__=" count
      }
    ' "$1"
}

assert_jobs_use_node24_runners() {
  local file="$1"
  local label="$2"
  local expected_jobs="$3"
  local report
  local actual_jobs
  local missing

  if [ ! -f "$file" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: file not found: $file")
    return 1
  fi

  report="$(node24_runner_report "$file")"
  actual_jobs="$(printf '%s\n' "$report" | sed -n 's/^__COUNT__=//p')"
  missing="$(printf '%s\n' "$report" | sed '/^__COUNT__=/d')"

  if [ "$actual_jobs" != "$expected_jobs" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected $expected_jobs jobs, parsed ${actual_jobs:-0}")
    echo "FAIL: $label" >&2
  elif [ -z "$missing" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: jobs missing ubuntu-22.04: $(printf '%s' "$missing" | tr '\n' ' ')")
    echo "FAIL: $label" >&2
  fi
}

assert_runner_parser_rejects_post_comment_drift() {
  local fixture
  local report
  local actual_jobs
  local missing

  fixture="$(mktemp)"
  printf '%s\n' \
    'jobs:' \
    '  valid-job:' \
    '    runs-on: ubuntu-22.04' \
    '# Column-zero comments must not truncate job scanning.' \
    '  invalid-job:' \
    '    runs-on: ubuntu-latest' > "$fixture"

  report="$(node24_runner_report "$fixture")"
  rm -f "$fixture"

  actual_jobs="$(printf '%s\n' "$report" | sed -n 's/^__COUNT__=//p')"
  missing="$(printf '%s\n' "$report" | sed '/^__COUNT__=/d')"
  if [ "$actual_jobs" = "2" ] && [ "$missing" = "invalid-job" ]; then
    PASS=$((PASS + 1))
    echo "PASS: runner parser rejects post-comment drift"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("runner parser did not reject post-comment drift")
    echo "FAIL: runner parser rejects post-comment drift" >&2
  fi
}

# Each assertion below identifies one lock-protected wrapper invocation
# and asserts the canonical order. The "command body" anchor (last needle)
# distinguishes which step we are asserting on so two distinct lock-protected
# steps cannot both pass against the same wrapper text.

# --- release-candidate.yml --------------------------------------------------
RC="$REPO_ROOT/.github/workflows/release-candidate.yml"
REPLAY_HOST_CHECK="$REPO_ROOT/scripts/ci/check-wallet-sync-replay-host.sh"
REPLAY_IMAGE_HELPER="$REPO_ROOT/scripts/ci/wallet-sync-replay-image.sh"
CLEANUP_RECEIPT_ACTION="$REPO_ROOT/.github/actions/verify-cleanup-receipt/action.yml"
CLEANUP_EVIDENCE_UPLOAD_ACTION="$REPO_ROOT/.github/actions/upload-cleanup-evidence/action.yml"
CLEANUP_RECEIPT_VERIFIER="$REPO_ROOT/scripts/ownership/verify-ci-cleanup-upload.mjs"
RELEASE_GATES="$REPO_ROOT/docs/reference/release-gates.md"
UPGRADE_ROADMAP="$REPO_ROOT/docs/plans/upgrade-testing-roadmap.md"
CI_STRATEGY="$REPO_ROOT/docs/reference/ci-cd-strategy.md"
INSTALL_README="$REPO_ROOT/tests/install/README.md"

assert_contains_in_order "$CLEANUP_RECEIPT_VERIFIER" \
  "shared cleanup receipt gate verifies exact signed artifacts against provider-bound trust" \
  'const RECEIPT_FILES' \
  'assertReceiptLeaf(directory, entries)' \
  'verifyCiCleanupUpload({ artifactRoot: root, runtimeRoot, checkoutRoot })'

assert_not_contains "$CLEANUP_RECEIPT_ACTION" \
  "shared cleanup receipt gate never trusts a receipt-declared signer fingerprint" \
  "jq -er '.signerKeyId'"

assert_contains_in_order "$CLEANUP_EVIDENCE_UPLOAD_ACTION" \
  "cleanup evidence is uploaded before its terminal state becomes a required result" \
  'uses: ./.github/actions/upload-artifact' \
  'uses: ./.github/actions/verify-cleanup-receipt' \
  "require-cleanup-success: 'true'"

assert_occurrence_count "$RC" \
  "release-candidate binds every cleanup evidence upload to its verification root" \
  'cleanup-root:' 4

assert_contains_in_order "$CLEANUP_RECEIPT_ACTION" \
  "shared cleanup receipt gate supports strict child receipt sets" \
  'CLEANUP_RECEIPT_CHILDREN' \
  'artifact_mode=children' \
  '--artifact-mode "$artifact_mode"'

assert_contains_in_order "$CLEANUP_RECEIPT_ACTION" \
  "shared cleanup receipt gate verifies nested cleanup leaves without following symlinks" \
  'CLEANUP_RECEIPT_RECURSIVE' \
  'artifact_mode=recursive' \
  '--artifact-mode "$artifact_mode"'

assert_contains_in_order "$CLEANUP_RECEIPT_VERIFIER" \
  "shared cleanup receipt gate rejects invalid boolean inputs and symlink artifacts" \
  "['single', 'children', 'recursive'].includes(mode)" \
  'rootInfo.isSymbolicLink()' \
  'info.isSymbolicLink()'

assert_contains_in_order "$CLEANUP_RECEIPT_VERIFIER" \
  "shared cleanup receipt gate can require successful final cleanup state" \
  'requireCleanupSuccess' \
  "['cleaned', 'no_op', 'recovered'].includes(receipt.state)" \
  'cleanup evidence final state is not successful'

assert_occurrence_count "$RC" \
  "release-candidate disables restart for CI-created Compose stacks" \
  "SANCTUARY_RESTART_POLICY: 'no'" \
  1

assert_occurrence_count "$RC" \
  "every release-candidate isolated checkout rewrites historical restart policies" \
  "sed -i -E" \
  1

assert_contains_in_order "$RC" \
  "release-candidate fresh-install-test composition" \
  "scripts/ci/run-with-log.sh" \
  "scripts/ci/with-runner-lock.sh e2e" \
  'scripts/ci/time-command.sh "fresh install e2e"' \
  "fresh-install.test.sh"

assert_contains_in_order "$RC" \
  "release-candidate binds and observes exact candidate images before cleanup" \
  "Bind runtime images to candidate" \
  'SANCTUARY_SOURCE_COMMIT=$CANDIDATE_SHA' \
  'SANCTUARY_IMAGE_LOCK_SHA256=$image_lock_sha' \
  "Run fresh install test" \
  'scripts/ci/cleanup-ci-callsite.sh run' \
  "Observe candidate image CVEs" \
  'scripts/ci/observe-runtime-image-cves.sh' \
  "Enforce candidate image CVE cache cleanup" \
  'cache-volume-cleanup.json' \
  "Upload candidate image CVE observation" \
  'name: runtime-image-cves-${{ github.run_id }}-${{ github.run_attempt }}' \
  "Upload receipt-bound cleanup evidence" \
  'name: cleanup-rc-fresh-install-${{ github.run_id }}-${{ github.run_attempt }}' \
  "retention-days: 90"

assert_named_job_step_contains "$RC" \
  "fresh-install-test" \
  "Observe candidate image CVEs" \
  "release-candidate image CVE observer is nonblocking" \
  "if: always()" \
  "continue-on-error: true" \
  "timeout-minutes: 5"

assert_named_job_step_contains_in_order "$RC" \
  "fresh-install-test" \
  "Enforce candidate image CVE cache cleanup" \
  "release-candidate blocks malformed or failed cache cleanup evidence" \
  'if: always()' \
  'cache-volume-cleanup.json' \
  'evidence is missing' \
  'keys == ["failureClass", "immutableIdentity", "postcondition", "resourceClass", "result"]' \
  '.failureClass == "none"' \
  '.result == "absent" and .postcondition == "absent"' \
  '.result == "not_attempted" and .immutableIdentity == "unavailable"' \
  'exit 1'

assert_named_job_step_not_contains "$RC" \
  "fresh-install-test" \
  "Enforce candidate image CVE cache cleanup" \
  "release-candidate cache cleanup gate is blocking" \
  "continue-on-error"

assert_named_job_step_contains "$RC" \
  "fresh-install-test" \
  "Upload candidate image CVE observation" \
  "release-candidate image CVE artifact is nonblocking" \
  "if: always()" \
  "continue-on-error: true" \
  "if-no-files-found: error"

assert_named_job_not_contains "$RC" \
  "validation-summary" \
  "release-candidate summary does not gate on CVE observation" \
  "runtime-image-cves"

assert_contains_in_order "$RELEASE_GATES" \
  "release gates describe CVE evidence as nonblocking observation" \
  "RC fresh-install validation scans exactly the four candidate-built application" \
  "daemon-host socket bind source" \
  'status is `observed`, `partial`, or `unavailable`' \
  'do not feed `Validation' \
  "cannot approve or block a release"

# Issue #1020: release lanes that only run on RC tags let seven regressions
# reach v0.8.70's candidates. A PR that touches the release surface must run
# the same lanes on its exact head commit, while broad `scripts/ci/**` /
# `.github/workflows/**` / `.github/actions/**` wildcards stay retired so
# unrelated CI edits do not trigger Docker E2E.
assert_contains_in_order "$RC" \
  "release-candidate runs as smoke on pull requests touching the narrowed release surface" \
  "pull_request:" \
  "branches: [main]" \
  "paths:" \
  "- '.github/workflows/release-candidate.yml'" \
  "- '.github/actions/setup-node-toolchain/**'" \
  "- 'scripts/ci/cleanup-ci-callsite.sh'" \
  "- 'scripts/ci/observe-runtime-image-cves.sh'" \
  "- 'scripts/ci/wallet-sync-replay-image.sh'" \
  "- 'scripts/ownership/**'" \
  "- 'tests/install/**'" \
  "- '**/Dockerfile'" \
  "- 'docker-compose*.yml'" \
  "- 'docker/compose/**'" \
  "- 'start.sh'" \
  "- 'install.sh'" \
  "- 'scripts/setup.sh'" \
  "workflow_call:"

for forbidden_rc_glob in "'scripts/ci/**'" "'.github/workflows/**'" "'.github/actions/**'"; do
  assert_not_contains "$RC" \
    "release-candidate retires broad PR path wildcard $forbidden_rc_glob" \
    "$forbidden_rc_glob"
  assert_not_contains "$REPO_ROOT/.github/workflows/install-test.yml" \
    "install-test retires broad PR/push path wildcard $forbidden_rc_glob" \
    "$forbidden_rc_glob"
done

# Installer helper scripts: a PR that edits a script the installer entrypoints
# invoke must trigger Install Tests. Discover the referenced scripts and require
# each to match the install-test pull_request path list; the five helpers that
# run on upgrade/uninstall paths must also match the release-candidate list.
workflow_pr_paths() {
  workflow_event_paths "$1" pull_request | tr -d "'"
}

path_matches_filter() {
  local candidate="$1"
  local filter="$2"
  local entry glob
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    case "$entry" in '!'*) continue ;; esac
    glob="${entry//\*\*/*}"
    # shellcheck disable=SC2254 # the filter entry is an intentional glob
    case "$candidate" in $glob) return 0 ;; esac
  done <<< "$filter"
  return 1
}

install_test_pr_paths="$(workflow_pr_paths "$REPO_ROOT/.github/workflows/install-test.yml")"
rc_pr_paths="$(workflow_pr_paths "$RC")"
installer_helper_scripts="$(
  cd "$REPO_ROOT"
  {
    grep -hoE '(^|[^A-Za-z0-9_.-])(scripts/[A-Za-z0-9_./-]+\.(sh|mjs)|uninstall\.sh)' \
      install.sh start.sh scripts/setup.sh uninstall.sh | sed -E 's/^[^su]//'
    printf '%s\n' uninstall.sh scripts/secrets/migrate-runtime-secrets.sh scripts/lib/is-main-module.mjs
  } | sort -u | while IFS= read -r helper; do [ -f "$helper" ] && echo "$helper"; done
)"
for helper in $installer_helper_scripts; do
  if path_matches_filter "$helper" "$install_test_pr_paths"; then
    PASS=$((PASS + 1))
    echo "PASS: install-test pull_request paths cover $helper"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("install-test pull_request paths miss installer helper script: $helper")
    echo "FAIL: install-test pull_request paths cover $helper" >&2
  fi
done
for helper in scripts/reconcile-postgres-password.sh scripts/create-upgrade-backup.sh uninstall.sh \
  scripts/secrets/migrate-runtime-secrets.sh scripts/lib/is-main-module.mjs server/scripts/migrate.sh; do
  if path_matches_filter "$helper" "$rc_pr_paths"; then
    PASS=$((PASS + 1))
    echo "PASS: release-candidate pull_request paths cover $helper"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("release-candidate pull_request paths miss installer helper script: $helper")
    echo "FAIL: release-candidate pull_request paths cover $helper" >&2
  fi
done

assert_contains_in_order "$RC" \
  "release-candidate pull-request smoke validates the exact PR head commit" \
  'PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}' \
  "pull_request)" \
  'Pull request head is not a full SHA' \
  'candidate_ref="$PR_HEAD_SHA"'

assert_contains_in_order "$RC" \
  "release-candidate tag-scoped workflow concurrency" \
  "concurrency:" \
  'group: sanctuary-release-candidate-${{ github.ref }}' \
  'cancel-in-progress: ${{ github.event_name == '\''pull_request'\'' }}'

# Issue #1020 item 4: a nightly run of the release lanes on main's head SHA,
# so drift is found within a day instead of at release time, in a cron window
# clear of install-test.yml's and test.yml's schedules.
assert_contains_in_order "$RC" \
  "release-candidate runs a nightly heartbeat on main" \
  "pull_request:" \
  "schedule:" \
  "cron: '7 3 * * *'" \
  "workflow_call:"

assert_contains_in_order "$RC" \
  "release-candidate nightly heartbeat validates main's head commit" \
  "pull_request)" \
  "schedule)" \
  'candidate_ref="main"' \
  "workflow_dispatch|workflow_call)"

for other_schedule_cron in "17 10 \* \* \*" "0 7 \* \* \*"; do
  if grep -qE "cron: '${other_schedule_cron}'" "$RC"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("release-candidate nightly cron must not collide with install-test.yml/test.yml: $other_schedule_cron")
    echo "FAIL: release-candidate nightly cron collides with an existing schedule" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: release-candidate nightly cron does not collide with install-test.yml/test.yml"
  fi
done

assert_contains_in_order "$RC" \
  "release-candidate fresh install requires the docker-socket capability label" \
  "fresh-install-test:" \
  "runs-on: [ubuntu-22.04, docker-socket]"

assert_occurrence_count "$RC" \
  "release-candidate retires duplicate container-health job" \
  "container-health-test:" \
  0

assert_occurrence_count "$RC" \
  "release-candidate retires duplicate auth-flow job" \
  "auth-flow-test:" \
  0

assert_not_contains "$RC" \
  "release-candidate checkout must not use raw input ref" \
  '${{ github.event.inputs.ref || inputs.ref || '\''main'\'' }}'

assert_contains_in_order "$RC" \
  "release-candidate resolves one immutable commit for every retained job" \
  "validation-info:" \
  "Resolve trusted candidate ref" \
  "Release candidate ref must be main, release/*, or a v* tag" \
  "candidate_ref=\$candidate_ref" \
  "Checkout resolved candidate" \
  "Lock immutable candidate commit" \
  "candidate_sha=\$candidate_sha" \
  "unit-tests:" \
  'ref: ${{ needs.validation-info.outputs.candidate_sha }}' \
  "fresh-install-test:" \
  'ref: ${{ needs.validation-info.outputs.candidate_sha }}'

assert_occurrence_count "$RC" \
  "every retained release-candidate evidence job checks out the immutable SHA" \
  'ref: ${{ needs.validation-info.outputs.candidate_sha }}' \
  6

assert_contains_in_order "$RC" \
  "release-candidate builds immutable RC10 and exact-head RC11 replay images once" \
  "wallet-sync-replay-images:" \
  "timeout-minutes: 90" \
  "git archive \"\$RC10_REVISION\"" \
  'wallet-sync-replay-image.sh build' \
  '"$IMAGE_DIR/rc10"' \
  'wallet-sync-replay-image.sh build' \
  '"$IMAGE_DIR/rc11"' \
  "Upload digest-addressed replay images"

assert_contains_in_order "$RC" \
  "live-shape gate loads build-once bytes and drives RC10 plus RC11 through one controller" \
  "wallet-sync-live-shape:" \
  "timeout-minutes: 120" \
  "Download build-once replay images" \
  'wallet-sync-replay-image.sh load' \
  'timeout --foreground --signal=TERM --kill-after=60s 6000s' \
  'node scripts/perf/wallet-sync-high-fanout-replay.mjs' \
  '--mode live' \
  '--rc10-revision "$RC10_REVISION"' \
  '--rc11-revision "$RC11_REVISION"' \
  '--fixture-manifest scripts/perf/wallet-sync-persistence-manifest.json' \
  '--evidence-dir "$EVIDENCE_DIR"'

assert_contains_in_order "$RC" \
  "maximum-shape gate is serialized after live shape and cannot rebuild" \
  "wallet-sync-maximum-shapes:" \
  "needs: [validation-info, wallet-sync-replay-images, wallet-sync-live-shape]" \
  "timeout-minutes: 100" \
  "Download build-once replay images" \
  'wallet-sync-replay-image.sh load' \
  'timeout --foreground --signal=TERM --kill-after=60s 5100s' \
  '--mode max'

max_setup_ms="$(jq -r '.limits.maxFixturePreparationMs' scripts/perf/wallet-sync-persistence-manifest.json)"
max_product_ms="$(jq -r '.limits.maxOuterMs' scripts/perf/wallet-sync-persistence-manifest.json)"
max_command_ms=$((5100 * 1000))
max_job_ms=$((100 * 60 * 1000))
(( max_command_ms >= max_setup_ms + max_product_ms + 300000 )) \
  || fail "maximum replay command timeout lacks five-minute cleanup headroom"
(( max_job_ms >= max_command_ms + 900000 )) \
  || fail "maximum replay job timeout lacks fifteen-minute runner headroom"

for replay_job in wallet-sync-live-shape wallet-sync-maximum-shapes; do
  assert_named_job_not_contains "$RC" "$replay_job" \
    "release-candidate $replay_job never rebuilds subject images" \
    'wallet-sync-replay-image.sh build'
  assert_named_job_step_contains "$RC" "$replay_job" "Check replay host capacity" \
    "release-candidate $replay_job preflights production-shaped host capacity" \
    'scripts/ci/check-wallet-sync-replay-host.sh'
done

assert_named_job_step_contains "$RC" \
  "wallet-sync-live-shape" \
  "Run live-shape replay and RC10 negative control" \
  "live-shape gate delegates image and container cleanup to the coordinator" \
  'scripts/ci/cleanup-ci-callsite.sh run'

assert_named_job_step_contains "$RC" \
  "wallet-sync-maximum-shapes" \
  "Run maximum-shape boundary cases" \
  "maximum-shape gate delegates image and container cleanup to the coordinator" \
  'scripts/ci/cleanup-ci-callsite.sh run'

assert_named_job_step_contains "$RC" \
  "wallet-sync-replay-images" \
  "Check replay host capacity" \
  "replay image build preflights production-shaped host capacity" \
  'scripts/ci/check-wallet-sync-replay-host.sh'

assert_contains_in_order "$REPLAY_HOST_CHECK" \
  "wallet-sync replay host preflight pins the minimum runner shape" \
  "minimum_cpus=2" \
  'minimum_memory_kib=$((4 * 1024 * 1024))' \
  'minimum_disk_kib=$((15 * 1024 * 1024))'

assert_contains_in_order "$REPLAY_IMAGE_HELPER" \
  "wallet-sync replay helper exports digest-addressed OCI bytes before loading" \
  'docker buildx build' \
  '--output "type=docker,dest=$temporary_archive"' \
  'required_entry in oci-layout index.json manifest.json' \
  'manifest_digest="$(tar -xOf "$temporary_archive" index.json' \
  'archive_sha256="$(sha256sum "$archive"' \
  'load_and_register_image "$archive" "$image_ref" "$expected_image_id"'

assert_contains_in_order "$REPLAY_IMAGE_HELPER" \
  "wallet-sync replay load helper reverifies before registering immutable image ownership" \
  'load_and_register_image()' \
  'docker load --input "$archive"' \
  'verify_exact_loaded_image "$image_ref" "$expected_image_id" "$revision" "$image_lock_sha256"'

assert_named_job_step_contains "$RC" \
  "wallet-sync-live-shape" \
  "Upload live-shape replay evidence" \
  "live-shape evidence survives success and failure" \
  "if: always()" \
  "if-no-files-found: error" \
  "retention-days: 90"

for cleanup_gate in \
  'wallet-sync-replay-images|Verify replay image cleanup receipt|Upload replay image cleanup evidence' \
  'wallet-sync-live-shape|Verify live-shape cleanup receipt|Upload live-shape replay evidence' \
  'wallet-sync-maximum-shapes|Verify maximum-shape cleanup receipt|Upload maximum-shape replay evidence' \
  'fresh-install-test|Verify RC fresh install cleanup receipt|Upload receipt-bound cleanup evidence'; do
  IFS='|' read -r cleanup_job verify_step upload_step <<< "$cleanup_gate"
  assert_named_job_step_contains "$RC" "$cleanup_job" "$verify_step" \
    "release-candidate $cleanup_job requires final signed cleanup evidence" \
    'if: always()' \
    'final-upload.json final-upload.json.sig final-upload.sha256 evidence-public.pem'
  assert_contains_in_order "$RC" \
    "release-candidate $cleanup_job verifies cleanup evidence before upload" \
    "- name: $verify_step" \
    "- name: $upload_step"
  assert_named_job_step_contains "$RC" "$cleanup_job" "$upload_step" \
    "release-candidate $cleanup_job suppresses unverified cleanup uploads" \
    "steps.verify_cleanup_receipt.outcome == 'success'"
done

assert_named_job_step_contains "$RC" \
  "wallet-sync-maximum-shapes" \
  "Upload maximum-shape replay evidence" \
  "maximum-shape evidence survives success and failure" \
  "if: always()" \
  "if-no-files-found: error" \
  "retention-days: 90"

for stale_rc_input in "version:" "upgrade_source_ref:" "include_full_upgrade_recovery:"; do
  assert_occurrence_count "$RC" \
    "release-candidate removes stale input $stale_rc_input" \
    "$stale_rc_input" \
    0
done

for stale_rc_claim in "APPROVED" "ready for release" "Upgrade Matrix"; do
  assert_not_contains "$RC" \
    "release-candidate preflight omits stale claim $stale_rc_claim" \
    "$stale_rc_claim"
done

assert_contains_in_order "$RC" \
  "release-candidate preflight leaves approval to same-commit Install Tests" \
  "The retained preflight checks passed" \
  "This is not release approval" \
  "pending a successful install-test.yml push run for the exact same commit"

assert_contains_in_order "$RC" \
  "release-candidate summary routes stable mutation through evidence-bound promotion" \
  "Create an RC tag on this exact commit" \
  "release-candidate.yml and install-test.yml push runs" \
  "release:promote -- --rc-tag <rc> --stable-tag <stable> --receipt <abs> --evidence <abs>" \
  "release:publish -- <stable> --candidate <rc> --receipt <abs> --evidence <abs> --rehearsal-manifest <abs>"

assert_not_contains "$RC" \
  "release-candidate summary omits the obsolete bare publisher command" \
  "release:publish -- <tag>"

assert_contains_in_order "$RC" \
  "release-candidate preserves the stable validation summary context" \
  "validation-summary:" \
  "name: Validation Summary"

assert_not_contains "$UPGRADE_ROADMAP" \
  "upgrade roadmap assigns the blocking matrix only to Install Tests" \
  "in both install and release-candidate workflows"

assert_contains_in_order "$UPGRADE_ROADMAP" \
  "upgrade roadmap records the actual Install Tests upgrade topology" \
  'upgrade-baseline-test' \
  'upgrade-extended-fixture-test' \
  'upgrade-extended-test'

assert_contains_in_order "$UPGRADE_ROADMAP" \
  "upgrade roadmap records the complete six-lane blocking matrix" \
  "latest-stable / baseline" \
  "n-2 / baseline" \
  "latest-stable / browser-origin-ip" \
  "latest-stable / legacy-runtime-env" \
  "latest-stable / notification-delivery" \
  "latest-stable / optional-profiles"

assert_contains_in_order "$CI_STRATEGY" \
  "CI strategy records scheduled Install Tests as unit-only" \
  "The scheduled drift check is deliberately unit-only" \
  "release tags remain the periodic full install/upgrade owner"

assert_contains_in_order "$INSTALL_README" \
  "install README records the schedule without upgrade evidence" \
  "| Nightly schedule | Unit/static install checks | None | No |" \
  "Scheduled drift runs are unit-only"

for suspended_wallet_review_input in \
  "WALLET_SAFETY_AUDIT_REVIEW_JSON" \
  "SANCTUARY_WALLET_SAFETY_AUDIT_REVIEW"; do
  assert_not_contains "$RELEASE_GATES" \
    "suspended wallet review does not advertise inactive input $suspended_wallet_review_input" \
    "$suspended_wallet_review_input"
done

assert_contains_in_order "$REPO_ROOT/.github/workflows/install-test.yml" \
  "install-test preserves its stable summary context and wires the workflow commit" \
  "test-summary:" \
  "name: Install Test Summary" \
  'COMMIT_SHA: ${{ github.sha }}' \
  "scripts/ci/compute-test-summary-status.sh"

assert_contains_in_order "$REPO_ROOT/scripts/ci/compute-test-summary-status.sh" \
  "install-test summary script reports the workflow commit" \
  'Workflow commit: \`$COMMIT_SHA\`'

assert_named_job_contains_in_order "$REPO_ROOT/.github/workflows/install-test.yml" \
  "test-summary" \
  "install-test summary job checks out the repo before invoking its script" \
  "uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd" \
  "scripts/ci/compute-test-summary-status.sh"

assert_contains_in_order "$RC" \
  "release-candidate emits revision-bound hardware compatibility evidence" \
  "hardware-compatibility-evidence:" \
  "npm --workspace shared run build" \
  "npm --workspace server run prisma:generate" \
  "npx --no-install tsx scripts/ci/hardware-compatibility-report.ts" \
  '--revision "$revision"' \
  'name: hardware-compatibility-evidence-${{ github.run_id }}'

assert_contains_in_order "$RC" \
  "release-candidate requires hardware compatibility evidence" \
  "needs: [validation-info, hardware-compatibility-evidence" \
  "wallet-sync-replay-images" \
  "wallet-sync-live-shape" \
  "wallet-sync-maximum-shapes" \
  'needs.hardware-compatibility-evidence.result' \
  'needs.wallet-sync-replay-images.result' \
  'needs.wallet-sync-live-shape.result' \
  'needs.wallet-sync-maximum-shapes.result'

assert_contains_in_order "$RC" \
  "release-candidate diagnostic summaries publishable" \
  "Write fresh install diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Release Candidate Fresh Install"'

assert_named_job_step_contains "$RC" "fresh-install-test" "Run fresh install test" \
  "release-candidate fresh install uses the supervised coordinator run" \
  'scripts/ci/cleanup-ci-callsite.sh run'
assert_named_job_step_not_contains "$RC" "fresh-install-test" "Run fresh install test" \
  "release-candidate fresh install has no direct cleanup owner" \
  'cleanup-docker-resources.sh'
# v0.8.70-rc1 (run 14651): the subject inherited the runner's GITHUB_WORKSPACE,
# whose .tmp is mode 755, so prepare_install_test_root refused the test root and
# the lane died in 6 s. install-test.yml's run-in-isolated-workspace.sh points
# GITHUB_WORKSPACE at the owner-only isolated clone; the RC lane must do the same.
assert_named_job_step_contains "$RC" "fresh-install-test" "Run fresh install test" \
  "release-candidate fresh install rebinds GITHUB_WORKSPACE to the isolated clone" \
  'export GITHUB_WORKSPACE="$SANCTUARY_INSTALL_WORKSPACE"'
assert_named_job_step_contains "$RC" "fresh-install-test" "Run fresh install test" \
  "release-candidate fresh install exposes the isolated clone as the CI workspace override" \
  'SANCTUARY_CI_WORKSPACE_OVERRIDE="$SANCTUARY_INSTALL_WORKSPACE"'

# release-candidate.yml deliberately does not run an upgrade matrix or
# upgrade-full-recovery job — install-test.yml's serialized chain owns
# upgrade coverage on tag pushes. See the "Upgrade coverage note"
# comment block in release-candidate.yml.

# --- install-test.yml -------------------------------------------------------
IT="$REPO_ROOT/.github/workflows/install-test.yml"
# Kumo injects DOCKER_BUILDKIT=0 for counting-cats. Install lanes must override
# it at workflow scope, including historical source installations, while keeping
# the established non-Bake Compose path. Reject job/step overrides as well.
assert_install_builder_policy() {
  local workflow="$1" name="$2"
  local label="$name workflow uses BuildKit without Compose Bake on every host"
  if awk '
    /^env:$/ { in_env = 1; next }
    /^[^[:space:]#]/ { in_env = 0 }
    /^[[:space:]]*(DOCKER_BUILDKIT|COMPOSE_BAKE):/ {
      if (!in_env || $0 !~ /^  [A-Z_]+:/) invalid = 1
      if ($1 == "DOCKER_BUILDKIT:") { buildkit++; if ($2 != "\0471\047") invalid = 1 }
      if ($1 == "COMPOSE_BAKE:") { bake++; if ($2 != "\047false\047") invalid = 1 }
    }
    END { exit !(buildkit == 1 && bake == 1 && !invalid) }
  ' "$workflow"; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: require workflow env DOCKER_BUILDKIT=1 and COMPOSE_BAKE=false without overrides")
    echo "FAIL: $label" >&2
  fi
}
assert_install_builder_policy "$IT" "install"
assert_install_builder_policy "$RC" "release-candidate"

INSTALL_ISOLATED_SUBJECT="$REPO_ROOT/scripts/ci/run-install-e2e-isolated-subject.sh"
UPGRADE_BASELINE_SUBJECT="$REPO_ROOT/scripts/ci/run-upgrade-baseline-isolated-subject.sh"
assert_occurrence_count "$IT" \
  "install-test binds every cleanup evidence upload to its verification root" \
  'cleanup-root:' 7

assert_not_contains "$IT" \
  "stable tags do not launch a duplicate install matrix" \
  "      - 'v*.*.*'"

# The owned-source canary is informational until #1057 is resolved. It must not
# be able to fail its own run: this fleet's runner marks a run failed when any
# job fails regardless of `continue-on-error`, and scripts/release/release-operator-api.sh
# refuses to publish unless install-test.yml reports a SUCCESSFUL push run for
# the release tag. v0.8.73-rc1 (run 17677) proved it: every required job passed,
# the canary failed, the run went red, and the publication gate would have
# refused the stable tag. Keep the fixture invocation guarded and exiting 0.
assert_named_job_step_contains "$IT" \
  "upgrade-extended-fixture-owned-source-canary" \
  "Run optional-owned-source canary fixture" \
  "owned-source canary cannot fail its own run" \
  "--source-ref latest-stable || canary_status=\$?" \
  "::warning title=Owned-source canary"

for prerelease_pattern in "v*.*.*-rc*" "v*.*.*-alpha*" "v*.*.*-beta*" "v*.*.*-dev*"; do
  assert_occurrence_count "$IT" \
    "install-test retains $prerelease_pattern tag coverage" \
    "      - '$prerelease_pattern'" \
    1
done

assert_occurrence_count "$IT" \
  "install-test disables restart for CI-created Compose stacks" \
  "SANCTUARY_RESTART_POLICY: 'no'" \
  1

# The install unit lane no longer enumerates suites in the workflow -- it calls
# scripts/ci/run-install-unit-tests.sh, which globs tests/install/unit/*.test.sh.
# That is a stronger guarantee than the old per-name assertion: coverage cannot
# drift when a suite is added, and it closes the gap where install-test.yml
# listed fifteen suites while release-candidate.yml listed ten, silently omitting
# the three Grafana/compose ones. Assert the wiring and the glob instead of the
# names.
assert_occurrence_count "$IT" \
  "install unit lane runs the shared suite runner" \
  'scripts/ci/run-install-unit-tests.sh' \
  3

assert_occurrence_count "$IT" \
  "install-test triggers on shared CI parser changes" \
  "'tests/ci/lib/**'" \
  2

assert_occurrence_count "$IT" \
  "install-test triggers on the shared retry helper" \
  "'scripts/ci/retry-command.sh'" \
  2

assert_occurrence_count "$IT" \
  "install-test triggers on the pinned Node setup action" \
  "'.github/actions/setup-node-toolchain/**'" \
  2

assert_occurrence_count "$IT" \
  "install-test triggers on composition contract changes" \
  "'tests/ci/check-workflow-composition.test.sh'" \
  2

for ownership_trigger in \
  "'scripts/ci/cleanup-ci-callsite.sh'" \
  "'scripts/ci/run-compose-e2e-subject.sh'" \
  "'scripts/ownership/**'" \
  "'tests/ownership/**'" \
  "'config/resource-lifecycle-callsites.json'"; do
  assert_occurrence_count "$IT" \
    "install-test PR and push scopes include ownership input $ownership_trigger" \
    "$ownership_trigger" 2
done

assert_occurrence_count "$REPO_ROOT/.github/workflows/release-candidate.yml" \
  "release-candidate PR path list and unit lane both reference the shared suite runner" \
  'scripts/ci/run-install-unit-tests.sh' \
  2

assert_contains_in_order "$IT" \
  "install unit lane establishes the pinned Node toolchain" \
  "unit-tests:" \
  "Verify Node.js toolchain" \
  "uses: ./.github/actions/setup-node-toolchain" \
  "scripts/ci/run-install-unit-tests.sh"

assert_contains_in_order "$REPO_ROOT/.github/workflows/release-candidate.yml" \
  "release-candidate unit lane establishes the pinned Node toolchain" \
  "unit-tests:" \
  "Verify Node.js toolchain" \
  "uses: ./.github/actions/setup-node-toolchain" \
  "scripts/ci/run-install-unit-tests.sh"

assert_contains_in_order "$REPO_ROOT/scripts/ci/run-install-unit-tests.sh" \
  "the suite runner globs every install unit suite" \
  'npm ci --prefix tests/ci/lib --strict-allow-scripts --ignore-scripts --audit=false --fund=false' \
  'tests/install/unit/*.test.sh'

assert_contains_in_order "$REPO_ROOT/scripts/ci/run-install-unit-tests.sh" \
  "the suite runner fails when any suite fails" \
  'set -euo pipefail' \
  '| scripts/ci/run-parallel-suites.sh'

# Production retains `unless-stopped` by default, while CI can atomically
# override every long-running Sanctuary service to `no`. This prevents an
# interrupted terminal-run stack from being resurrected with the shared DIND
# daemon after a runner restart.
COMPOSE_BASE="$REPO_ROOT/docker-compose.yml"
COMPOSE_MONITORING="$REPO_ROOT/docker/compose/monitoring.yml"
COMPOSE_TOR="$REPO_ROOT/docker/compose/tor.yml"

for compose_file in "$COMPOSE_BASE" "$COMPOSE_MONITORING" "$COMPOSE_TOR"; do
  assert_not_contains "$compose_file" \
    "$(basename "$compose_file") has no fixed unless-stopped restart policy" \
    "restart: unless-stopped"
done

assert_occurrence_count "$COMPOSE_BASE" \
  "base Compose makes every persistent restart policy CI-overridable" \
  'restart: "${SANCTUARY_RESTART_POLICY:-unless-stopped}"' \
  9
assert_occurrence_count "$COMPOSE_MONITORING" \
  "monitoring Compose makes every restart policy CI-overridable" \
  'restart: "${SANCTUARY_RESTART_POLICY:-unless-stopped}"' \
  6
assert_occurrence_count "$COMPOSE_TOR" \
  "Tor Compose makes its restart policy CI-overridable" \
  'restart: "${SANCTUARY_RESTART_POLICY:-unless-stopped}"' \
  2

assert_contains_in_order "$REPO_ROOT/tests/install/e2e/upgrade-install.test.sh" \
  "upgrade source disables historical restart policies before install" \
  'if [ "$UPGRADE_SOURCE_CREATED" = "true" ]; then' \
  'force_test_compose_restart_policy_no "$PROJECT_ROOT"' \
  'run_install_script "$PROJECT_ROOT"'

assert_named_job_step_contains_in_order "$IT" "fresh-install-test" \
  "Run requested install tests in one signed isolated workspace" \
  "install-test fresh-install clone has one signed subject" \
  'scripts/ci/run-in-isolated-workspace.sh --docker-visible --nested-cleanup fresh-install' \
  'scripts/ci/run-install-e2e-isolated-subject.sh'
assert_contains_in_order "$INSTALL_ISOLATED_SUBJECT" \
  "install-test fresh-install uses coordinator authority before direct Compose mutation" \
  "run_fresh_install" \
  "run_supervised fresh-install fresh-install 'fresh install e2e' ''" \
  "fresh-install.test.sh --verbose" \
  "deployment_managed_by_subject" \
  "install-script.test.sh --verbose"

assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test upgrade-baseline composition" \
  'upgrade_args=(--mode core --fixture baseline --verbose)' \
  "run-with-log.sh" \
  '"$CI_TOOLS/with-runner-lock.sh" e2e' \
  '"$CI_TOOLS/time-command.sh"' \
  'upgrade-install.test.sh" "${upgrade_args[@]}"'
# Issue #1028: an ownership-aware source is upgraded in place, so the lane
# checks the source out before the coordinator binds, declares the candidate,
# and runs the coordinator and harness from the original checkout.
assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test baseline upgrade declares the candidate for owned sources" \
  'upgrade_source_is_owned "$WORKSPACE" "$source_commit"' \
  '--upgrade-target-commit "$TARGET_COMMIT"' \
  'SANCTUARY_UPGRADE_DEPLOYMENT_ROOT="$WORKSPACE"' \
  'tools_root="$ORIGINAL_WORKSPACE"' \
  'checkout_workspace_commit "$source_commit"'
assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test baseline upgrade selects subject-managed deployment authority" \
  '--authority-mode deployment_managed_by_subject'
assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test baseline upgrade proves run-local legacy fixture creation" \
  '--legacy-fixture-creation-witness'
assert_occurrence_count "$UPGRADE_BASELINE_SUBJECT" \
  "install-test scopes legacy fixture creation authority to one baseline wrapper" \
  '--legacy-fixture-creation-witness' 1
# v0.8.70-rc7 (run 14745): every extended fixture passed its 23 phases and every
# receipt-bound cleanup was refused (protected/unlabeled/unregistered) because
# the extended runner never handed the coordinator the legacy fixture witness;
# the baseline lane, which does, cleaned 17/17.
#
# That witness is still required, but only for a source release that predates
# ownership. This assertion used to demand it unconditionally, on the premise
# that "each extended fixture installs from a historical source tree". Ownership
# shipped IN v0.8.70, so once v0.8.70 became latest-stable the premise inverted:
# upgrade-install.test.sh refused every fixture in ~1s with "Coordinated upgrade
# from owned source ... requires SANCTUARY_UPGRADE_DEPLOYMENT_ROOT" (#1028), on
# v0.8.71-rc1 and rc2 alike. The runner must branch the way the baseline wrapper
# always has, so pin the branch rather than either fixed authority.
UPGRADE_EXTENDED_RUNNER="$REPO_ROOT/scripts/ci/run-extended-upgrade-fixtures.sh"
assert_contains_in_order "$UPGRADE_EXTENDED_RUNNER" \
  "install-test extended fixtures select fixture creation authority by source ownership" \
  'cleanup-ci-callsite.sh" run' \
  '--authority-mode deployment_managed_by_subject' \
  '"${source_authority_args[@]}"' \
  '--lane "$cleanup_lane"'
assert_contains_in_order "$UPGRADE_EXTENDED_RUNNER" \
  "install-test extended runner witnesses a pre-ownership source and upgrades an owned one in place" \
  'source_authority_args=(--legacy-fixture-creation-witness)' \
  'upgrade_source_is_owned' \
  'source_authority_args=(--upgrade-target-commit "$target_commit")' \
  'export SANCTUARY_UPGRADE_DEPLOYMENT_ROOT="$PWD"'
assert_occurrence_count "$UPGRADE_EXTENDED_RUNNER" \
  "install-test extended runner witnesses legacy fixture creation exactly once" \
  '--legacy-fixture-creation-witness' 1

assert_named_job_step_not_contains "$RC" "fresh-install-test" "Run fresh install test" \
  "release-candidate fresh install uses coordinator-managed deployment authority" \
  '--authority-mode deployment_managed_by_subject'

assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test force rebuild is gated by the release classifier" \
  'upgrade_should_verify_force_rebuild'
assert_named_job_step_contains "$IT" "upgrade-baseline-test" \
  "Run baseline upgrades in one signed isolated workspace" \
  "install-test force rebuild uses the release output" \
  'IS_RELEASE: ${{ needs.determine-scope.outputs.is_release }}'
assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test passes the force rebuild flag through one args array" \
  'upgrade_args+=(--verify-force-rebuild)'
assert_occurrence_count "$UPGRADE_BASELINE_SUBJECT" \
  "install-test exposes one force rebuild opt-in" \
  '--verify-force-rebuild' 1
assert_occurrence_count "$UPGRADE_BASELINE_SUBJECT" \
  "install-test selects the release force rebuild once" \
  'upgrade_should_verify_force_rebuild' 1

for isolated_step in \
  'fresh-install-test|Run requested install tests in one signed isolated workspace|fresh-install' \
  'install-stack-smoke|Run reusable stack in one signed isolated workspace|install-stack' \
  'container-health-test|Run container health in one signed isolated workspace|container-health' \
  'auth-flow-test|Run auth flow in one signed isolated workspace|auth-flow' \
  'upgrade-baseline-test|Run baseline upgrades in one signed isolated workspace|upgrade-baseline'; do
  IFS='|' read -r install_job step_name label <<< "$isolated_step"
  assert_named_job_step_contains "$IT" "$install_job" "$step_name" \
    "install-test $install_job/$step_name uses one signed isolated subject" \
    "scripts/ci/run-in-isolated-workspace.sh --docker-visible --nested-cleanup $label"
done
# v0.8.70-rc6 (run 14732): on a contended docker-socket host the fresh install
# alone took 28m34s (11m on the other host), so fresh install + install script
# cannot fit 45 minutes; the job was killed before the diagnostics upload.
assert_named_job_contains "$IT" "fresh-install-test" \
  "combined install job budgets both e2e suites on a contended host plus receipt finalization" \
  'timeout-minutes: 90'
# v0.8.70-rc2 (run 14664): on a tag push the RC fresh-install job serialises
# behind install-test.yml's fresh-install job (fresh install + install script,
# 26 min on a cold image cache) via the shared e2e runner lock, then needs
# ~11 min of its own. A 30-minute budget expired before the lock was released.
assert_named_job_contains "$RC" "fresh-install-test" \
  "release-candidate fresh install budgets the shared e2e lock wait plus its own run" \
  'timeout-minutes: 60'
# v0.8.70-rc3/rc4 (runs 14691, 14704): a starved e2e lock wait outlives the
# 45/60-minute job budgets, the job is killed before its diagnostics upload,
# and the log never names the lock. Declare a lock budget below the job budget
# so starvation fails fast with "runner-lock: timeout e2e" in the captured log.
assert_named_job_contains "$IT" "fresh-install-test" \
  "install-test fresh install bounds its e2e lock wait below the job budget" \
  "SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS: '1500'"
assert_named_job_contains "$RC" "fresh-install-test" \
  "release-candidate fresh install bounds its e2e lock wait below the job budget" \
  "SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS: '1800'"

# PR #1035 (runs 14954/14963, jobs 188423/188495): on a release-surface PR
# this lane builds and starts the whole Compose stack itself instead of
# skipping behind fresh-install coverage, so its old 30-minute budget -- sized
# for the skip path -- was killed on kumo, whose native builder needed up to
# ~50 min for the same build (fresh-install-test on kumo: 51m20s, run 14900,
# job 187819). Match fresh-install-test's 90-minute budget.
assert_named_job_contains "$IT" "install-stack-smoke" \
  "install-test stack smoke budgets the release-surface PR stack build for kumo's native builder" \
  'timeout-minutes: 90'
# Issue #1020 item 1: install-stack-smoke and the upgrade baseline lane are
# newly reachable from pull requests via
# tests/install/utils/classify-install-scope.sh's enable_pr_release_surface_smoke,
# so both newly-PR-reachable e2e lock users must bound their wait below their
# job budget (item 5), same as fresh-install-test above.
assert_named_job_contains "$IT" "install-stack-smoke" \
  "install-test stack smoke bounds its newly-PR-reachable e2e lock wait below the job budget" \
  "SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS: '1200'"
assert_named_job_contains "$IT" "upgrade-baseline-test" \
  "install-test upgrade baseline bounds its newly-PR-reachable e2e lock wait below the job budget" \
  "SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS: '3000'"

# install-stack-smoke no longer hard-blocks pull requests: coverage is purely
# classifier-driven (needs.determine-scope.outputs.run_reuse_stack), so a
# release-surface PR now runs its own real Compose stack.
assert_named_job_not_contains "$IT" "install-stack-smoke" \
  "install-test stack smoke no longer hard-blocks pull requests" \
  "github.event_name != 'pull_request'"
assert_named_job_contains "$IT" "install-stack-smoke" \
  "install-test stack smoke gates on the release-surface-aware reuse-stack output" \
  "needs.determine-scope.outputs.run_reuse_stack == 'true'"

# test_suite stays 'all' for every push/PR file-diff classification, so on its
# own it only meant "not a narrow workflow_dispatch suite" -- not that fresh
# install actually ran in *this* workflow run. A release-surface PR enables
# run_reuse_stack without run_fresh_install, so the skip condition must also
# require run_fresh_install, or this lane would report a false green without
# ever starting a Compose stack.
assert_named_job_contains "$IT" "install-stack-smoke" \
  "install-test stack smoke coverage skip requires fresh install to have actually run" \
  "USE_FRESH_INSTALL_STACK_COVERAGE: \${{ (needs.determine-scope.outputs.test_suite == 'all' || contains(needs.determine-scope.outputs.scope, 'workflow')) && needs.determine-scope.outputs.run_fresh_install == 'true' }}"

assert_contains_in_order "$REPO_ROOT/tests/install/utils/classify-install-scope.sh" \
  "install scope classifier gives release-surface PRs install-stack-smoke and upgrade-baseline coverage" \
  "release_surface_touched=false" \
  "enable_pr_bounded_upgrade_baseline() {" \
  "enable_upgrade_baseline" \
  'set_upgrade_baseline_refs "$PR_UPGRADE_BASELINE_REFS"' \
  "enable_pr_release_surface_smoke() {" \
  "run_reuse_stack=true" \
  "run_container_health=true" \
  "enable_pr_bounded_upgrade_baseline"
assert_contains_in_order "$REPO_ROOT/tests/install/utils/classify-install-scope.sh" \
  "install scope classifier calls the release-surface PR smoke carve-out after the docker-e2e deferral" \
  "defer_automatic_upgrade_e2e" \
  "enable_pr_upgrade_baseline_for_harness_changes" \
  "defer_pull_request_docker_e2e" \
  "enable_pr_release_surface_smoke" \
  "emit_outputs"

assert_contains_in_order "$INSTALL_ISOLATED_SUBJECT" \
  "install E2E driver retains supervised receipt-bound Docker cleanup" \
  '"$SCRIPT_DIR/cleanup-ci-callsite.sh" run' \
  '"$SCRIPT_DIR/run-compose-e2e-subject.sh"'
assert_not_contains "$INSTALL_ISOLATED_SUBJECT" \
  "install E2E driver has no direct cleanup owner" 'cleanup-docker-resources.sh'

for retired_phase in 'cleanup-ci-callsite.sh prepare' 'cleanup-ci-callsite.sh finish'; do
  assert_not_contains "$IT" "install-test retires stale coordinator phase: $retired_phase" "$retired_phase"
  assert_not_contains "$RC" "release-candidate retires stale coordinator phase: $retired_phase" "$retired_phase"
done

for cleanup_upload in \
  'fresh-install-test|Upload install cleanup evidence' \
  'install-stack-smoke|Upload install stack cleanup evidence' \
  'container-health-test|Upload container health cleanup evidence' \
  'auth-flow-test|Upload auth flow cleanup evidence' \
  'upgrade-baseline-test|Upload upgrade baseline cleanup evidence' \
  'upgrade-extended-fixture-test|Upload extended upgrade cleanup evidence' \
  'upgrade-extended-fixture-owned-source-canary|Upload canary cleanup evidence'; do
  IFS='|' read -r upload_job upload_step <<< "$cleanup_upload"
  assert_named_job_step_config "$IT" \
    "install-test $upload_job uploads complete signed cleanup artifacts" \
    "$upload_job" "$upload_step" \
    'uses: ./.github/actions/upload-cleanup-evidence' \
    'if-no-files-found: error' \
    'include-hidden-files: true' \
    'retention-days: 90'
done

for cleanup_gate in \
  'fresh-install-test|Verify install cleanup receipts|Upload install cleanup evidence' \
  'install-stack-smoke|Verify install stack cleanup receipt|Upload install stack cleanup evidence' \
  'container-health-test|Verify container health cleanup receipt|Upload container health cleanup evidence' \
  'auth-flow-test|Verify auth flow cleanup receipt|Upload auth flow cleanup evidence' \
  'upgrade-baseline-test|Verify upgrade baseline cleanup receipts|Upload upgrade baseline cleanup evidence' \
  'upgrade-extended-fixture-test|Verify extended upgrade cleanup receipts|Upload extended upgrade cleanup evidence' \
  'upgrade-extended-fixture-owned-source-canary|Verify canary cleanup receipts|Upload canary cleanup evidence'; do
  IFS='|' read -r cleanup_job verify_step upload_step <<< "$cleanup_gate"
  assert_named_job_step_contains "$IT" "$cleanup_job" "$verify_step" \
    "install-test $cleanup_job requires final signed cleanup evidence" \
    'if: always()' \
    'final-upload.json final-upload.json.sig final-upload.sha256 evidence-public.pem'
  assert_contains_in_order "$IT" \
    "install-test $cleanup_job verifies cleanup evidence before upload" \
    "- name: $verify_step" \
    "- name: $upload_step"
  assert_named_job_step_contains "$IT" "$cleanup_job" "$upload_step" \
    "install-test $cleanup_job suppresses unverified cleanup uploads" \
    "steps.verify_cleanup_receipt.outcome == 'success'"
done

assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test baseline wrapper uses receipt-bound cleanup" \
  '"$CI_TOOLS/cleanup-ci-callsite.sh" run'
assert_contains_in_order "$UPGRADE_BASELINE_SUBJECT" \
  "install-test baseline wrapper preserves fixture status through cleanup" \
  'return "$status"'
assert_not_contains "$UPGRADE_BASELINE_SUBJECT" \
  "install-test baseline wrapper leaves graceful teardown to the test" \
  'docker compose down'

# The baseline and extended-fixture suites do not exchange artifacts or runtime
# state. They must become runnable from the same completed prerequisite set so
# the two docker-socket hosts can execute them concurrently. A host-local e2e
# lock remains the per-runner capacity bound; a shared job-level concurrency
# group would silently restore global serialization on providers that implement
# GitHub job concurrency.
assert_named_job_contains "$IT" "upgrade-baseline-test" \
  "install-test baseline waits for the common upgrade prerequisites" \
  'needs: [determine-scope, fresh-install-test, install-script-test, auth-flow-test]'
assert_named_job_contains "$IT" "upgrade-extended-fixture-test" \
  "install-test extended fixtures wait for the common upgrade prerequisites" \
  'needs: [determine-scope, fresh-install-test, install-script-test, install-stack-smoke, auth-flow-test]'
assert_named_job_not_contains "$IT" "upgrade-extended-fixture-test" \
  "install-test extended fixtures do not wait for baseline" \
  'needs.upgrade-baseline-test'
for parallel_upgrade_job in upgrade-baseline-test upgrade-extended-fixture-test; do
  assert_named_job_not_contains "$IT" "$parallel_upgrade_job" \
    "install-test $parallel_upgrade_job is not globally serialized" \
    'group: sanctuary-runner-e2e'
done
assert_named_job_contains "$IT" "upgrade-extended-test" \
  "install-test extended aggregate still waits for both upgrade suites" \
  'needs: [determine-scope, upgrade-baseline-test, upgrade-extended-fixture-test]'

assert_contains_in_order "$IT" \
  "install-test release-tag workflow concurrency" \
  "concurrency:" \
  "github.event_name == 'pull_request'" \
  "startsWith(github.ref, 'refs/tags/v')" \
  "format('sanctuary-install-release-{0}', github.ref)" \
  "'sanctuary-runner-e2e-workflow'" \
  'cancel-in-progress: ${{ github.event_name == '\''pull_request'\'' }}'

assert_contains_in_order "$IT" \
  "install-test Docker jobs require the docker-socket capability label" \
  "ownership-cleanup-acceptance:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "fresh-install-test:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "install-script-test:" \
  "runs-on: ubuntu-22.04" \
  "install-stack-smoke:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "container-health-test:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "auth-flow-test:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "upgrade-baseline-test:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "upgrade-extended-fixture-test:" \
  "runs-on: [ubuntu-22.04, docker-socket]" \
  "upgrade-extended-test:" \
  "runs-on: ubuntu-22.04"

COMPOSE_E2E_SUBJECT="$REPO_ROOT/scripts/ci/run-compose-e2e-subject.sh"
assert_not_contains "$IT" \
  "install-test has no keep-containers bypass around receipt-bound cleanup" \
  'keep_containers'

assert_contains_in_order "$COMPOSE_E2E_SUBJECT" \
  "receipt-bound Compose subject owns secret generation and stack startup" \
  'WORKER_DIAGNOSTICS_SECRET="$(openssl rand -hex 32)"' \
  '"WORKER_DIAGNOSTICS_SECRET=$WORKER_DIAGNOSTICS_SECRET"' \
  'env "${compose_env[@]}" docker compose up -d --build'

assert_occurrence_count "$INSTALL_ISOLATED_SUBJECT" \
  "install driver owns two supervised Compose subject modes" \
  'run-compose-e2e-subject.sh' \
  2
assert_occurrence_count "$IT" \
  "all five cross-step clones use the canonical isolated subject" \
  'scripts/ci/run-in-isolated-workspace.sh --docker-visible' \
  5

assert_contains_in_order "$IT" \
  "install-test unit diagnostics" \
  "unit-tests:" \
  "JOB_LOG_DIR:" \
  'scripts/ci/run-with-log.sh "$JOB_LOG_DIR/install-unit-tests.log"' \
  "Write install unit diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Install Unit Tests"' \
  "diag-install-unit-tests"

# Same reason as above: the suites are no longer enumerated here. What still
# matters about ordering is that the unit-tests job invokes the shared runner.
assert_contains_in_order "$IT" \
  "install-test static workflow validation" \
  "unit-tests:" \
  "scripts/ci/run-install-unit-tests.sh"

# The two ci-composition suites install-test has always run alongside the install
# ones are named in the runner, not the workflow -- assert they did not get lost
# in the move.
assert_contains_in_order "$REPO_ROOT/scripts/ci/run-install-unit-tests.sh" \
  "the suite runner still runs the workflow-composition guard" \
  'tests/ci/check-workflow-composition.test.sh'

assert_contains_in_order "$REPO_ROOT/scripts/ci/run-install-unit-tests.sh" \
  "the suite runner still runs the relay diagnosability guard" \
  'tests/ci/relay-job-diagnosability.test.sh'

assert_contains_in_order "$IT" \
  "install-test upgrade selection inputs and outputs" \
  "upgrade_fixture:" \
  "upgrade_baseline_refs:" \
  "upgrade_extended_fixtures:" \
  "WORKFLOW_INPUT_UPGRADE_FIXTURE:" \
  "WORKFLOW_INPUT_UPGRADE_SOURCE_REF:"

assert_contains_in_order "$IT" \
  "install-test fresh install sink summary" \
  "fresh-install-test:" \
  "Run requested install tests in one signed isolated workspace" \
  "scripts/ci/run-in-isolated-workspace.sh --docker-visible --nested-cleanup fresh-install" \
  "Write install diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Install Fresh Install"' \
  "diag-install-fresh-install"

assert_contains_in_order "$IT" \
  "install-test stack smoke diagnostics" \
  "install-stack-smoke:" \
  'JOB_LOG_DIR: ${{ github.workspace }}/.tmp/job-logs/install-stack-smoke' \
  "Run reusable stack in one signed isolated workspace" \
  "scripts/ci/run-in-isolated-workspace.sh --docker-visible --nested-cleanup install-stack" \
  "Write install stack diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Install Stack Smoke"' \
  "diag-install-stack-smoke"

assert_contains_in_order "$IT" \
  "install-test container health diagnostics" \
  "container-health-test:" \
  'JOB_LOG_DIR: ${{ github.workspace }}/.tmp/job-logs/container-health' \
  "Run container health in one signed isolated workspace" \
  "scripts/ci/run-in-isolated-workspace.sh --docker-visible --nested-cleanup container-health" \
  "Write container health diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Install Container Health"' \
  "diag-container-health"

assert_contains_in_order "$IT" \
  "install-test auth flow diagnostics" \
  "auth-flow-test:" \
  'JOB_LOG_DIR: ${{ github.workspace }}/.tmp/job-logs/auth-flow' \
  "Run auth flow in one signed isolated workspace" \
  "scripts/ci/run-in-isolated-workspace.sh --docker-visible --nested-cleanup auth-flow" \
  "Write auth flow diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Install Auth Flow"' \
  "diag-auth-flow"

assert_contains_in_order "$IT" \
  "install-test upgrade diagnostic summaries" \
  "upgrade-baseline-test:" \
  "UPGRADE_BASELINE_REFS:" \
  "scripts/ci/run-upgrade-baseline-isolated-subject.sh" \
  "Post-upgrade DIND diagnostics" \
  "Write upgrade baseline timing summary" \
  'combined="$JOB_LOG_DIR/upgrade-baseline-timing-input.txt"' \
  'scripts/ci/report-timing-notices.sh --log-file "$combined"' \
  "Write upgrade baseline diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Upgrade Baseline"' \
  "upgrade-extended-fixture-test:" \
  "Pre-flight diagnostics" \
  'scripts/ci/run-with-log.sh "$JOB_LOG_DIR/upgrade-extended-fixtures.log"' \
  "scripts/ci/run-extended-upgrade-fixtures.sh" \
  '--fixtures "$SANCTUARY_UPGRADE_EXTENDED_FIXTURES"' \
  '--source-ref "${SANCTUARY_UPGRADE_SOURCE_REF_OVERRIDE:-latest-stable}"' \
  "Post-upgrade DIND diagnostics" \
  "Write extended upgrade timing summary" \
  'scripts/ci/report-timing-notices.sh --log-file "$JOB_LOG_DIR/upgrade-extended-fixtures.log"' \
  "Write extended upgrade diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$JOB_LOG_DIR" "Upgrade Extended Fixtures"' \
  "diag-upgrade-extended-fixtures" \
  "upgrade-extended-test:" \
  "SELECTED_EXTENDED_FIXTURES:" \
  "Selected extended upgrade fixtures did not pass"

assert_contains_in_order "$IT" \
  "install-test summary job wires every needs result into the summary env" \
  "test-summary:" \
  "RUN_UPGRADE_BASELINE:" \
  "RUN_UPGRADE_EXTENDED:"

# install-test-summary-fail-open-non-release: the "Generate summary" step
# used to compute only SELECTED_UPGRADE_FAILED inline, so on a non-release
# run a failing unit-tests/fresh-install-test/etc. result left the job green
# -- the only place that checked every result was "Check release gate",
# gated `if: is_release == 'true'`. This harness is a static grep/structure
# checker and cannot execute a step's shell body, so the step body now
# delegates to scripts/ci/compute-test-summary-status.sh (exercised
# directly by tests/ci/compute-test-summary-status.test.sh), and this
# assertion just proves the step still invokes it, unconditionally, on
# every run.
assert_named_job_step_contains "$IT" "test-summary" "Generate summary" \
  "install-test summary step invokes the extracted status script" \
  "scripts/ci/compute-test-summary-status.sh"
assert_named_job_step_not_contains "$IT" "test-summary" "Generate summary" \
  "install-test summary step is not gated to release runs only" \
  "if: needs.determine-scope.outputs.is_release"

assert_contains_in_order "$IT" \
  "install-test ownership acceptance proves and uploads signed recovery evidence" \
  "ownership-cleanup-acceptance:" \
  "github.event_name == 'pull_request'" \
  "run_ownership_cleanup == 'true'" \
  "Run real-resource cleanup and interruption proof" \
  'SANCTUARY_CLEANUP_ACCEPTANCE_ARTIFACT_DIR: ${{ runner.temp }}/sanctuary-cleanup-acceptance' \
  "Verify projected acceptance receipts" \
  'SANCTUARY_CLEANUP_ACCEPTANCE_ARTIFACT_DIR: ${{ runner.temp }}/sanctuary-cleanup-acceptance' \
  'verifySignedArtifact({' \
  "Upload cleanup acceptance receipts" \
  'include-hidden-files: true' \
  'retention-days: 90'

# --- buildx-action ownership regression -------------------------------------
# Fresh-install does not own image construction. The one build-once replay job
# is now the only release-candidate job allowed to initialize Buildx.
buildx_uses_lines="$(grep -nE '^\s*uses:\s*docker/setup-buildx-action' "$RC" || true)"
if [ "$(printf '%s\n' "$buildx_uses_lines" | grep -c .)" -ne 1 ]; then
  FAIL=$((FAIL + 1))
  FAILURES+=("release-candidate.yml must have exactly one replay-image Buildx owner: $buildx_uses_lines")
  echo "FAIL: docker/setup-buildx-action ownership drifted in release-candidate.yml" >&2
else
  PASS=$((PASS + 1))
  echo "PASS: docker/setup-buildx-action has one replay-image owner"
fi

assert_named_job_contains "$RC" \
  "wallet-sync-replay-images" \
  "replay-image build owns the only Buildx setup" \
  "uses: docker/setup-buildx-action@4d04d5d9486b7bd6fa91e7baf45bbb4f8b9deedd"

assert_named_job_not_contains "$RC" \
  "fresh-install-test" \
  "release-candidate fresh install remains buildx-free" \
  "uses: docker/setup-buildx-action"

# --- verify-vectors Vitest worker stability ---------------------------------
# Forgejo runner containers have previously failed server Vitest slices with
# fork-worker termination errors. Keep vector workflow server tests on the
# repo's stable CI Vitest entrypoint.
VV="$REPO_ROOT/.github/workflows/verify-vectors.yml"

assert_contains_in_order "$VV" \
  "verify-vectors fails fast on checked-in PSBT proof drift" \
  "Verify wallet-safety classifier completeness" \
  "Verify hardware emulator source inventory" \
  "Install PSBT proof verifier dependencies" \
  "Verify pinned Bitcoin Core PSBT proof" \
  "Verify Go toolchain" \
  "Wait for Docker" \
  "Run pinned Jade vendor protocol harness" \
  "Install server dependencies" \
  "Run cross-implementation address verifier"

# The seven wallet-safety Stryker proofs run beside the vector lane in two
# jobs, each with its own CPU quota: concurrency inside one job gained nothing
# (#1344), and fee-policy alone is as long as the other five proofs together.
# summary joins them and runs the mutation-map check once over all seven
# reports. The proofs, their bounds, the report set and the map check are
# unchanged, and summary requires both mutation jobs and the map check.
assert_named_job_not_contains "$VV" \
  "verify-vectors" \
  "verify-vectors no longer runs the mutation proofs inline" \
  "test:mutation:"
for cached_vv_job in \
  verify-vectors \
  verify-vectors-mutation-binding \
  verify-vectors-mutation-fee \
  verify-trezor-emulator \
  verify-ledger-emulator \
  verify-jade-emulator; do
  assert_named_job_occurrence_count "$VV" \
    "$cached_vv_job" \
    "$cached_vv_job uses cached setup-server-deps once" \
    "uses: ./.github/actions/setup-server-deps" \
    1
  assert_named_job_not_contains "$VV" \
    "$cached_vv_job" \
    "$cached_vv_job does not invoke setup-server-dependencies.sh directly" \
    "setup-server-dependencies.sh"
done
for mutation_job in verify-vectors-mutation-binding verify-vectors-mutation-fee; do
  assert_named_job_contains "$VV" \
    "$mutation_job" \
    "$mutation_job needs only the scope classifier" \
    "needs: [determine-verify-scope]"
  assert_named_job_contains "$VV" \
    "$mutation_job" \
    "$mutation_job uses fail-closed mutation scope gating" \
    "if: needs.determine-verify-scope.outputs.run_verify_vectors != 'false' && needs.determine-verify-scope.outputs.run_wallet_safety_mutation != 'false'"
  assert_named_job_not_contains "$VV" \
    "$mutation_job" \
    "$mutation_job leaves the map check to summary" \
    "check-wallet-safety-mutation-map.mjs"
done
assert_named_job_contains_in_order "$VV" \
  "verify-vectors-mutation-binding" \
  "verify-vectors-mutation-binding runs the five binding and taproot proofs across two concurrent bounded tracks and uploads their reports" \
  "Install server dependencies" \
  "Prove PSBT account-binding invariants by mutation" \
  "npm run test:mutation:psbt-account-binding:browser -- --concurrency 4" \
  "npm --prefix server run test:mutation:psbt-account-binding -- --concurrency 4" \
  "npm --prefix server run test:mutation:taproot-construction -- --concurrency 4" \
  "npm --prefix server run test:mutation:taproot-artifact-finalization -- --concurrency 4" \
  "npm run test:mutation:wallet-policy -- --concurrency 4" \
  'wait "$browser_pid"' \
  'wait "$server_pid"' \
  "Upload PSBT account-binding mutation reports" \
  "if: always()" \
  "reports/mutation/psbt-account-binding-browser.json" \
  "reports/mutation/wallet-policy.json" \
  "server/reports/mutation/psbt-account-binding-server.json" \
  "server/reports/mutation/taproot-construction.json" \
  "server/reports/mutation/taproot-artifact-finalization.json" \
  "if-no-files-found: error"
assert_named_job_step_contains "$VV" \
  "verify-vectors-mutation-binding" \
  "Prove PSBT account-binding invariants by mutation" \
  "PSBT account-binding mutation proof has a contention-safe timeout" \
  "timeout-minutes: 15"
assert_named_job_contains "$VV" "verify-vectors-mutation-binding" "binding mutation job outlasts its install and proof bounds" "timeout-minutes: 35"
assert_named_job_contains_in_order "$VV" \
  "verify-vectors-mutation-fee" \
  "verify-vectors-mutation-fee runs the fee and receive-evidence proofs concurrently with bounded workers and uploads their reports" \
  "Install server dependencies" \
  "Prove exact transaction fee invariants by mutation" \
  "npm --prefix server run test:mutation:fee-policy -- --concurrency 6" \
  "timeout --kill-after=30s 300s npm --prefix server run test:mutation:receive-evidence -- --concurrency 2" \
  'wait "$fee_pid"' \
  'wait "$receive_pid"' \
  "Upload fee-policy mutation reports" \
  "if: always()" \
  "server/reports/mutation/fee-policy.json" \
  "server/reports/mutation/receive-evidence.json" \
  "if-no-files-found: error"
assert_not_contains "$VV" \
  "verify-vectors-mutation is folded into summary" \
  "verify-vectors-mutation:"
assert_named_job_contains_in_order "$VV" \
  "summary" \
  "summary downloads both mutation report artifacts and checks the map over all seven reports" \
  "needs: [determine-verify-scope, verify-vectors, verify-vectors-mutation-binding, verify-vectors-mutation-fee, verify-trezor-emulator, verify-ledger-emulator, verify-jade-emulator]" \
  "name: psbt-account-binding-mutation-reports" \
  "name: fee-policy-mutation-reports" \
  "path: server/reports/mutation" \
  "node scripts/ci/check-wallet-safety-mutation-map.mjs"
assert_occurrence_count "$VV" \
  "the mutation-map check runs exactly once" \
  "node scripts/ci/check-wallet-safety-mutation-map.mjs" 1
for mutation_job in verify-vectors-mutation-binding verify-vectors-mutation-fee; do
  assert_named_job_not_contains "$VV" \
    "$mutation_job" \
    "$mutation_job runs beside the vector lane, not after it" \
    "needs: [verify-vectors]"
done
# summary requires both mutation jobs and the mutation-map step outcome on full
# runs, allows mutation-only skip on non-wallet-safety PRs (requiring vectors +
# all three hardware emulators to pass live or via verified CAS attestation),
# and allows full skip only on documentation-only changes.
assert_named_job_step_contains_in_order "$VV" \
  "summary" \
  "Check results" \
  "verify-vectors summary enforces all three fail-closed scope states" \
  'lane_ok()' \
  '[ "$RUN_VERIFY_VECTORS" == "false" ]' \
  '[ "$RUN_WALLET_SAFETY_MUTATION" == "false" ]' \
  '[ "$VERIFY_VECTORS" == "skipped" ]' \
  '[ "$VERIFY_VECTORS_MUTATION_BINDING" == "skipped" ]' \
  '[ "$VERIFY_VECTORS_MUTATION_FEE" == "skipped" ]' \
  '[ "$DOWNLOAD_BINDING_REPORTS_OUTCOME" == "skipped" ]' \
  '[ "$DOWNLOAD_FEE_REPORTS_OUTCOME" == "skipped" ]' \
  '[ "$MUTATION_MAP_OUTCOME" == "skipped" ]' \
  '[ "$RUN_VERIFY_VECTORS" != "false" ]' \
  'lane_ok "$RUN_VERIFY_VECTORS_CORE" "$VERIFY_VECTORS"' \
  'lane_ok "$RUN_TREZOR_EMULATOR" "$VERIFY_TREZOR_EMULATOR"' \
  'lane_ok "$RUN_LEDGER_EMULATOR" "$VERIFY_LEDGER_EMULATOR"' \
  'lane_ok "$RUN_JADE_EMULATOR" "$VERIFY_JADE_EMULATOR"' \
  '[ "$RUN_WALLET_SAFETY_MUTATION" == "false" ]' \
  '[ "$VERIFY_VECTORS_MUTATION_BINDING" == "skipped" ]' \
  '[ "$VERIFY_VECTORS_MUTATION_FEE" == "skipped" ]' \
  '[ "$DOWNLOAD_BINDING_REPORTS_OUTCOME" == "skipped" ]' \
  '[ "$DOWNLOAD_FEE_REPORTS_OUTCOME" == "skipped" ]' \
  '[ "$MUTATION_MAP_OUTCOME" == "skipped" ]' \
  '[ "$VERIFY_VECTORS_MUTATION_BINDING" == "success" ]' \
  '[ "$VERIFY_VECTORS_MUTATION_FEE" == "success" ]' \
  '[ "$DOWNLOAD_BINDING_REPORTS_OUTCOME" == "success" ]' \
  '[ "$DOWNLOAD_FEE_REPORTS_OUTCOME" == "success" ]' \
  '[ "$MUTATION_MAP_OUTCOME" == "success" ]'
assert_occurrence_count "$VV" \
  "verify-vectors binds every cleanup evidence upload to its verification root" \
  'cleanup-root:' 8
PSBT_SUBJECT="$REPO_ROOT/scripts/ci/run-psbt-core-subject.sh"
verify_vector_default_vitest="$(grep -n 'npm run test:run --' "$VV" || true)"
if [ -n "$verify_vector_default_vitest" ]; then
  FAIL=$((FAIL + 1))
  FAILURES+=("verify-vectors.yml must use npm run test:run:ci for server Vitest slices: $verify_vector_default_vitest")
  echo "FAIL: verify-vectors.yml uses the default Vitest fork pool" >&2
else
  PASS=$((PASS + 1))
  echo "PASS: verify-vectors.yml uses stable server Vitest CI entrypoint"
fi

# --- architecture and docs-site scope / native-toolchain stability -----------
ARCHITECTURE_WORKFLOW="$REPO_ROOT/.github/workflows/architecture.yml"
ARCHITECTURE_SUBJECT="$REPO_ROOT/scripts/ci/run-architecture-validation-subject.sh"

assert_event_paths_equal "$ARCHITECTURE_WORKFLOW" \
  "architecture paths are equivalent on PR and main push" \
  "pull_request" "push"

assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
  "architecture triggers for its diagram-linted README" \
  "README.md" 2
assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
  "architecture triggers for frontend dependency-cruiser tsconfig" \
  "config/tooling/tsconfig.app.json" 2
assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
  "architecture triggers for server dependency-cruiser tsconfig" \
  "server/tsconfig.json" 2
assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
  "architecture triggers for gateway dependency-cruiser tsconfig" \
  "gateway/tsconfig.json" 2
for wallet_lifecycle_input in \
  "config/wallet-sync-lifecycle-contract.json" \
  "server/prisma/schema.prisma" \
  "server/prisma/migrations/**"; do
  assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
    "architecture triggers for $wallet_lifecycle_input on PR and main push" \
    "$wallet_lifecycle_input" 2
done
for ownership_input in \
  "config/resource-ownership-contract.json" \
  "config/operator-recovery-contract.json" \
  "config/operator-recovery-incident.json" \
  "config/application-lifecycle-authorities.json" \
  "config/resource-lifecycle-callsites.json" \
  "scripts/ownership/**" \
  "tests/ownership/**"; do
  assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
    "architecture triggers for $ownership_input on PR and main push" \
    "$ownership_input" 2
done

assert_contains_in_order "$ARCHITECTURE_WORKFLOW" \
  "architecture scope classifier composition" \
  "Determine architecture validation scope" \
  "id: scope" \
  'git diff --no-renames --name-only -z "$BASE_SHA" "$HEAD_SHA"' \
  "scripts/ci/classify-architecture-scope.sh"

for architecture_shared_input in \
  "scripts/ci/time-command.sh" \
  "scripts/ci/record-command-timing.mjs" \
  "scripts/ci/redactor.sh" \
  "scripts/ci/provider-context.sh" \
  ".github/ci-performance-budget.json"; do
  assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
    "architecture triggers for $architecture_shared_input on PR and main push" \
    "$architecture_shared_input" 2
done

# Two trigger paths (PR and main push) plus the step that runs it: editing the
# subject must re-run the lane that executes it.
assert_occurrence_count "$ARCHITECTURE_WORKFLOW" \
  "architecture triggers for its own validation subject on PR and main push" \
  "scripts/ci/run-architecture-validation-subject.sh" 3

assert_contains_in_order "$ARCHITECTURE_WORKFLOW" \
  "architecture uses one signed isolated validation subject" \
  "Run architecture validation in one signed isolated workspace" \
  'SANCTUARY_ARCHITECTURE_CORE_SCOPE: ${{ steps.scope.outputs.core }}' \
  'SANCTUARY_ARCHITECTURE_DOCS_SCOPE: ${{ steps.scope.outputs.docs }}' \
  "scripts/ci/run-in-isolated-workspace.sh --docker-visible architecture" \
  "scripts/ci/run-architecture-validation-subject.sh"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "architecture installs each selected dependency tree only" \
  "run_locked_retry install-dependencies 'root npm ci'" \
  "run_locked_retry install-docs-dependencies 'docs-site npm ci'" \
  '[[ $CORE_SCOPE != true ]] || run_core_checks' \
  '[[ $DOCS_SCOPE != true ]] || run_docs_checks'

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "architecture runtime boundary gate composition" \
  "run_logged runtime-boundaries" \
  "npm run check:architecture-boundaries"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "wallet sync lifecycle contract gate composition" \
  "run_logged wallet-sync-lifecycle-contract" \
  "npm run check:wallet-sync-lifecycle-contract" \
  "node --test tests/ci/check-wallet-sync-lifecycle-contract.test.mjs"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "resource ownership contract gate composition" \
  "run_logged resource-ownership-contract" \
  "npm run check:resource-ownership-contract" \
  "npm run test:ownership"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "architecture Prisma boundary gate composition" \
  "run_logged prisma-imports" \
  "npm --workspace server run check:prisma-imports"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "architecture server cycle baseline composition" \
  "run_logged server-cycle-baseline" \
  "npm run check:server-cycle-baseline"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "docs-site typecheck retry composition" \
  "SANCTUARY_RETRY_ATTEMPTS=5 run_locked_retry docs-typecheck" \
  '"$SCRIPT_DIR/time-command.sh"' \
  "npm --prefix docs/site run typecheck"

assert_not_contains "$ARCHITECTURE_WORKFLOW" \
  "architecture workflow retired website path" \
  "website/"

assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "architecture failure bundle stays in the diagnostic artifact" \
  "collect_failure_diagnostics" \
  'git diff -- docs/architecture/generated > "$DIAGNOSTIC_DIR/full-diff.txt"' \
  'cp "$source" "$DIAGNOSTIC_DIR/${graph}.regenerated.md"' \
  '"$DIAGNOSTIC_DIR/env.txt"'

assert_contains_in_order "$ARCHITECTURE_WORKFLOW" \
  "architecture diagnostic summary upload" \
  "Write architecture diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh ".tmp/ci-diagnostics/architecture" "Architecture"' \
  "Upload architecture diagnostics" \
  "ci-diagnostics-architecture"

# --- full frontend typecheck retry stability --------------------------------
TEST_WORKFLOW="$REPO_ROOT/.github/workflows/test.yml"
BROWSER_E2E_SUBJECT="$REPO_ROOT/scripts/ci/run-browser-e2e-subject.sh"
CACHE_NPM_ACTION="$REPO_ROOT/.github/actions/cache-npm/action.yml"
CLASSIFY_TEST_CHANGES="$REPO_ROOT/scripts/ci/classify-test-changes.sh"
PLAN_TEST_RUN="$REPO_ROOT/scripts/ci/plan-test-run.sh"
RETIRED_TEST_PLAN_ACTION="$REPO_ROOT/.github/actions/test-plan-load/action.yml"
FRONTEND_VITEST_CONFIG="$REPO_ROOT/config/tooling/vitest.config.ts"
BACKEND_VITEST_CONFIG="$REPO_ROOT/server/vitest.config.ts"
GATEWAY_VITEST_CONFIG="$REPO_ROOT/gateway/vitest.config.ts"
PROXY_VITEST_CONFIG="$REPO_ROOT/llm-egress-proxy/vitest.config.ts"

assert_not_contains "$CACHE_NPM_ACTION" \
  "npm cache key rejects checkout-dependent recursive lockfile discovery" \
  "default: '**/package-lock.json'"

for default_lockfile in \
  "package-lock.json" \
  "llm-egress-proxy/package-lock.json" \
  "scripts/verify-addresses/package-lock.json" \
  "scripts/verify-psbt/package-lock.json" \
  "tests/ci/lib/package-lock.json"; do
  assert_contains_in_order "$CACHE_NPM_ACTION" \
    "npm cache default key includes tracked lockfile: $default_lockfile" \
    "default: |" \
    "$default_lockfile"
done

assert_contains_in_order "$CACHE_NPM_ACTION" \
  "npm cache hashes its explicit multiline input" \
  "default: |" \
  "key: \${{ runner.os }}-npm-\${{ hashFiles(inputs.lockfile-glob) }}"

assert_occurrence_count "$TEST_WORKFLOW" \
  "test workflow invokes its scalar classifier exactly once" \
  "bash scripts/ci/classify-test-changes.sh" \
  1

assert_contains_in_order "$CLASSIFY_TEST_CHANGES" \
  "CI test classifier sources the canonical predicate library" \
  '. "$SCRIPT_DIR/provider-context.sh"' \
  '. "$SCRIPT_DIR/classify-files-lib.sh"'

assert_contains_in_order "$PLAN_TEST_RUN" \
  "local test planner sources the canonical predicate library" \
  '. "$SCRIPT_DIR/provider-context.sh"' \
  '. "$SCRIPT_DIR/classify-files-lib.sh"'

if [ ! -e "$RETIRED_TEST_PLAN_ACTION" ]; then
  PASS=$((PASS + 1))
  echo "PASS: unused test-plan-load composite is retired"
else
  FAIL=$((FAIL + 1))
  FAILURES+=("unused test-plan-load composite still exists: $RETIRED_TEST_PLAN_ACTION")
  echo "FAIL: unused test-plan-load composite is retired" >&2
fi

if grep -R -Fq "test-plan-load" "$REPO_ROOT/.github/workflows"; then
  FAIL=$((FAIL + 1))
  FAILURES+=("a workflow still references retired test-plan-load composite")
  echo "FAIL: workflows do not reference retired test-plan-load composite" >&2
else
  PASS=$((PASS + 1))
  echo "PASS: workflows do not reference retired test-plan-load composite"
fi

assert_contains_in_order "$CI_STRATEGY" \
  "CI strategy defines Chromium as the required browser evidence" \
  "The required browser evidence contract is Desktop Chromium" \
  "Firefox, WebKit, and mobile projects" \
  "not release evidence"

for coverage_contract in \
  "$FRONTEND_VITEST_CONFIG|frontend coverage stays at 100 percent|branches: 100|functions: 100|lines: 100|statements: 100" \
  "$BACKEND_VITEST_CONFIG|backend unit coverage stays at 100 percent|branches: 100|functions: 100|lines: 100|statements: 100" \
  "$GATEWAY_VITEST_CONFIG|gateway coverage retains its ratchet|branches: 100|functions: 98|lines: 100|statements: 100" \
  "$PROXY_VITEST_CONFIG|proxy coverage retains its ratchet|branches: 69|functions: 90|lines: 81|statements: 78"; do
  IFS='|' read -r coverage_file coverage_label branches functions lines statements <<< "$coverage_contract"
  assert_contains_in_order "$coverage_file" "$coverage_label" \
    "$branches" "$functions" "$lines" "$statements"
done

assert_contains_in_order "$TEST_WORKFLOW" \
  "full frontend app typecheck retry composition" \
  "full-fast-checks:" \
  "id: install-dependencies" \
  "steps.install-dependencies.outcome == 'success'" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/app-typecheck.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-command.sh "frontend app typecheck"' \
  'scripts/ci/time-command.sh "frontend app typecheck"' \
  "npm run typecheck:app"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full frontend test typecheck retry composition" \
  "full-fast-checks:" \
  "id: install-dependencies" \
  "steps.install-dependencies.outcome == 'success'" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/test-typecheck.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-command.sh "frontend test typecheck"' \
  'scripts/ci/time-command.sh "frontend test typecheck"' \
  "npm run typecheck:tests"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full frontend catch-all typecheck retry composition" \
  "full-fast-checks:" \
  "id: install-dependencies" \
  "steps.install-dependencies.outcome == 'success'" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/all-typecheck.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-command.sh "frontend catch-all typecheck"' \
  'scripts/ci/time-command.sh "frontend catch-all typecheck"' \
  "npm run typecheck:all"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full fast checks diagnostic upload" \
  "full-fast-checks:" \
  "Resolve fast check results" \
  "Write fast checks diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Fast Checks"' \
  "Upload fast checks diagnostics" \
  'ci-diagnostics-fast-checks'

assert_named_job_not_contains "$TEST_WORKFLOW" \
  "full-fast-checks" \
  "full fast checks must share one checkout and install" \
  'matrix.target'

# Independent diagnostic steps in full-fast-checks all gate on
# steps.install-dependencies.outcome == 'success' (backend typecheck, 3 frontend
# typechecks, CI script tests, gateway build+coverage, LLM proxy cache+install,
# and frontend+backend builds = 11 steps).
assert_occurrence_count "$TEST_WORKFLOW" \
  "all consolidated fast checks preserve independent diagnostics" \
  "steps.install-dependencies.outcome == 'success'" \
  11

assert_contains_in_order "$TEST_WORKFLOW" \
  "fast checks job runs the dependency-backed CI script tests" \
  "full-fast-checks:" \
  "npm run typecheck:all" \
  "Run dependency-backed CI script tests" \
  "node --test tests/ci/wallet-sync-persistence-replay-controller.test.mjs" \
  "Write fast checks diagnostic summary"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full backend typecheck diagnostics" \
  "full-fast-checks:" \
  "Run server test typecheck" \
  "NODE_OPTIONS: '--max-old-space-size=4096'" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/server-test-typecheck.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-command.sh "server test typecheck"' \
  'scripts/ci/time-command.sh "server test typecheck"' \
  "npm run typecheck:tests" \
  "Write fast checks diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Fast Checks"' \
  "Upload fast checks diagnostics" \
  "ci-diagnostics-fast-checks"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full backend unit coverage single-job chain" \
  "full-backend-unit-coverage:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/backend-coverage-shards.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/backend-coverage-shards.sh' \
  "test -s .vitest-reports/blob-1-6.json" \
  "test -s .vitest-reports/blob-2-6.json" \
  "test -s .vitest-reports/blob-3-6.json" \
  "test -s .vitest-reports/blob-4-6.json" \
  "test -s .vitest-reports/blob-5-6.json" \
  "test -s .vitest-reports/blob-6-6.json" \
  "Upload backend coverage shard evidence" \
  'path: server/.vitest-reports/blob-*-6.json' \
  'if-no-files-found: error' \
  'include-hidden-files: true' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/coverage-merge.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/time-command.sh "backend coverage merge"' \
  'scripts/ci/backend-coverage-merge.sh' \
  "Upload merged backend coverage" \
  "Write backend unit coverage diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Backend Unit Coverage"' \
  "Upload backend unit coverage diagnostics" \
  "ci-diagnostics-backend-unit-coverage"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full backend integration diagnostics" \
  "full-backend-integration-tests:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/resolve-postgres.log"' \
  "scripts/ci/resolve-postgres-service.sh" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/resolve-redis.log"' \
  "scripts/ci/resolve-redis-service.sh" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/integration-tests.log"' \
  "scripts/ci/backend-integration-groups.sh" \
  'SANCTUARY_INTEGRATION_ATTEMPT="$attempt"' \
  "scripts/ci/with-runner-lock.sh" \
  "scripts/ci/backend-integration-shards.sh" \
  "scripts/ci/prepare-integration-db.sh" \
  "scripts/ci/retry-vitest-infrastructure-failure.sh" \
  "backend integration destructive" \
  "scripts/ci/time-command.sh" \
  'npm run test:run:ci -- "${destructive_specs[@]}"' \
  "Write backend integration diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Backend Integration"' \
  "Upload backend integration diagnostics" \
  "ci-diagnostics-backend-integration"

assert_contains_in_order "$REPO_ROOT/scripts/ci/backend-integration-shards.sh" \
  "backend integration shards runner prepares isolated databases and retries Vitest infrastructure failures" \
  'check-integration-db.mjs" tune-ephemeral' \
  'prepare-integration-db.sh' \
  'check-integration-db.mjs" ensure-db "--name=$shard_db_name" "--template=$template_db_name" --recreate' \
  'npm run test:run:ci -- "--shard=$3/$4" "--outputFile.junit=$6"' \
  'retry-vitest-infrastructure-failure.sh' \
  'time-command.sh'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full backend integration requires its pinned Redis proof" \
  "full-backend-integration-tests:" \
  "redis:" \
  "redis:7-alpine@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2" \
  'redis-cli CONFIG SET requirepass sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-full-integration' \
  'redis-cli --no-auth-warning --raw -a sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-full-integration CONFIG GET requirepass' \
  'grep -Fxq sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-full-integration' \
  'REDIS_PORT: ${{ job.services.redis.ports['"'"'6379'"'"'] }}' \
  'REDIS_PASSWORD: sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-full-integration' \
  "scripts/ci/resolve-redis-service.sh" \
  "SANCTUARY_REQUIRE_REDIS_INTEGRATION: 'true'" \
  'scripts/ci/backend-integration-shards.sh" "${specs[@]}"'

assert_contains_in_order "$TEST_WORKFLOW" \
  "browser uses the verified Redis resolver" \
  "full-browser-e2e-tests:" \
  'REDIS_PORT: ${{ job.services.redis.ports['"'"'6379'"'"'] }}' \
  'REDIS_PASSWORD: sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-browser-e2e' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/resolve-redis.log"' \
  "scripts/ci/resolve-redis-service.sh"

assert_contains_in_order "$TEST_WORKFLOW" \
  "browser E2E fixtures seed after migration and before backend build" \
  "full-browser-e2e-tests:" \
  "Setup backend" \
  "npx prisma migrate deploy" \
  "Seed browser E2E fixtures" \
  "NODE_ENV: test" \
  "SANCTUARY_SEED_BROWSER_E2E: 'true'" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/browser-e2e-seed.log"' \
  'scripts/ci/time-command.sh "browser E2E fixture seed"' \
  "npx --no-install tsx scripts/seed-browser-e2e.ts" \
  "Build backend" \
  "Run browser-flow E2E tests"

assert_not_contains "$TEST_WORKFLOW" \
  "browser E2E auth coverage must not be skipped" \
  "SKIP_AUTH_TESTS"

assert_contains_in_order "$TEST_WORKFLOW" \
  "browser E2E real-auth fixtures have an isolated login budget" \
  "full-browser-e2e-tests:" \
  "Run browser-flow E2E tests" \
  "RATE_LIMIT_LOGIN: '100'"

assert_occurrence_count "$TEST_WORKFLOW" \
  "full integration Redis health and resolver share one job-unique credential" \
  'sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-full-integration' \
  2

assert_occurrence_count "$TEST_WORKFLOW" \
  "browser Redis health and resolver share one job-unique credential" \
  'sanctuary-redis-ci-${{ github.run_id }}-${{ github.run_attempt }}-browser-e2e' \
  2

assert_occurrence_count "$TEST_WORKFLOW" \
  "all Redis-backed lanes use the published-port service resolver" \
  "scripts/ci/resolve-redis-service.sh" \
  2

assert_not_contains "$TEST_WORKFLOW" \
  "Redis-backed lanes must not prefer the shared service alias" \
  "getent hosts redis"

assert_occurrence_count "$TEST_WORKFLOW" \
  "all Postgres-backed lanes use the verified service resolver" \
  "scripts/ci/resolve-postgres-service.sh" \
  2

for postgres_password in \
  'sanctuary-ci-${{ github.run_id }}-${{ github.run_attempt }}-full-integration' \
  'sanctuary-ci-${{ github.run_id }}-${{ github.run_attempt }}-browser-e2e'; do
  assert_occurrence_count "$TEST_WORKFLOW" \
    "Postgres service and resolver share one job-unique credential" \
    "$postgres_password" \
    2
done

assert_not_contains "$TEST_WORKFLOW" \
  "Postgres-backed lanes must not prefer the shared service alias" \
  "if getent hosts postgres"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full gateway diagnostics" \
  "full-fast-checks:" \
  "Build shared and gateway production path" \
  "npm --workspace shared run build" \
  "npm --workspace gateway run build" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/gateway-coverage.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/time-command.sh "gateway coverage"' \
  "npm run test:coverage" \
  "Write fast checks diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Fast Checks"' \
  "Upload fast checks diagnostics" \
  "ci-diagnostics-fast-checks"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full LLM egress proxy diagnostics" \
  "full-fast-checks:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/llm-egress-proxy-coverage.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-vitest-infrastructure-failure.sh "LLM egress proxy coverage"' \
  'scripts/ci/time-command.sh "LLM egress proxy coverage"' \
  "npm --prefix llm-egress-proxy run test:coverage -- --pool threads --maxWorkers=1 --no-file-parallelism" \
  "Write fast checks diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Fast Checks"' \
  "Upload fast checks diagnostics" \
  "ci-diagnostics-fast-checks"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full critical mutation shards diagnostics" \
  "full-critical-mutation-shards:" \
  'matrix:' \
  "shard: \${{ fromJSON(needs.detect-changes.outputs.critical_mutation_shards || '[1,2,3,4]') }}" \
  'MUTATION_SHARD: ${{ matrix.shard }}' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/critical-mutation-gate.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/time-command.sh "critical mutation shard ${{ matrix.shard }}"' \
  "npm run test:mutation:critical:shard" \
  "Write critical mutation shard diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Critical Mutation shard ${{ matrix.shard }}"' \
  "Upload critical mutation shard diagnostics" \
  "ci-diagnostics-critical-mutation-shard-"

# The critical gate is non-incremental (D-12.C3); PR #1377's layout-prefix
# problem no longer applies.
assert_not_contains "$TEST_WORKFLOW" "critical mutation shards never restore an incremental cache" "server/.stryker-cache"
assert_not_contains "$TEST_WORKFLOW" "critical mutation shards have no incremental cache restore step" "Restore Stryker incremental cache"

# The critical mutation merge and gate run inside Full Test Summary, which
# needs the shards directly; a failed or missing expected shard fails the gate.
assert_named_job_contains_in_order "$TEST_WORKFLOW" \
  "full-test-summary" \
  "full critical mutation gate runs in the summary job" \
  "full-critical-mutation-shards" \
  "Download critical mutation shard 1 report" \
  "contains(needs.detect-changes.outputs.critical_mutation_shards || '[1,2,3,4]', '1')" \
  "Download critical mutation shard 2 report" \
  "contains(needs.detect-changes.outputs.critical_mutation_shards || '[1,2,3,4]', '2')" \
  "Download critical mutation shard 3 report" \
  "contains(needs.detect-changes.outputs.critical_mutation_shards || '[1,2,3,4]', '3')" \
  "Download critical mutation shard 4 report" \
  "contains(needs.detect-changes.outputs.critical_mutation_shards || '[1,2,3,4]', '4')" \
  "id: critical_mutation_gate" \
  "if: always() && needs.full-critical-mutation-shards.result == 'success'" \
  'EVENT_NAME: ${{ github.event_name }}' \
  "EXPECTED_MUTATION_SHARDS: \${{ needs.detect-changes.outputs.critical_mutation_shards || '[1,2,3,4]' }}" \
  "npm run mutation:merge-shards" \
  "node scripts/mutation/check-critical-mutation-gate.mjs" \
  "name: Resolve lane results" \
  'CRITICAL_MUTATION_GATE: ${{ steps.critical_mutation_gate.outcome }}' \
  "One or more Full Critical Mutation shards did not succeed" \
  'FULL_CRITICAL_MUTATION: ${{ steps.lanes.outputs.critical_mutation }}' \
  'require_when_relevant "Full Critical Mutation Gate" "$FULL_CRITICAL_MUTATION" "$critical_mutation_required"'
assert_named_job_contains_in_order "$TEST_WORKFLOW" \
  "full-test-summary" \
  "summary resolves backend and frontend lanes with the former aggregate rules" \
  'require_when_relevant "Full Backend Typecheck" "$BACKEND_TYPECHECK" "$source_required"' \
  'require_when_relevant "Full Backend Unit Coverage" "$BACKEND_UNIT_COVERAGE" "$source_required"' \
  'require_when_relevant "Full Backend Integration Tests" "$BACKEND_INTEGRATION_TESTS" "$integration_required"' \
  'require_success "Full Frontend Typechecks" "$FRONTEND_TYPECHECKS"' \
  'require_success "Full Frontend Coverage Merge" "$FRONTEND_COVERAGE"' \
  'FULL_BACKEND_TESTS: ${{ steps.lanes.outputs.backend }}' \
  'FULL_FRONTEND_TESTS: ${{ steps.lanes.outputs.frontend }}' \
  'require_when_relevant "Full Backend Tests" "$FULL_BACKEND_TESTS" "$backend_required"' \
  'require_when_relevant "Full Frontend Tests" "$FULL_FRONTEND_TESTS" "$frontend_required"'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full browser E2E diagnostics" \
  "full-browser-e2e-tests:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/browser-flow-e2e.log"' \
  "scripts/ci/with-runner-lock.sh e2e" \
  "scripts/ci/cleanup-ci-callsite.sh auto-run" \
  "--engine docker" \
  "--lane browser-e2e-backend" \
  "-- scripts/ci/run-browser-e2e-subject.sh" \
  "Write browser E2E diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Browser E2E"' \
  "Upload browser E2E diagnostics" \
  "ci-diagnostics-browser-e2e"

# Playwright clears test-results/ before every group, so per-spec timing is
# kept per group outside it and uploaded on every run (group split plan step 1).
assert_contains_in_order "$BROWSER_E2E_SUBJECT" \
  "browser E2E subject writes per-group Playwright timing outside test-results" \
  'readonly timing_root="$PROJECT_ROOT/.tmp/ci-timing/browser"' \
  'while IFS= read -r browser_group; do' \
  'PLAYWRIGHT_TIMING_OUTPUT_DIR="$timing_root/$browser_group"' \
  'run-sandboxed-playwright.mjs'
assert_named_job_step_config "$TEST_WORKFLOW" \
  "full browser E2E uploads per-group Playwright timing" \
  full-browser-e2e-tests "Upload per-group Playwright timing" \
  'uses: ./.github/actions/upload-artifact' \
  'name: playwright-timing-browser' \
  'path: .tmp/ci-timing/browser/' \
  'if-no-files-found: ignore' \
  'include-hidden-files: true' \
  'retention-days: 14'
assert_named_job_step_contains "$TEST_WORKFLOW" full-browser-e2e-tests \
  "Upload per-group Playwright timing" \
  "full browser E2E uploads per-group Playwright timing on every run" \
  'if: always()'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full render E2E diagnostics" \
  "full-render-e2e-tests:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/render-regression-e2e.log"' \
  "scripts/ci/with-runner-lock.sh e2e" \
  "scripts/ci/cleanup-ci-callsite.sh auto-run" \
  "--engine docker --lane render-regression-e2e" \
  'scripts/ci/retry-playwright-infrastructure-failure.sh "render regression E2E"' \
  'scripts/ci/time-command.sh "render regression E2E"' \
  "node scripts/ci/run-sandboxed-playwright.mjs --" \
  "npx playwright test --config config/tooling/playwright.config.ts --project=chromium --workers=6 tests/e2e/render-regression.spec.ts" \
  "Write render E2E diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Render E2E"' \
  "Upload render E2E diagnostics" \
  "ci-diagnostics-render-e2e"

assert_occurrence_count "$TEST_WORKFLOW" \
  "critical mutation timing is recorded exactly once per shard job" \
  'scripts/ci/time-command.sh "critical mutation shard ${{ matrix.shard }}"' \
  1

assert_occurrence_count "$TEST_WORKFLOW" \
  "render regression timing is recorded exactly once" \
  'scripts/ci/time-command.sh "render regression E2E"' \
  1

assert_contains_in_order "$TEST_WORKFLOW" \
  "full build-check diagnostics" \
  "full-fast-checks:" \
  "scripts/ci/run-with-log.sh" \
  '$DIAGNOSTIC_DIR/backend-build.log' \
  "scripts/ci/with-runner-lock.sh" \
  "build check backend build" \
  "npm --ignore-scripts run build" \
  "Write fast checks diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Fast Checks"' \
  "Upload fast checks diagnostics" \
  "ci-diagnostics-fast-checks"

assert_named_job_step_contains_in_order "$TEST_WORKFLOW" \
  "detect-changes" \
  "Check changed test hygiene" \
  "detect-changes checks changed test hygiene directly" \
  "if: github.event_name == 'pull_request' && steps.classify.outputs.test_files != ''" \
  'CHANGED_TEST_FILES: ${{ steps.classify.outputs.test_files }}' \
  "node scripts/test-hygiene.mjs"

assert_not_contains "$TEST_WORKFLOW" \
  "quick lane does not duplicate backend typecheck" \
  "quick-backend-typecheck:"

assert_contains_in_order "$TEST_WORKFLOW" \
  "quick critical mutation validates configuration only" \
  "quick-critical-mutation:" \
  "needs: [detect-changes]" \
  "Validate critical mutation shard contract" \
  "node scripts/ci/check-critical-mutation-config.mjs"

assert_not_contains "$TEST_WORKFLOW" \
  "quick lane must not duplicate full Stryker execution" \
  "quick-critical-mutation-shards:"

while IFS='|' read -r diagnostic_job diagnostic_step; do
  assert_named_job_step_contains "$TEST_WORKFLOW" \
    "$diagnostic_job" \
    "$diagnostic_step" \
    "$diagnostic_job uploads verbose diagnostics only on failure" \
    "if: failure()"
done <<'DIAGNOSTIC_UPLOADS'
full-fast-checks|Upload fast checks diagnostics
full-backend-unit-coverage|Upload backend unit coverage diagnostics
full-backend-integration-tests|Upload backend integration diagnostics
full-frontend-coverage-merge|Upload frontend coverage merge diagnostics
full-critical-mutation-shards|Upload critical mutation shard diagnostics
full-browser-e2e-tests|Upload browser E2E diagnostics
full-render-e2e-tests|Upload render E2E diagnostics
DIAGNOSTIC_UPLOADS

for e2e_job in full-browser-e2e-tests full-render-e2e-tests; do
  assert_named_job_step_contains "$TEST_WORKFLOW" \
    "$e2e_job" \
    "Upload Playwright report" \
    "$e2e_job uploads its verbose HTML report only on failure" \
    "if: failure()"
done

while IFS='|' read -r evidence_job evidence_step; do
  assert_named_job_step_contains "$TEST_WORKFLOW" \
    "$evidence_job" \
    "$evidence_step" \
    "$evidence_job retains required evidence on every outcome" \
    "always()"
done <<'REQUIRED_EVIDENCE_UPLOADS'
full-backend-unit-coverage|Upload backend coverage shard evidence
full-backend-unit-coverage|Upload merged backend coverage
full-frontend-coverage-merge|Upload frontend coverage shard evidence
full-frontend-coverage-merge|Upload frontend coverage
full-fast-checks|Upload gateway coverage
full-fast-checks|Upload LLM egress proxy coverage
full-critical-mutation-shards|Upload critical mutation shard report
full-test-summary|Upload merged critical mutation report
full-browser-e2e-tests|Upload test results
full-render-e2e-tests|Upload test results
REQUIRED_EVIDENCE_UPLOADS

for retired_quick_job in \
  "quick-test-hygiene:" \
  "quick-frontend-tests:" \
  "quick-backend-tests:" \
  "quick-backend-integration-smoke:" \
  "quick-gateway-tests:" \
  "quick-llm-egress-proxy-tests:" \
  "quick-browser-smoke:" \
  "quick-render-regression:" \
  "full-backend-unit-coverage-shards:" \
  "full-backend-typecheck:" \
  "full-frontend-typechecks:" \
  "full-gateway-tests:" \
  "full-llm-egress-proxy-tests:" \
  "full-build-check:"; do
  assert_not_contains "$TEST_WORKFLOW" \
    "retired duplicate job $retired_quick_job stays absent" \
    "$retired_quick_job"
done

assert_contains_in_order "$TEST_WORKFLOW" \
  "PR required checks require full summary" \
  "pr-required-checks:" \
  "full-test-summary" \
  'FULL_TEST_SUMMARY: ${{ needs.full-test-summary.result }}' \
  'require_success "Full Test Summary" "$FULL_TEST_SUMMARY"'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full test summary checks out local artifact actions before downloads" \
  "full-test-summary:" \
  "Checkout repository" \
  "continue-on-error: true" \
  "actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd" \
  "Download backend coverage" \
  "uses: ./.github/actions/download-artifact"

assert_named_job_not_contains "$TEST_WORKFLOW" \
  "full-test-summary" \
  "full test summary does not download unused mutation evidence" \
  "Download critical mutation report"

assert_named_job_contains "$TEST_WORKFLOW" \
  "full-test-summary" \
  "full test summary reads gateway coverage from the extracted directory root" \
  "gateway-results/coverage-summary.json"

assert_named_job_not_contains "$TEST_WORKFLOW" \
  "full-test-summary" \
  "full test summary rejects the stale nested gateway coverage path" \
  "gateway-results/coverage/coverage-summary.json"

assert_not_contains "$TEST_WORKFLOW" \
  "PR required checks must not no-op on merge group" \
  "Merge group no-op"

# Full lanes start directly after classification and gate on its result; the
# former full-lane-ready pass-through job cost one dispatch in front of each.
for full_lane_job in full-fast-checks full-backend-unit-coverage \
  full-backend-integration-tests full-frontend-coverage-merge \
  full-critical-mutation-shards full-browser-e2e-tests full-render-e2e-tests; do
  assert_named_job_contains "$TEST_WORKFLOW" \
    "$full_lane_job" \
    "$full_lane_job starts directly after classification" \
    "needs.detect-changes.result == 'success'"
  assert_named_job_contains "$TEST_WORKFLOW" \
    "$full_lane_job" \
    "$full_lane_job waits for nothing but classification" \
    "needs: [detect-changes]"
done
assert_not_contains "$TEST_WORKFLOW" \
  "full-lane-ready pass-through job is gone" \
  "full-lane-ready"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full LLM egress proxy Vitest coverage retry composition" \
  "full-fast-checks:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/llm-egress-proxy-coverage.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-vitest-infrastructure-failure.sh "LLM egress proxy coverage"' \
  'scripts/ci/time-command.sh "LLM egress proxy coverage"' \
  "npm --prefix llm-egress-proxy run test:coverage -- --pool threads --maxWorkers=1 --no-file-parallelism"

assert_not_contains "$TEST_WORKFLOW" \
  "LLM egress proxy CI must not allow zero discovered tests" \
  "npx vitest run tests/llm-egress-proxy --passWithNoTests"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full browser backend build retry budget" \
  "full-browser-e2e-tests:" \
  "SANCTUARY_RETRY_ATTEMPTS: '5'" \
  'scripts/ci/retry-command.sh "browser backend build"' \
  "npm --ignore-scripts run build"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full build-check backend build retry budget" \
  "full-fast-checks:" \
  "SANCTUARY_RETRY_ATTEMPTS: '5'" \
  'scripts/ci/retry-command.sh" "build check backend build"' \
  "npm --ignore-scripts run build"

assert_contains_in_order "$BROWSER_E2E_SUBJECT" \
  "full browser Playwright infrastructure retry" \
  '"$SCRIPT_DIR/retry-playwright-infrastructure-failure.sh" "browser-flow E2E ${browser_group}"' \
  '"$SCRIPT_DIR/time-command.sh" "browser-flow E2E ${browser_group}"' \
  'node "$SCRIPT_DIR/run-sandboxed-playwright.mjs" --' \
  'npx playwright test --config config/tooling/playwright.config.ts --project=chromium "--workers=${group_workers}" "${browser_specs[@]}"'

assert_contains_in_order "$BROWSER_E2E_SUBJECT" \
  "full browser E2E shares one registered preview server and one sandboxed browser container" \
  'browser-e2e-backend' \
  'browser-e2e-preview' \
  'SANCTUARY_PLAYWRIGHT_EXTERNAL_WEBSERVER=1' \
  'node "$SCRIPT_DIR/run-sandboxed-playwright.mjs" --' \
  'bash "$SCRIPT_DIR/run-browser-e2e-subject.sh" --run-groups'

assert_contains_in_order "$REPO_ROOT/config/tooling/playwright.config.ts" \
  "Playwright config allows per-group output isolation and skipping webServer for an externally managed preview server" \
  "process.env.PLAYWRIGHT_OUTPUT_DIR" \
  "PLAYWRIGHT_OUTPUT_DIR === repoRoot" \
  "process.env.PLAYWRIGHT_HTML_REPORT" \
  "PLAYWRIGHT_HTML_REPORT === repoRoot" \
  "process.env.PLAYWRIGHT_JUNIT_OUTPUT_FILE" \
  "process.env.SANCTUARY_PLAYWRIGHT_EXTERNAL_WEBSERVER === '1'" \
  'npm run preview -- --port ${PLAYWRIGHT_PORT}'

assert_contains_in_order "$BROWSER_E2E_SUBJECT" \
  "browser E2E subject isolates per-group Playwright artifacts under concurrent mocked execution" \
  'SANCTUARY_BROWSER_E2E_GROUP_CONCURRENCY:-2' \
  'PLAYWRIGHT_OUTPUT_DIR="$PROJECT_ROOT/test-results/$browser_group"' \
  'PLAYWRIGHT_HTML_REPORT="$PROJECT_ROOT/playwright-report/$browser_group"' \
  'PLAYWRIGHT_JUNIT_OUTPUT_FILE="$PROJECT_ROOT/test-results/$browser_group/playwright-results.xml"'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full render Playwright infrastructure retry" \
  'scripts/ci/retry-playwright-infrastructure-failure.sh "render regression E2E"' \
  'scripts/ci/time-command.sh "render regression E2E"' \
  "node scripts/ci/run-sandboxed-playwright.mjs --" \
  "npx playwright test --config config/tooling/playwright.config.ts --project=chromium --workers=6 tests/e2e/render-regression.spec.ts"

assert_named_job_not_contains "$TEST_WORKFLOW" \
  "full-render-e2e-tests" \
  "render E2E runs Desktop Chromium only without duplicating viewport-pinned suites on mobile-chrome" \
  "--project=mobile-chrome"

for cached_setup_job in full-fast-checks full-frontend-coverage-merge \
  full-browser-e2e-tests full-render-e2e-tests; do
  assert_named_job_occurrence_count "$TEST_WORKFLOW" \
    "$cached_setup_job" \
    "$cached_setup_job uses cached setup-server-deps once" \
    "uses: ./.github/actions/setup-server-deps" \
    1
  assert_named_job_not_contains "$TEST_WORKFLOW" \
    "$cached_setup_job" \
    "$cached_setup_job does not run inline duplicate npm ci" \
    "npm ci "
  assert_named_job_not_contains "$TEST_WORKFLOW" \
    "$cached_setup_job" \
    "$cached_setup_job does not invoke setup-server-dependencies.sh directly" \
    "setup-server-dependencies.sh"
done

# The render routes are independent and run against a mocked API; six workers
# on Desktop Chromium stay within the 4 vCPU / 4 GiB / 512 PID / 512 MiB
# /dev/shm sandbox container where three workers showed nr_throttled=0.
assert_named_job_contains "$TEST_WORKFLOW" \
  "full-render-e2e-tests" \
  "render E2E runs six Playwright workers" \
  "--workers=6"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full frontend coverage single-job chain" \
  "full-frontend-coverage-merge:" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/install-verifier-dependencies.log"' \
  "bash scripts/ci/setup-verifier-test-dependencies.sh" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/frontend-coverage-shards.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  "npm run test:coverage:shards" \
  "test -s .vitest-reports/blob-1-6.json" \
  "test -s .vitest-reports/blob-2-6.json" \
  "test -s .vitest-reports/blob-3-6.json" \
  "test -s .vitest-reports/blob-4-6.json" \
  "test -s .vitest-reports/blob-5-6.json" \
  "test -s .vitest-reports/blob-6-6.json" \
  "path: .vitest-reports/blob-*-6.json" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/frontend-coverage-merge.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  'scripts/ci/retry-vitest-infrastructure-failure.sh "frontend coverage merge"' \
  'scripts/ci/time-command.sh "frontend coverage merge"' \
  "npm run test:coverage:merge -- .vitest-reports"

assert_occurrence_count "$TEST_WORKFLOW" \
  "every frontend verifier-test lane installs nested dependencies" \
  "bash scripts/ci/setup-verifier-test-dependencies.sh" \
  "1"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full frontend coverage merge diagnostic upload" \
  "Write frontend coverage merge diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Frontend Coverage Merge"' \
  "Upload frontend coverage merge diagnostics" \
  "ci-diagnostics-frontend-coverage-merge"

for junit_field in \
  "if: always()" \
  "name: frontend-junit" \
  "path: junit.xml" \
  "if-no-files-found: error" \
  "retention-days: 14"; do
  assert_named_job_step_contains "$TEST_WORKFLOW" \
    "full-frontend-coverage-merge" \
    "Upload frontend JUnit" \
    "frontend JUnit artifact preserves its strict separate-upload contract: $junit_field" \
    "$junit_field"
done

assert_named_job_step_not_contains "$TEST_WORKFLOW" \
  "full-frontend-coverage-merge" \
  "Upload frontend coverage" \
  "frontend coverage artifact must not absorb the repo-root JUnit report" \
  "path: junit.xml"

for coverage_contract in \
  'full-backend-unit-coverage|Upload merged backend coverage|server/coverage/coverage-summary.json' \
  'full-backend-unit-coverage|Upload merged backend coverage|server/junit.xml' \
  'full-frontend-coverage-merge|Upload frontend coverage|path: coverage/coverage-summary.json' \
  'full-fast-checks|Upload gateway coverage|path: gateway/coverage/coverage-summary.json' \
  'full-fast-checks|Upload LLM egress proxy coverage|llm-egress-proxy/coverage/coverage-summary.json' \
  'full-fast-checks|Upload LLM egress proxy coverage|llm-egress-proxy/junit.xml'; do
  IFS='|' read -r coverage_job coverage_step coverage_path <<<"$coverage_contract"
  assert_named_job_step_contains "$TEST_WORKFLOW" \
    "$coverage_job" \
    "$coverage_step" \
    "$coverage_job preserves the coverage artifact extraction contract: $coverage_path" \
    "$coverage_path"
done

for coverage_consumer in \
  'backend-results/coverage/coverage-summary.json' \
  'frontend-results/coverage-summary.json' \
  'gateway-results/coverage-summary.json' \
  'llm-egress-proxy-results/coverage/coverage-summary.json'; do
  assert_named_job_contains "$TEST_WORKFLOW" \
    "full-test-summary" \
    "full test summary preserves coverage consumer path: $coverage_consumer" \
    "$coverage_consumer"
done

for mutation_field in \
  'if: always()' \
  'name: critical-mutation-report-shard-${{ matrix.shard }}' \
  'path: server/reports/mutation/critical-mutation-report.shard-${{ matrix.shard }}.json' \
  'if-no-files-found: error'; do
  assert_named_job_step_contains "$TEST_WORKFLOW" \
    "full-critical-mutation-shards" \
    "Upload critical mutation shard report" \
    "mutation shard upload preserves its strict exact-file contract: $mutation_field" \
    "$mutation_field"
done

assert_occurrence_count "$TEST_WORKFLOW" \
  "only the full mutation shard matrix uploads shard reports" \
  "- name: Upload critical mutation shard report" \
  "1"

assert_contains_in_order "$TEST_WORKFLOW" \
  "full frontend coverage runs on full scan" \
  "full-frontend-coverage-merge:" \
  "needs.detect-changes.outputs.full_scan == 'true'" \
  "needs.detect-changes.outputs.test_suite_changed == 'true'" \
  "needs.detect-changes.outputs.frontend_changed == 'true'"

assert_contains_in_order "$TEST_WORKFLOW" \
  "exhaustive PRs skip duplicate quick jobs" \
  "quick-critical-mutation:" \
  "needs.detect-changes.outputs.full_scan != 'true'" \
  "needs.detect-changes.outputs.test_suite_changed != 'true'"

# The mutation shards follow the classifier's whole-diff decision, not the
# generic full-scan flag, and the summary requires them by the same expression.
# "!= 'false'" keeps a missing output on the running side.
assert_contains_in_order "$TEST_WORKFLOW" \
  "mutation shards run on the classifier's mutation decision" \
  "critical_mutation_required: \${{ steps.classify.outputs.critical_mutation_required }}" \
  "critical_mutation_shards: \${{ steps.classify.outputs.critical_mutation_shards }}" \
  "full-critical-mutation-shards:" \
  "needs.detect-changes.outputs.critical_mutation_required != 'false' ||" \
  "needs.detect-changes.outputs.critical_mutation_changed == 'true'" \
  'CRITICAL_MUTATION_REQUIRED: ${{ needs.detect-changes.outputs.critical_mutation_required }}' \
  'if [ "$CRITICAL_MUTATION_REQUIRED" != "false" ] || is_true "$CRITICAL_MUTATION_CHANGED"; then'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full E2E runs on full scan" \
  "full-browser-e2e-tests:" \
  "needs.detect-changes.outputs.browser_smoke_changed == 'true'" \
  "needs.detect-changes.outputs.full_scan == 'true'" \
  "needs.detect-changes.outputs.test_suite_changed == 'true'" \
  "full-render-e2e-tests:" \
  "needs.detect-changes.outputs.render_changed == 'true'" \
  "needs.detect-changes.outputs.full_scan == 'true'" \
  "needs.detect-changes.outputs.test_suite_changed == 'true'"

# The render lane runs beside the browser lane, not after it; gating it on
# the browser result re-creates the serial critical path removed in R2 of
# tasks/ci-speedup-analysis-2026-09-29.md.
assert_named_job_not_contains "$TEST_WORKFLOW" \
  "full-render-e2e-tests" \
  "render E2E does not wait on the browser E2E result" \
  'needs.full-browser-e2e-tests'

assert_contains_in_order "$TEST_WORKFLOW" \
  "full summary requires full-scan E2E lanes" \
  'if is_true "$FULL_SCAN"; then' \
  "browser_e2e_required=true" \
  "render_e2e_required=true" \
  'if is_true "$TEST_SUITE_CHANGED"; then' \
  "browser_e2e_required=true" \
  "render_e2e_required=true"

# --- verify-vectors diagnostic coverage --------------------------------------
VV="$REPO_ROOT/.github/workflows/verify-vectors.yml"

assert_named_job_step_contains "$VV" \
  "verify-vectors-mutation-fee" \
  "Prove exact transaction fee invariants by mutation" \
  "verify-vectors fee-policy mutation proof has a contention-safe timeout" \
  "timeout-minutes: 30"
assert_named_job_contains "$VV" "verify-vectors-mutation-fee" "fee mutation job outlasts its install and proof bounds" "timeout-minutes: 50"

assert_named_job_step_contains "$VV" \
  "verify-vectors-mutation-fee" \
  "Prove exact transaction fee invariants by mutation" \
  "receive-evidence proof runs concurrently with its own 5-minute bounded deadline" \
  "timeout --kill-after=30s 300s npm --prefix server run test:mutation:receive-evidence -- --concurrency 2"
assert_named_job_step_contains "$VV" \
  "verify-vectors-mutation-fee" \
  "Prove exact transaction fee invariants by mutation" \
  "fee-policy and receive-evidence write isolated diagnostic logs" \
  '$DIAGNOSTIC_DIR/receive-evidence-mutation.log'

assert_contains_in_order "$VV" \
  "verify-vectors wait-for-docker diagnostics" \
  "Wait for Docker" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/wait-for-docker.log"' \
  "scripts/ci/wait-for-docker.sh"

assert_contains_in_order "$VV" \
  "verify-vectors diagnostic summary upload" \
  "Write vector diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Verify Bitcoin Vectors"' \
  "Upload vector diagnostics" \
  "ci-diagnostics-verify-vectors"

assert_occurrence_count "$VV" \
  "verify-vectors pins the live Bitcoin Core proof image by digest" \
  "bitcoin/bitcoin:31.1@sha256:da25cedc66b1daefff9f412ee196c901a899c3fa68a33b20849c3e08b5c40d63" \
  1

assert_named_job_step_contains "$VV" \
  "verify-vectors" \
  "Run PSBT cleanup subject failure-path tests" \
  "verify-vectors executes PSBT lifecycle failure-path regressions" \
  "node --test tests/ci/psbt-core-subject.test.mjs"

assert_named_job_step_contains_in_order "$VV" \
  "verify-vectors" \
  "Run receipt-bound live Bitcoin Core PSBT proof" \
  "live PSBT proof delegates its complete lifetime to one coordinator subject" \
  'scripts/ci/cleanup-ci-callsite.sh run --lane verify-psbt-live' \
  '-- scripts/ci/run-psbt-core-subject.sh live'

assert_named_job_step_contains_in_order "$VV" \
  "regenerate-psbt-vectors" \
  "Run receipt-bound regenerated Bitcoin Core PSBT proof" \
  "regenerated PSBT proof delegates its complete lifetime to one coordinator subject" \
  'scripts/ci/cleanup-ci-callsite.sh run --lane regenerate-psbt' \
  '-- scripts/ci/run-psbt-core-subject.sh regenerate'

for cleanup_upload in \
  'verify-vectors|Upload live PSBT cleanup evidence' \
  'regenerate-psbt-vectors|Upload regenerated PSBT cleanup evidence'; do
  IFS='|' read -r cleanup_job cleanup_step <<< "$cleanup_upload"
  assert_named_job_step_contains "$VV" "$cleanup_job" "$cleanup_step" \
    "$cleanup_job uploads signed PSBT cleanup evidence on every exit" \
    'if: always()'
  assert_named_job_step_config "$VV" \
    "$cleanup_job uploads the complete cleanup artifact directory" \
    "$cleanup_job" "$cleanup_step" \
    'uses: ./.github/actions/upload-cleanup-evidence' \
    'if-no-files-found: error' \
    'include-hidden-files: true' \
    'retention-days: 90'
done

assert_contains_in_order "$PSBT_SUBJECT" \
  "PSBT subject fails closed before Docker mutation and stamps exact-delete ownership" \
  'SANCTUARY_CLEANUP_COORDINATED:-0' \
  'source "$PROJECT_ROOT/scripts/ownership/producer-hooks.sh"' \
  'ownership_label_args compose_container exact_delete' \
  'docker pull "$VERIFY_PSBT_CORE_IMAGE"' \
  'docker create --cidfile "$cidfile" --name "$container_name"'

assert_not_contains "$PSBT_SUBJECT" \
  "PSBT subject leaves exact deletion exclusively to the signed coordinator" \
  'docker create --cidfile "$cidfile" --rm'

assert_contains_in_order "$PSBT_SUBJECT" \
  "PSBT subject recovers create response loss and preserves the create failure" \
  'durable_id="$(read_cidfile_id)"' \
  'recovered_id="$(recover_exact_created_container "$container_name")" || {' \
  'printf' \
  '[ "$create_status" -eq 0 ] || return "$create_status"'

assert_contains_in_order "$PSBT_SUBJECT" \
  "PSBT subject attests its immutable image before start" \
  'expected_image_id="$(docker image inspect "$VERIFY_PSBT_CORE_IMAGE"' \
  'actual_image_id="$(docker inspect "$container_id"' \
  'RepoDigests' \
  'docker start "$container_id"'

assert_contains_in_order "$PSBT_SUBJECT" \
  "PSBT subject retains generation drift and signed-vector replay assertions" \
  'npm run generate:signed' \
  'git -C "$SANCTUARY_PROJECT_DIR" diff --exit-code' \
  'tests/unit/services/bitcoin/psbt.signed-vectors.test.ts'

# D-16.C1b: Core create, image attestation and the readiness wait are a
# run-with-log.sh step of their own, so the job failure breadcrumb never reads
# a failed or timed-out preamble as a post-verification fault.
assert_contains_in_order "$PSBT_SUBJECT" \
  "PSBT subject runs Core setup as its own diagnostic step before the proof" \
  'attest_and_start_core "$container_id"' \
  '"$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/psbt-core-setup-$mode.log"' \
  'if [ "$mode" = live ]; then run_live_proof; else run_regenerate_proof; fi'

for forbidden_cleanup in 'docker rm' 'docker stop' 'docker kill'; do
  assert_not_contains "$VV" \
    "verify-vectors has no direct PSBT cleanup mutation: $forbidden_cleanup" \
    "$forbidden_cleanup"
  assert_not_contains "$PSBT_SUBJECT" \
    "PSBT subject leaves cleanup to the coordinator: $forbidden_cleanup" \
    "$forbidden_cleanup"
done

assert_named_job_step_contains_in_order "$VV" \
  "verify-vectors" \
  "Run cross-implementation address verifier" \
  "address verifier runs under receipt-bound cleanup" \
  'scripts/ci/cleanup-ci-callsite.sh run' \
  '--lane address-verify'

assert_named_job_step_config "$VV" \
  "address verifier uploads complete signed cleanup evidence" \
  "verify-vectors" "Upload address verifier cleanup evidence" \
  'uses: ./.github/actions/upload-cleanup-evidence' \
  'if-no-files-found: error' \
  'include-hidden-files: true' \
  'retention-days: 90'

assert_named_job_step_contains_in_order "$VV" \
  "regenerate-vectors" \
  "Generate address vectors with pinned verifier stack" \
  "address vector generation runs under receipt-bound cleanup" \
  'scripts/ci/cleanup-ci-callsite.sh run' \
  '--lane address-generate'

assert_named_job_step_config "$VV" \
  "address vector generation uploads complete signed cleanup evidence" \
  "regenerate-vectors" "Upload generated address verifier cleanup evidence" \
  'uses: ./.github/actions/upload-cleanup-evidence' \
  'if-no-files-found: error' \
  'include-hidden-files: true' \
  'retention-days: 90'

for cleanup_gate in \
  'verify-vectors|Verify address verifier cleanup receipt|Upload address verifier cleanup evidence|verify_address_cleanup' \
  'verify-vectors|Verify live PSBT cleanup receipt|Upload live PSBT cleanup evidence|verify_live_psbt_cleanup' \
  'regenerate-vectors|Verify generated address cleanup receipt|Upload generated address verifier cleanup evidence|verify_cleanup_receipt' \
  'regenerate-psbt-vectors|Verify regenerated PSBT cleanup receipt|Upload regenerated PSBT cleanup evidence|verify_cleanup_receipt'; do
  IFS='|' read -r cleanup_job verify_step upload_step verify_id <<< "$cleanup_gate"
  assert_named_job_step_contains "$VV" "$cleanup_job" "$verify_step" \
    "verify-vectors $cleanup_job requires final signed cleanup evidence" \
    'if: always()' \
    'final-upload.json final-upload.json.sig final-upload.sha256 evidence-public.pem'
  assert_contains_in_order "$VV" \
    "verify-vectors $cleanup_job verifies cleanup evidence before upload" \
    "- name: $verify_step" \
    "- name: $upload_step"
  assert_named_job_step_contains "$VV" "$cleanup_job" "$upload_step" \
    "verify-vectors $cleanup_job suppresses unverified cleanup uploads" \
    "steps.$verify_id.outcome == 'success'"
done

assert_contains_in_order "$VV" \
  "regenerate-vectors diagnostic coverage" \
  "regenerate-vectors:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/regenerate-vectors' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/wait-for-docker.log"' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/generate-address-vectors.log"' \
  "scripts/ci/with-runner-lock.sh node-toolchain" \
  "npm run generate:repeatable" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/check-address-vector-changes.log"' \
  "Write regenerate vector diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Regenerate Address Vectors"' \
  "Upload regenerate vector diagnostics" \
  "ci-diagnostics-regenerate-vectors"

assert_contains_in_order "$VV" \
  "regenerate-psbt-vectors diagnostic coverage" \
  "regenerate-psbt-vectors:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/regenerate-psbt-vectors' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/wait-for-docker.log"' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/install-server-dependencies.log"' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/install-psbt-dependencies.log"' \
  "Run receipt-bound regenerated Bitcoin Core PSBT proof" \
  "Upload regenerated PSBT cleanup evidence" \
  "Write regenerate PSBT vector diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Regenerate PSBT Vectors"' \
  "Upload regenerate PSBT vector diagnostics" \
  "ci-diagnostics-regenerate-psbt-vectors"

assert_contains_in_order "$PSBT_SUBJECT" \
  "regenerated PSBT subject retains proof diagnostics" \
  '"$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/generate-psbt-vectors.log"' \
  '"$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/generate-signed-psbt-vectors.log"' \
  '"$SCRIPT_DIR/run-with-log.sh" "$DIAGNOSTIC_DIR/verify-generated-psbt-vectors.log"' \
  '"$DIAGNOSTIC_DIR/run-psbt-vector-tests.log"'

# --- docker-build diagnostic coverage ----------------------------------------
DOCKER_BUILD_WORKFLOW="$REPO_ROOT/.github/workflows/docker-build.yml"
assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build binds every cleanup evidence upload to its verification root" \
  'cleanup-root:' 7

for docker_input in \
  "'src/**'" \
  "'shared/**'" \
  "'gateway/package.json'"; do
  assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
    "docker-build triggers for $docker_input" \
    "$docker_input" \
    1
done

for docker_ownership_input in \
  "'config/resource-ownership-contract.json'" \
  "'config/operator-recovery-contract.json'" \
  "'config/operator-recovery-incident.json'" \
  "'scripts/ci/cleanup-ci-callsite.sh'" \
  "'scripts/ownership/**'"; do
  assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
    "docker-build triggers for ownership input $docker_ownership_input" \
    "$docker_ownership_input" \
    1
done

assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "docker-build omits retired root public directory trigger" \
  "'public/**'"

for retired_root_input in "'index.html'" "'metadata.json'"; do
  assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
    "docker-build omits retired root input $retired_root_input" \
    "$retired_root_input"
done

assert_not_contains "$TEST_WORKFLOW" \
  "test workflow omits retired root HTML entry trigger" \
  "'index.html'"

assert_not_contains "$TEST_WORKFLOW" \
  "test workflow omits retired root browser E2E trigger" \
  "'e2e/**'"

assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "docker-build omits retired root frontend Dockerfile trigger" \
  "'Dockerfile'"

assert_not_contains "$REPO_ROOT/.github/workflows/install-test.yml" \
  "install-test omits retired root frontend Dockerfile trigger" \
  "'Dockerfile'"

# Section 6, option 2: these lanes do not re-run on push to main; with
# forgejo-mq + block_on_outdated_branch + squash merge, the tree that lands is
# the tree its green PR/MQ run already proved, and the schedules re-prove main.
for push_free_workflow in test.yml docker-build.yml install-test.yml quality.yml verify-vectors.yml; do
  assert_no_push_to_main "$REPO_ROOT/.github/workflows/$push_free_workflow" \
    "$push_free_workflow does not re-run on push to main"
done
assert_contains_in_order "$REPO_ROOT/.github/workflows/install-test.yml" \
  "install-test still runs on prerelease tag pushes" \
  "push:" \
  "tags:" \
  "'v*.*.*-rc*'"
assert_contains_in_order "$TEST_WORKFLOW" \
  "test workflow runs on single-PR and batched merge-queue push branches" \
  "on:" \
  "push:" \
  "branches:" \
  "- 'forgejo-mq/**'"
assert_contains_in_order "$TEST_WORKFLOW" \
  "test workflow re-proves main nightly" \
  "schedule:" \
  "- cron: '0 7 * * *'"

for retired_frontend_input in \
  "'App.tsx'" \
  "'index.tsx'" \
  "'global.d.ts'" \
  "'components/**'" \
  "'contexts/**'" \
  "'hooks/**'" \
  "'providers/**'" \
  "'services/**'" \
  "'themes/**'" \
  "'types/**'" \
  "'utils/**'"; do
  assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
    "docker-build omits retired frontend input $retired_frontend_input" \
    "$retired_frontend_input"
done

assert_contains_in_order "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors broad funds-safety triggers" \
  "pull_request:" \
  "merge_group:" \
  "types: [checks_requested]" \
  "push:" \
  "branches: ['forgejo-mq/**']"

assert_not_contains "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors has no path-filter blind spots" \
  "paths:"

assert_contains_in_order "$VV" \
  "hardware emulator classifier remains report only" \
  "verify-vectors:" \
  "Checkout repository" \
  "fetch-depth: 0" \
  "Observe hardware emulator scope" \
  "continue-on-error: true" \
  "timeout-minutes: 2" \
  "node scripts/ci/classify-hardware-emulator-shadow.mjs" \
  "--output .tmp/ci-evidence/hardware-emulator-shadow/classification.json" \
  "Upload hardware emulator shadow classification" \
  "if: always()" \
  "continue-on-error: true" \
  "timeout-minutes: 2" \
  'hardware-emulator-shadow-classification-${{ github.run_id }}-${{ github.run_attempt }}' \
  "if-no-files-found: error" \
  "retention-days: 90" \
  "Verify wallet-safety classifier completeness" \
  "Verify hardware emulator source inventory" \
  "Verify Go toolchain"

assert_named_job_step_contains "$VV" \
  "verify-vectors" \
  "Observe hardware emulator scope" \
  "hardware emulator shadow observation is bounded and nonblocking" \
  "continue-on-error: true" \
  "timeout-minutes: 2"

assert_named_job_step_contains "$VV" \
  "verify-vectors" \
  "Upload hardware emulator shadow classification" \
  "hardware emulator shadow publication is bounded and nonblocking" \
  "if: always()" \
  "continue-on-error: true" \
  "timeout-minutes: 2"

assert_not_contains "$VV" \
  "hardware emulator shadow classifier has no result consumers" \
  "needs.classify-hardware-emulator-shadow"

for vendor in trezor ledger jade; do
  vendor_title="${vendor^}"
  assert_contains_in_order \
    "$REPO_ROOT/scripts/ci/run-${vendor}-emulator-proof.sh" \
    "$vendor_title proof resolves the canonical source inventory fail closed" \
    "proof_sources_text=''" \
    "if ! proof_sources_text=" \
    "hardware-emulator-source-inventory.mjs" \
    "list --vendor $vendor --format lines --require-clean" \
    "Failed to resolve $vendor_title proof-source inventory" \
    "$vendor_title proof-source inventory resolved empty" \
    'mapfile -t proof_sources <<< "$proof_sources_text"' \
    "readonly -a proof_sources"

  assert_named_job_contains "$VV" \
    "verify-${vendor}-emulator" \
    "$vendor_title emulator depends only on the scope classifier" \
    "needs: [determine-verify-scope]"
  assert_named_job_contains "$VV" \
    "verify-${vendor}-emulator" \
    "$vendor_title emulator skips only on documentation-only changes" \
    "if: needs.determine-verify-scope.outputs.run_verify_vectors != 'false'"
  assert_named_job_not_contains "$VV" \
    "verify-${vendor}-emulator" \
    "$vendor_title emulator runs beside the vector lane, not after it" \
    "needs: [verify-vectors]"
  assert_named_job_not_contains "$VV" \
    "verify-${vendor}-emulator" \
    "$vendor_title emulator does not consume the shadow classifier" \
    "classify-hardware-emulator-shadow"
done

assert_contains_in_order "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors executes hardware truthfulness contracts" \
  "Verify hardware emulator source inventory" \
  "node scripts/ci/hardware-emulator-source-inventory.mjs validate" \
  "Run pinned Jade vendor protocol harness" \
  "npm run test:jade-protocol-harness" \
  "Run Bitcoin address and PSBT unit verification tests" \
  "tests/unit/services/bitcoin/hardwareWalletCompatibility.test.ts" \
  "tests/unit/services/hardwareWalletCapabilities.test.ts" \
  "tests/unit/services/bitcoin/psbt.hardware-signed-vectors.test.ts" \
  "Run pinned Trezor emulator proof" \
  "npm run test:trezor-emulator-proof" \
  "Run pinned Ledger emulator proof" \
  "npm run test:ledger-emulator-proof" \
  "Run pinned Jade QEMU proof" \
  "npm run test:jade-emulator-proof"

assert_named_job_step_config "$VV" \
  "Jade protocol harness verifies signed cleanup evidence" \
  "verify-vectors" "Verify Jade protocol cleanup receipt" \
  'uses: ./.github/actions/verify-cleanup-receipt' \
  'root: ${{ runner.temp }}/sanctuary-cleanup-artifacts/${{ github.run_id }}-${{ github.run_attempt }}/jade-protocol-harness'

assert_named_job_step_config "$VV" \
  "Jade protocol harness uploads cleanup evidence strictly" \
  "verify-vectors" "Upload Jade protocol cleanup evidence" \
  'uses: ./.github/actions/upload-cleanup-evidence' \
  'if-no-files-found: error' \
  'include-hidden-files: true' \
  'retention-days: 90'

assert_contains_in_order "$VV" \
  "Jade protocol cleanup receipt is verified before upload" \
  "Run pinned Jade vendor protocol harness" \
  "Verify Jade protocol cleanup receipt" \
  "Upload Jade protocol cleanup evidence"

assert_named_job_step_contains "$VV" "verify-vectors" "Upload Jade protocol cleanup evidence" \
  "Jade protocol suppresses unverified cleanup uploads" \
  "steps.verify_jade_protocol_cleanup.outcome == 'success'"

assert_occurrence_count "$VV" \
  "all vector cleanup uploads require a successful verifier" \
  ".outcome == 'success'" \
  8

assert_named_job_step_contains "$VV" \
  "verify-jade-emulator" \
  "Run pinned Jade QEMU proof" \
  "Jade QEMU proof uses its dedicated measured lock" \
  "timeout-minutes: 55" \
  'SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS="$JADE_EMULATOR_LOCK_TIMEOUT_SECONDS"' \
  "scripts/ci/with-runner-lock.sh jade-emulator"

assert_named_job_step_contains "$VV" \
  "verify-jade-emulator" \
  "Upload current Jade QEMU proof" \
  "Jade QEMU proof uploads only the successful current attempt" \
  "if: success() && env.JADE_EMULATOR_PROOF_DIR != ''" \
  '${{ env.JADE_EMULATOR_PROOF_DIR }}' \
  "if-no-files-found: error"

assert_named_job_step_contains "$VV" \
  "verify-jade-emulator" \
  "Upload current Jade QEMU diagnostics" \
  "Jade QEMU diagnostics are separate and attempt-scoped" \
  "if: always() && env.JADE_EMULATOR_DIAGNOSTICS_DIR != ''" \
  '${{ env.JADE_EMULATOR_DIAGNOSTICS_DIR }}' \
  "if-no-files-found: error"

assert_named_job_step_contains "$VV" \
  "verify-trezor-emulator" \
  "Run pinned Trezor emulator proof" \
  "Trezor emulator proof uses its dedicated measured lock" \
  "timeout-minutes: 40" \
  'SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS="$TREZOR_EMULATOR_LOCK_TIMEOUT_SECONDS"' \
  "scripts/ci/with-runner-lock.sh trezor-emulator"

# The x300 pin waited for the fleet archive-health recovery unit, which now
# probes every runner host every two minutes (2026-10-05).
assert_named_job_contains "$VV" \
  "verify-trezor-emulator" \
  "Trezor proof runs on any docker-socket host" \
  "runs-on: docker-socket"
assert_named_job_not_contains "$VV" \
  "verify-trezor-emulator" \
  "Trezor proof is no longer pinned to one host" \
  "playwright-x300-canary"

assert_named_job_step_contains "$VV" \
  "verify-trezor-emulator" \
  "Run pinned Trezor emulator proof" \
  "Trezor emulator proof is captured in diagnostics" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/trezor-emulator-proof.log"'

assert_named_job_step_contains "$VV" \
  "verify-trezor-emulator" \
  "Upload current Trezor emulator proof" \
  "Trezor emulator proof uploads only the successful current attempt" \
  "if: success() && env.TREZOR_EMULATOR_PROOF_DIR != ''" \
  '${{ env.TREZOR_EMULATOR_PROOF_DIR }}' \
  "if-no-files-found: error"

assert_named_job_step_contains "$VV" \
  "verify-ledger-emulator" \
  "Run pinned Ledger emulator proof" \
  "Ledger emulator proof uses its dedicated measured lock" \
  "timeout-minutes: 10" \
  'SANCTUARY_RUNNER_LOCK_TIMEOUT_SECONDS="$LEDGER_EMULATOR_LOCK_TIMEOUT_SECONDS"' \
  "scripts/ci/with-runner-lock.sh ledger-emulator"

assert_named_job_step_contains "$VV" \
  "verify-ledger-emulator" \
  "Upload current Ledger emulator proof" \
  "Ledger emulator proof uploads only the successful current attempt" \
  "if: success() && env.LEDGER_EMULATOR_PROOF_DIR != ''" \
  '${{ env.LEDGER_EMULATOR_PROOF_DIR }}' \
  "if-no-files-found: error"

assert_named_job_step_contains "$VV" \
  "verify-ledger-emulator" \
  "Upload current Ledger emulator diagnostics" \
  "Ledger emulator diagnostics are separate and attempt-scoped" \
  "if: always() && env.LEDGER_EMULATOR_DIAGNOSTICS_DIR != ''" \
  '${{ env.LEDGER_EMULATOR_DIAGNOSTICS_DIR }}' \
  "if-no-files-found: error"

assert_named_job_step_contains "$VV" \
  "verify-trezor-emulator" \
  "Upload current Trezor emulator diagnostics" \
  "Trezor emulator diagnostics are separate and attempt-scoped" \
  "if: always() && env.TREZOR_EMULATOR_DIAGNOSTICS_DIR != ''" \
  '${{ env.TREZOR_EMULATOR_DIAGNOSTICS_DIR }}' \
  "if-no-files-found: error"

assert_contains_in_order "$VV" \
  "vector summary requires the scope classifier, software, mutation, Trezor, Ledger, and Jade proofs" \
  "summary:" \
  "needs: [determine-verify-scope, verify-vectors, verify-vectors-mutation-binding, verify-vectors-mutation-fee, verify-trezor-emulator, verify-ledger-emulator, verify-jade-emulator]" \
  '${{ needs.determine-verify-scope.outputs.run_verify_vectors }}' \
  '${{ needs.determine-verify-scope.outputs.run_wallet_safety_mutation }}' \
  '${{ needs.determine-verify-scope.result }}' \
  '${{ needs.verify-vectors.result }}' \
  '${{ needs.verify-vectors-mutation-binding.result }}' \
  '${{ needs.verify-vectors-mutation-fee.result }}' \
  '${{ steps.mutation_map.outcome }}' \
  '${{ needs.verify-trezor-emulator.result }}' \
  '${{ needs.verify-ledger-emulator.result }}' \
  '${{ needs.verify-jade-emulator.result }}'

assert_named_job_not_contains "$VV" \
  "summary" \
  "vector summary does not consume the shadow classifier" \
  "classify-hardware-emulator-shadow"

assert_contains_in_order "$VV" \
  "verify-vectors defines a scope classifier job for docs-only and mutation scoping" \
  "determine-verify-scope:" \
  "Determine Verify Vectors Scope" \
  "run_verify_vectors:" \
  "run_wallet_safety_mutation:" \
  "Classify verify-vectors scope" \
  "scripts/ci/classify-verify-vectors-scope.sh" \
  "verify-vectors:" \
  "needs: [determine-verify-scope]" \
  "if: needs.determine-verify-scope.outputs.run_verify_vectors != 'false'"

assert_named_job_contains "$VV" \
  "verify-vectors" \
  "verify-vectors job depends on the scope classifier" \
  "needs: [determine-verify-scope]"

assert_named_job_contains "$VV" \
  "verify-vectors" \
  "verify-vectors job is gated by a fail-open-to-run comparison" \
  "if: needs.determine-verify-scope.outputs.run_verify_vectors != 'false'"

assert_named_job_step_contains "$VV" \
  "summary" \
  "Check results" \
  "vector summary reports the documentation-only skip reason" \
  "documentation-only change; funds-safety proofs intentionally skipped"

assert_not_contains "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors determine-scope job still has no path-filter blind spots" \
  "paths:"

assert_contains_in_order "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "Trezor emulator lock has a dedicated measured timeout" \
  "TREZOR_EMULATOR_LOCK_TIMEOUT_SECONDS: '600'"

assert_contains_in_order "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "Ledger emulator lock has a dedicated measured timeout" \
  "LEDGER_EMULATOR_LOCK_TIMEOUT_SECONDS: '300'"

assert_contains_in_order "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "Trezor emulator public binding remains disabled" \
  "SANCTUARY_TREZOR_ALLOW_PUBLIC_BIND: '0'"

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build image-scope diagnostics" \
  "detect-image-scope:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/docker-build-detect-image-scope' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/classify-image-scope.log" bash scripts/ci/classify-docker-build-images.sh' \
  "Write image scope diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Docker Build Image Scope"' \
  "Upload image scope diagnostics" \
  "ci-diagnostics-docker-build-detect-image-scope"

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build frontend endpoint resolution" \
  "build-frontend:" \
  "Resolve Docker host" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/wait-for-docker.log"' \
  "scripts/ci/wait-for-docker.sh" \
  "Set up Docker Buildx"

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build frontend runnable evidence" \
  "build-frontend:" \
  "Build, smoke, and attest frontend" \
  'scripts/ci/cleanup-ci-callsite.sh run' \
  '--lane runtime-image-frontend' \
  '-- scripts/ci/build-runtime-image.sh frontend docker/frontend/Dockerfile . sanctuary-ci/frontend' \
  "Upload frontend image evidence" \
  "runtime-image-evidence-frontend" \
  "Upload frontend cleanup evidence" \
  'cleanup-runtime-image-frontend-${{ github.run_id }}-${{ github.run_attempt }}'

# The backend image build runs beside the frontend one. The ordering dated from
# when docker-build published images (61c8b84270); validation-only builds each
# get their own BuildKit container and cache scope, and a frontend+backend pair
# peaked at about 10.5 GiB against at least 16 GiB available on the shared hosts
# (2026-10-05 measurement).
assert_named_job_contains "$DOCKER_BUILD_WORKFLOW" \
  "build-backend" \
  "docker-build backend image needs only the scope classifier" \
  "needs: [detect-image-scope]"
assert_named_job_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "build-backend" \
  "docker-build backend image does not wait for the frontend image" \
  "build-frontend"

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build backend endpoint resolution" \
  "build-backend:" \
  "Resolve Docker host" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/wait-for-docker.log"' \
  "scripts/ci/wait-for-docker.sh" \
  "Set up Docker Buildx"

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build backend runnable evidence" \
  "build-backend:" \
  "Build, smoke, and attest backend" \
  'scripts/ci/cleanup-ci-callsite.sh run' \
  '--lane runtime-image-backend' \
  '-- scripts/ci/build-runtime-image.sh backend server/Dockerfile . sanctuary-ci/backend' \
  "Upload backend image evidence" \
  "runtime-image-evidence-backend" \
  "Upload backend cleanup evidence" \
  'cleanup-runtime-image-backend-${{ github.run_id }}-${{ github.run_attempt }}'

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build all seven shipped images emit evidence" \
  "build-gateway:" \
  "runtime-image-evidence-gateway" \
  "build-llm-egress-proxy:" \
  "runtime-image-evidence-llm-egress-proxy" \
  "build-grafana-migration:" \
  "runtime-image-evidence-grafana-migration" \
  "build-tor:" \
  "runtime-image-evidence-tor"

assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
  "docker-build summary hard-fails invalid scope and results" \
  'DETECT_RESULT: ${{ needs.detect-image-scope.result }}' \
  'GRAFANA_MIGRATION_REQUESTED: ${{ needs.detect-image-scope.outputs.grafana_migration_image }}' \
  'scripts/ci/validate-docker-build-results.sh' \
  '"$FRONTEND_REQUESTED" "$FRONTEND_RESULT"' \
  '"$BACKEND_REQUESTED" "$BACKEND_RESULT"' \
  '"$GRAFANA_MIGRATION_REQUESTED" "$GRAFANA_MIGRATION_RESULT"' \
  '"$TOR_REQUESTED" "$TOR_RESULT"'

assert_named_job_step_contains "$DOCKER_BUILD_WORKFLOW" \
  "summary" \
  "Checkout repository" \
  "docker-build summary checks out its executable validator" \
  "uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd"

assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build runtime evidence invocation count" \
  "-- scripts/ci/build-runtime-image.sh " \
  7

assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build cleanup coordinator invocation count" \
  "scripts/ci/cleanup-ci-callsite.sh run" \
  7

assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build signed cleanup evidence upload count" \
  "name: cleanup-runtime-image-" \
  7

assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build final signed cleanup evidence gate count" \
  "name: Require " \
  7

assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build final cleanup evidence file contract count" \
  "uses: ./.github/actions/verify-cleanup-receipt" \
  7

for runtime_cleanup_upload in \
  'build-frontend|Upload frontend cleanup evidence|verify_cleanup_receipt' \
  'build-backend|Upload backend cleanup evidence|verify_cleanup_receipt' \
  'build-backend|Upload Prisma migration cleanup evidence|verify_prisma_cleanup_receipt' \
  'build-gateway|Upload gateway cleanup evidence|verify_cleanup_receipt' \
  'build-llm-egress-proxy|Upload LLM egress proxy cleanup evidence|verify_cleanup_receipt' \
  'build-grafana-migration|Upload Grafana migration cleanup evidence|verify_cleanup_receipt' \
  'build-tor|Upload Tor cleanup evidence|verify_cleanup_receipt'; do
  IFS='|' read -r runtime_job runtime_step verify_step_id <<< "$runtime_cleanup_upload"
  assert_named_job_step_contains "$DOCKER_BUILD_WORKFLOW" \
    "$runtime_job" "$runtime_step" \
    "docker-build $runtime_job ($runtime_step) uploads cleanup evidence on every subject exit" \
    'if: always()'
  assert_named_job_step_contains "$DOCKER_BUILD_WORKFLOW" \
    "$runtime_job" "$runtime_step" \
    "docker-build $runtime_job ($runtime_step) suppresses unverified cleanup uploads" \
    "steps.${verify_step_id}.outcome == 'success'"
  assert_named_job_step_config "$DOCKER_BUILD_WORKFLOW" \
    "docker-build $runtime_job ($runtime_step) uploads complete signed cleanup evidence" \
    "$runtime_job" "$runtime_step" \
    'uses: ./.github/actions/upload-cleanup-evidence' \
    'if-no-files-found: error' \
    'include-hidden-files: true' \
    'retention-days: 90'
done

assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "docker-build never reuses a commit-only validation tag" \
  ':${{ github.sha }}'

assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "docker-build packs prisma-migration into build-backend instead of a separate runner" \
  'build-prisma-migration:'

for docker_timeout_contract in \
  "detect-image-scope:|timeout-minutes: 10" \
  "build-frontend:|timeout-minutes: 45" \
  "build-backend:|timeout-minutes: 45" \
  "build-gateway:|timeout-minutes: 30" \
  "build-llm-egress-proxy:|timeout-minutes: 30" \
  "build-grafana-migration:|timeout-minutes: 30" \
  "build-tor:|timeout-minutes: 30" \
  "summary:|timeout-minutes: 10"; do
  IFS='|' read -r docker_job docker_timeout <<< "$docker_timeout_contract"
  assert_contains_in_order "$DOCKER_BUILD_WORKFLOW" \
    "docker-build ${docker_job%:} job has a bounded runtime" \
    "$docker_job" \
    "$docker_timeout"
done

assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "every docker-build job has a timeout" \
  "timeout-minutes:" \
  8
assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build classifier and summary use short timeouts" \
  "timeout-minutes: 10" \
  2
assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build small images use medium timeouts" \
  "timeout-minutes: 30" \
  4
assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
  "docker-build application images use long timeouts" \
  "timeout-minutes: 45" \
  2

for grafana_image_path in \
  "'scripts/ops/migrate-grafana-password.sh'" \
  "'scripts/ops/run-grafana-password-migration.sh'" \
  "'scripts/ops/grafana-quiescence-records.sh'" \
  "'scripts/offline/bundle-common.sh'" \
  "'scripts/offline/create-bundle.sh'"; do
  assert_occurrence_count "$DOCKER_BUILD_WORKFLOW" \
    "docker-build triggers for $grafana_image_path" \
    "$grafana_image_path" \
    1
done

for grafana_owned_path in \
  "'start.sh'" \
  "'scripts/ops/migrate-grafana-password.sh'" \
  "'scripts/ops/run-grafana-password-migration.sh'" \
  "'scripts/ops/grafana-quiescence-records.sh'" \
  "'scripts/offline/**'"; do
  assert_occurrence_count "$REPO_ROOT/.github/workflows/install-test.yml" \
    "install-test triggers for $grafana_owned_path" \
    "$grafana_owned_path" \
    2
done

assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "docker-build validation does not load images" \
  "load: true"

assert_not_contains "$DOCKER_BUILD_WORKFLOW" \
  "docker-build validation does not push images" \
  "push: true"

assert_named_job_step_config_rejected \
  "$REPO_ROOT/tests/ci/fixtures/docker-build-swapped-steps.yml" \
  "docker-build step assertions reject cross-job matches" \
  "build-frontend" \
  "Build frontend" \
  "uses: docker/build-push-action@bcafcacb16a39f128d818304e6c9c0c18556b85f" \
  "push: false" \
  "outputs: type=cacheonly"

assert_named_job_step_config_rejected \
  "$REPO_ROOT/tests/ci/fixtures/docker-build-swapped-steps.yml" \
  "docker-build step assertions reject non-with and sibling matches" \
  "build-backend" \
  "Build frontend" \
  "uses: docker/build-push-action@bcafcacb16a39f128d818304e6c9c0c18556b85f" \
  "push: false" \
  "outputs: type=cacheonly" \
  "cache-from: type=gha,scope=frontend" \
  "cache-to: type=gha,mode=max,scope=frontend,ignore-error=true"

# --- quality workflow diagnostic coverage -----------------------------------
QUALITY_WORKFLOW="$REPO_ROOT/.github/workflows/quality.yml"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality executes the critical mutation configuration contract tests" \
  "node tests/ci/check-npm-install-scripts.test.mjs" \
  "node --test tests/ci/check-critical-mutation-config.test.mjs" \
  "node tests/ci/check-npm-ci-callsites.test.mjs"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality executes wallet-sync database readiness regressions" \
  "node --test tests/ci/check-critical-mutation-config.test.mjs" \
  "node --test tests/ci/wallet-sync-database-readiness.test.mjs" \
  "node tests/ci/check-npm-ci-callsites.test.mjs"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality executes wallet-sync replay cleanup regressions" \
  "node --test tests/ci/wallet-sync-database-readiness.test.mjs" \
  "node --test tests/ci/wallet-sync-replay-cleanup.test.mjs" \
  "node tests/ci/check-npm-ci-callsites.test.mjs"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality isolates the complete classifier fixture from provider authority" \
  'run-with-log.sh "$DIAGNOSTIC_DIR/ci-classifier-tests.log"' \
  "scripts/ci/run-standalone-test-command.sh bash -euo pipefail" \
  "QUALITY_CI_CLASSIFIER_TESTS"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality executes subject-budget arithmetic and workflow boundary regressions" \
  "node --test tests/ci/subject-budget.test.mjs" \
  "node --test tests/ci/subject-budget-workflows.test.mjs" \
  "node --test tests/ci/subject-budget-boundaries.test.mjs" \
  "node --test tests/ci/nested-subject-deadline.test.mjs"

# Release tool downloads must fail on an HTTP error, retry transient ones and
# verify a pinned digest before extracting. Without -f, a GitHub 504 page was
# saved as the archive and tar reported "not in gzip format" (run 23026).
assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "static-analysis" \
  "Install gitleaks" \
  "quality gitleaks install fails on HTTP errors, retries and verifies its digest" \
  'curl -fsSL --connect-timeout 20 --max-time 120 --retry 5 --retry-all-errors --retry-delay 5' \
  '-o /tmp/gitleaks.tar.gz' \
  '"${GITLEAKS_LINUX_X64_SHA256}"' \
  'sha256sum -c /tmp/gitleaks.sha256' \
  'tar -xzf /tmp/gitleaks.tar.gz'
assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "policy-and-audit" \
  "Install actionlint + shellcheck" \
  "quality actionlint install fails on HTTP errors, retries and verifies its digest" \
  'curl -fsSL --connect-timeout 20 --max-time 120 --retry 5 --retry-all-errors --retry-delay 5' \
  '-o /tmp/actionlint.tar.gz' \
  'sha256sum -c /tmp/actionlint.sha256' \
  'tar -xzf /tmp/actionlint.tar.gz'
assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality pins the gitleaks linux x64 archive digest beside its version" \
  "GITLEAKS_VERSION: '8.30.1'" \
  "GITLEAKS_LINUX_X64_SHA256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'"

assert_occurrence_count "$QUALITY_WORKFLOW" \
  "quality retains one classifier isolation boundary plus the syntax sweep" \
  "scripts/ci/run-standalone-test-command.sh" \
  2

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality runs on merge-queue push branches and pull requests" \
  "on:" \
  "push:" \
  "branches:" \
  "- 'forgejo-mq/**'" \
  "pull_request:"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality classifies the exact landed-main push range" \
  "Classify quality scope" \
  'PUSH_BEFORE_SHA: ${{ github.event.before }}' \
  'WORKFLOW_SHA: ${{ github.sha }}' \
  "scripts/ci/classify-quality-scope.sh"

assert_contains_in_order "$REPO_ROOT/scripts/ci/classify-quality-scope.sh" \
  "quality reruns classifier contracts for hardware inventory and vector workflow changes" \
  "config/hardware-emulator-source-inventory.json" \
  ".github/workflows/verify-vectors.yml"

assert_contains_in_order "$REPO_ROOT/config/tooling/eslint.config.js" \
  "LLM egress proxy production source receives the TypeScript lint policy" \
  "const productionSource" \
  "llm-egress-proxy/src/**/*.ts"

assert_contains_in_order "$REPO_ROOT/package.json" \
  "root lint includes the LLM egress proxy" \
  '"lint":' \
  "npm run lint:eslint" \
  "npm run check:blocking-io" \
  '"lint:eslint":' \
  "gateway/src/**/*.ts" \
  "llm-egress-proxy/src/**/*.ts"

assert_contains_in_order "$REPO_ROOT/package.json" \
  "full local coverage includes gateway and LLM egress proxy" \
  '"test:coverage:full":' \
  "npm run test:coverage:gateway" \
  "npm run test:coverage:llm-egress-proxy"

for node_workflow in architecture quality release-candidate test; do
  assert_contains_in_order \
    "$REPO_ROOT/.github/workflows/${node_workflow}.yml" \
    "${node_workflow} pins an allowScripts-capable npm" \
    "NODE_VERSION: '24.22.3'" \
    "NPM_VERSION: '12.0.2'"
done

assert_contains_in_order \
  "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors pins its funds-safety Node and npm runtime exactly" \
  "NODE_VERSION: '24.22.3'" \
  "NPM_VERSION: '12.0.2'" \
  "uses: ./.github/actions/setup-node-toolchain" \
  "install-npm: 'false'"
assert_occurrence_count \
  "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors jobs use the immutable checksum-built wallet verifier image" \
  "nexus.tabineko.dev/nekoguntai-castle/sanctuary-ci-go@sha256:89b8e327e5a135548f6bcc143fec2d63031c01b09a177135976fa7ea79cc4f35" 5
assert_occurrence_count \
  "$REPO_ROOT/.github/workflows/verify-vectors.yml" \
  "verify-vectors jobs disable network npm repair" \
  "install-npm: 'false'" 5

GO_RUNNER_DOCKERFILE="$REPO_ROOT/scripts/ci/images/go-runner.Dockerfile"
assert_occurrence_count "$GO_RUNNER_DOCKERFILE" \
  "wallet verifier runner pins Node exactly" \
  "ARG NODE_VERSION=24.22.3" 1
assert_occurrence_count "$GO_RUNNER_DOCKERFILE" \
  "wallet verifier runner pins the official Node archive checksum" \
  "ARG NODE_SHA256=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb" 1
assert_occurrence_count "$GO_RUNNER_DOCKERFILE" \
  "wallet verifier runner verifies the Node archive checksum" \
  'echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -' 1
assert_occurrence_count "$GO_RUNNER_DOCKERFILE" \
  "wallet verifier runner installs exact npm" \
  'npm install --global --audit=false --fund=false /tmp/npm.tgz' 1
assert_occurrence_count "$GO_RUNNER_DOCKERFILE" \
  "wallet verifier runner pins the npm tarball checksum" \
  "ARG NPM_SHA512=b885e890b9418fa1693544d05f53e64f9a73ec194837d4258b15fecdd692347b1dd2a517b1b0cbaf9d31cd8e92c3b70956bd2ecc72833a57b4b3098f5bfa7943" 1
assert_occurrence_count "$GO_RUNNER_DOCKERFILE" \
  "wallet verifier runner verifies the npm tarball checksum" \
  'echo "${NPM_SHA512}  /tmp/npm.tgz" | sha512sum -c -' 1

declare -A strict_install_counts=(
  [quality.yml]=2
  [test.yml]=1
  [verify-vectors.yml]=3
)
for workflow in "${!strict_install_counts[@]}"; do
  assert_occurrence_count \
    "$REPO_ROOT/.github/workflows/$workflow" \
    "$workflow makes every npm ci fail closed on unknown lifecycle scripts" \
    "--strict-allow-scripts" \
    "${strict_install_counts[$workflow]}"
done
assert_occurrence_count "$ARCHITECTURE_SUBJECT" \
  "architecture subject makes every npm ci fail closed on unknown lifecycle scripts" \
  "--strict-allow-scripts" 2

npm_ci_sources=(
  "$ARCHITECTURE_SUBJECT"
  "$REPO_ROOT/.github/workflows/quality.yml"
  "$REPO_ROOT/.github/workflows/test.yml"
  "$REPO_ROOT/.github/workflows/verify-vectors.yml"
  "$REPO_ROOT/docker/frontend/Dockerfile"
  "$REPO_ROOT/gateway/Dockerfile"
  "$REPO_ROOT/server/Dockerfile"
  "$REPO_ROOT/llm-egress-proxy/Dockerfile"
  "$REPO_ROOT/scripts/ci/setup-server-dependencies.sh"
  "$REPO_ROOT/scripts/ci/run-quality-lint.sh"
  "$REPO_ROOT/scripts/verify-addresses/verify-repeatable.sh"
)
unprotected_npm_ci=()
while IFS=: read -r file line content; do
  trimmed="${content#"${content%%[![:space:]]*}"}"
  [[ "$trimmed" == \#* ]] && continue
  command_content="$(sed -E 's/"[^"]*npm ci[^"]*"//g' <<<"$content")"
  if ! grep -Eq "npm( --prefix (\"[^\"]+\"|'[^']+'|[^ ]+))? ci" <<<"$command_content"; then
    continue
  fi
  [[ "$content" == *"--strict-allow-scripts"* || "$content" == *"--ignore-scripts"* ]] && continue
  unprotected_npm_ci+=("$file:$line:$content")
# grep, not rg: ripgrep is not installed in the CI job container, and its
# absence made this check silently vacuous (no matches -> "PASS") while emitting
# "rg: command not found" and failing the job. grep -nE emits the same
# file:line:content shape for a multi-file argument list.
done < <(grep -nE 'npm( --prefix [^ ]+)? ci' "${npm_ci_sources[@]}")

if [ "${#unprotected_npm_ci[@]}" -eq 0 ]; then
  PASS=$((PASS + 1))
  echo "PASS: every executable npm ci is strict or lifecycle-disabled"
else
  FAIL=$((FAIL + 1))
  FAILURES+=("unprotected npm ci callsites: ${unprotected_npm_ci[*]}")
  echo "FAIL: every executable npm ci is strict or lifecycle-disabled" >&2
fi

assert_contains_in_order \
  "$REPO_ROOT/.github/actions/setup-node-toolchain/action.yml" \
  "Node toolchain bootstraps and verifies locked Node/npm" \
  'scripts/ci/bootstrap-node.sh' \
  'scripts/ci/ensure-node.sh'

assert_contains_in_order \
  "$REPO_ROOT/scripts/ci/bootstrap-node.sh" \
  "Node bootstrap checksum-verifies npm before installation" \
  'sha512sum --check --status' \
  'install --global --audit=false --fund=false "$archive"'

assert_occurrence_count \
  "$REPO_ROOT/scripts/ci/bootstrap-node.sh" \
  "Node bootstrap reads the reviewed npm artifact URL" \
  'artifacts.npm.url' \
  1

for dockerfile in docker/frontend/Dockerfile gateway/Dockerfile; do
  assert_contains_in_order \
    "$REPO_ROOT/$dockerfile" \
    "$dockerfile pins an allowScripts-capable npm" \
    "FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-toolchain" \
    "ARG NPM_VERSION=12.0.2" \
    'npm install --global --audit=false --fund=false "npm@$NPM_VERSION"' \
    "FROM node-toolchain AS deps" \
    "FROM node-toolchain AS builder"
done

assert_contains_in_order \
  "$REPO_ROOT/server/Dockerfile" \
  "server/Dockerfile pins an allowScripts-capable npm on a digest-locked Node base" \
  "FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-toolchain" \
  "ARG NPM_VERSION=12.0.2" \
  'npm install --global --audit=false --fund=false "npm@$NPM_VERSION"' \
  "FROM node-toolchain AS deps" \
  "FROM node-toolchain AS builder"

for install_path in \
  docker/frontend/Dockerfile \
  server/Dockerfile \
  gateway/Dockerfile \
  llm-egress-proxy/Dockerfile \
  scripts/ci/setup-server-dependencies.sh \
  scripts/ci/run-quality-lint.sh; do
  assert_occurrence_count \
    "$REPO_ROOT/$install_path" \
    "$install_path makes npm ci fail closed on unknown lifecycle scripts" \
    "--strict-allow-scripts" \
    1
done

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality frontend Compose contract" \
  "Run CI classifier tests" \
  "node --check scripts/ci/check-redis-service.mjs" \
  "node tests/ci/check-hardware-emulator-source-inventory.test.mjs" \
  "node tests/ci/check-redis-service.test.mjs" \
  "node tests/ci/check-npm-install-scripts.test.mjs" \
  "node tests/ci/check-root-layout.test.mjs" \
  "node tests/ci/docker-compose-test-contract.test.mjs" \
  "node tests/ci/provider-context-node.test.mjs"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality classifier owns the canonical release distribution suite" \
  "Run CI classifier tests" \
  "npm run test:release-distribution" \
  "QUALITY_CI_CLASSIFIER_TESTS"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality validates the Redis service resolver" \
  "bash -n scripts/ci/resolve-redis-service.sh" \
  "bash -n tests/ci/resolve-redis-service.test.sh" \
  "bash tests/ci/resolve-redis-service.test.sh"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality determine-scope diagnostics" \
  "determine-scope:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/quality-determine-scope' \
  "Verify Node.js toolchain" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/root-layout-classification.log"' \
  "scripts/quality/check-root-layout.mjs" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/classify-quality-scope.log"' \
  'scripts/ci/retry-command.sh "classify quality scope"' \
  "scripts/ci/classify-quality-scope.sh" \
  "Write quality scope failure breadcrumb" \
  "write-empty-diagnostic-breadcrumb.sh" \
  "Write quality scope diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Quality Determine Scope"' \
  "ci-diagnostics-quality-determine-scope"

# D-14.C5: the supply-chain lock gate reads repository-wide inputs that no
# classifier path list covers, so it runs unconditionally in determine-scope
# (no job- or step-level if:) and has exactly one owner in quality.yml.
assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "determine-scope" "Check supply-chain locks" \
  "quality runs the supply-chain lock gate on every event (D-14.C5)" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/supply-chain-locks.log"' \
  'scripts/ci/check-supply-chain-locks.mjs'
assert_named_job_step_not_contains "$QUALITY_WORKFLOW" "determine-scope" "Check supply-chain locks" \
  "supply-chain lock step is unconditional" 'if:'
assert_named_job_not_contains "$QUALITY_WORKFLOW" "determine-scope" \
  "determine-scope has no job-level condition" $'\n    if:'
assert_named_job_not_contains "$QUALITY_WORKFLOW" "ci-classifier-tests" \
  "supply-chain lock gate has one owner" 'npm run check:supply-chain-locks'

STATIC_ANALYSIS_RUNNER="$REPO_ROOT/scripts/ci/run-quality-static-analysis.sh"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality static-analysis delegates to the parallel static-analysis runner and resolves outputs" \
  "static-analysis:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/quality-static-analysis' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/install-gitleaks.log"' \
  "Run static analysis checks in parallel" \
  "scripts/ci/run-quality-static-analysis.sh" \
  "Resolve static analysis results" \
  "Write static analysis diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Quality Static Analysis"' \
  "ci-diagnostics-quality-static-analysis"

assert_contains_in_order "$STATIC_ANALYSIS_RUNNER" \
  "quality parallel static-analysis runner captures every per-check diagnostic log" \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/gitleaks.log"' \
  "scripts/gitleaks-tracked-tree.sh" \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/lint.log"' \
  'with-runner-lock.sh" node-toolchain' \
  'run-quality-lint.sh"' \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/semgrep-baseline.log"' \
  'run-in-isolated-workspace.sh" semgrep' \
  'run-with-log.sh "$DIAGNOSTIC_DIR/install-semgrep.log"' \
  "scripts/ci/install-semgrep.sh" \
  "check-semgrep-baseline.mjs" \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/lizard.log"' \
  "scripts/quality/lizard-only.sh" \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/jscpd.log"' \
  'scripts/ci/retry-command.sh "quality jscpd"' \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/large-file-classification.log"' \
  "check-large-files.mjs" \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/negated-test-assertions.log"' \
  "check-negated-test-assertions.mjs" \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/lifecycle-callsites.log"' \
  "npm run check:resource-ownership-contract"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality policy-and-audit packs lockfile, dependency audit, and workflow guards in parallel with full diagnostics" \
  "policy-and-audit:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/quality-policy-and-audit' \
  "Restore actionlint binary cache" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/install-actionlint-shellcheck.log"' \
  "Run policy & audit checks in parallel" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/lockfile-peer-resolution.log"' \
  "check-lockfile-peer-resolution.sh" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/npm-deprecations.log"' \
  'scripts/ci/run-in-isolated-workspace.sh npm-deprecations' \
  'source scripts/ci/redactor.sh' \
  "npm ci --strict-allow-scripts --ignore-scripts --audit=false --fund=false" \
  'redact_file "$install_log" "$DIAGNOSTIC_DIR/npm-deprecation-install.redacted.txt"' \
  "node scripts/ci/check-npm-install-scripts.mjs --verify-installed" \
  "node scripts/ci/check-npm-deprecations.mjs" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/npm-audit.log"' \
  "node scripts/ci/npm-audit-gate.mjs" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/actionlint.log"' \
  "scripts/ci/run-actionlint.sh" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/action-runtime-guard.log"' \
  "npm run check:github-action-runtimes" \
  "Resolve policy & audit results" \
  "Write policy & audit diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Quality Policy & Audit"' \
  "ci-diagnostics-quality-policy-and-audit"

assert_contains_in_order "$STATIC_ANALYSIS_RUNNER" \
  "quality Semgrep report survives the signed isolated subject" \
  'run-in-isolated-workspace.sh" semgrep' \
  'SEMGREP_REPORT_DIR="reports/semgrep"' \
  'scripts/ci/upload-artifact-from-subject.sh semgrep-report' \
  '"$SEMGREP_REPORT_DIR" || upload_status="$?"' \
  'exit "$upload_status"'

assert_contains_in_order "$STATIC_ANALYSIS_RUNNER" \
  "quality jscpd report survives the signed isolated subject" \
  'run-in-isolated-workspace.sh" jscpd' \
  "QUALITY_JSCPD_OUTPUT_DIR=reports/jscpd" \
  'scripts/ci/upload-artifact-from-subject.sh jscpd-report reports/jscpd' \
  '|| upload_status="$?"' \
  'exit "$upload_status"'

assert_not_contains "$QUALITY_WORKFLOW" \
  "quality workflow has no direct recursive staging cleanup" \
  "rm -rf"

assert_not_contains "$QUALITY_WORKFLOW" \
  "quality workflow has no unbounded temporary creation" \
  "mktemp"

assert_not_contains "$STATIC_ANALYSIS_RUNNER" \
  "quality static-analysis runner has no direct recursive staging cleanup" \
  "rm -rf"

assert_not_contains "$STATIC_ANALYSIS_RUNNER" \
  "quality static-analysis runner has no unbounded temporary creation" \
  "mktemp"

assert_named_job_step_contains "$QUALITY_WORKFLOW" \
  "policy-and-audit" \
  "Check action runtimes" \
  "workflow runtime guard runs independently after actionlint failure" \
  "if: always() && needs.determine-scope.outputs.run_workflow_quality == 'true' && steps.node_toolchain.outcome == 'success'"

for retired_quality_job in \
  "lockfile-peer-resolution:" \
  "dependency-audit:" \
  "workflow-action-runtime-guard:"; do
  assert_not_contains "$QUALITY_WORKFLOW" \
    "retired unpacked quality job $retired_quality_job stays packed into policy-and-audit" \
    "$retired_quality_job"
done

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality ci-classifier diagnostics" \
  "ci-classifier-tests:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/quality-ci-classifier-tests' \
  "Checkout" \
  "fetch-depth: 0" \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/ci-classifier-tests.log"' \
  "npm ci --prefix tests/ci/lib --strict-allow-scripts --ignore-scripts --audit=false --fund=false" \
  "bash tests/ci/measure-wallclock.test.sh" \
  "bash tests/ci/check-workflow-composition.test.sh" \
  "Write CI classifier diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Quality CI Classifier Tests"' \
  "ci-diagnostics-quality-ci-classifier-tests"

assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality required-checks diagnostics" \
  "quality-required-checks:" \
  'DIAGNOSTIC_DIR: ${{ github.workspace }}/.tmp/ci-diagnostics/quality-required-checks' \
  'scripts/ci/run-with-log.sh "$DIAGNOSTIC_DIR/quality-required-checks.log"' \
  'RUN_REPO_QUALITY=$RUN_REPO_QUALITY' \
  'DETERMINE_SCOPE=$DETERMINE_SCOPE' \
  "Determine Quality Scope" \
  "Static analysis & lint" \
  "Secret scan (gitleaks)" \
  "Write quality required checks diagnostic summary" \
  'scripts/ci/write-diagnostic-summary.sh "$DIAGNOSTIC_DIR" "Quality Required Checks"' \
  "ci-diagnostics-quality-required-checks"

assert_named_job_contains "$QUALITY_WORKFLOW" "determine-scope" \
  "quality scope exposes source flag" \
  'run_source_quality: ${{ steps.classify.outputs.run_source_quality }}'
assert_named_job_contains "$QUALITY_WORKFLOW" "determine-scope" \
  "quality scope exposes dependency flag" \
  'run_dependency_audit: ${{ steps.classify.outputs.run_dependency_audit }}'

assert_contains_in_order "$STATIC_ANALYSIS_RUNNER" \
  "quality static-analysis runner gates lint, lizard, jscpd, semgrep, large-files, and lifecycle callsites by scope" \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ]; then' \
  "run_lint &" \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ] || [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_WORKFLOW_QUALITY" = "true" ]; then' \
  "run_semgrep &" \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ] && [ "$PYTHON_TOOLCHAIN_OUTCOME" = "success" ]; then' \
  "run_lizard &" \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ]; then' \
  "run_jscpd &" \
  'if [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_LIFECYCLE_CALLSITES" = "true" ]; then' \
  "run_repo_fast_checks &"

assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "policy-and-audit" \
  "Run policy & audit checks in parallel" \
  "quality policy-and-audit scopes lockfile peer, npm deprecations, and npm audit to dependency audit" \
  'RUN_DEPENDENCY_AUDIT: ${{ needs.determine-scope.outputs.run_dependency_audit }}' \
  'if [ "$RUN_DEPENDENCY_AUDIT" = "true" ]; then' \
  "check-lockfile-peer-resolution.sh" \
  "check-npm-deprecations.mjs" \
  "npm-audit-gate.mjs"
assert_named_job_step_not_contains "$QUALITY_WORKFLOW" "policy-and-audit" \
  "Run policy & audit checks in parallel" \
  "quality policy-and-audit no longer uses coarse repo scope" \
  "needs.determine-scope.outputs.run_repo_quality == 'true'"

assert_named_job_contains "$QUALITY_WORKFLOW" "policy-and-audit" \
  "policy-and-audit runs when dependency audit or workflow quality is scoped" \
  "needs.determine-scope.outputs.run_dependency_audit == 'true'"
assert_named_job_contains "$QUALITY_WORKFLOW" "policy-and-audit" \
  "policy-and-audit runs when workflow quality is scoped" \
  "needs.determine-scope.outputs.run_workflow_quality == 'true'"

for aggregate_scope in \
  'RUN_SOURCE_QUALITY: ${{ needs.determine-scope.outputs.run_source_quality }}' \
  'RUN_DEPENDENCY_AUDIT: ${{ needs.determine-scope.outputs.run_dependency_audit }}' \
  'STATIC_ANALYSIS: ${{ needs.static-analysis.result }}' \
  'POLICY_AND_AUDIT: ${{ needs.policy-and-audit.result }}' \
  'LINT: ${{ needs.static-analysis.outputs.lint }}' \
  'LOCKFILE_PEER_RESOLUTION: ${{ needs.policy-and-audit.outputs.lockfile_peer_resolution || needs.policy-and-audit.result }}' \
  'DEPENDENCY_AUDIT: ${{ needs.policy-and-audit.outputs.dependency_audit || needs.policy-and-audit.result }}' \
  'WORKFLOW_ACTION_RUNTIME_GUARD: ${{ needs.policy-and-audit.outputs.workflow_action_runtime_guard || needs.policy-and-audit.result }}' \
  'GITLEAKS: ${{ needs.static-analysis.outputs.gitleaks }}' \
  'SEMGREP_SAST: ${{ needs.static-analysis.outputs.semgrep_sast }}' \
  'LIZARD: ${{ needs.static-analysis.outputs.lizard }}' \
  'JSCPD: ${{ needs.static-analysis.outputs.jscpd }}' \
  'LARGE_FILE_CLASSIFICATION: ${{ needs.static-analysis.outputs.large_file_classification }}'; do
  assert_named_job_step_contains "$QUALITY_WORKFLOW" "quality-required-checks" \
    "Check quality job results" \
    "quality aggregate exposes $aggregate_scope" \
    "$aggregate_scope"
done

for aggregate_contract in \
  'require_success "Static analysis & lint" "$STATIC_ANALYSIS"' \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ]; then' \
  'require_success "Lint" "$LINT"' \
  'allow_success_or_skipped "Lint" "$LINT"' \
  'require_success "Cyclomatic complexity (lizard)" "$LIZARD"' \
  'allow_success_or_skipped "Cyclomatic complexity (lizard)" "$LIZARD"' \
  'require_success "Duplication (jscpd)" "$JSCPD"' \
  'allow_success_or_skipped "Duplication (jscpd)" "$JSCPD"' \
  'if [ "$RUN_DEPENDENCY_AUDIT" = "true" ]; then' \
  'require_success "Lockfile peer resolution" "$LOCKFILE_PEER_RESOLUTION"' \
  'allow_success_or_skipped "Lockfile peer resolution" "$LOCKFILE_PEER_RESOLUTION"' \
  'require_success "Dependency audit (npm)" "$DEPENDENCY_AUDIT"' \
  'allow_success_or_skipped "Dependency audit (npm)" "$DEPENDENCY_AUDIT"' \
  'if [ "$RUN_REPO_QUALITY" = "true" ]; then' \
  'require_success "Large-file classification" "$LARGE_FILE_CLASSIFICATION"' \
  'allow_success_or_skipped "Large-file classification" "$LARGE_FILE_CLASSIFICATION"' \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ] || [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_WORKFLOW_QUALITY" = "true" ]; then' \
  'require_success "SAST (Semgrep)" "$SEMGREP_SAST"' \
  'allow_success_or_skipped "SAST (Semgrep)" "$SEMGREP_SAST"'; do
  assert_named_job_step_contains "$QUALITY_WORKFLOW" "quality-required-checks" \
    "Check quality job results" \
    "quality aggregate pins $aggregate_contract" \
    "$aggregate_contract"
done

assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "quality-required-checks" \
  "Check quality job results" \
  "quality aggregate source branch owns only source jobs" \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ]; then' \
  'require_success "Lint" "$LINT"' \
  'require_success "Cyclomatic complexity (lizard)" "$LIZARD"' \
  'require_success "Duplication (jscpd)" "$JSCPD"' \
  'else' \
  'allow_success_or_skipped "Lint" "$LINT"' \
  'allow_success_or_skipped "Cyclomatic complexity (lizard)" "$LIZARD"' \
  'allow_success_or_skipped "Duplication (jscpd)" "$JSCPD"' \
  'fi'
assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "quality-required-checks" \
  "Check quality job results" \
  "quality aggregate dependency branch owns only dependency jobs" \
  'if [ "$RUN_DEPENDENCY_AUDIT" = "true" ]; then' \
  'require_success "Lockfile peer resolution" "$LOCKFILE_PEER_RESOLUTION"' \
  'require_success "Dependency audit (npm)" "$DEPENDENCY_AUDIT"' \
  'else' \
  'allow_success_or_skipped "Lockfile peer resolution" "$LOCKFILE_PEER_RESOLUTION"' \
  'allow_success_or_skipped "Dependency audit (npm)" "$DEPENDENCY_AUDIT"' \
  'fi'
assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "quality-required-checks" \
  "Check quality job results" \
  "quality aggregate repo branch owns only large-file classification" \
  'if [ "$RUN_REPO_QUALITY" = "true" ]; then' \
  'require_success "Large-file classification" "$LARGE_FILE_CLASSIFICATION"' \
  'else' \
  'allow_success_or_skipped "Large-file classification" "$LARGE_FILE_CLASSIFICATION"' \
  'fi'
assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "quality-required-checks" \
  "Check quality job results" \
  "quality aggregate Semgrep branch mirrors the three-way job scope" \
  'if [ "$RUN_SOURCE_QUALITY" = "true" ] || [ "$RUN_REPO_QUALITY" = "true" ] || [ "$RUN_WORKFLOW_QUALITY" = "true" ]; then' \
  'require_success "SAST (Semgrep)" "$SEMGREP_SAST"' \
  'else' \
  'allow_success_or_skipped "SAST (Semgrep)" "$SEMGREP_SAST"' \
  'fi'

assert_named_job_step_contains_in_order "$QUALITY_WORKFLOW" "quality-required-checks" \
  "Check quality job results" \
  "quality aggregate lifecycle branch requires the lifecycle callsite gate when scoped" \
  'if [ "$RUN_LIFECYCLE_CALLSITES" = "true" ]; then' \
  'require_success "Lifecycle callsite registry" "$LIFECYCLE_CALLSITES"' \
  'else' \
  'allow_success_or_skipped "Lifecycle callsite registry" "$LIFECYCLE_CALLSITES"' \
  'fi'
for aggregate_lifecycle in \
  'RUN_LIFECYCLE_CALLSITES: ${{ needs.determine-scope.outputs.run_lifecycle_callsites }}' \
  'LIFECYCLE_CALLSITES: ${{ needs.static-analysis.outputs.lifecycle_callsites }}'; do
  assert_named_job_step_contains "$QUALITY_WORKFLOW" "quality-required-checks" \
    "Check quality job results" \
    "quality aggregate exposes $aggregate_lifecycle" \
    "$aggregate_lifecycle"
done
assert_named_job_contains "$QUALITY_WORKFLOW" "quality-required-checks" \
  "quality aggregate waits for packed static-analysis, policy-and-audit, and ci-classifier-tests" \
  "needs: [determine-scope, static-analysis, policy-and-audit, ci-classifier-tests]"
assert_named_job_contains "$QUALITY_WORKFLOW" "determine-scope" \
  "quality scope exposes lifecycle callsite flag" \
  'run_lifecycle_callsites: ${{ steps.classify.outputs.run_lifecycle_callsites }}'
assert_contains_in_order "$STATIC_ANALYSIS_RUNNER" \
  "lifecycle callsite gate runs for its own scanner scope with no dependency install" \
  'if [ "$RUN_LIFECYCLE_CALLSITES" = "true" ]; then' \
  'run-with-log.sh" "$DIAGNOSTIC_DIR/lifecycle-callsites.log"' \
  'npm run check:resource-ownership-contract'
assert_not_contains "$STATIC_ANALYSIS_RUNNER" \
  "static-analysis runner delegates lint install rather than running npm ci directly" \
  "npm ci"

quality_failure_diagnostic_steps=(
  "determine-scope|Upload quality scope diagnostics|Write quality scope diagnostic summary"
  "static-analysis|Upload static analysis diagnostics|Write static analysis diagnostic summary"
  "policy-and-audit|Upload policy & audit diagnostics|Write policy & audit diagnostic summary"
  "ci-classifier-tests|Upload CI classifier diagnostics|Write CI classifier diagnostic summary"
  "quality-required-checks|Upload quality required checks diagnostics|Write quality required checks diagnostic summary"
)

for quality_diagnostic in "${quality_failure_diagnostic_steps[@]}"; do
  IFS='|' read -r quality_job quality_step quality_summary_step <<< "$quality_diagnostic"
  assert_named_job_step_contains \
    "$QUALITY_WORKFLOW" \
    "$quality_job" \
    "$quality_step" \
    "quality $quality_job uploads verbose diagnostics only on failure" \
    "if: failure()"
  assert_named_job_step_not_contains \
    "$QUALITY_WORKFLOW" \
    "$quality_job" \
    "$quality_step" \
    "quality $quality_job does not upload verbose diagnostics on success" \
    "if: always()"
  assert_named_job_step_contains \
    "$QUALITY_WORKFLOW" \
    "$quality_job" \
    "$quality_summary_step" \
    "quality $quality_job retains its always-visible diagnostic summary" \
    "if: always()"
done

assert_occurrence_count "$QUALITY_WORKFLOW" \
  "quality has exactly five verbose diagnostic artifact names" \
  "name: ci-diagnostics-quality-" \
  5

for quality_evidence in \
  "ci-performance-report|Upload CI performance report"; do
  quality_job="${quality_evidence%%|*}"
  quality_step="${quality_evidence#*|}"
  assert_named_job_step_contains \
    "$QUALITY_WORKFLOW" \
    "$quality_job" \
    "$quality_step" \
    "quality $quality_job retains compact evidence on every outcome" \
    "if: always()"
done

assert_jobs_use_node24_runners \
  "$QUALITY_WORKFLOW" \
  "quality jobs select Node 24-capable runners" \
  6

# Cache efficiency regressions (Lever #4):
# - setup-server-deps keys workspace-node-modules-v4 on .nvmrc + package-lock.json
#   only (no prefix restore-keys) and verifies manifest sync + post-install stamp
#   fail-closed via check-workspace-dep-sync.mjs.
# - architecture.yml runs on ubuntu-22.04, cleans stale node_modules before cache
#   restore, consumes workspace-node-modules-v4 read-only, and caches
#   docs-site-node-modules-v1 using deep copies (never hardlinks).
# - full-llm-egress-proxy-tests restores workspace-node-modules-v4 and
#   llm-egress-proxy-node-modules-v1 via the cache wrapper with stamp checks.
SETUP_SERVER_DEPS_ACTION="$REPO_ROOT/.github/actions/setup-server-deps/action.yml"
assert_contains_in_order "$SETUP_SERVER_DEPS_ACTION" \
  "setup-server-deps keys workspace and Prisma caches on lockfile/schema without script-only package.json churn" \
  "workspace-node-modules-v4-node-\${{ hashFiles('.nvmrc') }}-\${{ hashFiles('package-lock.json') }}" \
  "server-prisma-v4-\${{ hashFiles('server/prisma/schema.prisma', 'package-lock.json') }}"
assert_not_contains "$SETUP_SERVER_DEPS_ACTION" \
  "setup-server-deps omits wasted prefix restore-keys on exact node_modules/prisma caches" \
  "restore-keys:"
assert_contains_in_order "$REPO_ROOT/scripts/ci/setup-server-dependencies.sh" \
  "setup-server-dependencies verifies manifest sync stamp and invalidates both caches fail-closed" \
  'check-workspace-dep-sync.mjs" --require-stamp' \
  'SERVER_NODE_MODULES_CACHE_HIT=false' \
  'SERVER_PRISMA_CACHE_HIT=false' \
  'check-workspace-dep-sync.mjs" --write-stamp'
assert_contains_in_order "$ARCHITECTURE_WORKFLOW" \
  "architecture aligns runner image, clears stale node_modules, and restores caches via repository wrapper" \
  "runs-on: ubuntu-22.04" \
  "Clear stale node_modules before cache restore" \
  "git clean -fdx -- node_modules server/node_modules gateway/node_modules docs/site/node_modules" \
  "Restore workspace node_modules cache" \
  "uses: ./.github/actions/cache" \
  "workspace-node-modules-v4-node-\${{ hashFiles('.nvmrc') }}-\${{ hashFiles('package-lock.json') }}" \
  "Restore docs-site node_modules cache" \
  "uses: ./.github/actions/cache" \
  "path: docs/site/node_modules" \
  "docs-site-node-modules-v1-node-\${{ hashFiles('.nvmrc') }}-\${{ hashFiles('docs/site/package-lock.json') }}"
assert_not_contains "$ARCHITECTURE_SUBJECT" \
  "architecture subject never hardlinks cached node_modules into isolated workspace" \
  "cp -al"
assert_contains_in_order "$ARCHITECTURE_SUBJECT" \
  "architecture subject verifies manifest stamps on cache hit and writes stamp before staging docs cache" \
  'check-workspace-dep-sync.mjs" --require-stamp' \
  'check-workspace-dep-sync.mjs" --write-stamp'
assert_contains_in_order "$TEST_WORKFLOW" \
  "full-fast-checks caches workspace via setup-server-deps and proxy node_modules via repository wrapper with stamp checks" \
  "full-fast-checks:" \
  "uses: ./.github/actions/setup-server-deps" \
  "Restore LLM egress proxy node_modules cache" \
  "uses: ./.github/actions/cache" \
  "llm-egress-proxy-node-modules-v1-node-\${{ hashFiles('.nvmrc') }}-\${{ hashFiles('llm-egress-proxy/package-lock.json') }}" \
  "node scripts/ci/check-workspace-dep-sync.mjs --require-stamp llm-egress-proxy" \
  "node scripts/ci/check-workspace-dep-sync.mjs --write-stamp llm-egress-proxy"
assert_contains_in_order "$QUALITY_WORKFLOW" \
  "quality ci-classifier-tests raises parallel suite workers to 10 explicitly" \
  "SANCTUARY_PARALLEL_SUITES_JOBS=10 scripts/ci/run-parallel-suites.sh"

assert_jobs_use_node24_runners \
  "$REPO_ROOT/.github/workflows/test.yml" \
  "test jobs select Node 24-capable runners" \
  11

assert_runner_parser_rejects_post_comment_drift
assert_cache_calls_use_wrapper
assert_no_unsupported_workflow_permissions

for workflow_path in \
  "$REPO_ROOT"/.github/workflows/*.yml \
  "$REPO_ROOT"/.github/workflows/*.yaml; do
  [ -e "$workflow_path" ] || continue
  workflow="${workflow_path##*/}"
  assert_occurrence_count \
    "$workflow_path" \
    "$workflow configures Git's initial branch once" \
    "GIT_CONFIG_KEY_0: init.defaultBranch" \
    1
  assert_not_contains \
    "$workflow_path" \
    "$workflow no longer wires the retired LAN log sink" \
    "SANCTUARY_CI_LOG_SINK_"
  assert_not_contains \
    "$workflow_path" \
    "$workflow no longer calls the retired LAN log publisher" \
    "publish-failed-logs.sh"
done

# --- summary ----------------------------------------------------------------
echo
echo "===================="
echo "Total:  $((PASS + FAIL))"
echo "Passed: $PASS"
echo "Failed: $FAIL"
# ------------------------------------------------------- interpreter-fed blocks
# A multi-command script piped into a bare `bash` on stdin cannot fail: bash
# reading from stdin without -e does not abort on a failing command, so the
# step's exit status is only the LAST command's.
#
# install-test.yml did exactly that with fifteen test scripts, so fourteen of
# them were structurally unable to fail CI. PR #832 shipped a broken
# classify-install-scope.sh green because install-scope.test.sh ran at position
# 11, failed, and was discarded -- and that bug then cost v0.8.64 four extra
# release candidates.
#
# This guard is deliberately in the same commit as the fix. It is itself one of
# the fifteen suites that could not fail, so shipping it earlier would have
# landed it blind.
#
# A heredoc is acceptable when the interpreter carries -e, or the body sets it,
# or the line explicitly ends in `|| true` (the four container-log dumps are
# deliberately tolerant).
# A curl that saves a file and does not read the HTTP status itself must fail
# on an HTTP error and retry transient ones. Without both, a GitHub 504 page
# was saved as a release archive and failed later as "not in gzip format"
# (run 23026). Calls that pass -w/--write-out handle the status (and their own
# retries, or must not retry a mutating request), so they are out of scope.
list_unretried_curl_downloads() {
  local root="$1"
  local file

  while IFS= read -r file; do
    awk -v f="$file" '
      { line = $0 }
      cont != "" { line = cont " " line }
      /\\[[:space:]]*$/ { sub(/\\[[:space:]]*$/, "", line); cont = line; next }
      { cont = "" }
      {
        n = split(line, parts, /;|&&|\|\|?/)
        for (i = 1; i <= n; i++) {
          seg = " " parts[i] " "
          if (seg !~ /[^[:alnum:]_-]curl[[:space:]]/) continue
          if (seg !~ /[[:space:]](-[[:alpha:]]*o|--output)[[:space:]]/) continue
          if (seg ~ /[[:space:]](-w|--write-out)[[:space:]]/) continue
          if (seg ~ /[[:space:]](-o|--output)[[:space:]]+(-|\/dev\/null)[[:space:]]/) continue
          if (seg ~ /[[:space:]](--fail|-[[:alpha:]]*f[[:alpha:]]*)[[:space:]]/ && seg ~ /[[:space:]]--retry[[:space:]]/) continue
          gsub(/[[:space:]]+/, " ", seg)
          print f ":" NR ":" substr(seg, 1, 160)
        }
      }' "$root/$file"
  done < <(git -C "$root" ls-files -- .github scripts config '*Dockerfile*' |
    grep -vE '(^|/)tests?/|\.(md|json|ts|mjs|cjs|js)$')
}

# curl gained --retry-all-errors in 7.71. bootstrap-node.sh also runs in the
# act-ubuntu image, whose older curl rejects it ("option --retry-all-errors:
# is unknown", job 285529), and the image Dockerfiles build on bases this repo
# does not control. Plain --retry already covers timeouts and HTTP 5xx.
list_retry_all_errors_outside_act_ubuntu_node() {
  local root="$1"

  git -C "$root" grep -n -e '--retry-all-errors' -- \
    scripts/ci/bootstrap-node.sh scripts/ci/vendor scripts/bitcoin-core-docker \
    scripts/quality.sh config/ledger-emulator scripts/ci/images/go-runner.Dockerfile || true
}

check_curl_downloads_retry() {
  local label="release and toolchain downloads fail on HTTP errors and retry"
  local offenders fixture

  fixture="$(mktemp -d)"
  git -C "$fixture" init -q
  mkdir -p "$fixture/scripts"
  printf '%s\n' 'curl -sSL \' '  -o /tmp/tool.tar.gz "https://example.invalid/tool.tar.gz"' > "$fixture/scripts/bad.sh"
  printf '%s\n' 'curl -fsSL --retry 3 -o /tmp/a.tgz "$u"; curl -sS -o "$out" -w "%{http_code}" -X POST "$api"' > "$fixture/scripts/good.sh"
  git -C "$fixture" add scripts
  offenders="$(list_unretried_curl_downloads "$fixture")"
  rm -rf "$fixture"
  if [ "$offenders" != "scripts/bad.sh:2: curl -sSL -o /tmp/tool.tar.gz \"https://example.invalid/tool.tar.gz\" " ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: scanner fixture mismatch: $offenders")
    echo "FAIL: $label (scanner fixture)" >&2
    return
  fi

  offenders="$(list_unretried_curl_downloads "$REPO_ROOT"; list_retry_all_errors_outside_act_ubuntu_node "$REPO_ROOT")"
  if [ -z "$offenders" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: $(tr '\n' ';' <<< "$offenders")")
    echo "FAIL: $label" >&2
  fi
}

check_interpreter_heredocs() {
  local label="no workflow pipes an unguarded multi-command script into bash"
  local offenders=""
  local wf line lineno interp term body guarded

  for wf in "$REPO_ROOT"/.github/workflows/*.yml; do
    [ -f "$wf" ] || continue
    lineno=0
    while IFS= read -r line; do
      lineno=$((lineno + 1))
      case "$line" in
        *"bash <<'"*|*"sh <<'"*|*'bash <<"'*) ;;
        *) continue ;;
      esac
      case "$line" in *"|| true") continue ;; esac
      term="$(printf '%s
' "$line" | sed -E "s/.*<<'?([A-Za-z_][A-Za-z0-9_]*)'?.*/\1/")"
      [ -n "$term" ] || continue
      body="$(awk -v start="$lineno" -v term="$term" \
        'NR > start { if ($0 ~ "^[[:space:]]*"term"[[:space:]]*$") exit; print }' "$wf")"
      guarded=no
      grep -Eq '^[[:space:]]*set -[a-z]*e' <<<"$body" && guarded=yes
      [ "$guarded" = yes ] || offenders="${offenders} $(basename "$wf"):${lineno}"
    done < "$wf"
  done

  if [ -n "$offenders" ]; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: unguarded heredoc(s):${offenders}")
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: $label"
  fi
}

# `server` has no `pretest:run:ci` hook, so every `npm run test:run:ci` call site
# must build @sanctuary/shared and generate the Prisma client itself, in an
# earlier step of the same job. Either the setup-server-deps composite does both,
# or the job runs the shared build and `prisma generate` explicitly. Without this
# the hook's removal is guarded only by review: a new call site in a job that
# skips the setup would resolve `@sanctuary/shared/*` against a stale or absent
# shared/dist, or fail on a missing Prisma client, at runtime.
test_run_ci_preparation_offenders_under() {
  local workflows_dir="$1"

  node "$REPO_ROOT/tests/ci/lib/test-run-ci-preparation.mjs" "$workflows_dir"
}

assert_test_run_ci_guard_fixtures() {
  local label="test:run:ci preparation guard rejects late, commented, and yaml omissions"
  local fixture_dir="$REPO_ROOT/tests/ci/fixtures/server-preparation"
  local actual expected

  if ! actual="$(test_run_ci_preparation_offenders_under "$fixture_dir")"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: fixture parser failed")
    echo "FAIL: $label" >&2
    return
  fi
  expected="server-preparation.yaml:setup-after-test (composite=0 shared=0 prisma=0)
server-preparation.yaml:comment-only-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:quoted-hash-test (composite=0 shared=0 prisma=0)
server-preparation.yaml:folded-test-command (composite=0 shared=0 prisma=0)
server-preparation.yaml:shell-continued-test-command (composite=0 shared=0 prisma=0)
server-preparation.yaml:echo-composite-decoy (composite=0 shared=0 prisma=0)
server-preparation.yaml:printf-explicit-decoys (composite=0 shared=0 prisma=0)
server-preparation.yaml:conditional-false-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:mismatched-condition-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:matching-always-conditions (composite=0 shared=0 prisma=0)
server-preparation.yaml:unconditional-setup-conditional-test (composite=0 shared=0 prisma=0)
server-preparation.yaml:remote-action-decoy (composite=0 shared=0 prisma=0)
server-preparation.yaml:conditional-shell-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:heredoc-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:failure-masked-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:nonblocking-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:custom-shell-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:inherited-shell-setup (composite=0 shared=0 prisma=0)
server-preparation.yaml:unprepared-yaml (composite=0 shared=0 prisma=0)
workflow-default-shell.yaml:workflow-default-shell-setup (composite=0 shared=0 prisma=0)"

  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: expected [$expected], found [$actual]")
    echo "FAIL: $label" >&2
  fi
}

assert_test_run_ci_guard_fails_on_invalid_yaml() {
  local label="test:run:ci preparation guard propagates YAML parser failures"
  local fixture_dir="$REPO_ROOT/tests/ci/fixtures/server-preparation-invalid"

  if test_run_ci_preparation_offenders_under "$fixture_dir" >/dev/null 2>&1; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: malformed YAML unexpectedly passed")
    echo "FAIL: $label" >&2
  else
    PASS=$((PASS + 1))
    echo "PASS: $label"
  fi
}

assert_test_run_ci_jobs_prepare_server() {
  local label="every test:run:ci job builds shared and generates Prisma first"
  local output
  local offenders=()

  if ! output="$(test_run_ci_preparation_offenders_under "$REPO_ROOT/.github/workflows")"; then
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: workflow parser failed")
    echo "FAIL: $label" >&2
    return
  fi
  if [ -n "$output" ]; then
    mapfile -t offenders <<< "$output"
  fi

  if [ "${#offenders[@]}" -eq 0 ]; then
    PASS=$((PASS + 1))
    echo "PASS: $label"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$label: ${offenders[*]}")
    echo "FAIL: $label" >&2
  fi
}

assert_test_run_ci_guard_fixtures
assert_test_run_ci_guard_fails_on_invalid_yaml
assert_test_run_ci_jobs_prepare_server

if bash "$SCRIPT_DIR/podman-socket-canary-composition.test.sh"; then
  PASS=$((PASS + 1))
  echo "PASS: Podman socket canary uses receipt-bound cleanup"
else
  FAIL=$((FAIL + 1))
  FAILURES+=("Podman socket canary lifecycle composition failed")
  echo "FAIL: Podman socket canary lifecycle composition" >&2
fi

check_interpreter_heredocs
check_curl_downloads_retry

if [ "$FAIL" -gt 0 ]; then
  echo
  echo "Failures:" >&2
  for f in "${FAILURES[@]}"; do
    echo "  - $f" >&2
  done
  exit 1
fi
