-- v2.0 additive PostgreSQL rollout: apply before deploying the regenerated Prisma
-- client/server. Existing installations using prisma db push may use that instead.
BEGIN;
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "voiceCoachingEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Transcript" ADD COLUMN IF NOT EXISTS "voiceTurnId" TEXT;
CREATE TABLE IF NOT EXISTS "VoiceCoaching" (
    "sessionId" TEXT NOT NULL PRIMARY KEY REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "turns" JSONB NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 0
);
COMMIT;
