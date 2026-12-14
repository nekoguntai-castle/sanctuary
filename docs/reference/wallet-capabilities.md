# Wallet capabilities and payment recovery

Sanctuary is experimental watch-only software. Use a test wallet to rehearse import, receiving, signing and recovery before relying on a deployment. Signatures come from an external device. Device support depends on the model, account, script type and enabled adapter.

| Task | Behavior | Verification in this repository |
| --- | --- | --- |
| Import | Preview the network, account and signer set. Creation rechecks devices and duplicates inside a transaction. | [Concurrent imports](https://github.com/nekoguntai-castle/sanctuary/blob/main/server/tests/integration/flows/walletImportConcurrency.integration.test.ts) |
| Receive | Use a verified unused address. Payjoin receiving is unavailable, including with a public URL configured. | [Receive readiness](../../tests/components/WalletDetail/modals/ReceiveModal.readiness.test.tsx) |
| Payjoin send | Eligible senders can negotiate with an external receiver when enabled. A proposal needs a second review and signature. | [Two-round tests](https://github.com/nekoguntai-castle/sanctuary/blob/main/server/tests/integration/flows/payjoinTwoRound.integration.test.ts) |
| Batch send | Policy checks include all external outputs. An event reports each paid output separately. | [Policy and retry tests](https://github.com/nekoguntai-castle/sanctuary/blob/main/server/tests/integration/api/broadcastRetryPolicyUsage.test.ts) |
| Time delay | Monitor mode reports a trigger. New enforced delays are rejected. A matching existing enforced delay blocks the payment outright. Waiting does not release it. | [Policy tests](https://github.com/nekoguntai-castle/sanctuary/blob/main/server/tests/unit/services/policyEvaluationEngine/evaluate.controls-timing.contracts.ts) |
| Interrupted send | Reopen the wallet to check unresolved submissions and wallet history. Recovery does not require loading the signed transaction into the browser again. | [Persistence and replay](https://github.com/nekoguntai-castle/sanctuary/blob/main/server/tests/integration/flows/payjoinBroadcastPersistence.integration.test.ts) |

## Draft and payment status

Signatures, approval and submission answer different questions. A signed draft needs any required approval and must still be current before it can be ready to broadcast. Once the server reports that submission has begun, the draft shows payment progress and hides Resume, signing and deletion controls. An interrupted submission can be checking, stalled or accepted. Recorded means the wallet has posted the payment locally. Confirmed means the wallet currently sees at least one confirmation. A chain reorganization can return a confirmed payment to recorded.

## After an interrupted send

1. Reopen the same wallet and check **Payment status pending**. Compare the transaction ID with your own node and the wallet activity list. Avoid sending another payment while the outcome is uncertain.
2. **Accepted** means the node accepted the transaction and local records are catching up. Confirmation is a separate chain event.
3. **Outcome uncertain** means Sanctuary has no conclusive answer yet. **Automatic retries stopped** means it continues checking for the existing transaction without automatically submitting it again.
4. **Refresh status** checks wallet records without submitting a transaction. **Accepted** shows when Sanctuary recorded acceptance. **Last attempt** may refer to a lookup or recovery attempt. Neither time establishes confirmation.
5. The panel shows 20 unresolved payments at a time, ordered by when their signing intents were created. Choose **Older payments** to continue or **Newest payments** to return to the start. Automatic refresh stays on the selected page. If the page empties, check wallet activity and your node for the outcome. A missing entry alone does not establish rejection.

The read-only wallet endpoint `GET /api/v1/wallets/{walletId}/broadcasts/unresolved` returns transaction IDs, status, available timestamps and an overflow flag. When more entries exist, pass the returned `nextCursor` as the `before` query parameter for the same wallet. Older servers can return an overflow flag without a cursor. It does not expose signing data, raw transactions or node errors. The panel refreshes while entries remain and checks again when the window regains focus. If a check fails, the wallet warns that status is unavailable or marks the last result as stale. Use the wallet records to verify payment history. A missing or repeated alert alone says nothing about how many payments were made.

## Broadcast alert recovery

For payments submitted through Sanctuary, the sender and each internal receiving wallet get separate notification records in the same database transaction as their new ledger entries. Replaying an existing entry does not create another alert. WebSocket updates remain live events. Transaction discovery during ordinary wallet sync uses its existing notification path.

The maintenance worker checks for pending alerts every minute in its own job, `notifications:drain-broadcast-alerts`, so a failing payment reconciliation pass does not hold alerts back. Each pass reads up to 50 due entries and handles five at a time. A two-minute lease allows recovery if the process exits. A lease that expires without being settled counts as one failed handoff, so an alert that keeps interrupting its worker also reaches the retry limit. Acknowledgement checks the current lease so a late worker cannot delete a newer claim. The normal path hands off to the existing queue using a stable wallet and transaction job ID. The queue then owns delivery retries. When Redis is unavailable before enqueue, the worker can deliver inline. If the result of enqueue is uncertain, it retries the same job ID.

This provides recoverable handoff. A provider may have accepted an alert before a crash or timeout, so a duplicate remains possible. Partial inline success ends automatic retries to avoid repeating successful channels. After 12 failed handoffs with exponential backoff capped at one hour, the database retains the entry with a null availableAt and logs **Broadcast alert handoff exhausted**. The same message is logged for an entry whose worker stopped on its last attempt. The worker process reports the number of retained entries in the `sanctuary_broadcast_alerts_exhausted` metric; the API process always reports zero for it. The support package lists pending and exhausted counts under `broadcastAlerts`. Check notification settings, worker health, Redis and provider logs before considering a replay. Never rebroadcast a payment to fix an alert.

Apply the additive migration before upgrading application and worker processes. Existing history is not backfilled. Older processes can run with the extra table but do not drain it. An application backup excludes these operational alerts so restoring a wallet cannot replay historical messages. A full database snapshot can restore pending leases and should be reviewed before workers resume.
