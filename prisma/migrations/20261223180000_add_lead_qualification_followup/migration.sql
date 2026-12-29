-- AlterTable: User leadAutomationConfig
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "leadAutomationConfig" JSONB;

-- AlterTable: Lead (make ticketId nullable, add chatSessionId, channel, qualification & engagement lifecycle)
ALTER TABLE "Lead"
  ALTER COLUMN "ticketId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "chatSessionId" TEXT,
  ADD COLUMN IF NOT EXISTS "channel" TEXT NOT NULL DEFAULT 'whatsapp',
  ADD COLUMN IF NOT EXISTS "qualificationStatus" TEXT NOT NULL DEFAULT 'NEW',
  ADD COLUMN IF NOT EXISTS "engagementStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS "qualificationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "eliminationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "lostReason" TEXT,
  ADD COLUMN IF NOT EXISTS "customerIntent" TEXT,
  ADD COLUMN IF NOT EXISTS "requiresCustomerReply" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "followUpEligible" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "followUpOptOut" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "manualLock" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "humanTakeover" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "lastCustomerReplyAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastOutgoingMessageAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastQualifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "eliminatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lostAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "recoveredAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "Lead_chatSessionId_key" ON "Lead"("chatSessionId");
CREATE INDEX IF NOT EXISTS "Lead_userId_qualificationStatus_idx" ON "Lead"("userId", "qualificationStatus");
CREATE INDEX IF NOT EXISTS "Lead_userId_engagementStatus_idx" ON "Lead"("userId", "engagementStatus");
CREATE INDEX IF NOT EXISTS "Lead_userId_channel_idx" ON "Lead"("userId", "channel");

DO $$ BEGIN
  ALTER TABLE "Lead" ADD CONSTRAINT "Lead_chatSessionId_fkey" FOREIGN KEY ("chatSessionId") REFERENCES "ChatSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- CreateTable: FollowUpCycle
CREATE TABLE IF NOT EXISTS "FollowUpCycle" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "leadId" TEXT NOT NULL,
  "ticketId" TEXT,
  "chatSessionId" TEXT,
  "channel" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attemptsCompleted" INTEGER NOT NULL DEFAULT 0,
  "nextFollowUpAt" TIMESTAMP(3),
  "finalResponseDeadline" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "cancellationReason" TEXT,
  "completedAt" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FollowUpCycle_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "FollowUpCycle_userId_status_idx" ON "FollowUpCycle"("userId", "status");
CREATE INDEX IF NOT EXISTS "FollowUpCycle_leadId_status_idx" ON "FollowUpCycle"("leadId", "status");

ALTER TABLE "FollowUpCycle" ADD CONSTRAINT "FollowUpCycle_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FollowUpCycle" ADD CONSTRAINT "FollowUpCycle_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FollowUpCycle" ADD CONSTRAINT "FollowUpCycle_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FollowUpCycle" ADD CONSTRAINT "FollowUpCycle_chatSessionId_fkey" FOREIGN KEY ("chatSessionId") REFERENCES "ChatSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: FollowUpJob
CREATE TABLE IF NOT EXISTS "FollowUpJob" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "cycleId" TEXT NOT NULL,
  "attemptNumber" INTEGER NOT NULL,
  "scheduledAt" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "generatedMessage" TEXT,
  "aiProvider" TEXT,
  "aiModel" TEXT,
  "externalMessageId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "lockedAt" TIMESTAMP(3),
  "lockedBy" TEXT,
  "sentAt" TIMESTAMP(3),
  "failedAt" TIMESTAMP(3),
  "failureReason" TEXT,
  "retryCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FollowUpJob_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "FollowUpJob_idempotencyKey_key" ON "FollowUpJob"("idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "FollowUpJob_cycleId_attemptNumber_key" ON "FollowUpJob"("cycleId", "attemptNumber");
CREATE INDEX IF NOT EXISTS "FollowUpJob_status_scheduledAt_idx" ON "FollowUpJob"("status", "scheduledAt");
CREATE INDEX IF NOT EXISTS "FollowUpJob_userId_status_idx" ON "FollowUpJob"("userId", "status");

ALTER TABLE "FollowUpJob" ADD CONSTRAINT "FollowUpJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FollowUpJob" ADD CONSTRAINT "FollowUpJob_cycleId_fkey" FOREIGN KEY ("cycleId") REFERENCES "FollowUpCycle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: LeadAuditLog
CREATE TABLE IF NOT EXISTS "LeadAuditLog" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "leadId" TEXT NOT NULL,
  "actorType" TEXT NOT NULL,
  "actorEmail" TEXT,
  "action" TEXT NOT NULL,
  "previousStatus" TEXT,
  "newStatus" TEXT,
  "reason" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeadAuditLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "LeadAuditLog_userId_leadId_idx" ON "LeadAuditLog"("userId", "leadId");
CREATE INDEX IF NOT EXISTS "LeadAuditLog_createdAt_idx" ON "LeadAuditLog"("createdAt");

ALTER TABLE "LeadAuditLog" ADD CONSTRAINT "LeadAuditLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeadAuditLog" ADD CONSTRAINT "LeadAuditLog_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
