'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const jwt = require('jsonwebtoken');
const express = require('express');
const request = require('supertest');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(new URL(process.env.DATABASE_URL).searchParams.get('host'), process.env.PGHOST);
Object.assign(process.env, {
  DDC_SHARED_AUTH_STATE: 'true',
  DDC_BACKUP_LOGIN: 'true',
  DDC_BACKUP_CALLBACK_ORIGIN: 'https://qa.example.invalid',
  JWT_SECRET: crypto.randomBytes(48).toString('hex'),
  DDC_BACKUP_GOOGLE_CLIENT_ID: 'google-test',
  DDC_BACKUP_GOOGLE_CLIENT_SECRET: 'synthetic',
  DDC_BACKUP_X_CLIENT_ID: 'x-test',
  DDC_BACKUP_X_CLIENT_SECRET: 'synthetic',
});
const db = require('../../src/utils/prisma');
const router = require('../../src/routes/accountSecurity');
const { createSocial } = require('../../src/services/backupSocial');
const { protect } = require('../../src/middlewares/authMiddleware');
const { rejectEmailOtpSession } = require('../../src/middlewares/emailOtpSession');
const { registrationDecision } = require('../../src/constants/developerRegistration');
const owner = '11111111-1111-4111-8111-111111111111',
  other = '22222222-2222-4222-8222-222222222222';
const sign = (id, extra = {}) =>
  jwt.sign({ id, ver: 2, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
const bearer = sign(owner);
const mail = new Map();
let google = 'google-stable-1',
  x = '7654321098765',
  googleEmail = 'social@example.invalid';
let callbacks = 0;
const social = createSocial({
  fetchImpl: async (url, opts) => {
    const dest = new URL(url);
    if (opts.method === 'POST') {
      callbacks++;
      assert.ok(opts.body.get('code_verifier'));
      return Response.json({ token_type: 'Bearer', access_token: 'fixture-only' });
    }
    return Response.json(
      dest.hostname === 'api.x.com'
        ? { data: { id: x } }
        : { sub: google, email_verified: true, email: googleEmail }
    );
  },
});
const app = express();
const path = '/api/account-security';
app.use(path, router({ db, social, send: async (email, code, purpose) => mail.set(purpose, code) }));
app.get('/api/users/me', protect, (req, res) =>
  res.json({ id: req.user.id, wallet: req.user.walletAddress })
);
app.post('/wallet', protect, rejectEmailOtpSession, (_req, res) => res.sendStatus(200));
app.use('/api/developer', require('../../src/middlewares/auth').authenticate, (_req, res) =>
  res.sendStatus(200)
);
app.use(protect, (_req, res) => res.sendStatus(200));
const headers = (t) => (t ? { Authorization: 'Bearer ' + t } : {});
const post = (endpoint, data, t, status = 200) =>
  request(app)
    .post(path + endpoint)
    .set(headers(t))
    .send(data)
    .expect(status);
const read = async (t) =>
  (
    await request(app)
      .get(path + '/methods')
      .set(headers(t))
      .expect(200)
  ).body;
const begin = async (provider, t = bearer, email = 'spare@example.invalid', status = 200) =>
  (
    await post(
      '/start',
      {
        provider,
        purpose: t ? 'bind' : 'login',
        ...(t ? { uuid: owner } : {}),
        ...(provider === 'email' ? { email } : {}),
      },
      t,
      status
    )
  ).body;
const confirm = async (provider, ticket, repeat = false) => {
  const url = new URL(ticket.url);
  const redirect = new URL(url.searchParams.get('redirect_uri'));
  assert.equal(redirect.pathname, path + '/callback/' + provider);
  assert.equal(url.searchParams.get('state'), ticket.attempt);
  const route = redirect.pathname + '?state=' + ticket.attempt + '&code=local-grant';
  const response = await request(app)
    .get(route)
    .expect(repeat ? 400 : 200);
  if (repeat) return;
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.ok(!response.text.includes('local-grant') && !response.text.includes(ticket.secret));
  return /<strong>(\d{6})<\/strong>/.exec(response.text)[1];
};
async function advance() {
  // Clear only the isolated fixture windows between scenarios. No application bypass.
  await db.$executeRawUnsafe('DELETE FROM "DdcAuthWindow"');
}
async function test() {
  const [guard] =
    await db.$queryRaw`SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS safe`;
  assert.ok(guard.safe);
  // Exercise the actual migration on this empty, disposable table.
  assert.deepEqual(await db.$queryRawUnsafe('SELECT * FROM "AccountBackup"'), []);
  await db.$executeRawUnsafe('DROP TABLE "AccountBackup"');

  require('node:child_process').execFileSync(
    'node_modules/.bin/prisma',
    [
      'db',
      'execute',
      '--schema',
      'prisma/schema.prisma',
      '--file',
      'prisma/migrations/20261228144500_backup_login/migration.sql',
    ],
    { stdio: 'pipe' }
  );
  const baseline = await db.user.findMany({ orderBy: { id: 'asc' } });
  assert.deepEqual((await read(null)).available, ['email', 'google', 'twitter']);
  assert.equal((await read(bearer)).uuid, owner);
  const stale = sign(owner, { iat: Math.floor(Date.now() / 1000) - 400 });
  assert.equal((await begin('email', stale, undefined, 403)).error, 'REAUTH_REQUIRED');
  await begin('email', sign(owner, { amr: 'email_otp' }), undefined, 403);
  await begin('email', bearer, 'old+alias@example.invalid', 403);
  await post('/start', { provider: 'apple', purpose: 'login' }, null, 403);
  await post('/start', { provider: 'twitter', purpose: 'bind', uuid: other }, bearer, 403);
  assert.equal(mail.size, 0);
  const first = await begin('email');
  const proof = { ...first, code: mail.get('bind'), primaryCode: mail.get('approve') };
  await post('/finish', proof, sign(other), 403);
  await post('/finish', { ...proof, primaryCode: 'invalid' }, bearer, 403);
  await post('/finish', proof, bearer, 403);
  assert.equal((await read(bearer)).backups.length, 0);
  console.log('PASS primary reauthentication, owner, expiry, aliases, two proofs, replay');
  await advance();
  const collision = await begin('email', bearer, 'new@example.invalid');
  await post(
    '/finish',
    { ...collision, code: mail.get('bind'), primaryCode: mail.get('approve') },
    bearer,
    403
  );
  assert.equal((await read(bearer)).backups.length, 0);
  // Race a normal registration against a completed proof in the other session.
  await advance();
  const race = await begin('email', bearer, 'race@example.invalid');
  const [registered, bound] = await Promise.all([
    db.$executeRaw`INSERT INTO "User" (id,email,"referralCode","updatedAt")
       VALUES ('test-race','race+alias@example.invalid','TEST_RACE',now())`.then(
      () => true,
      (err) => {
        assert.match(err.message, /23505/);
        return false;
      }
    ),
    request(app)
      .post(path + '/finish')
      .set(headers(bearer))
      .send({ ...race, code: mail.get('bind'), primaryCode: mail.get('approve') }),
  ]);
  assert.equal(bound.status, registered ? 403 : 200);
  assert.equal((await read(bearer)).backups.length, registered ? 0 : 1);
  if (registered) await db.$executeRaw`DELETE FROM "User" WHERE id='test-race'`;
  else
    await db.$executeRaw`DELETE FROM "AccountBackup" WHERE "userId"=${owner} AND mailbox='race@example.invalid'`;
  console.log('PASS exactly one winner between normal registration and backup binding');
  for (const provider of ['email', 'google', 'twitter']) {
    await advance();
    const ticket = await begin(provider);
    const code = provider === 'email' ? mail.get('bind') : await confirm(provider, ticket);
    if (provider !== 'email') await confirm(provider, ticket, true);
    const input = { ...ticket, code, primaryCode: mail.get('approve') };
    const results = await Promise.all(
      [1, 2].map(() =>
        request(app)
          .post(path + '/finish')
          .set(headers(bearer))
          .send(input)
      )
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
    const snapshot = await read(bearer);
    assert.equal(snapshot.backups.filter((b) => b.provider === provider).length, 1);
    assert.ok(!JSON.stringify(snapshot).includes('spare@example.invalid'));
    await begin(provider, bearer, 'different@example.invalid', 403);
    await advance();
    const login = await begin(provider, null);
    const pin = provider === 'email' ? mail.get('login') : await confirm(provider, login);
    const auth = (await post('/finish', { ...login, code: pin }, null)).body;
    assert.equal(auth.state, 'authenticated');
    assert.equal(auth.user.id, owner);
    assert.equal(auth.user.walletAddress, baseline[0].walletAddress);
    assert.throws(() => jwt.verify(auth.token, process.env.JWT_SECRET), /invalid signature/);
    const claims = require('../../src/middlewares/backupSession').verifySession(auth.token);
    await request(app)
      .get('/api/users/me')
      .set(headers(sign(owner, { amr: 'backup' })))
      .expect(401);
    assert.equal(claims.amr, 'backup');
    assert.equal(registrationDecision({}, claims, { mode: 'on' }).allowed, false);
    const profile = await request(app).get('/api/users/me').set(headers(auth.token)).expect(200);
    assert.equal(profile.body.id, owner);
    await request(app).post('/wallet').set(headers(auth.token)).expect(403);
    for (const route of ['/api/oauth/consent', '/api/sso/planet/open', '/api/developer/sso/clients']) {
      await request(app).post(route).set(headers(auth.token)).expect(403);
    }
    await request(app).put('/api/users/me').set(headers(auth.token)).expect(403);
    await request(app).get('/api/developer/sso/clients').set(headers(auth.token)).expect(403);
    await request(app).get('/api/users/me/../wallet').set(headers(auth.token)).expect(403);
    await begin(provider, auth.token, undefined, 403);
    await post('/finish', { ...login, code: pin }, null, 403);
    process.env.DDC_BACKUP_LOGIN = 'false';
    await request(app).get('/api/users/me').set(headers(auth.token)).expect(401);
    process.env.DDC_BACKUP_LOGIN = 'true';
    console.log(
      'PASS',
      provider,
      'concurrent binding, single slot, independent sign-in, protected profile, restricted session'
    );
  }
  assert.deepEqual(
    (await read(bearer)).backups.map((x) => x.provider),
    ['email', 'google', 'twitter']
  );
  await advance();
  for (const reserved of ['spare+alias@example.invalid', 'social@example.invalid', 'twitter|7654321098765']) {
    await assert.rejects(db.$executeRaw`UPDATE "User" SET email=${reserved} WHERE id=${other}`, /23505/);
  }
  await assert.rejects(
    db.$executeRaw`INSERT INTO "User" (id,email,"referralCode","updatedAt")
   VALUES ('test-only','spare@example.invalid','DUPLICATE',now())`,
    /23505/
  );
  await assert.rejects(
    db.$executeRaw`UPDATE "User" SET "web3authVerifierId"='google|google-stable-1' WHERE id=${other}`,
    /23505/
  );
  await assert.rejects(db.$executeRaw`UPDATE "User" SET xid=${x} WHERE id=${other}`, /23505/);
  console.log('PASS reverse collisions on ordinary registration, email alias, Google subject, X id');
  await assert.rejects(
    require('../../scripts/account-transfer/policy').constraints(db, [owner, other]),
    /REVIEW_REQUIRED_backupIdentity/
  );
  const cancelled = await begin('twitter', null);
  const prior = callbacks;
  await post('/cancel', cancelled, null);
  await confirm('twitter', cancelled, true);
  assert.equal(callbacks, prior);
  const wrongProvider = await begin('google', null);
  await request(app)
    .get(path + '/callback/google?error=access_denied&code=local&state=' + wrongProvider.attempt)
    .expect(400);
  await request(app)
    .get(path + '/callback/twitter?state=' + wrongProvider.attempt + '&code=local')
    .expect(400);
  assert.equal(callbacks, prior);
  google = 'other-google-sub';
  await post('/finish', { ...wrongProvider, code: await confirm('google', wrongProvider) }, null, 403);
  const disabled = await begin('twitter', null);
  const code = await confirm('twitter', disabled);
  await db.$executeRaw`UPDATE "User" SET "disabledAt"=now() WHERE id=${owner}`;
  await post('/finish', { ...disabled, code }, null, 403);
  await db.$executeRaw`UPDATE "User" SET "disabledAt"=NULL WHERE id=${owner}`;
  const drift = await begin('twitter', null);
  const driftCode = await confirm('twitter', drift);
  await db.$executeRaw`UPDATE "User" SET "walletAddress"='changed' WHERE id=${owner}`;
  await post('/finish', { ...drift, code: driftCode }, null, 403);
  await db.$executeRaw`UPDATE "User" SET "walletAddress"=${baseline[0].walletAddress} WHERE id=${owner}`;
  assert.deepEqual(await db.user.findMany({ orderBy: { id: 'asc' } }), baseline);
  console.log(
    'PASS cancelled callback, provider mix-up, same email wrong subject, disabled owner, address drift, unchanged user rows'
  );
}
test()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
