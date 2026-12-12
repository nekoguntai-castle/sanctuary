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

## After an interrupted send

1. Reopen the same wallet and check **Payment status pending**. Compare the transaction ID with your own node and the wallet activity list. Avoid sending another payment while the outcome is uncertain.
2. **Accepted** means the node accepted the transaction and local records are catching up. Confirmation is a separate chain event.
3. **Outcome uncertain** means Sanctuary has no conclusive answer yet. **Automatic retries stopped** means it continues checking for the existing transaction without automatically submitting it again.
4. The panel lists up to 20 recent unresolved submissions. A missing entry alone does not establish rejection. Check the transaction history and your node before deciding what to do next.

The read-only wallet endpoint `GET /api/v1/wallets/{walletId}/broadcasts/unresolved` returns transaction IDs, status and an overflow flag. It does not expose signing data, raw transactions or node errors. The panel refreshes while entries remain and checks again when the window regains focus. If a check fails, the wallet warns that status is unavailable or marks the last result as stale. A delivery failure can still interrupt a push notification, so use the wallet records to verify payment history.
