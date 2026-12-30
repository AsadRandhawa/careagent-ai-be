ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "paddleCustomerId" TEXT,
  ADD COLUMN IF NOT EXISTS "paddleSubscriptionId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "User_paddleCustomerId_key"
  ON "User"("paddleCustomerId");
CREATE UNIQUE INDEX IF NOT EXISTS "User_paddleSubscriptionId_key"
  ON "User"("paddleSubscriptionId");

CREATE TABLE IF NOT EXISTS "PaddleWebhookEvent" (
  "eventId" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "subscriptionId" TEXT,
  "userId" TEXT,
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaddleWebhookEvent_pkey" PRIMARY KEY ("eventId")
);

CREATE INDEX IF NOT EXISTS "PaddleWebhookEvent_subscriptionId_occurredAt_idx"
  ON "PaddleWebhookEvent"("subscriptionId", "occurredAt");
