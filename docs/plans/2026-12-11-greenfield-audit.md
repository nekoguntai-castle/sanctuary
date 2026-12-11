# Sanctuary product and architecture audit

11 December 2026 · Forgejo main `00a8fa34706e66dec1a77b472b1c2d3d2e2e5a09` · Proposed decisions | [Implementation and validation tracker](2026-12-11-recovery-tracker.md)

## Decision

Build around two questions the operator must be able to answer after closing the browser or restarting the server. **What exactly did I ask someone to pay? What happened to the payment I signed?** Make each answer a durable or reproducible product object. Give the QR code, review screen, activity feed, event consumers and recovery worker the same facts.

Start with two small corrections to Receive and sent events. Then build a new payment read model alongside the existing signing intent. Retain the current writer while measuring parity. A full replacement would require proving hardware interoperability, handling in-flight approvals and restoring old databases before delivering either correction. There is no evidence here that a particular author deliberately caused the findings.

This is a targeted source audit. It covers Receive, transaction reporting, selected send and recovery paths, module boundaries and local checks. It does not certify signing, consensus behavior, deployments or the entire repository.

## Findings in order of action

### 1. Optional Payjoin Receive promises a result the server cannot deliver

**Confirmed, high priority when configured.** [The default is off](../../server/src/config/features.ts#L49). With the flag and public URL set, [status](../../server/src/api/payjoin.ts#L148) satisfies [the browser check](../../src/components/WalletDetail/modals/receiveModalData.ts#L56). The server issues a payment URI, yet [the receiver](../../server/src/services/payjoin/receiver.ts#L125) cannot sign a receiver input and returns unavailable for a valid original. A successful QR generation proves only that an endpoint was encoded. Sender negotiation is a separate feature.

There is a second, independent failure. [The hook](../../src/components/WalletDetail/modals/useReceiveModalState.ts#L98) clears the URI on error and re-enables copying. [The value box](../../src/components/WalletDetail/modals/ReceiveValueBox.tsx#L29) labels by toggle state. Running the actual helpers with a null URI and the toggle on returned a plain address labeled “BIP21 URI (with Payjoin)” with enhanced-privacy help. The amount disappears too. [A regression test](../../tests/components/WalletDetail/modals/ReceiveModal.readiness.test.tsx#L117) explicitly preserves the plain-address fallback.

**Ship first.** Split send and receive capability. Return an explicit unsupported reason for receiving, suppress new receiver URIs and eligibility claims, and keep existing links returning the documented unavailable response. Preserve sender attempts and release of parked originals. Old servers without an explicit receive capability should default to unavailable in new clients. For old clients, prevent the legacy status pair from advertising receive support after checking all consumers. Keep ordinary receiving available.

Model the displayed request as one of plain address, standard payment URI, preparing, ready Payjoin URI or error. Derive text, QR, copy, amount and help from the same value. Require an explicit switch to ordinary payment after failure. Preserve the amount in a standard URI or clearly show that it will be omitted. Replace [floating point rounding](../../src/components/WalletDetail/modals/receiveModalData.ts#L60) with exact decimal parsing and reject sub-satoshi precision. Do not add server-held signing keys to complete this feature.

### 2. Sent events lose the recipient breakdown

**Confirmed data defect.** [Spend derivation](../../server/src/services/bitcoin/signingIntent/intentSpend.ts#L52) produces all external outputs and a separate net spend. [The route](../../server/src/api/transactions/broadcasting.ts#L154) picks the first recipient for display. [The emitter call](../../server/src/services/bitcoin/transactions/broadcasting.ts#L543) builds a one-element recipient array with the aggregate amount. [The bus](../../server/src/services/event/transactionEvents.ts#L17) forwards it. For payments of 1,000 to A and 2,000 to B, the event says A received 3,000. An isolated emitter probe confirmed the single-entry payload. This concerns event metadata. No change to signed outputs was observed. The cache listener uses wallet ID only, so visible impact depends on the consumer.

**Fix at the projection boundary.** Keep output index, destination, amount and ownership per output. Derive recipient entries from positive external outputs. Preserve repeated destinations. Separate external total, peer contribution, wallet spend, total network fee and wallet balance change. Never infer one recipient from an aggregate for legacy rows with missing outputs. Represent unavailable detail explicitly.

Also pin the amount convention. [Persistence](../../server/src/services/bitcoin/transactions/persistTransaction.ts#L165) includes the fee in ordinary sent debits. [WebSocket emission](../../server/src/services/event/transactionEvents.ts#L34) excludes it for sends. With 3,000 sent and a 100 fee those values are −3,100 and −3,000. Consolidation correctly emitted −100 in the probe. Both conventions can serve different views. Name and version the fields before consumers treat them as interchangeable. Verify fee attribution separately for peer-funded transactions.

### 3. Recovery and immediate completion have different side effects

**Confirmed path difference, user impact needs a fault test.** [Direct acceptance](../../server/src/services/bitcoin/transactions/broadcasting.ts#L493) can return pending reconciliation before event dispatch. [Reconciliation](../../server/src/services/bitcoin/signingIntent/broadcastReconciliation.ts#L34) persists and marks complete without the same explicit event and balance work. Another sync or notification path may repair the view. Measure it before claiming a missed alert. The [browser](../../src/hooks/send/useBroadcast.ts#L380) already warns on HTTP 202, but cache refresh and navigation share the broadcast catch block. A thrown presentation error can enter failure handling after acceptance.

**Test first.** Simulate acceptance followed by interrupted local writes, lost HTTP response, worker restart and a rejected cache refresh. Trace the final record, policy usage, locks, events, notification receipts and second browser. Give both paths a shared idempotent completion operation. Persist required delivery work in the same database transaction as the wallet record if tests show a gap. Reuse existing delivery deduplication where available. Separate UI refresh errors from payment outcomes.

### 4. The architecture rules expose a recurring ownership problem

The boundary scanner passed with **44 exceptions out of 45 allowed**, all direct API-to-repository imports in [the register](../../scripts/quality/architecture-boundary-exceptions.json). This is a concentration of exceptions, not 44 proven defects. The 591-line broadcast route owns draft resolution, metadata verification, approval checks, reservations, failure cleanup and audit. The transaction service communicates claim state back through [error tags](../../server/src/services/bitcoin/transactions/broadcasting.ts#L80). Changing retry behavior requires reasoning across both files.

Move the whole broadcast decision behind one application command. Keep authorization context explicit. Return typed outcomes with reservation disposition. Retain the existing lease checks, same-artifact retries and stalled lookup-only behavior. Let HTTP adapt the outcome. Allow purpose-built read queries where they simplify code. Avoid adding a forwarding service for each exception.

Separately, [two recorded import cycles](../../scripts/quality/server-cycle-baseline.json) are present in source. Descriptor and JSON importers call back into the orchestrator for network selection and transaction creation. Extract network resolution as a leaf and have parsers return an import plan to one transactional writer. Verify the same descriptor, network, device associations and rollback for both formats.

### 5. Release claims and developer checks disagree

[The PRD](../PRD.md) calls 0.8.7 production. [The README](../../README.md) describes experimental software and [the package](../../package.json) is 0.9.2. Mark the old PRD historical and publish one release capability matrix with prerequisites, unavailable states and evidence. Include [time-delay policy](../../server/src/services/vaultPolicy/policyEvaluationEngine.ts#L317), which blocks matching enforced spends outright. Preserve that behavior for existing policies and describe it accurately. A real timed hold requires its own decision and tests.

On Windows [the blocking I/O check](../../scripts/check-blocking-io.mjs#L54) compares native relative paths with slash-separated entries. All six reported files are already listed. Normalize separators before lookup and test both path styles plus a genuinely unlisted file. This result does not establish that all six exemptions are appropriate.

## Greenfield design

Assume self-hosted, watch-only operation, external signing, multiple users and intermittent connectivity. Optimize for understandable recovery and low operating cost. The first release would include import and verification, sync health, receive, coin selection, review, external signing, approvals where required, broadcast, activity and tested restore. Keep AI, optional gateways, advanced analytics and experimental protocols outside the required payment path.

| Owner | Owns | Contract |
| --- | --- | --- |
| Wallet registry | Network, descriptors, device associations, membership | Validated import plan and scoped wallet identity |
| Chain worker | Observations, reorg handling, sync checkpoint | Versioned balance and spendable snapshot with freshness |
| Payment application | Draft revision, immutable intent, approvals, reservations and attempts | Commands keyed by wallet, revision and intent digest. Changed spend requires renewed review |
| Signer adapters | Device and file exchange, local verification | Return a signed artifact tied to the reviewed intent |
| Completion and activity | Wallet postings, delivery receipts and activity projections | Repeatable completion keyed by wallet and transaction, with separate event kinds |
| Client | Editing, review, presentation and recovery navigation | Render server outcomes and independently verify signing facts. Reconnect by authorized operation ID |

Use a modular monolith with one transactional database, a separately restartable worker and a thin browser. Keep device code local. Use a durable work table for a fresh small deployment unless measured throughput requires a broker. During migration keep BullMQ and the [existing activity-driven sync contract](../adr/0004-wallet-sync-lifecycle.md). Queues deliver work. Database constraints decide ownership. Avoid a new distributed service per module or a replay-only ledger without a demonstrated need.

**Recovery UX.** Show the reviewed recipients, fee, wallet debit, latest evidence and next action on a persistent activity detail page. Distinguish awaiting signature, approval pending, submission uncertain, accepted with local updates pending, recorded, confirmed and stalled. Confirmation is a chain observation and can change after reorganization. On timeout reopen the same operation. Do not invite a new payment while the outcome is unresolved. Restore from backup must reconcile pending attempts before enabling resubmission.

## Execution and release gates

| Order | Deliverable and owner | Evidence required to ship |
| --- | --- | --- |
| 1 | Product + API + web — split Payjoin capabilities and correct Receive | Test flag off, URL absent/present, legacy client/server, generation failure, amount edit and stale response. Decode QR and compare to clipboard and visible text. Sender and release-original suites stay green |
| 2 | Backend — canonical output projection and versioned event contract | Assert A/B amounts, duplicate addresses, change, consolidation, replacement and peer contribution across persisted records, bus and socket. Preserve signed bytes and existing API compatibility |
| 3 | QA + backend — deterministic recovery fixture | Interrupt each boundary before and after network acceptance, DB commit and completion. Restart twice. Assert one economic posting, no duplicate usage, correct lock disposition and eventual activity convergence. Record delivery gaps |
| 4 | Backend + web — payment status read model and recovery UI | Compare read-only shadow results with fixtures and existing records. No unexplained amount or state divergence. Refresh, second session and failed cache refresh retain the correct outcome |
| 5 | Backend — extract command and unify completion | Run existing raw, PSBT, approval, retry, RBF, CPFP and Payjoin suites plus step 3. One active writer per intent. Verify stalled work only looks up the existing transaction |
| Parallel | Tooling + product — fix Windows check, retire stale claims and remove import cycles | Windows and Linux agree, negative fixture fails, release matrix matches runtime, both import cycles disappear without expanding exceptions |

**Cutover and rollback.** Add fields and readers first. Compare only pure projections in shadow mode. Never shadow-submit a transaction or send duplicate notifications. Canary the reader on isolated test wallets, then route new intents to one writer version while old intents drain under their original owner. Halt on unexplained debit differences, extra submissions, stranded holds or duplicate delivery. Roll back the reader independently. Preserve leases, pending records and compatible workers until drained. Rehearse restore and delayed reconciliation before removing old columns or handlers.

**Verification record.** Node 24.24.0 ran the architecture scan (2,444 files, 11,053 imports), API body validation and browser auth checks successfully. Blocking I/O exited 1 as described above. OpenAPI coverage and wallet-sync mutation checks could not load TypeScript in this checkout. Receive helpers ran directly. The event probe used extracted source with stubbed bus and WebSocket sinks. No installed workspace dependencies, full Vitest run, live node, hardware signer, database fault injection or browser session were used. The proposed gates remain work to do.
