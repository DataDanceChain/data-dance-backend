# Application activity

Use the same account session and environment as the application console. GET
`/api/developer/sso/clients/activity?client_id=APP` returns the latest 50 attributed
responses and a rolling 24-hour summary. Add `&request_id=UUID` with the server's
`X-Request-Id` response header to filter the log only. Caller-supplied request IDs
are never used as keys. The endpoint returns 404 for other owners, 400 for invalid
identifiers, and 503 when the feature is off.

- `requests`, `errors` (HTTP 400 and above), `error_rate` (0–1), `avg_ms`, `p95_ms`.
  No samples yields null durations. Each log has `at`, `request_id`, `operation`,
  `status`, `duration_ms`. The timing measures server handling from SSO routing to
  response finish. It excludes client/network time and user activity.
- Includes successful registered authorization starts, authenticated token and
  revoke calls, and recognized bearer calls on the SSO and legacy partner routes.
  Unverified claims, unknown endpoints, rejected secrets and unowned registrations
  are excluded. HTTP redirect success is not a completed login.
- Storage contains fixed operation labels and opaque registration/owner partitions.
  No request content, caller identifiers, IPs, authorization codes or raw URLs.
  Each partition uses the owner at database insertion. A reassignment hides earlier
  partitions from the new manager.
- Data is operational, not an audit record. A bounded queue flushes once per second
  outside partner read-only requests. Overload, outages or forced stops may omit
  samples. Watch for SSO activity persistence, cleanup and overflow errors.

## Rollout

Apply `20261214130000_sso_developer_activity` before setting
`SSO_DEVELOPER_ACTIVITY=on` on every API instance serving OAuth, the partner routes
and the developer console. These instances must use the same database. Each writer
prunes expired records every minute. Test with an owned application, compare a token
response ID with the dashboard after one flush and verify a second account gets 404.
To roll back, switch off all writers and readers, preserve the additive schema and
schedule the same 24-hour expiry until the table empties. Do not expose partial
coverage as a complete day.
