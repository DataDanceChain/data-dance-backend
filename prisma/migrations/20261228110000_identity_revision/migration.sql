-- Deploy before updating any issuer or verifier. Never decrement on rollback.
ALTER TABLE "User" ADD COLUMN "sessionRevision" INTEGER NOT NULL DEFAULT 0,
                   ADD COLUMN "identityChangedAt" TIMESTAMP(3);
