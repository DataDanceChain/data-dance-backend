/**
 * Mount order of the REAL application (src/app.js), not a hand-assembled express() app.
 *
 * Every other SSO test mounts the routers it needs on a fresh express(); that is exactly how a
 * router-wide `router.use(protect)` in an earlier `/api` router (crawlerRoutes) stayed invisible
 * while it answered 401 for the public ticket exchange and for every SSO-session request. This
 * file loads src/app itself so the composition is what is under test.
 */
const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { installMockPrisma } = require('../helpers/mockPrisma');
const { listenLoopback } = require('../helpers/loopbackServer');

const prisma = installMockPrisma();
// `protect` constructs its own PrismaClient at load; route it to the same in-memory store.
require.cache[require.resolve('@prisma/client')].exports = {
  PrismaClient: function PrismaClient() {
    return prisma;
  },
};

const SECRET_HASH = crypto.createHash('sha256').update('tge-secret-dev').digest('hex');
const JWT_SECRET = 'ddc-user-session-secret';
const SSO_SESSION_SECRET = 'ddc-sso-session-secret-different';

Object.assign(process.env, {
  LOG_LEVEL: 'error',
  WEB3AUTH_VERIFY_MODE: 'off',
  // passWebServiceController builds an APNs provider at load time; identifiers only.
  APNS_KEY_ID: 'TESTKEY001',
  APNS_TEAM_ID: 'TESTTEAM01',
  SSO_ENVIRONMENT: 'test',
  SSO_TGE_ENABLED: 'true',
  SSO_TGE_CLIENT_ID: 'tge-test',
  SSO_TGE_CLIENT_NAME: 'DDC TGE',
  SSO_TGE_CLIENT_SECRET_SHA256: SECRET_HASH,
  SSO_TGE_REDIRECT_URIS: 'https://tge.example.com/oauth/callback',
  SSO_TGE_INITIATE_LOGIN_URI: 'https://tge.example.com/login/ddc',
  PUBLIC_BASE_URL: 'https://api.test.local',
  APP_PUBLIC_URL: 'https://app.test.local',
  JWT_SECRET,
  SSO_SESSION_SECRET,
  APP_MIN_VERSION_IOS: '2.1.0',
});

const app = require('../../src/app');

// A loopback-bound server for supertest (see test/helpers/loopbackServer.js).
let server;
before(async () => { server = await listenLoopback(app); });
after(() => new Promise((resolve) => server.close(resolve)));
const { signSsoSession } = require('../../src/routes/ssoRoutes');
const { clearRateLimitStore } = require('../../src/middlewares/rateLimitMiddleware');

const user = {
  id: 'user-mount-1',
  email: 'mount@example.com',
  isOrganization: false,
  userType: 'regular',
  disabledAt: null,
  createdAt: new Date('2025-01-01T00:00:00Z'),
};

function pendingRequest(id) {
  return {
    id,
    clientId: 'tge-test',
    redirectUri: 'https://tge.example.com/oauth/callback',
    state: 's'.repeat(24),
    codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    codeChallengeMethod: 'S256',
    resource: 'https://api.test.local/partner/tge',
    scope: 'tge:identity',
    expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    consumedAt: null,
    codeHash: null,
    initiatorHash: null,
    initiatorMismatchCount: 0,
  };
}

function redeemedTicket(id) {
  const past = new Date(Date.now() - 60 * 1000);
  return { id, ticketHash: `hash-${id}`, userId: user.id, clientId: 'tge-test', expiresAt: past, consumedAt: past };
}

describe('src/app mount order', () => {
  before(() => {
    assert.equal(typeof app, 'function', 'src/app must export the express application');
  });

  beforeEach(() => {
    clearRateLimitStore();
    prisma._reset?.();
    prisma.user.rows.splice(0, prisma.user.rows.length, { ...user });
    prisma.oAuthAuthorization.rows.splice(0, prisma.oAuthAuthorization.rows.length, pendingRequest('req-mount-1'));
    // An SSO session is live only while its redeemed ticket row exists (decision 37).
    prisma.ssoTicket.rows.splice(0, prisma.ssoTicket.rows.length, ...['j-1', 'j-2', 'j-3', 'j-4'].map(redeemedTicket));
  });

  it('GET / on the API host redirects a browser to the developer docs next to the web app', async () => {
    const res = await request(server).get('/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://app.test.local/developers/docs.html');
  });

  it('an unauthenticated POST /api/sso/ticket/exchange reaches its handler (400 TICKET_INVALID, not 401)', async () => {
    const res = await request(server).post('/api/sso/ticket/exchange').send({});
    assert.equal(res.status, 400, `got ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, 'TICKET_INVALID');
  });

  it('an SSO-session bearer on GET /api/oauth/requests/:id reaches its handler', async () => {
    const { token } = signSsoSession({ userId: user.id, clientId: 'tge-test', jti: 'j-1' });
    const res = await request(server).get('/api/oauth/requests/req-mount-1').set('Authorization', `Bearer ${token}`);
    assert.equal(res.status, 200, `got ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.data.id, 'req-mount-1');
    assert.equal(res.body.data.clientId, 'tge-test');
  });

  it('an SSO-session bearer on POST /api/oauth/consent reaches its handler', async () => {
    const { token } = signSsoSession({ userId: user.id, clientId: 'tge-test', jti: 'j-2' });
    const res = await request(server)
      .post('/api/oauth/consent')
      .set('Authorization', `Bearer ${token}`)
      .send({ requestId: 'req-mount-1', allow: false });
    assert.equal(res.status, 200, `got ${res.status} ${JSON.stringify(res.body)}`);
    assert.match(res.body.data.redirectTo, /^https:\/\/tge\.example\.com\/oauth\/callback\?error=access_denied/);
  });

  it('the form decision POST /oauth/consent reaches its handler with its body parsed (303 to the client)', async () => {
    const { token } = signSsoSession({ userId: user.id, clientId: 'tge-test', jti: 'j-2' });
    const res = await request(server)
      .post('/oauth/consent')
      .redirects(0)
      .set('Origin', 'https://app.test.local')
      .type('form')
      .send({ requestId: 'req-mount-1', allow: 'false', access_token: token });
    assert.equal(res.status, 303, `got ${res.status} ${res.text}`);
    assert.match(res.headers.location, /^https:\/\/tge\.example\.com\/oauth\/callback\?error=access_denied/);
  });

  it('an expired SSO session is answered by the consent principal (SSO_SESSION_EXPIRED), not by a generic 401', async () => {
    const { token } = signSsoSession({ userId: user.id, clientId: 'tge-test', jti: 'j-3' }, { ttlSec: 1, now: Date.now() - 60_000 });
    const res = await request(server).get('/api/oauth/requests/req-mount-1').set('Authorization', `Bearer ${token}`);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'SSO_SESSION_EXPIRED');
  });

  it('the consent request summary stays readable without a credential', async () => {
    const res = await request(server).get('/api/oauth/requests/req-mount-1');
    assert.equal(res.status, 200, `got ${res.status} ${JSON.stringify(res.body)}`);
  });

  it('crawler endpoints still demand a user JWT', async () => {
    for (const [method, path] of [['get', '/api/crawler-tasks'], ['post', '/api/crawler-tasks']]) {
      const res = await request(server)[method](path).send({});
      assert.equal(res.status, 401, `${method.toUpperCase()} ${path} → ${res.status}`);
    }
    const { token } = signSsoSession({ userId: user.id, clientId: 'tge-test', jti: 'j-4' });
    const withSession = await request(server).get('/api/crawler-tasks').set('Authorization', `Bearer ${token}`);
    assert.equal(withSession.status, 401, 'an SSO session must not open a first-party endpoint');
    const userJwt = jwt.sign({ id: user.id, ver: 2 }, JWT_SECRET, { expiresIn: '5m' });
    const ok = await request(server).get('/api/crawler-tasks').set('Authorization', `Bearer ${userJwt}`);
    assert.notEqual(ok.status, 401, 'a user JWT must still be accepted by the crawler routes');
  });

  it('self-serve SSO client registration answers for itself: 403 registration_closed while closed, never a 401 from a router that protects /api', async () => {
    const res = await request(server).post('/api/developer/sso/clients').send({});
    assert.equal(res.status, 403, `got ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, 'registration_closed');
  });

  it('self-serve SSO client registration carries its own login requirement, wherever crawlerRoutes is mounted', async () => {
    const express = require('express');
    const { protect } = require('../../src/middlewares/authMiddleware');
    const developerSsoRoutes = require('../../src/routes/developerSsoRoutes');
    const { initDeveloperRegistration } = require('../../src/constants/developerRegistration');

    // On the route itself: the switch first, then the standard JWT check, then the rate limiter.
    const layer = developerSsoRoutes.stack.find((l) => l.route && l.route.path === '/clients' && l.route.methods.post);
    const chain = layer.route.stack.map((l) => l.handle);
    assert.equal(chain[0].name, 'registrationOpen', 'the switch answers first');
    assert.equal(chain[1], protect, 'then authMiddleware.protect, on the route and not only on some other router');

    const body = { client_name: 'Northwind', contact_email: 'dev@example.com', redirect_uris: ['https://partner.example.com/cb'] };
    const userJwt = jwt.sign({ id: user.id, ver: 2 }, JWT_SECRET, { expiresIn: '5m' });
    initDeveloperRegistration({ env: { SSO_DEVELOPER_REGISTRATION: 'on' } });
    // The router alone, with no crawlerRoutes anywhere: as if crawlerRoutes were moved or lost its blanket check.
    const bare = express();
    bare.use(express.json());
    bare.use('/api/developer/sso', developerSsoRoutes);
    const bareServer = await listenLoopback(bare);
    try {
      for (const target of [bareServer, server]) {
        const anonymous = await request(target).post('/api/developer/sso/clients').send(body);
        assert.equal(anonymous.status, 401, `anonymous: got ${anonymous.status} ${JSON.stringify(anonymous.body)}`);
        assert.deepEqual(anonymous.body, { status: 'fail', message: 'Authentication required. Please login first.' });
        const member = await request(target).post('/api/developer/sso/clients').set('Authorization', `Bearer ${userJwt}`).send(body);
        assert.equal(member.status, 201, `signed in: got ${member.status} ${JSON.stringify(member.body)}`);
      }
    } finally {
      initDeveloperRegistration({ env: {} });
      await new Promise((resolve) => bareServer.close(resolve));
    }
  });

  it('the App version policy is public: no credential needed, and no router that protects /api answers it first', async () => {
    const res = await request(server).get('/api/app/version-policy');
    assert.equal(res.status, 200, `got ${res.status} ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body, {
      ios: { minVersion: '2.1.0', storeUrl: 'https://apps.apple.com/app/id6743675282' },
      android: { minVersion: null, downloadUrl: null },
    });
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  it('the tracked-link page is public: /api/go answers without a credential, ahead of the routers that protect /api', async () => {
    const at = new Date();
    prisma.trackedLink.rows.splice(0, prisma.trackedLink.rows.length, {
      id: 'link-mount-1',
      slug: 'mount-check',
      name: 'Mount check',
      kind: 'page',
      title: 'Mount check',
      body: '',
      buttonLabel: 'Go',
      targetUrl: 'https://example.com/',
      active: true,
      createdAt: at,
      updatedAt: at,
    });
    prisma.trackedLinkHit.rows.splice(0, prisma.trackedLinkHit.rows.length);
    const page = await request(server).get('/api/go/mount-check');
    assert.equal(page.status, 200, `got ${page.status} ${JSON.stringify(page.body)}`);
    assert.equal(page.body.data.slug, 'mount-check');
    const hit = await request(server).post('/api/go/mount-check/events').send({ visitorId: 'mountvisitor1', event: 'open' });
    assert.equal(hit.status, 200, `got ${hit.status} ${JSON.stringify(hit.body)}`);
    assert.deepEqual(hit.body.data, { counted: true });
    const ops = await request(server).get('/api/ops/links');
    assert.equal(ops.status, 401, 'the ops list of links still needs an ops token');
  });

  it('the consent limiter stays per user: one user exhausting it does not throttle another from the same IP', async () => {
    const other = { ...user, id: 'user-mount-2', email: 'mount2@example.com' };
    prisma.user.rows.push(other);
    const a = jwt.sign({ id: user.id, ver: 2 }, JWT_SECRET, { expiresIn: '5m' });
    const b = jwt.sign({ id: other.id, ver: 2 }, JWT_SECRET, { expiresIn: '5m' });
    for (let i = 0; i < 10; i++) {
      await request(server).post('/api/oauth/consent').set('Authorization', `Bearer ${a}`).send({ requestId: `nope-${i}`, allow: false });
    }
    const aOver = await request(server).post('/api/oauth/consent').set('Authorization', `Bearer ${a}`).send({ requestId: 'nope-x', allow: false });
    assert.equal(aOver.status, 429, 'the 11th decision of one user within a minute is limited');
    const bFirst = await request(server).post('/api/oauth/consent').set('Authorization', `Bearer ${b}`).send({ requestId: 'nope-y', allow: false });
    assert.notEqual(bFirst.status, 429, 'another user on the same IP is not');
  });
});

it('Connect stage route accepts anonymous labels before generic parsers and protected crawler routes', async () => {
  const observe = () => request(server).post('/api/crawler/observe').set('Origin','https://localhost');
  const stage = {entry:'wallet',source:'amazon',stage:'opened'};
  await observe().send(stage).expect(204);
  await observe().send({...stage, additional:'private'}).expect(400);
  await observe().send({...stage, additional:'x'.repeat(1024)}).expect(413);
  await request(server).post('/api/crawler/upload').send([]).expect(401);
});
