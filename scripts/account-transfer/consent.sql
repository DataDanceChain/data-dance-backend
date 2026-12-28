-- Provision separately in the private operator database. Never grant the public API access.
CREATE SCHEMA IF NOT EXISTS ddc_account_ops;
REVOKE ALL ON SCHEMA ddc_account_ops FROM PUBLIC;
CREATE TABLE IF NOT EXISTS ddc_account_ops.recovery_cases (
  batch uuid PRIMARY KEY,
  document text NOT NULL CHECK (octet_length(document) BETWEEN 1 AND 8192),
  attestation bytea NOT NULL CHECK (octet_length(attestation)=64),
  revoked_at timestamptz,
  initiated_at timestamptz,
  initiated_digest text,
  confirmed_digest text,
  confirmed_at timestamptz,
  executed_at timestamptz,
  CHECK ((initiated_at IS NULL) = (initiated_digest IS NULL)),
  CHECK ((confirmed_digest IS NULL) = (confirmed_at IS NULL)),
  CHECK (executed_at IS NULL OR confirmed_at IS NOT NULL)
);
REVOKE ALL ON ddc_account_ops.recovery_cases FROM PUBLIC;
-- Older preview rows require a fresh operator initiation.
ALTER TABLE ddc_account_ops.recovery_cases ADD COLUMN IF NOT EXISTS initiated_at timestamptz;
ALTER TABLE ddc_account_ops.recovery_cases ADD COLUMN IF NOT EXISTS initiated_digest text;

-- Provisioned by the identity review authority, read-only to the recovery worker.
CREATE TABLE IF NOT EXISTS ddc_account_ops.manual_recovery_reviews (
  batch uuid PRIMARY KEY REFERENCES ddc_account_ops.recovery_cases(batch),
  document text NOT NULL CHECK (octet_length(document) BETWEEN 1 AND 4096),
  signature bytea NOT NULL CHECK (octet_length(signature) = 64),
  revoked_at timestamptz
);
REVOKE ALL ON ddc_account_ops.manual_recovery_reviews FROM PUBLIC;

-- Provide a lock-only column for the worker's SELECT FOR SHARE privilege.
-- No privileges are granted by this migration. Evidence stays immutable to the worker.
ALTER TABLE ddc_account_ops.manual_recovery_reviews
  ADD COLUMN IF NOT EXISTS lock_guard boolean NOT NULL DEFAULT false CHECK (lock_guard = false);
