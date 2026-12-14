# TEST sign-in Playground

Backend reference 16b2a778f2b4386dcb8ea142f1b00f1d3f273c17, Node 20.19.4. Optional service, no new packages. No production support. It intentionally uses one dedicated DDC TEST registration, never a visitor's own client credentials. Only sso:identity is requested. The first timing includes user interaction. The other timings cover TEST server requests. The page shows outcome only, never the response body or user identifiers. Failure to revoke is a failed run. A failed network call can leave an access token valid until expiry. No retry or background persistence.

## Provisioning

1. On the separate test-app console register one test application with the exact callback https://test-api.datadance.ai/developers/playground/callback. Never reuse Planet or production credentials.
2. Inject SSO_ENVIRONMENT=test, PLAYGROUND_TEST_ID and PLAYGROUND_TEST_SECRET only in the isolated process from the authorized secret store. Start node playground.cjs as an unprivileged process bound only to 127.0.0.1:18564. Use a single instance with short lived in-memory state. Restarts require a new login.
3. Route only https://test-api.datadance.ai/developers/playground/ and its start, callback, result and invalid paths to the process. Forward original Host, Origin and only the __Host-ddc_playground cookie. Strip Authorization, all unrelated cookies, telemetry beacons and injection. HTTPS only. Disable caching and query, header, body and full redirect logging across edge and upstream logs for these paths and verify callback code and state are never recorded. Apply existing TEST rate limits, especially to POST start. Do not enable on production. Do not change token or consent routes.
4. Use a dedicated test identity in Chrome to confirm real consent, token exchange, identity, revoke and cancel. Require correct browser cookie, no external redirects, and no identifiers, state, codes, secrets or tokens in logs or result. Only then add the TEST link to docs. Disable link and route before stopping the process for rollback.

## Repeat local proof

Set B to the data-dance-backend checkout with existing dependencies. From this folder run PLAY_CHROME=yes node --test local.test.cjs. Uses DDC authorization and resource routes, synthetic application and user, in-memory Prisma and local HTTP. Chrome visits the 127.0.0.1 origin only with local redirects and a synthetic consent button. The actual authorization decision is handled by the DDC OAuth service. The network between server and issuer is replaced with supertest calls to the real route handlers. This does not check a deployed registration, real Wallet login, TEST ingress, cross-site cookies or PostgreSQL. An unrelated missing X provider warning during module initialization does not affect this path.

During development, an earlier browser fixture allowed a redirect to the TEST origin with only synthetic public request parameters. The final harness uses a loopback proxy and denies external DNS. No real account login was performed.

## Official isolated TEST runtime

For the official private TEST, use test-launch.cjs instead of a standalone HTTP listener. The container has no network, no privileges and no shell entrypoint. Mount TEST's existing /test-api/api.sock directory read-only, provide registration.json under /test-config with only clientId and secret (mode 0600, process owner), and expose /test-out/console.sock only to the TEST vhost. SSO_ENVIRONMENT must be test. Requests are limited to the exact three read/revoke paths. Public self-service registration is closed. Use only the authorized operator provisioning workflow and leave the public registration policy intact.
