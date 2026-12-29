-- AlterTable: Add multi-AI provider configuration fields to User
-- Preserves all existing records; defaults all existing tenants to OpenAI.
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "aiProvider" TEXT NOT NULL DEFAULT 'openai',
  ADD COLUMN IF NOT EXISTS "localAiBaseUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "localAiModel" TEXT,
  ADD COLUMN IF NOT EXISTS "localAiApiKeyEncrypted" TEXT,
  ADD COLUMN IF NOT EXISTS "localAiTemperature" DOUBLE PRECISION NOT NULL DEFAULT 0.3,
  ADD COLUMN IF NOT EXISTS "localAiMaxTokens" INTEGER NOT NULL DEFAULT 256,
  ADD COLUMN IF NOT EXISTS "localAiTimeoutMs" INTEGER NOT NULL DEFAULT 180000,
  ADD COLUMN IF NOT EXISTS "localAiContextWindow" INTEGER NOT NULL DEFAULT 4096,
  ADD COLUMN IF NOT EXISTS "aiFallbackEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "localAiLastTestedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "localAiLastStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "localAiLastError" TEXT,
  ADD COLUMN IF NOT EXISTS "localAiLastLatencyMs" INTEGER,
  ADD COLUMN IF NOT EXISTS "aiProviderUpdatedAt" TIMESTAMP(3);
