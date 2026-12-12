-- No backfill. Historic transactions must not generate new notifications.
CREATE TABLE "broadcast_notifications" (
    "transactionId" TEXT NOT NULL,
    "type" TEXT NOT NULL CHECK ("type" IN ('sent', 'received', 'consolidation')),
    "amount" BIGINT NOT NULL,
    "feeSats" BIGINT,
    "availableAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "failures" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "broadcast_notifications_pkey" PRIMARY KEY ("transactionId"),
    CONSTRAINT "broadcast_notifications_transactionId_fkey" FOREIGN KEY ("transactionId")
        REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "broadcast_notifications_availableAt_transactionId_idx"
    ON "broadcast_notifications" ("availableAt", "transactionId");
