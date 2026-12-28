const { stage } = require('../utils/loginObservation');
/**
 * Phase 3 — App→browser hand-off (contract ddc-sso-tge-v0.1 `/api/sso/*`, plan §2.8).
 *
 * The Wallet App holds the DDC user JWT inside its WebView and must never hand it to the
 * system browser. Instead it mints a one-time TICKET here, opens
 * `${APP_PUBLIC_URL}/sso/continue#ticket=…` in the SYSTEM browser (fragment only, so no
 * proxy/CDN/referer ever sees it), and that page exchanges the ticket for a consent-only
 * SSO SESSION.
 *
 * Two properties carry the whole design:
 *   - the ticket is single-use. Only its sha256 is stored, and it is consumed with one
 *     conditional `updateMany` (`consumedAt: null`, `expiresAt > now`); the reason for the
 *     failure is read only AFTER that write, so two concurrent exchanges cannot both win.
 *   - the session is consent-only. It is an HS256 JWT signed with a DEDICATED
 *     `SSO_SESSION_SECRET` (never `JWT_SECRET`) and carries the `ddc_sso_` prefix, so
 *     `protect` — which verifies against `JWT_SECRET` — rejects it everywhere else (T12).
 *     Only `GET /api/oauth/requests/:id` and `POST /api/oauth/consent` accept it, and only
 *     for the client it is bound to.
 *
 * Decision 37: the session lives as long as the in-App partner page (SSO_APP_SESSION_TTL_SEC,
 * default and ceiling 12 h, floor 300 s) and is NOT single-use, so the page can consent again
 * after the partner's 5-minute access token expires without a new ticket. Because it now
 * outlives a restart, it is also tied to its ticket row (`jti`): the session is accepted only
 * while that consumed row still exists and the partner client is enabled, and a boot with the
 * kill switch off deletes every ticket row (partnerKillSwitch), so a later re-enable cannot
 * revive a session issued before it.
 *
 * Nothing here logs a ticket or a session token; only their ids.
 */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../utils/prisma');
const { protect } = require('../middlewares/authMiddleware');
const { rateLimiters } = require('../middlewares/rateLimitMiddleware');
const { createLogger } = require('../utils/logger');
const { appPublicUrl } = require('../constants/lifeContext');
const { maskEmail, sha256Hex } = require('../constants/partnerClient');
const { loadPartnerClient } = require('../services/ssoDeveloperClient');
const { isCEndSubject } = require('../services/dataLicenceConsent');

const router = express.Router();
const { bindInitiator } = require('../services/oauthService');
const { configuredPlanet, issueWalletOpen } = require('../services/planetWalletOpen');
const logger = createLogger('ssoRoutes');

const passthrough = (req, res, next) => next();
const lim = (name) => (rateLimiters && rateLimiters[name]) || passthrough;

// Mirror of web3authIdentity.EXTERNAL_WALLET_VERIFIER, asserted equal in
// test/unit/ssoHandoff.test.js. Copied rather than imported so that reading an e-mail column
// does not drag the Web3Auth JWKS boot assertion into every module that mounts these routes.
const EXTERNAL_WALLET_VERIFIER = 'external-wallet';

const TICKET_PREFIX = 'tk_';
const TICKET_BYTES = 32;
const SSO_SESSION_PREFIX = 'ddc_sso_';
const SSO_SESSION_AUDIENCE = 'ddc-sso';
const DEFAULT_TICKET_TTL_SEC = 60;
// Decision 37: the App entry's consent-only session lasts as long as the in-App page.
const DEFAULT_SESSION_TTL_SEC = 12 * 60 * 60;
const MIN_SESSION_TTL_SEC = 300;
const MAX_SESSION_TTL_SEC = 12 * 60 * 60;

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Read on every call so a redeploy-free env change takes effect and tests can set it. */
function ticketTtlSec() {
  return positiveInt(process.env.SSO_TICKET_TTL_SEC, DEFAULT_TICKET_TTL_SEC);
}

/**
 * SSO_APP_SESSION_TTL_SEC, clamped to 300..43200. Unset or not a number → the 12 h default;
 * out of range → the nearest bound, so a typo can never mint a session longer than 12 h.
 */
function sessionTtlSec() {
  const parsed = Number.parseInt(String(process.env.SSO_APP_SESSION_TTL_SEC ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_SESSION_TTL_SEC;
  return Math.min(MAX_SESSION_TTL_SEC, Math.max(MIN_SESSION_TTL_SEC, parsed));
}

function sessionSecret() {
  return String(process.env.SSO_SESSION_SECRET || '').trim();
}

let unrecognizedPresentationWarned = false;

/**
 * How the App should show the partner hand-off. Read on every call so a redeploy-free env
 * change (the remote kill switch) takes effect immediately. Any value other than 'webview'
 * (including empty/unset) fails safe: unset defaults to 'webview', anything unrecognized falls
 * back to 'browser', the one value guaranteed to always work.
 */
function appPresentation() {
  const value = String(process.env.SSO_TGE_APP_PRESENTATION ?? '').trim().toLowerCase();
  if (value === '' || value === 'webview') return 'webview';
  if (value !== 'browser' && !unrecognizedPresentationWarned) {
    unrecognizedPresentationWarned = true;
    logger.warn('sso.app_presentation_unrecognized', { value });
  }
  return 'browser';
}

/** `URL.host` for each https URL; unparsable or non-https entries are skipped. Order kept, deduped. */
function httpsHosts(urls) {
  const hosts = [];
  const seen = new Set();
  for (const raw of urls || []) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    const host = parsed.host.toLowerCase();
    if (seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

/** `{ status:'fail', code, message }` — the existing DataDance API error envelope. */
function fail(res, status, code, message) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ status: 'fail', code, message });
}

/**
 * Display hint only. `null` when the account has no usable e-mail, and also when the row is
 * an external-wallet login: those accounts carry the wallet address in the e-mail column
 * (web3authIdentity.accountEmailFor), which must never be shown as an e-mail.
 */
function subjectEmailMasked(user) {
  if (!user || user.web3authVerifier === EXTERNAL_WALLET_VERIFIER) return null;
  return maskEmail(user.email);
}

function newTicket() {
  return `${TICKET_PREFIX}${crypto.randomBytes(TICKET_BYTES).toString('base64url')}`;
}

/** The consent-only session: `ddc_sso_` + HS256 JWT signed with SSO_SESSION_SECRET. */
function signSsoSession({ userId, clientId, jti, sessionRevision }, { ttlSec = sessionTtlSec(), now = Date.now() } = {}) {
  const secret = sessionSecret();
  if (!secret) throw new Error('SSO_SESSION_SECRET is not configured');
  const iat = Math.floor(now / 1000);
  const token = jwt.sign(
    { sub: userId, sessionRevision, aud: SSO_SESSION_AUDIENCE, cid: clientId, jti, iat, exp: iat + ttlSec },
    secret,
    { algorithm: 'HS256' },
  );
  return { token: `${SSO_SESSION_PREFIX}${token}`, expiresIn: ttlSec };
}

/** Cheap shape test: tells an SSO session apart from a user JWT before any verification. */
function looksLikeSsoSession(token) {
  return typeof token === 'string' && token.startsWith(SSO_SESSION_PREFIX);
}

/**
 * `{ userId, clientId, jti, exp }` for a valid session, `null` for anything else
 * (wrong secret, wrong audience, expired, malformed, or no secret configured).
 */
function verifySsoSession(token) {
  const secret = sessionSecret();
  if (!secret || !looksLikeSsoSession(token)) return null;
  try {
    const claims = jwt.verify(token.slice(SSO_SESSION_PREFIX.length), secret, {
      algorithms: ['HS256'],
      audience: SSO_SESSION_AUDIENCE,
    });
    if (!claims || typeof claims.sub !== 'string' || !claims.sub) return null;
    if (typeof claims.cid !== 'string' || !claims.cid) return null;
    return { userId: claims.sub, sessionRevision: claims.sessionRevision, clientId: claims.cid, jti: claims.jti || null, exp: claims.exp };
  } catch {
    return null;
  }
}

/**
 * Why a VERIFIED session must still be refused, or null when it is live. Checked on every use,
 * because the session lives for hours:
 *   - its client must still be the enabled partner client with an App hand-off target (the kill
 *     switch, and the same test the exchange applies);
 *   - its ticket row (`jti`) must still exist, consumed, for the same user and client. The boot
 *     half of the kill switch deletes those rows, which revokes every outstanding session.
 */
async function ssoSessionRefusal(claims, req) {
  const client = await loadPartnerClient(claims.clientId, req);
  if (!client || !client.enabled || !client.initiateLoginUri) return 'client_disabled';
  if (typeof claims.jti !== 'string' || !claims.jti) return 'ticket_missing';
  const row = await prisma.ssoTicket.findUnique({ where: { id: claims.jti } });
  if (!row || !row.consumedAt || row.userId !== claims.userId || row.clientId !== claims.clientId) {
    return 'ticket_missing';
  }
  return null;
}

/**
 * POST /api/sso/app-ticket — auth: user JWT. Body `{ client_id }`.
 * Rate limit after `protect` so the bucket is per user (5/min), not per IP.
 */
router.post('/app-ticket', protect, lim('ssoTicket'), (req, res, next) => mintTicket(req, res, next, false));

// Strictly an optimization for top-level Wallet's credentialed API fetch. Browser
// metadata alone is not proof of a click or of identity. Never accept a caller's
// ticket, user, destination, or consent decision. Keep both original rate buckets.
function walletWebOnly(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const origin = 'https://app.datadance.ai';
  if (appPublicUrl() !== origin || req.get('Origin') !== origin || req.get('Host') !== 'api.datadance.ai' ||
      (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/$/, '') !== 'https://api.datadance.ai' ||
      req.get('Sec-Fetch-Site') !== 'same-site' || req.get('Sec-Fetch-Mode') !== 'cors' ||
      req.get('Sec-Fetch-Dest') !== 'empty' || !req.is('application/json') ||
      Object.keys(req.query).length || Object.keys(req.body || {}).length !== 1 ||
      typeof req.body?.client_id !== 'string' || !req.body.client_id ||
      req.body.client_id !== process.env.SSO_WALLET_PLANET_CLIENT_ID ||
      !rateLimiters?.ssoTicket || !rateLimiters?.ssoExchange) {
    return fail(res, 403, 'WALLET_OPEN_UNAVAILABLE', 'Use the standard Wallet hand-off.');
  }
  return next();
}

router.post('/planet/open', walletWebOnly, protect, lim('ssoTicket'), lim('ssoExchange'),
  (req, res, next) => mintTicket(req, res, next, true));

async function mintTicket(req, res, next, direct) {
  try {
    const clientId = typeof req.body?.client_id === 'string' ? req.body.client_id.trim() : '';
    if (!clientId) return fail(res, 400, 'SSO_CLIENT_UNKNOWN', 'client_id is required.');

    stage(req, 'partnerCheck');
    const client = await loadPartnerClient(clientId, req);
    if (!client) return fail(res, 400, 'SSO_CLIENT_UNKNOWN', 'This client is not registered with DataDance.');
    // No initiate_login_uri means the hand-off cannot complete: refuse it here rather than
    // mint a ticket that can only fail at exchange. The environment's client takes it from
    // SSO_TGE_INITIATE_LOGIN_URI, a database partner client from its row (developer rows: never).
    if (!client.enabled || !client.initiateLoginUri) {
      logger.warn('sso.ticket_rejected', { reason: 'client_disabled', clientId: client.clientId, userId: req.user.id });
      return fail(res, 403, 'CLIENT_DISABLED', 'This client is not available.');
    }
    if (direct && (!configuredPlanet(client) || client.clientId !== clientId)) {
      return fail(res, 403, 'WALLET_OPEN_UNAVAILABLE', 'Use the standard Wallet hand-off.');
    }
    // Without the session key the exchange would consume the ticket and then fail: refuse first.
    // The boot check requires the key while SSO_TGE_ENABLED is on, so this is a backstop.
    if (!sessionSecret()) {
      logger.error('sso.ticket_rejected', { reason: 'session_secret_missing', clientId: client.clientId, userId: req.user.id });
      return fail(res, 403, 'CLIENT_DISABLED', 'This client is not available.');
    }
    if (!isCEndSubject(req.user)) {
      return fail(res, 403, 'ORG_NOT_ALLOWED', 'Organization accounts cannot sign in to this partner.');
    }
    if (req.user.disabledAt) {
      return fail(res, 403, 'ACCOUNT_DISABLED', 'This account has been disabled.');
    }
    if (client.requireVerifiedSession && !(Number(req.authClaims?.ver) >= 2)) {
      logger.warn('sso.ticket_rejected', { reason: 'unverified_session', clientId: client.clientId, userId: req.user.id });
      return fail(res, 403, 'VERIFIED_SESSION_REQUIRED', 'Please sign in again to continue.');
    }

    const ticket = newTicket();
    const expiresIn = ticketTtlSec();
    stage(req, 'createTicket');
    const row = await prisma.ssoTicket.create({
      data: {
        ticketHash: sha256Hex(ticket),
        userId: req.user.id,
        clientId: client.clientId,
        expiresAt: new Date(Date.now() + expiresIn * 1000),
      },
    });
    logger.info('sso.ticket_minted', {
      ticketId: row.id, userId: req.user.id, clientId: client.clientId, expiresIn,
    });

    if (direct) return exchangeTicket(req, res, next, ticket, row.id);
    res.set('Cache-Control', 'no-store');
    return res.json({
      status: 'success',
      data: {
        ticket,
        expires_in: expiresIn,
        // Fragment, never query: the static host that serves /sso/continue never sees it.
        continue_url: `${appPublicUrl()}/sso/continue#ticket=${encodeURIComponent(ticket)}`,
        // Additive fields for the App's in-App PartnerWebView (§ in-app partner page). A
        // 'browser' value is the remote kill switch back to the system browser sheet; the
        // ticket above is minted exactly the same either way.
        presentation: appPresentation(),
        client_name: client.clientName,
        // Only the partner's own hosts; the App adds its own app/API hosts itself.
        partner_hosts: httpsHosts([client.initiateLoginUri, ...client.redirectUris]),
      },
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/sso/ticket/exchange — public. Body `{ ticket }`.
 * The conditional update IS the single-use guarantee; the lookup that distinguishes
 * expired / used / unknown runs only when that update changed nothing.
 */
router.post('/ticket/exchange', lim('ssoExchange'), (req, res, next) =>
  exchangeTicket(req, res, next, typeof req.body?.ticket === 'string' ? req.body.ticket : '', null));

async function exchangeTicket(req, res, next, ticket, directId) {
  try {
    if (!ticket) return fail(res, 400, 'TICKET_INVALID', 'ticket is required.');

    const ticketHash = sha256Hex(ticket);
    const now = new Date();
    stage(req, 'claimTicket');
    const consumed = await prisma.ssoTicket.updateMany({
      where: { ticketHash, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (consumed.count === 0) {
      const stale = await prisma.ssoTicket.findUnique({ where: { ticketHash } });
      const code = !stale ? 'TICKET_INVALID' : (stale.consumedAt ? 'TICKET_USED' : 'TICKET_EXPIRED');
      logger.warn('sso.exchange_rejected', { reason: code, ticketId: stale ? stale.id : null });
      return fail(res, 400, code, 'This sign-in link is no longer valid. Please try again from the app.');
    }

    stage(req, 'readTicket');
    const row = await prisma.ssoTicket.findUnique({ where: { ticketHash } });
    stage(req, 'exchangePartner');
    const client = await loadPartnerClient(row.clientId, req);
    if (!client || !client.enabled || !client.initiateLoginUri) {
      logger.warn('sso.exchange_rejected', { reason: 'client_disabled', ticketId: row.id, clientId: row.clientId });
      return fail(res, 403, 'CLIENT_DISABLED', 'This client is not available.');
    }

    stage(req, 'readUser');
    const user = await prisma.user.findUnique({ where: { id: row.userId } });
    if (!user) return fail(res, 400, 'TICKET_INVALID', 'This sign-in link is no longer valid.');
    if (user.disabledAt) return fail(res, 403, 'ACCOUNT_DISABLED', 'This account has been disabled.');

    if (directId !== null && (!configuredPlanet(client) || row.id !== directId ||
        row.clientId !== req.body.client_id || user.id !== req.user.id || !isCEndSubject(user) ||
        (client.requireVerifiedSession && !(Number(req.authClaims?.ver) >= 2)))) {
      return fail(res, 403, 'WALLET_OPEN_REJECTED', 'Restart sign-in from Wallet.');
    }
    if (user.identityChangedAt && (!row.createdAt || row.createdAt <= user.identityChangedAt)) {
      return fail(res, 400, 'TICKET_INVALID', 'This sign-in link is no longer valid.');
    }
    stage(req, 'session');
    const walletOpenId = configuredPlanet(client)
      ? await issueWalletOpen(prisma, row.id, bindInitiator(req, res)) : null;
    const session = signSsoSession({ userId: user.id, sessionRevision: user.sessionRevision, clientId: row.clientId, jti: row.id });
    logger.info('sso.ticket_exchanged', {
      ticketId: row.id, userId: user.id, clientId: row.clientId, expiresIn: session.expiresIn,
    });

    res.set('Cache-Control', 'no-store');
    return res.json({
      status: 'success',
      data: {
        session_token: session.token,
        ...(walletOpenId ? { wallet_open_id: walletOpenId } : {}),
        expires_in: session.expiresIn,
        client: {
          client_id: client.clientId,
          name: client.clientName,
          initiate_login_uri: client.initiateLoginUri,
        },
        subject: { email_masked: subjectEmailMasked(user) },
      },
    });
  } catch (error) {
    return next(error);
  }
}

// The router is the module export (one-line mount in app.js); the session helpers ride along
// so oauthRoutes can accept the same credential without a second copy of the rules.
module.exports = router;
module.exports.signSsoSession = signSsoSession;
module.exports.verifySsoSession = verifySsoSession;
module.exports.looksLikeSsoSession = looksLikeSsoSession;
module.exports.ssoSessionRefusal = ssoSessionRefusal;
module.exports.sessionTtlSec = sessionTtlSec;
module.exports.subjectEmailMasked = subjectEmailMasked;
module.exports.SSO_SESSION_PREFIX = SSO_SESSION_PREFIX;
module.exports.SSO_SESSION_AUDIENCE = SSO_SESSION_AUDIENCE;
module.exports.DEFAULT_TICKET_TTL_SEC = DEFAULT_TICKET_TTL_SEC;
module.exports.DEFAULT_SESSION_TTL_SEC = DEFAULT_SESSION_TTL_SEC;
module.exports.MIN_SESSION_TTL_SEC = MIN_SESSION_TTL_SEC;
module.exports.MAX_SESSION_TTL_SEC = MAX_SESSION_TTL_SEC;
