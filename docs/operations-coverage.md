# Private operations checks

The [engineering ledger](https://github.com/DataDanceChain/data-dance-frontend/blob/main/docs/WALLET_TEST_ROLLOUT.md) tracks rollout. Run these checks inside the operating environment. Do not export source logs, credentials, identifiers or results to public Status.

## Read one closed reporting window

Select a bounded interval of private JSON lines with one release and environment. Keep below 100,000 events. Split oversized inputs at time boundaries and retain separate results. Do not add unique counts across overlapping windows or average percentiles.

```sh
node scripts/operations-snapshot.js --linux < private-window.ndjson
node scripts/operations-snapshot.js --reconcile </dev/null
```

- The first command groups HTTP outcomes and latency, collection evidence and observed wallet stages. Linux host readings are local snapshots. Omit --linux elsewhere.
- The second uses the existing Prisma database configuration. Run off peak with a read-only role on an isolated copy first. See [points](points-reconciliation.md) before configuring an opening balance cohort. Commerce checks compare invoices, payments and orders. Review currency and fulfillment gaps with Commerce before any repair.
- Exit 1 means unavailable checks. Exit 2 requests review. On zero inspect missing groups, unverified cohorts and invalid input counters before accepting the result. Empty inputs cannot prove health. Check data freshness separately.
- [IPDEX fee health](https://github.com/ipdexvip/ipdex-backend-v1/blob/main/scripts/fee-events.md) runs within IPDEX. Verify delivery separately from amount completeness.

## Rollout

Test the API before enabling VITE_DDC_OPERATION_TIMING=1 in a QA Wallet build. POST /api/app/operation-timing accepts anonymous observations. Missing receipts stay unknown. Only verified chain state establishes finality. Never grant credit or trigger payment from an observation. Roll back by disabling the flag in the next build, retaining backward-compatible ingestion for installed clients. Stop operator checks independently.

These commands do not schedule jobs, deliver alerts or mutate business records. Before enabling automation, verify deadlines, database load, stale input detection, alert delivery and rollback with the release owner. Partner readiness and installed client versions require separate end-to-end evidence.

## Consistent private accounting snapshot

Run `psql -X -qAt -v ON_ERROR_STOP=1 < scripts/ledger-live-check.sql` through the existing read-only operator connection. Check the database and readOnly result before interpreting the output. Discard partial output on timeout. The script runs under one repeatable snapshot then rolls back. No opening cohort is assumed. A balance difference without a proven opening remains unverified. Check UTC storage before interpreting the last 24 hours of point movements. Payment, invoice and order checks overlap. Multiple review flags can describe one transaction. Coverage is limited to Point, PurchaseOrder, Invoice and Payment. IPDEX provider settlement and delivery require independent evidence.

## Reading review signals

Inspect both alerts and gaps, even when a different check has already set a nonzero exit code. The snapshot uses exit 1 for unavailable checks, 2 for alerts and 3 for gaps alone. Empty input has no HTTP evidence. A DB-only run still reports this gap. It cannot certify request health.

Triage defaults use at least 20 HTTP outcomes per group. Review server errors at 5%, interruptions at 10%, or P90 at 10 seconds. Review available memory below 5%, root disk below 15%, or a missing or stale report after 30 minutes. These are operator thresholds, never login timeouts. A missing wallet stage can be a window boundary. A missing or unknown outcome never authorizes a resubmission. Compare a closed window, check the owning service, then verify alert delivery. Do not expose private aggregates publicly.
