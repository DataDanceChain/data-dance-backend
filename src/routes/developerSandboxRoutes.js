// Synthetic OAuth only. No Wallet session, production token signer, user or asset lookup.
const crypto = require('node:crypto');
const express = require('express');
const prisma = require('../utils/prisma');
const { createRateLimiter, keyGenerators } = require('../middlewares/rateLimitMiddleware');
const sandbox = require('../services/developerSandbox');
const { digest } = sandbox;
const router = express.Router();
const limit = createRateLimiter({
  name: 'sandboxSso', windowMs: 60 * 1000, max: 60, errorFormat: 'oauth',
  message: 'Too many sandbox requests.', keyGenerator: keyGenerators.ip,
});
const random = () => crypto.randomBytes(32).toString('base64url');
const invalid = (res, error = 'invalid_request', status = 400) => res.status(status).json({ error });
const matches = (value, regex) => typeof value === 'string' && regex.test(value);

router.use((req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'origin',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff' });
  if (!sandbox.enabled()) return invalid(res, 'sandbox_unavailable', 404);
  return next();
});
router.use(express.urlencoded({ extended: false, limit: '8kb' }), express.json({ limit: '8kb' }));
router.use(require('../services/ssoDeveloperActivity').observe);
router.get('/metadata', (req, res) => res.json({
  ...sandbox.endpoints(), playground_enabled: !!sandbox.callback(),
  client_id: sandbox.playground, redirect_uri: sandbox.callback(), token_endpoint_auth_method: 'none',
}));

// Handle promise rejections on Express 4 without logging SQL arguments, codes or credentials.
function handle(fn) {
  return (req, res) => fn(req, res).catch(() => invalid(res, 'temporarily_unavailable', 503));
}

async function authorize(req, res) {
  const q = req.query;
  const client = await sandbox.lookup(q.client_id);
  if (client) req.activityClientId = client.clientId;
  if (!client || !client.redirectUris.includes(q.redirect_uri)) return invalid(res, 'invalid_client');
  if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' ||
      !matches(q.code_challenge, /^[\w-]{43}$/) || !matches(q.state, /^[\x21-\x7e]{1,512}$/) ||
      q.scope !== 'sso:identity' || (q.resource !== undefined && q.resource !== sandbox.endpoints().resource)) {
    return invalid(res);
  }
  if (req.method === 'GET') {
    const nonce = random();
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'nonce-" + nonce + "'");
    const label = client.clientName.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>DataDance Sandbox</title><style nonce="${nonce}">
      body{margin:0;min-height:100svh;display:grid;place-items:center;background:#f6f4f0;color:#1c1917;font:16px/1.5 system-ui}
      main{text-align:center;max-width:28rem;padding:1.5rem;overflow-wrap:anywhere}
      h1{font-size:1.6rem}p{opacity:.8}form{display:grid;gap:.75rem;margin-top:2rem}
      button{border:1px solid currentColor;border-radius:2rem;color:inherit;cursor:pointer;background:transparent;font:inherit;padding:.7rem}
      button:first-child{color:Canvas;background:CanvasText}html{color-scheme:light dark}
      @media(prefers-color-scheme:dark){body{background:#171615;color:#f6f4f0}}
      </style><main><h1>DataDance Sandbox</h1><strong>${label}</strong>
      <p>使用模拟身份测试，不会读取真实账号或钱包。<br>Use a simulated identity. No real account or wallet is accessed.</p>
      <form method="post"><button name="decision" value="allow">继续 / Continue</button>
      <button name="decision" value="deny">取消 / Cancel</button></form></main>`);
  }
  if (req.get('Origin') !== new URL(sandbox.endpoints().issuer).origin || req.method !== 'POST' || !['allow', 'deny'].includes(req.body?.decision)) return invalid(res);
  const redirect = new URL(q.redirect_uri);
  redirect.searchParams.set('state', q.state);
  redirect.searchParams.set('iss', sandbox.endpoints().issuer);
  if (req.body.decision === 'deny') {
    redirect.searchParams.set('error', 'access_denied');
  } else {
    const code = 'sbxc_' + random();
    await prisma.$executeRaw`DELETE FROM "DeveloperSandboxGrant" WHERE expires <= now()`;
    await prisma.$executeRaw`INSERT INTO "DeveloperSandboxGrant" (digest,"clientId",revision,challenge,redirect,expires)
      VALUES (${digest(code)},${client.clientId},${client.revision},${q.code_challenge},${q.redirect_uri},now()+interval '60 seconds')`;
    redirect.searchParams.set('code', code);
  }
  return res.redirect(303, redirect.href);
}
router.get('/oauth/authorize', limit, handle(authorize));
router.post('/oauth/authorize', limit, handle(authorize));

async function authenticate(body) {
  const client = await sandbox.lookup(body.client_id);
  if (!client) return null;
  if (client.clientId === sandbox.playground) return body.client_secret === undefined ? client : null;
  if (typeof body.client_secret !== 'string') return null;
  return crypto.timingSafeEqual(Buffer.from(digest(body.client_secret)), Buffer.from(client.secretHash)) ? client : null;
}

router.post('/oauth/token', limit, handle(async (req, res) => {
  const body = req.body || {};
  const client = await authenticate(body);
  if (!client) return invalid(res, 'invalid_client', 401);
  req.activityClientId = client.clientId;
  if (!client.redirectUris.includes(body.redirect_uri) || body.grant_type !== 'authorization_code' ||
      !matches(body.code, /^sbxc_[\w-]{43}$/) || !matches(body.code_verifier, /^[\w.~\-]{43,128}$/) ||
      (body.resource !== undefined && body.resource !== sandbox.endpoints().resource)) return invalid(res);
  const challenge = crypto.createHash('sha256').update(body.code_verifier).digest('base64url');
  const token = 'sbxt_' + random();
  // Atomic single-use exchange, even with multiple workers. Only hashes are persisted.
  const count = await prisma.$executeRaw`UPDATE "DeveloperSandboxGrant"
    SET digest=${digest(token)},challenge=NULL,issued=now(),expires=now()+interval '300 seconds'
    WHERE digest=${digest(body.code)} AND challenge=${challenge} AND "clientId"=${client.clientId}
      AND revision=${client.revision} AND redirect=${body.redirect_uri} AND expires > now()`;
  if (count !== 1) return invalid(res, 'invalid_grant');
  return res.json({ access_token: token, token_type: 'Bearer', scope: 'sso:identity', expires_in: 300 });
}));

router.get('/partner/sso/me', limit, handle(async (req, res) => {
  const token = /^Bearer (sbxt_[\w-]{43})$/i.exec(req.get('Authorization') || '')?.[1];
  if (!token) return invalid(res, 'invalid_token', 401);
  const [grant] = await prisma.$queryRaw`SELECT * FROM "DeveloperSandboxGrant"
    WHERE digest=${digest(token)} AND challenge IS NULL AND expires > now()`;
  const client = grant && await sandbox.lookup(grant.clientId);
  if (!client || grant.revision !== client.revision || !client.redirectUris.includes(grant.redirect)) {
    return invalid(res, 'invalid_token', 401);
  }
  req.activityClientId = client.clientId;
  return res.json({ environment: 'sandbox', sub: 'demo_' + digest(client.clientId).slice(0, 24),
    client_id: client.clientId, issued_at: grant.issued, expires_at: grant.expires, email_masked: 'd***@example.test' });
}));

router.post('/oauth/revoke', limit, handle(async (req, res) => {
  const body = req.body || {};
  const client = await authenticate(body);
  if (!client) return invalid(res, 'invalid_client', 401);
  req.activityClientId = client.clientId;
  if (matches(body.token, /^sbxt_[\w-]{43}$/)) {
    await prisma.$executeRaw`DELETE FROM "DeveloperSandboxGrant"
      WHERE digest=${digest(body.token)} AND "clientId"=${client.clientId}`;
  }
  return res.status(200).json({});
}));

module.exports = router;
