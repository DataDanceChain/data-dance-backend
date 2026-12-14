-- No production SSO client, user, wallet or grant tables participate in the sandbox.
CREATE TABLE "DeveloperSandboxClient" (
  "clientId" text PRIMARY KEY,
  "ownerUserId" text NOT NULL,
  "clientName" text NOT NULL,
  "secretHash" text NOT NULL,
  "redirectUris" text[] NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  "createdAt" timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX "DeveloperSandboxClient_ownerUserId_idx" ON "DeveloperSandboxClient" ("ownerUserId");
CREATE TABLE "DeveloperSandboxGrant" (
  digest text PRIMARY KEY,
  "clientId" text NOT NULL,
  revision integer NOT NULL,
  challenge text,
  redirect text NOT NULL,
  issued timestamptz(3) NOT NULL DEFAULT now(),
  expires timestamptz(3) NOT NULL
);
CREATE INDEX "DeveloperSandboxGrant_expires_idx" ON "DeveloperSandboxGrant" (expires);
