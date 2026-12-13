-- Single statement, outside any transaction. Case variants may coexist on legacy accounts.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_email_lower_idx" ON "User" (lower("email"));
