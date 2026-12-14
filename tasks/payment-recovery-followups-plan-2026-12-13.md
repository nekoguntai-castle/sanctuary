# Plan: payment-recovery follow-ups (from the 2026-12-13 review)

Source: `reports/codex-wallet-recovery-review-2026-12-13.md`. Base: `main` at `97a0168c5`.
Status: approved 2026-12-13 (per-subject pins with the additive check). In progress via implement-merge run `implement-merge-20261213-payment-recovery-followups`.

Delivery: two delivery groups, merged one at a time (rebase only the next PR, per the serial-merge rule). Group 1 is PR A alone: it changes a release gate, so it is reviewed and validated by the replay lanes on its own (risk boundary). Group 2 combines PR B and PR C in one PR: they are compatible backend changes and one PR means one CI cycle. Each phase is tests-first, and each PR runs the full local gates from CLAUDE.md before pushing (backend `tsc` + `typecheck:tests` + `vitest run --coverage tests/unit`, frontend typechecks + `test:run`, `arch:check` in the primary checkout, lizard, large-file gate).

Non-goals: no change to broadcast, signing or reconciliation behaviour; no new migration; no change to the outbox table.

## PR A — let the replay gate accept additive migrations (unblocks RC validation)

Problem: `scripts/perf/wallet-sync-persistence-manifest.json` has one `migrationTreeSha256` that must match the checkout, the candidate image and the immutable RC10 image. Any new migration makes that impossible. Scheduled Release Candidate Validation has been red on `main` since run 26904.

Why the single pin exists: RC10 is the negative control. The seal proves both subjects ran a known schema, so RC10's expected failure is attributable to code. Each subject already runs `prisma migrate deploy` from its own image into its own database, so the two schemas do not need to be identical; the candidate's only needs to extend RC10's.

Decision needed (recommended: yes): replace the single pin with per-subject pins plus an additive check. The alternative is reverting the migration and storing outbox rows in an existing table, which I do not recommend: the outbox table is the right design and no existing table fits it.

Steps:

1. Tests first, in `tests/ci/wallet-sync-persistence-replay-controller.test.mjs`:
   - the manifest's candidate pin equals the digest of `server/prisma/migrations` in the checkout (this is the PR-time check that was missing; a migration PR without a re-seal now fails in PR CI instead of on the nightly schedule);
   - the checkout's tree restricted to RC10's file list hashes to the RC10 pin;
   - a modified or deleted RC10-era migration is rejected; an added one is accepted.
2. Manifest: add `rc10MigrationTreeSha256` = `6bb7b3e2…fd2` (today's value, never changes); set `migrationTreeSha256` = `adb45e94…cbe` (current tree).
3. `wallet-sync-high-fanout-replay.mjs`: export `migrationDigest`; compare the checkout and the RC11 image to `migrationTreeSha256`, the RC10 image to `rc10MigrationTreeSha256`; add the additive check using RC10's file list from `git ls-tree -r <RC10_REVISION> server/prisma/migrations` (the script already reads that revision from git). Keep the two existing error strings and add "Candidate migrations do not extend the RC10 tree".
4. Confirm the classifier runs the controller test when only `server/prisma/migrations/**` changes; add the path to `scripts/ci/classify-files-lib.sh` and its tests if it does not.
5. Docs: `docs/reference/release-gates.md` (wallet-sync persistence row) gets the re-seal rule: a migration PR updates `migrationTreeSha256` in the same PR; RC10-era migrations are frozen.
6. Check before pushing: whether the manifest hash is baked into anything else (`fixtureDefinitionSha256`, the driver, `check-workflow-composition.test.sh`); run all `tests/ci/*.test.sh`.

Acceptance: the live-shape and maximum-shape replay lanes pass on the PR head. The lane's PR path filter may not include `scripts/perf/**`; if it does not run on the PR, dispatch Release Candidate Validation on the branch, and in any case confirm the first scheduled run on `main` after merge is green.

Risk: this loosens a release gate. The additive check and the PR-time test are what keep it honest, so they are not optional.

## PR B — outbox hardening

No schema change; the existing columns are enough.

1. Own job. Move `drainBroadcastAlerts()` out of `reconcile:signing-intent-broadcasts` into a new maintenance job (`notifications:drain-broadcast-alerts`, every minute, same lock pattern as its neighbours in `worker/jobs/maintenanceJobs.ts` and `worker/recurringSchedules.ts`). A reconciliation failure then no longer skips the drain, and a drain failure no longer reruns reconciliation. Update the job-registry tests and `docs/reference/wallet-capabilities.md`.
2. Count a crashed lease as a failure. At the start of a drain, a repository function releases rows whose lease expired with a token still set: increment `failures`, clear the token, and set `availableAt` to null when the cap is reached. A row that kills the worker every time then backs off and exhausts instead of retrying every two minutes forever. Cover with a PostgreSQL integration test next to `payjoinBroadcastPersistence.integration.test.ts` (register it in `scripts/ci/backend-integration-groups.sh`).
3. Make exhausted rows visible. Add a count of exhausted rows (`availableAt IS NULL`) to an existing surface, preferably the support package's notification collector, so it is not only a single log line. Keep the rows; do not auto-delete.
4. Malformed accepted intents: keep the throw-and-defer behaviour, but log at error once and at debug on later passes (the row cannot heal itself, and it currently logs an error every minute).

Acceptance: unit coverage stays at 100% for `tests/unit`; the new integration test proves expiry → failure count → exhaustion; a forced reconciliation error in a test still drains alerts.

## PR C — cleanup

1. Remove the `accounting` field from the `transaction:sent` event. Nothing reads it, and it makes `server/src/events/types.ts` import from a service module. Delete `broadcastAccounting()` and its test expectations; keep `broadcastDebit()`, which `persistTransaction.ts` uses. Keep the corrected `recipients` list. Regenerate `docs/architecture/generated`.
2. Payjoin receive leftovers. Remove what has no caller and no future contract: `utxoRepository.countEligibility` and its test, the `PayjoinUriResponse` OpenAPI schema, and the `payjoin.publicUrl` config key with `PAYJOIN_PUBLIC_URL` (check `install.sh`, compose files and docs for references first). Keep `generateBip21Uri` (BIP21 vector tests depend on it) and the frontend's gated Payjoin-URI branch, with a one-line comment that both are held for receiver support. In the legacy URI route, return 503 straight after the access check and drop the address-safety call.
3. Stalled drafts. No new action: releasing UTXO locks while a payment's outcome is unknown is the wrong default. Document the actual exit in `docs/reference/wallet-capabilities.md`: lookups continue without resending, and the draft and its locks are removed when the draft expires. Verify that claim against `draftRepository.deleteExpired` with a test before writing it down.

Acceptance: no behaviour change visible to the UI or API other than the removed event field and the removed OpenAPI schema; server cycle baseline stays empty; e2e mock maps untouched (no endpoint added or removed).

## Delivery record

- PR A merged as #1576 (`7ab48dba9`) on 2026-12-13. Both replay lanes passed on the PR head.
- PR B and PR C ship together in one pull request.
- Differences from the text above, decided during implementation:
  - B3: exhausted alerts are surfaced in three places instead of one: a new `broadcastAlerts` support-package collector, the `sanctuary_broadcast_alerts_exhausted` gauge, and an error log when an abandoned lease exhausts an alert.
  - B2: the integration case was added to `payjoinBroadcastPersistence.integration.test.ts`, which is already registered, instead of a new file.
  - C2: `payjoin.publicUrl` and `PAYJOIN_PUBLIC_URL` stay. Setup, the Tor compose file, the deployment-state manifest and install tests all name the variable, and it is the only configuration receiver support would need.
  - C2: the legacy URI route keeps its address-safety check. Existing tests rely on it returning 403 before 503 for wallets that must not display an address.
  - C3: not done. The claim that an expired draft with a stalled payment is removed with its locks was not verified by a test, so nothing was written to the docs.

## Order and effort

| PR | Why this order | Rough size |
| --- | --- | --- |
| A | RC validation is red; blocks any release | small code, careful tests |
| B | Reliability of the new outbox | medium |
| C | Cleanup, no urgency | small |

After A merges, update the "no new Prisma migrations" memory note: migrations become allowed with a same-PR re-seal.
