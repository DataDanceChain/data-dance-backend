const { stage: loginStep } = require('../utils/loginObservation');
const express = require('express');
const prisma = require('../utils/prisma');
const { withoutUserSecrets } = require('../utils/userSecretFields');
const { protect } = require('../middlewares/authMiddleware');
const { rateLimiters } = require('../middlewares/rateLimitMiddleware');
const { createLogger } = require('../utils/logger');
const { PARTNER_REALM, verifyClientSecret } = require('../constants/partnerClient');
const { loadPartnerTokenClient } = require('../services/ssoDeveloperClient');
const { corsOrigins } = require('../constants/corsOrigins');
const { appPublicUrl } = require('../constants/lifeContext');
const { matchesRevision } = require('../utils/sessionRevision');
const { verifySsoSession, looksLikeSsoSession, ssoSessionRefusal } = require('./ssoRoutes');
const {
  OAuthError,
  ConsentInitiatorError,
  AutoApproveNotAllowedError,
  readInitiatorNonce,
  metadataDocuments,
  registerClient,
  startAuthorization,
  getConsentRequest,
  decideConsent,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  revokeToken,
  userInfoFromBearer,
  presentedClientCredentials,
} = require('../services/oauthService');

const router = express.Router();
const logger = createLogger('oauthRoutes');

// Limiters are defined on the hardening branch; until it is merged they are pass-through.
const passthrough = (req, res, next) => next();
const lim = (name) => (rateLimiters && rateLimiters[name]) || passthrough;

function logUnexpected(error) {
  logger.error('OAuth endpoint failed', { message: error && error.message, name: error && error.name });
}

/**
 * The one answer that is neither success nor an OAuth error: the consent came from a browser
 * that did not start this authorization (item 1). The Wallet renders it as "this sign-in was
 * started on another device or browser — start again from {client}"; nothing is redirected and
 * no code exists (an OAuth error here would have to travel to `redirect_uri`, i.e. to the
 * attacker who set the request up).
 */
function sendInitiatorMismatch(res, error) {
  res.set('Cache-Control', 'no-store');
  return res.status(409).json({
    status: 'fail',
    code: error.code,
    message: error.clientName
      ? `This sign-in was started on another device or browser. Start again from ${error.clientName}.`
      : 'This sign-in was started on another device or browser. Start again from the application.',
    data: { reason: error.reason, clientId: error.clientId, clientName: error.clientName },
  });
}

/**
 * `auto: true` for a client / entry type SSO_TGE_AUTO_APPROVE does not allow. Not an OAuth error
 * either: nothing was consumed, and the Wallet simply shows the manual Allow / Deny page.
 */
function sendAutoApproveNotAllowed(res, error) {
  res.set('Cache-Control', 'no-store');
  return res.status(403).json({
    status: 'fail',
    code: error.code,
    message: 'Automatic approval is not enabled for this sign-in. Choose Allow or Deny.',
    data: { entry: error.entry },
  });
}

/** OAuthError → its status/code; anything else → 500 server_error with NO internal detail. */
function sendOAuthError(res, error) {
  if (error instanceof ConsentInitiatorError) return sendInitiatorMismatch(res, error);
  if (error instanceof AutoApproveNotAllowedError) return sendAutoApproveNotAllowed(res, error);
  const known = error instanceof OAuthError;
  if (!known) logUnexpected(error);
  const status = known ? error.statusCode : 500;
  const body = {
    error: known ? error.error : 'server_error',
    error_description: known ? error.description : 'Unexpected error.',
  };
  if (status === 401 && body.error === 'invalid_client') {
    res.set('WWW-Authenticate', `Basic realm="${PARTNER_REALM}"`);
  }
  res.set('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

/** The style of the small pages this router renders itself (no external resource, CSP default-src 'none'). */
const PAGE_STYLE = `  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1c1f26;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
  main{background:#fff;border-radius:12px;max-width:440px;width:100%;padding:28px 24px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
  h1{font-size:1.2rem;margin:0 0 12px}
  p{margin:0 0 10px;line-height:1.5}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f0f1f4;padding:2px 6px;border-radius:6px;font-size:.92em}
  .muted{color:#5c6270;font-size:.92rem}
`;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Authorize-time failures that happen BEFORE client + redirect_uri are validated must never
 * leave the browser at an unregistered URI (RFC 6749 §4.1.2.1, RFC 9700 §4.11): render a page.
 */
function sendAuthorizeErrorPage(res, error) {
  if (!(error instanceof OAuthError)) logUnexpected(error);
  const status = error instanceof OAuthError ? error.statusCode : 500;
  const code = error instanceof OAuthError ? error.error : 'server_error';
  const description = error instanceof OAuthError ? error.description : 'Unexpected error.';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>DataDance sign-in could not start</title>
<style>
${PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>Sign-in could not start</h1>
<p>The application that sent you here is not registered correctly with DataDance, so we stopped before redirecting you anywhere.</p>
<p><code>${escapeHtml(code)}</code> — ${escapeHtml(description)}</p>
<p class="muted">Nothing was shared. Close this tab and start again from the application; if it keeps failing, contact the application's support.</p>
</main>
</body>
</html>`;
  res.set('Cache-Control', 'no-store');
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.set('Referrer-Policy', 'no-referrer');
  return res.status(status).type('html').send(html);
}

function readBearer(req) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)/i);
  return match?.[1] || null;
}

/** The one answer the Wallet page acts on: drop the session and log in normally. */
function ssoSessionExpired(res) {
  res.set('Cache-Control', 'no-store');
  return res.status(401).json({
    status: 'fail',
    code: 'SSO_SESSION_EXPIRED',
    message: 'This sign-in session has expired. Please sign in again.',
  });
}

/**
 * The request summary stays readable without a credential (the consent page loads it before
 * any login), but a credential that IS presented must be usable: a partner access token, an
 * MCP token or a stale JWT gets 401, never a free read (contract security: userJwt|ssoSession,
 * T12.5).
 */
function bearerMustVerify(req, res, next) {
  return readBearer(req) ? protect(req, res, next) : next();
}

/**
 * Phase 3: the two consent endpoints additionally accept the consent-only SSO session
 * (`ddc_sso_…`, contract ddc-sso-tge-v0.1), which is recognised by its prefix and verified
 * with SSO_SESSION_SECRET. Every other credential — above all the user JWT the MCP consent
 * flow uses — falls through to `fallback` unchanged.
 *
 * A session that does not verify (wrong secret, expired, unknown subject) is 401
 * `SSO_SESSION_EXPIRED`, and so is one that verifies but was revoked (kill switch, ticket row
 * gone, not the partner client — see ssoSessionRefusal). The session is NOT single-use: it may
 * answer any number of consent requests during its life. Which request's client it may answer
 * for is decided further down, by `decideConsent` for a decision and by the handler for the
 * request summary.
 */
function consentPrincipal(fallback) {
  return async (req, res, next) => {
    const token = readBearer(req);
    if (!looksLikeSsoSession(token)) return fallback(req, res, next);
    const claims = verifySsoSession(token);
    if (!claims) return ssoSessionExpired(res);
    try {
      const refusal = await ssoSessionRefusal(claims, req);
      if (refusal) {
        logger.warn('sso.session_rejected', { reason: refusal, ticketId: claims.jti, clientId: claims.clientId });
        return ssoSessionExpired(res);
      }
      const user = await prisma.user.findUnique({ where: { id: claims.userId } });
      if (!user || user.disabledAt || !matchesRevision(user, claims)) return ssoSessionExpired(res);
      req.user = withoutUserSecrets(user);
      // Consumed by decideConsent as ctx.clientId: the session may only answer for its client.
      req.ssoSession = { clientId: claims.clientId, jti: claims.jti };
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

router.get('/.well-known/oauth-authorization-server', (req, res) => {
  res.json(metadataDocuments(req).as);
});

router.get('/.well-known/openid-configuration', (req, res) => {
  res.json({
    ...metadataDocuments(req).as,
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['none'],
  });
});

router.get('/.well-known/oauth-protected-resource', (req, res) => {
  res.json(metadataDocuments(req).resourceDoc);
});

router.get('/.well-known/oauth-protected-resource/mcp', (req, res) => {
  res.json(metadataDocuments(req).resourceDoc);
});

router.get('/.well-known/oauth-protected-resource/partner/sso', (req, res) => {
  res.json(metadataDocuments(req).partnerResourceDoc);
});
router.get('/.well-known/oauth-protected-resource/partner/tge', (req, res) => {
  res.json(metadataDocuments(req).partnerResourceDoc);
});

// OpenAI plugin domain check. The body must be this token alone, not JSON.
const OPENAI_APPS_CHALLENGE = 'MIztRJW4ZijXu_1jcd78AGzNlUN5fcXJlEnOuEzCP8c';
router.get('/.well-known/openai-apps-challenge', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('text/plain; charset=utf-8').send(OPENAI_APPS_CHALLENGE);
});

router.post('/oauth/register', lim('oauthRegister'), async (req, res) => {
  try {
    return res.status(201).json(await registerClient(req.body || {}));
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

router.get('/oauth/authorize', lim('oauthAuthorize'), async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    // `res` carries the `__Host-ddc_authz` cookie this authorization is bound to (item 1).
    return res.redirect(302, await startAuthorization(req, req.query || {}, res));
  } catch (error) {
    if (error instanceof OAuthError && error.redirectable && error.redirectTo) {
      return res.redirect(302, error.redirectTo);
    }
    return sendAuthorizeErrorPage(res, error);
  }
});

/**
 * The confidential client whose credentials THIS request presents and which VERIFY (enabled partner
 * client, correct secret), or null. Registry clients read current credential fields; configured
 * clients read current process configuration. Any malformed or
 * ambiguous credential is simply "not authenticated" here — the handler still answers it properly.
 */
async function verifiedConfidentialClientId(req) {
  try {
    const presented = presentedClientCredentials(req, req.body || {});
    if (!presented || !presented.clientSecret) return null;
    const client = await loadPartnerTokenClient(presented.clientId, req);
    if (!client || !client.enabled) return null;
    return verifyClientSecret(client, presented.clientSecret) ? client.clientId : null;
  } catch {
    return null;
  }
}

/**
 * /oauth/token limiting (A4). The partner exchanges every user's code from ONE server IP, so a
 * per-IP budget that also counts its authenticated exchanges caps the whole campaign (it was 20 a
 * minute). Therefore:
 *   - verified confidential client → per-client_id ceiling only (OAUTH_TOKEN_CLIENT_MAX_PER_MIN,
 *     default 3000; a runaway-loop catcher, not a security control). Its successes AND its
 *     invalid_grant answers (double submits, expired codes — ordinary user behaviour at campaign
 *     scale) never spend the per-IP budget;
 *   - everything else — no/unknown client authentication, a wrong secret, public (MCP) clients —
 *     → the per-IP limiter as before, counted on entry. That is the brute-force surface: nobody
 *     without the secret gets past it, and codes/verifiers of public clients stay IP-limited.
 */
function clientAwareLimit(ipLimiter, clientLimiter) {
  return (req, res, next) => {
    Promise.resolve(verifiedConfidentialClientId(req))
      .then((clientId) => {
        if (clientId) {
          req.oauthTokenClientId = clientId;
          return lim(clientLimiter)(req, res, next);
        }
        return lim(ipLimiter)(req, res, next);
      })
      .catch(next);
  };
}

const tokenRateLimit = clientAwareLimit('oauthToken', 'oauthTokenClient');
// /oauth/revoke gets the same split: the partner revokes on each user logout from one server IP.
const revokeRateLimit = clientAwareLimit('oauthRevoke', 'oauthRevokeClient');

router.post('/oauth/token', tokenRateLimit, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  try {
    const body = req.body || {};
    if (body.grant_type === 'authorization_code') {
      loginStep(req, 'codeExchange');
      return res.json(await exchangeAuthorizationCode(req, body));
    }
    if (body.grant_type === 'refresh_token') {
      loginStep(req, 'refresh');
      return res.json(await exchangeRefreshToken(body));
    }
    throw new OAuthError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

router.post('/oauth/revoke', revokeRateLimit, async (req, res) => {
  try {
    const body = req.body || {};
    loginStep(req, 'revoke');
    await revokeToken(body.token || body.refresh_token, { req, body });
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ revoked: true });
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

router.get('/oauth/userinfo', async (req, res) => {
  try {
    const token = readBearer(req);
    if (!token) {
      return res.status(401).json({ error: 'invalid_token', error_description: 'Bearer token required.' });
    }
    return res.json(await userInfoFromBearer(token));
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

router.get('/api/oauth/requests/:id', consentPrincipal(bearerMustVerify), async (req, res) => {
  try {
    const session = req.ssoSession && { ...req.ssoSession, userId: req.user.id };
    const data = await getConsentRequest(req.params.id, session);
    if (req.ssoSession && req.ssoSession.clientId !== data.clientId) {
      logger.warn('SSO session presented for another client', { requestId: req.params.id });
      res.set('Cache-Control', 'no-store');
      return res.status(401).json({
        status: 'fail',
        code: 'UNAUTHORIZED',
        message: 'This session is bound to a different client.',
      });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ status: 'success', data });
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

/**
 * Parse the consent decision. `express.urlencoded` is mounted before these routes, so a
 * form-encoded `allow=false` arrives as the STRING "false" — truthy. Only a real boolean `true`
 * or the string "true" is consent; anything else present is a denial; absent is malformed.
 * Returns true | false | null (absent).
 */
function parseAllow(value) {
  if (value === true || value === 'true') return true;
  if (value === undefined || value === null) return null;
  return false;
}

/**
 * The optional `auto` flag (SSO_TGE_AUTO_APPROVE). Absent / false → a manual decision, exactly
 * as before. true (or the form-encoded "true") → an automatic Allow. Anything else is malformed:
 * a flag that widens what a request may do is never guessed at. Returns true | false | null.
 */
function parseAuto(value) {
  if (value === undefined || value === null || value === false || value === 'false') return false;
  if (value === true || value === 'true') return true;
  return null;
}

/**
 * The decision a consent POST carries, decided: `redirectTo` for the browser (a code, or the
 * client's error), or a thrown OAuthError / ConsentInitiatorError / AutoApproveNotAllowedError.
 * Shared by the JSON endpoint and the form endpoint below, so both decide exactly alike.
 */
async function decideFromRequest(req) {
  const allow = parseAllow(req.body?.allow);
  if (allow === null) {
    throw new OAuthError(400, 'invalid_request', 'allow must be true or false.');
  }
  const auto = parseAuto(req.body?.auto);
  if (auto === null) {
    throw new OAuthError(400, 'invalid_request', 'auto must be true or false.');
  }
  if (auto && allow !== true) {
    throw new OAuthError(400, 'invalid_request', 'auto requires allow=true.');
  }
  // req.authClaims is set by `protect` (P0 verified-login claims); an SSO session carries no
  // claims of its own — the verified-login check happened when the ticket was minted.
  const initiatorNonce = readInitiatorNonce(req);
  const ctx = req.ssoSession
    ? { kind: 'sso_ticket', ...req.ssoSession, userId: req.user.id, initiatorNonce }
    : { kind: 'user_jwt', claims: req.authClaims, initiatorNonce };
  // Only an automatic Allow carries the flag, so a manual decision reaches decideConsent
  // with exactly the context it always had.
  if (auto) ctx.auto = true;
  return decideConsent(req.user, req.body?.requestId, allow, ctx);
}

// The limiter runs AFTER the principal is known, so its `userOrIp` key is the user: one person's
// decisions never throttle everyone else behind the same NAT (event Wi-Fi, carrier CGNAT). Before
// the mount-order fix this was only true by accident (an earlier router's `protect` set req.user).
router.post('/api/oauth/consent', consentPrincipal(protect), lim('consent'), async (req, res) => {
  try {
    const redirectTo = await decideFromRequest(req);
    res.set('Cache-Control', 'no-store');
    return res.json({ status: 'success', data: { redirectTo } });
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

// ---------------------------------------------------------------------------
// The same decision as a top-level form submission
// ---------------------------------------------------------------------------

/**
 * Web origins whose consent page may submit the decision form: the origins allowed to call this
 * API with credentials (src/constants/corsOrigins.js) and the origin of APP_PUBLIC_URL, which is
 * where /oauth/authorize sends the browser for consent.
 */
function consentFormOrigins() {
  const origins = new Set(corsOrigins());
  try {
    origins.add(new URL(appPublicUrl()).origin);
  } catch {
    // an unparsable APP_PUBLIC_URL adds nothing
  }
  return origins;
}

/**
 * The answer page of the form endpoint when nothing was decided. The browser has navigated to
 * this API, so every refusal (from this route, `protect`, the SSO session check, the limiter or
 * the error handler) is a short HTML page instead of JSON; see `consentFormPages`.
 */
function sendConsentFormPage(res, body) {
  const status = res.statusCode >= 400 ? res.statusCode : 400;
  const data = body && typeof body === 'object' ? body : {};
  const message =
    [data.message, data.error_description].find((value) => typeof value === 'string' && value.trim()) ||
    'The sign-in could not be completed.';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>DataDance sign-in was not completed</title>
<style>
${PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>Sign-in was not completed</h1>
<p>${escapeHtml(message)}</p>
<p class="muted">Nothing was shared. Go back to the sign-in page and try again, or start again from the application.</p>
</main>
</body>
</html>`;
  res.set('Cache-Control', 'no-store');
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.set('Referrer-Policy', 'no-referrer');
  res.removeHeader('WWW-Authenticate');
  return res.status(status).type('html').send(html);
}

/** Every JSON answer on the form route becomes the page above (the success answer is a 303). */
function consentFormPages(req, res, next) {
  res.json = (body) => sendConsentFormPage(res, body);
  next();
}

/**
 * The form endpoint's own checks, before the principal:
 *   - the body is application/x-www-form-urlencoded (what an HTML form sends);
 *   - the Origin header is one of `consentFormOrigins()` — a page anywhere else cannot submit it;
 *   - the credential is the `access_token` field (RFC 6750 §2.2: the user JWT or the consent-only
 *     SSO session the JSON endpoint takes as a Bearer header). It is handed on as that header, so
 *     `consentPrincipal(protect)` verifies it exactly as for the JSON endpoint. A request that
 *     also carries an Authorization header is refused: one credential, one way.
 * The `__Host-ddc_authz` cookie travels with the navigation itself (same site, SameSite=Lax), so
 * the initiator check in decideConsent runs unchanged.
 */
function consentFormGate(req, res, next) {
  if (!req.is('application/x-www-form-urlencoded')) {
    return res.status(415).json({ status: 'fail', message: 'Submit the consent decision as a form.' });
  }
  const origin = req.get('origin');
  if (!origin || !consentFormOrigins().has(origin)) {
    logger.warn('oauth.consent_form_origin_refused', { origin: origin ? String(origin).slice(0, 200) : null });
    return res.status(403).json({ status: 'fail', message: 'This sign-in page is not allowed to submit the decision.' });
  }
  const token = req.body?.access_token;
  if (req.get('authorization')) {
    return res.status(400).json({ status: 'fail', message: 'Present the credential once.' });
  }
  if (typeof token === 'string' && token.trim()) {
    req.headers.authorization = `Bearer ${token.trim()}`;
  }
  return next();
}

/**
 * POST /oauth/consent — the decision of POST /api/oauth/consent submitted by the Wallet's consent
 * page as a top-level form (fields requestId, allow, auto, access_token) instead of a fetch. The
 * Wallet uses it when its fetch of the JSON endpoint fails before any answer arrives. The
 * principal, the limiter and `decideFromRequest` are the JSON endpoint's; the answer is a
 * navigation: 303 to the URL the JSON endpoint would return as `redirectTo` (the client's
 * redirect_uri with a code or an error), or a page saying why nothing was decided.
 */
router.post('/oauth/consent', consentFormPages, consentFormGate, consentPrincipal(protect), lim('consent'), async (req, res) => {
  try {
    const redirectTo = await decideFromRequest(req);
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    return res.redirect(303, redirectTo);
  } catch (error) {
    return sendOAuthError(res, error);
  }
});

module.exports = router;
