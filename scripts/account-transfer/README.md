# DDC account business data transfer

Operator CLI for two existing, verified DDC accounts. Run from the backend root on a trusted operator host. No HTTP route, application restart, login bypass or client release is involved. A login conflict alone never authorizes a transfer.

## Decision and scope

| Data | `merge` | `replace` |
|---|---|---|
| Points | Combine supported non-conflicting credits and reconcile both ledgers | Archive destination task credits and use the source ledger |
| Daily events and badges | Deduplicate by UTC day and type, or badge ID | Keep the source set |
| Tasks and awards | Union claim history, retain invalid states and enforce caps | Keep source progress plus destination claim and invalidation guards |
| Connect | Retain records and remove redundant empty templates | Archive destination records and templates |
| Invitations | Move edges to the target, keeping its referral code | Same, requiring an empty destination graph |

Recompute user-scoped social hashes. Reject conflicting records, ambiguous rewards, multiple parents, cycles, unresolved grants, active operations, protected roles, financial records, outstanding privacy matters, unsupported ledgers and unsafe schema dependencies. Review refusals individually. Never bypass them by deleting rows. Source and destination points must each agree with the ledger before transfer. The source ends at zero with its referral code retired and login disabled.

Both account IDs, mailboxes, Web3Auth identities, addresses, authentication records, settings, consent and profile data remain attached to their original owners. The target keeps its existing login provider. The CLI does not transfer funds, revoke tokens, migrate partner databases, grant consent or validate chain balances. Verify those conditions independently. A partner keyed by the old subject needs its own reconciliation and rollback plan.

## Operating procedure

1. Check the exact signed revision, database host and role. Require a database recovery point. Use a dedicated operator role and restrict the `ddc_account_ops` schema to operators. First approved write creates it and a private journal in the same transaction. Treat snapshots as sensitive customer data, include them in backup/retention controls and verify no API roles inherit access. Keep parameters out of database logs. Do not use a public machine, browser or shell arguments for personal data.
2. Verify ownership or approved recovery of the source and independent control of the target. Verify the working target login, wallet and historical addresses, asset review, consent, third-party dependencies and session expiry. Drain writes for both accounts, including queued jobs and partner traffic, through acceptance. Review references are attestations recorded for audit. The CLI cannot itself prove ownership or impose an external write freeze.
3. Inject `DATABASE_URL` privately. Explicitly set `NODE_ENV` and request `environment` to the same value (`test` or `production`). Set `DDC_TRANSFER_DATABASE` to the verified PostgreSQL database name. Leave `DEBUG` and `DDC_TRANSFER_WRITE` unset for reads. Use private stdin, one object per invocation. Examples below are synthetic.
4. Run `node scripts/account-transfer plan` with this shape. Read-only, including on a fresh database.

```json
{
  "environment":"test",
  "batch":"55555555-5555-4555-8555-555555555555",
  "source":"11111111-1111-4111-8111-111111111111",
  "target":"22222222-2222-4222-8222-222222222222",
  "sourceEmail":"old@example.invalid",
  "targetEmail":"new@example.invalid",
  "mode":"merge"
}
```

Use a fresh lowercase UUIDv4 batch for each new decision. Review the expected balance, archived credits, destination row counts, affected referrals and rekeyed data. A plan is a change detector valid for up to 15 minutes. It grants no permissions.

5. Only after approval, arm the single write process with `DDC_TRANSFER_WRITE` equal to the verified environment. Run **`node scripts/account-transfer apply`** once. Send the original request plus the returned `plan` and `validUntil`, `keepSourceDisabled: true` and a `review` object. Replacement also requires `archiveTarget: true`. Use actual ticket references in place of every example below. Never include secrets or personal data in review fields.

```json
{
  "operator":"operator-ref",
  "ticket":"case-ref",
  "sourceProof":"source-review-ref",
  "targetProof":"target-review-ref",
  "assetReview":"asset-ref",
  "consent":"consent-ref",
  "partnerReview":"partner-ref",
  "writeFreeze":"maintenance-ref"
}
```

The transaction locks the accounts, scoped rows and invitation writer, rechecks the plan, stores and verifies the before-image, moves data and checks the post-image. A failure aborts the transaction. A repeated committed request returns its receipt. One open transfer per account is permitted. Keep the receipt private. On lost response or concurrent conflict, query **`node scripts/account-transfer status`** with only `environment` and `batch`. Check `summary.actual`, `summary.after`, ownership, target login provider and partner readiness before releasing writes. A receipt describes the commit, not subsequent account activity.

6. To reverse an approved transfer, drain writes again. Run **`node scripts/account-transfer rollback`** with the same environment, batch, plan and result hashes from the applied receipt, `keepSourceDisabled: true` and a fresh review object. It verifies the post-image and backup checksum, restores the original rows and balances, and checks the restored image. A repeat returns the rollback receipt. An automatic rollback of changed data is refused. Preserve both states and reconcile new activity separately. Never force a stale restore.
7. The old DDC login remains disabled after business rollback to prevent old sessions becoming valid. Re-enablement is a separate security decision after ownership recovery and session invalidation. Coordinate partner reversal separately.

## Rehearsal

Use project dependencies and a local PostgreSQL installation. From the repository root run

```sh
PG_BIN=/absolute/path/to/postgresql/bin test/account-transfer/run.sh node test/account-transfer/exercise.cjs
```

The harness initializes a disposable socket-only cluster, verifies isolation before schema creation and removes its own temporary directory. It exercises both modes, concurrent execution, the existing claim service and crawler hash implementation, stale plans, protected grants, partial failure in both directions, journal integrity, drift and idempotent rollback. No external identity, real mailbox, chain transaction or partner call is needed.
