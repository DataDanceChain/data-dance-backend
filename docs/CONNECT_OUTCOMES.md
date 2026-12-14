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
unknown. Client stages are separate, optional observations. Body-parser errors and missing telemetry cannot be inferred. Do not interpret reported inserts as a substitute for database accounting.

Regression tests use a throwaway TEST_DATABASE_URL containing "test", a local Postgres
schema matching Prisma, synthetic identity and a stubbed reviewer. No real orders.

## Order quality and stage diagnostics

Amazon, Adidas and SHEIN retain one credited row per order. The existing payload
can include up to 100 lineItems with a title (1–512 characters), optional quantity
(1–9999), unitPrice and currency. Optional orderTotal, currency and orderStatus
belong to the order. Prices are unsigned decimal strings with up to 12 integer
digits and 4 fractional digits. Currency uses three uppercase letters. Omit
unverified values. Item fields never replace the original order ID, ownership
check, licence, review, quota or replay protection.

On a user-started collection, clients check consent before sending an anonymous
POST to /api/crawler/observe. Send exactly entry (wallet or chrome), source
(amazon, shein or adidas) and stage (opened, login_required, login_ready,
orders_ready, blocked, empty, no_records, extracted or upload_error). Send JSON
as application/json or text/plain with no credentials, query, account, URL,
order text or user identifiers. A 204 records a counter. Client stages have
no authority and cannot be joined to individual uploads.

The report groups observed stages by channel and source. Missing rates use
submitted order payloads from non-replayed HTTP 200 batches, including duplicate
and mixed-result rows. They describe submitted field coverage, not orders stored
or the correctness of a price. Quantities and prices require all lines. Missing
observations and older clients do not count as zeros. Points are reported by
the receipt, not reconciled against the ledger.

For operational triage, a field absent on at least half of 20+ observed orders,
request failures on half of 20+ non-replayed attempts or no_records on half
of 20+ extracted/empty/no_records signals generate check flags. Inspect traffic
mix and client versions before assigning a cause. Never use these flags to score
users. Deploy the new POST and OPTIONS path to the Connect backend before clients.
