CREATE TABLE "SsoDeveloperActivity" (
    "requestId" UUID NOT NULL PRIMARY KEY,
    "scopeKey" BYTEA NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "operation" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL
);
CREATE INDEX "SsoDeveloperActivity_scopeKey_at_idx" ON "SsoDeveloperActivity" ("scopeKey", "at");
CREATE INDEX "SsoDeveloperActivity_at_idx" ON "SsoDeveloperActivity" ("at");
