CREATE TABLE "AccountBackup" (
    "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "provider" TEXT NOT NULL CHECK ("provider" IN ('email','google','twitter')),
    "subject" TEXT NOT NULL,
    "mailbox" TEXT,
    "label" TEXT NOT NULL,
    "original" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("userId","provider"),
    CHECK (("provider" = 'twitter') = ("mailbox" IS NULL))
);
CREATE UNIQUE INDEX "AccountBackup_provider_subject_key" ON "AccountBackup"("provider","subject");
CREATE UNIQUE INDEX "AccountBackup_mailbox_key" ON "AccountBackup"("mailbox");

-- Compare aliases only for exclusion. Never use a canonical alias for sign-in.
CREATE FUNCTION ddc_backup_mailbox(raw text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN position('@' in addr) > 0 THEN
    CASE WHEN split_part(addr,'@',2) IN ('gmail.com','googlemail.com')
    THEN replace(split_part(split_part(addr,'@',1),'+',1),'.','')||'@gmail.com'
    ELSE split_part(split_part(addr,'@',1),'+',1)||'@'||split_part(addr,'@',2) END
    END FROM (SELECT lower(trim(raw)) AS addr) a
$$;

CREATE FUNCTION ddc_backup_lock(keys text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE k bigint;
BEGIN
  FOR k IN SELECT DISTINCT hashtextextended(v, 284371) FROM unnest(keys) v
           WHERE v IS NOT NULL ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(k);
  END LOOP;
END
$$;

-- Protect all registration paths, including older clients. No reassignment or automatic merge.
CREATE FUNCTION ddc_guard_primary() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mails text[] := ARRAY[ddc_backup_mailbox(NEW.email),ddc_backup_mailbox(NEW."web3authVerifierId")];
  subjects text[] := ARRAY[NEW.xid, NEW."web3authVerifierId",
    regexp_replace(NEW."web3authVerifierId",'^(twitter|google)\|',''),
    CASE WHEN NEW.email LIKE 'twitter|%' THEN substr(NEW.email,9) END];
BEGIN
  PERFORM ddc_backup_lock(mails || subjects);
  IF EXISTS (SELECT 1 FROM "AccountBackup"
             WHERE mailbox = ANY(mails) OR subject = ANY(subjects)) THEN
    RAISE EXCEPTION 'Identity already reserved' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER ddc_guard_primary_identity BEFORE INSERT OR UPDATE OF email, xid, "web3authVerifierId"
ON "User" FOR EACH ROW EXECUTE FUNCTION ddc_guard_primary();
CREATE INDEX "AccountBackup_subject_idx" ON "AccountBackup"("subject");
