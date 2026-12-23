-- Schedule every minute independently of sign-in. Delete only expired diagnostic receipts.
BEGIN;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '5s';
WITH expired AS (
  SELECT account_id, event_id FROM public.ddc_app_usage
  WHERE created_at < now() - interval '720 hours'
  ORDER BY created_at LIMIT 10000 FOR UPDATE SKIP LOCKED
)
DELETE FROM public.ddc_app_usage AS u USING expired AS e
WHERE u.account_id = e.account_id AND u.event_id = e.event_id;
COMMIT;
