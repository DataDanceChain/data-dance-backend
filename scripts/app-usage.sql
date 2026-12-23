-- Run before enabling the authenticated /api/app/usage writer. No changes to User or auth tables.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE IF NOT EXISTS public.ddc_app_usage (
  account_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  event_id uuid NOT NULL,
  session_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios','android','web')),
  version text NOT NULL,
  build text NOT NULL,
  channel text NOT NULL,
  release text CHECK (release ~ '^[0-9a-f]{40}$'),
  event text NOT NULL CHECK (event IN ('active','check','shown','click','later','failed','upgraded','current','required')),
  seconds integer NOT NULL DEFAULT 0 CHECK (seconds BETWEEN 0 AND 90 AND (event = 'active' OR seconds = 0)),
  PRIMARY KEY (account_id, event_id),
  CHECK (channel = 'unknown' OR (platform = 'android' AND channel IN ('apk','play'))
    OR (platform = 'ios' AND channel = 'appstore') OR (platform = 'web' AND channel = 'web')),
  CHECK ((platform = 'web' AND version = 'web' AND build = 'web')
    OR (platform <> 'web' AND version ~ '^(unknown|[0-9]{1,9}([.][0-9]{1,9}){0,3})$'
      AND build ~ '^(unknown|[0-9]{1,10})$'))
);
CREATE INDEX IF NOT EXISTS ddc_app_usage_created_at_idx ON public.ddc_app_usage (created_at);
COMMIT;
