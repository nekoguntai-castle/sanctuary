-- 1. Dedicated single-use TOTP replay-protection markers (replaces synthetic revoked_tokens rows)
CREATE TABLE "consumed_totp_steps" (
    "userId" TEXT NOT NULL,
    "timeStep" INTEGER NOT NULL,
    "consumedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "consumed_totp_steps_pkey" PRIMARY KEY ("userId", "timeStep"),
    CONSTRAINT "consumed_totp_steps_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "consumed_totp_steps_expiresAt_idx"
    ON "consumed_totp_steps"("expiresAt");

INSERT INTO "consumed_totp_steps" ("userId", "timeStep", "consumedAt", "expiresAt")
SELECT
    "userId",
    split_part("jti", ':', 3)::INTEGER,
    "revokedAt",
    "expiresAt"
FROM "revoked_tokens"
WHERE "reason" = 'totp-step-consumed'
  AND "userId" IS NOT NULL
  AND "expiresAt" > CURRENT_TIMESTAMP
  AND split_part("jti", ':', 3) ~ '^[0-9]+$'
ON CONFLICT ("userId", "timeStep") DO NOTHING;

DELETE FROM "revoked_tokens"
WHERE "reason" = 'totp-step-consumed';

-- 2. Explicit webhook endpoint identity version and structured delivery retirement reason
ALTER TABLE "webhook_endpoints"
    ADD COLUMN "identityVersion" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "webhook_endpoints"
    ADD CONSTRAINT "webhook_endpoints_identity_version_check"
        CHECK ("identityVersion" >= 1);

ALTER TABLE "webhook_deliveries"
    ADD COLUMN "endpointIdentityVersion" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "retiredReason" TEXT;

UPDATE "webhook_deliveries"
SET "retiredReason" = 'endpoint_identity_changed'
WHERE "status" = 'dead'
  AND "lastError" = 'Endpoint destination or signing secret changed before this delivery completed';

UPDATE "webhook_deliveries"
SET "retiredReason" = 'backup_restore'
WHERE "status" = 'dead'
  AND "lastError" = 'Delivery disabled after backup restore; replay manually after reviewing the endpoint.';

ALTER TABLE "webhook_deliveries"
    ADD CONSTRAINT "webhook_deliveries_endpoint_identity_version_check"
        CHECK ("endpointIdentityVersion" >= 1),
    ADD CONSTRAINT "webhook_deliveries_retired_reason_check"
        CHECK ("retiredReason" IS NULL OR "retiredReason" IN ('endpoint_identity_changed', 'backup_restore'));

-- 3. Explicit Payjoin lineage/disclosure/parking and broadcast hold reason on signing intents
ALTER TABLE "transaction_signing_intents"
    ADD COLUMN "parentIntentId" TEXT,
    ADD COLUMN "payjoinDisclosedAt" TIMESTAMP(3),
    ADD COLUMN "payjoinParkedAt" TIMESTAMP(3),
    ADD COLUMN "broadcastHoldReason" TEXT;

UPDATE "transaction_signing_intents" AS replacement
SET "parentIntentId" = original."id"
FROM "transaction_signing_intents" AS original
WHERE replacement."source" = 'payjoin'
  AND original."supersededById" = replacement."id"
  AND replacement."parentIntentId" IS NULL;

UPDATE "transaction_signing_intents"
SET "parentIntentId" = COALESCE("parentIntentId", "supersededById"),
    "payjoinParkedAt" = CURRENT_TIMESTAMP,
    "supersededById" = NULL
WHERE "source" = 'payjoin'
  AND "supersededById" IS NOT NULL;

UPDATE "transaction_signing_intents"
SET "broadcastHoldReason" = CASE
    WHEN "broadcastLastError" = 'CPFP parent confirmed; child withheld' THEN 'withheld'
    ELSE 'stalled'
END
WHERE "broadcastState" = 'unknown'
  AND "broadcastAttemptCount" >= 60;

CREATE INDEX "transaction_signing_intents_walletId_parentIntentId_idx"
    ON "transaction_signing_intents"("walletId", "parentIntentId");

ALTER TABLE "transaction_signing_intents"
    ADD CONSTRAINT "transaction_signing_intents_broadcast_hold_reason_check"
        CHECK (
            "broadcastHoldReason" IS NULL
            OR ("broadcastState" = 'unknown' AND "broadcastHoldReason" IN ('stalled', 'withheld'))
        );

-- 4. Explicit BroadcastNotification lifecycle state and lease expiry
ALTER TABLE "broadcast_notifications"
    ADD COLUMN "state" TEXT NOT NULL DEFAULT 'due',
    ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);

UPDATE "broadcast_notifications"
SET "state" = 'exhausted',
    "leaseToken" = NULL,
    "leaseExpiresAt" = NULL
WHERE "availableAt" IS NULL;

UPDATE "broadcast_notifications"
SET "state" = 'leased',
    "leaseExpiresAt" = "availableAt"
WHERE "availableAt" IS NOT NULL
  AND "leaseToken" IS NOT NULL;

UPDATE "broadcast_notifications"
SET "state" = 'backed_off'
WHERE "availableAt" IS NOT NULL
  AND "leaseToken" IS NULL
  AND "availableAt" > CURRENT_TIMESTAMP;

ALTER TABLE "broadcast_notifications"
    ADD CONSTRAINT "broadcast_notifications_state_check"
        CHECK (
            ("state" = 'due' AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL AND "availableAt" IS NOT NULL)
            OR ("state" = 'backed_off' AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL AND "availableAt" IS NOT NULL)
            OR ("state" = 'leased' AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
            OR ("state" = 'exhausted' AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL AND "availableAt" IS NULL)
        );

DROP INDEX "broadcast_notifications_availableAt_transactionId_idx";

CREATE INDEX "broadcast_notifications_state_availableAt_transactionId_idx"
    ON "broadcast_notifications"("state", "availableAt", "transactionId");

CREATE INDEX "broadcast_notifications_state_leaseExpiresAt_idx"
    ON "broadcast_notifications"("state", "leaseExpiresAt");

-- 5. Scope cached fee estimates by Bitcoin network
ALTER TABLE "fee_estimates"
    ADD COLUMN "network" TEXT NOT NULL DEFAULT 'mainnet';

ALTER TABLE "fee_estimates"
    ADD CONSTRAINT "fee_estimates_network_check"
        CHECK ("network" IN ('mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'));

CREATE INDEX "fee_estimates_network_createdAt_idx"
    ON "fee_estimates"("network", "createdAt");
