# DDC backup sign-in · isolated review

This candidate adds one spare email, one Google subject and one X numeric ID to an existing DDC UUID. The primary email, Web3Auth identity, account data and wallet association stay in place. The new path never creates a user or a key. Use Account & Security to add a method and Backup sign-in on the signed-out page to use one.

## Eligibility and scope

- Enrollment requires a regular individual account, a primary mailbox, an established Web3Auth binding and wallet address, and a verified primary login issued less than five minutes ago. Email-only, organization, disabled, stored-private-key, review and unlinked accounts cannot enroll.
- Each enrollment consumes two proofs. A code goes to the original mailbox and a separate challenge verifies the new identity. The caller must retain the same session, attempt secret and UUID. Choosing an independent recovery mailbox is the user's responsibility. Shared mailbox aliases can defeat independence.
- Google and X use dedicated confidential OAuth clients, a server callback, single-use state and PKCE S256. The provider window shows a one-use confirmation code. Email verification uses a separate one-use code. Challenges expire within five minutes. A failed finish consumes the attempt. The browser must start again after an error.
- On return, check the exact provider subject, canonical mailbox if present, owner and original binding. Do not infer ownership from the displayed email, handle or matching address. Each slot can be added once. Changes and removals require a separate reviewed flow.
- A one-hour backup session can read only the owner's profile, points, registration date and masked backup methods. The distinct signing key and audience prevent older servers accepting it as a primary login. No consent, partner grant, wallet change, developer credentials or other mutation. The primary sign-in remains necessary for unrestricted access. A stored address does not demonstrate control of a signing key.

## Isolated setup

1. Review and apply the backup migration in a disposable test database. Schema push alone omits the functions and trigger. The migration adds an identity exclusion trigger to User, including legacy registration paths. Measure its latency before enabling any shared environment. Existing backup rows continue to reserve identities even if the route is switched off.
2. Use the shared auth store, an existing strong JWT secret of at least 32 bytes and a working OTP transport. Set DDC_SHARED_AUTH_STATE and DDC_BACKUP_LOGIN to true only on the isolated API. Use VITE_DDC_BACKUP_LOGIN=true only in the matching Wallet test build.
3. Set DDC_BACKUP_CALLBACK_ORIGIN to the HTTPS origin of that API without a trailing slash. Register exact callbacks under /api/account-security/callback/google and /api/account-security/callback/twitter. Configure independent server-only DDC_BACKUP_GOOGLE_CLIENT_ID, DDC_BACKUP_GOOGLE_CLIENT_SECRET, DDC_BACKUP_X_CLIENT_ID and DDC_BACKUP_X_CLIENT_SECRET. Missing provider settings hide that option. Never reuse marketing or production clients.
4. Exclude query strings, authorization headers, request bodies and responses for this route from proxy, analytics and application logs. Check trusted client IP handling and rate limits. Test reset and callback cancellation. Switch off the API flag on all instances to reject existing backup sessions, then disable the client entry. Retain reservations. Wait for session expiry before re-enabling. Do not drop rows or alter wallet mappings as a rollback.

## Reproducible local verification

Run from a backend checkout with dependencies installed and PG_BIN exported to PostgreSQL's absolute bin directory. The runner creates and removes its own socket-only cluster. The browser check also needs DDC_WALLET_QA_ROOT pointing to the matching frontend checkout with dependencies, playwright-core on Node's module path, and DDC_QA_CHROME pointing to an installed Chromium executable. DDC_QA_SCREENS optionally names an existing private output directory.

```sh
node --test test/unit/backupSocial.test.js
test/account-transfer/run.sh node test/account-backup/exercise.cjs
test/account-transfer/run.sh node test/account-backup/browser.cjs
test/account-transfer/run.sh node test/account-transfer/exercise.cjs
```

The browser harness uses the actual component, adapter, API and profile lookup with synthetic mail and provider responses. It holds the synthetic signer separately. Release still needs an independent TEST mailbox and authorized provider identities, real redirect and mail delivery, iOS and Android return/cancel tests, and a clean-device check against a previously recorded address and a fresh proof signed by the original wallet. Keep the original device intact. Require separate recovery verification and a reviewed way to revoke a lost method before rollout.
