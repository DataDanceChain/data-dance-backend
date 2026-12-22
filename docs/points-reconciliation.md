# Points reconciliation

Use `await require('./scripts/pointsReconcile').reconcile(prisma)` from an internal scheduled job or run `node scripts/pointsReconcile.js` with a read-only database connection. Keep it off request, login and health-check paths. It scans both tables once per run, so start with one off-peak snapshot a day. Use a single scheduler, avoid overlapping runs and prefer a consistent replica. PostgreSQL runs a read-only snapshot with one worker, a 1 s lock timeout and a 15 s statement timeout. A timeout yields no report. Never convert it to zero.

## Reading the result

- `credits24h`, `debits24h`, `zero24h` count committed positive, negative and zero Point rows by creation time over the trailing 24 hours in UTC. They are not point totals, user counts or failed attempts. Two postings for one action count twice. Repeated windows overlap.
- `accounts` includes accounts with no history. `checked` counts accounts created since confirmed zero-opening coverage began. `mismatches` counts these accounts where the stored balance differs from the entire signed history by more than 0.000001 points. Opposite gaps cannot cancel across accounts. `invalid` counts accounts with non-finite amounts or balances.
- `unverified` and `unverifiedGaps` cover accounts whose opening balance is unknown. Missing historical rows or opening credits could explain a gap. These counts cannot establish whether a new posting was lost.
- `status` is `alert` for mismatches or invalid numbers, `unverified` when no accounts have confirmed coverage, and `ok` only for the checked cohort otherwise. CLI exit codes are 2 for an alert, 1 for unavailable and 0 for a readable report without an alert. Check the status and cohort size separately.

## Choosing coverage

Leave coverage unset unless every account created from a verified UTC instant starts at zero and all balance changes, including imports and admin adjustments, have a matching historical posting. Pass `{ zeroOpeningFrom: 'YYYY-MM-DDTHH:mm:ssZ' }` to the function or set `POINTS_ZERO_OPENING_FROM` for the CLI. A code deployment alone does not establish that guarantee. The default never treats historical gaps as confirmed mistakes. A matching balance cannot detect a duplicate credit that also posted a matching detail. Keep business-key concurrency tests in the release gate.

The report has no account identifiers, raw labels or monetary values. Keep it internal. Investigate alerts against the source transaction in a separately authorized review. Never adjust balances automatically.

## Checks

Run `node --test test/unit/pointsReconcile.test.js` and, with an isolated TEST_DATABASE_URL, `node --test test/db/pointsReconcile.dbtest.js`. The latter uses synthetic SQL relations in place of real tables and checks that PostgreSQL enforces a read-only transaction.
