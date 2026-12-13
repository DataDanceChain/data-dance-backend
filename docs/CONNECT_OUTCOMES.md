# Connect upload outcomes

POST the existing batch to `/api/crawler/upload` or `/api/crawler-tasks/:taskId/data`.
Optional query `connectEntry=chrome` or `connectEntry=wallet` is a reporting hint only.
Authentication and active data licence are required. A task history may stay readable
even if its source cannot accept new records.

Use `data.uploadedCount`, `duplicatesCount`, `rejectedCount` and `pointsEarned`;
zero means zero. Keep `duplicateDetails` for older clients. Use `rejectedDetails` to
inspect permanent and temporary failures. Indexes are zero-based in the original
request. On 200 mixed results or 503 quality_review_unavailable offer a manual retry
only for the original rows whose detail has retryable=true. Don't replay the batch.
Never infer successful rows from a missing receipt. Send a fresh idempotency key
for a changed subset. HTTP 429 upload_rate_limited protects request frequency;
upload_quota_exceeded covers inserted rows and rolls back the transaction.

## Internal monitoring

Pipe one time-bounded JSON log stream into `node scripts/connect-report.js`.
Read stdin only. Do not combine stdout and its mirror. The source stream may contain
private records; run inside the trusted host. The report has no per-user dimension.
It groups completed and interrupted POST observations by entry and source.
Requests that hit the idempotency cache count separately, outside both denominators.
Complete rate counts batches accepted without rejections, including duplicates.
New-record batch rate counts attempts with any inserted records, including partials.
Failure counts describe affected rows if details exist, otherwise requests.
No samples produce an empty list, not a zero or a success. Missing client labels are
unknown. Pre-HTTP extraction failures, body-parser errors and missing telemetry cannot
be inferred. Do not interpret reported inserts as a substitute for database accounting.

Regression tests use a throwaway TEST_DATABASE_URL containing "test", a local Postgres
schema matching Prisma, synthetic identity and a stubbed reviewer. No real orders.
