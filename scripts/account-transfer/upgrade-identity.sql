-- Operator-owned schema only. Run after reviewing the existing mode constraint.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE ddc_account_ops.transfers
  DROP CONSTRAINT transfers_mode_check,
  ADD CONSTRAINT transfers_mode_check CHECK (mode IN ('replace', 'merge', 'reassign'));
COMMIT;
