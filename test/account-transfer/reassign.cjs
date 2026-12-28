'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const environment = 'test';
const source = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const db = new PrismaClient();
const sql = (q, ...args) => db.$executeRawUnsafe(q, ...args);
const one = async (q, ...args) => (await db.$queryRawUnsafe(q, ...args))[0];
const review = {
  operator: 'qa-operator',
  walletProof: 'qa-synthetic-wallet',
  sessionRollout: 'qa-all-issuers',
  ticket: 'qa-28',
  sourceProof: 'qa-A',
  targetProof: 'qa-B',
  assetReview: 'qa-assets',
  partnerReview: 'qa-sso',
  writeFreeze: 'qa-freeze',
  consent: 'qa-consent',
};
let calls = 0;
function invoke(action, request, expectedError) {
  const run = spawnSync(process.execPath, [require.resolve('../../scripts/account-transfer'), action], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    env: { ...process.env, DDC_TRANSFER_WRITE: 'test' },
  });
  assert.doesNotMatch(
    run.stdout + run.stderr,
    /@example|fixture-google|fixture-apple|x\.com|0x111111|0x222222/
  );
  assert.equal(run.status, expectedError ? 1 : 0, action + ' ' + run.stderr);
  const out = JSON.parse(expectedError ? run.stderr : run.stdout);
  if (expectedError) assert.equal(out.error, expectedError);
  calls++;
  return out;
}
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.PGUSER, 'ddc_fixture');
assert.equal(process.env.PGDATABASE, 'ddc_transfer_test');
assert.match(process.env.PGHOST, /^\/tmp\/ddcpg\.[a-zA-Z0-9]+$/);
assert.equal(new URL(process.env.DATABASE_URL).searchParams.get('host'), process.env.PGHOST);
process.env.JWT_SECRET = require('node:crypto').randomBytes(32).toString('hex');
process.env.JWT_EXPIRES_IN = '5m';
process.env.EMAIL_OTP_LOGIN = 'true';
const { protect } = require('../../src/middlewares/authMiddleware');
const otp = require('../../src/services/emailOtpLogin');
const { findUsersByEmail } = require('../../src/services/emailOtpLookup');
const { resolveUser } = require('../../src/services/web3authAccountBinding')({
  getConfig: () => ({ networkRebind: false }),
  isVerifierAllowed: () => false,
  fail: (code) => Object.assign(new Error(code), { code }),
  logger: { info() {} },
});
const load = (id) => db.user.findUniqueOrThrow({ where: { id } });
const who = async (token) => {
  let status = 0;
  const req = { headers: { authorization: 'Bearer ' + token } };
  await protect(
    req,
    {
      status(n) {
        status = n;
        return this;
      },
      json() {},
    },
    () => {
      status = 200;
    }
  );
  return status === 200 ? req.user.id : status;
};
async function request(email) {
  let code;
  const sent = await otp.requestEmailLoginCode({
    email,
    findUsersByEmail: (s) => findUsersByEmail(db, s),
    sendMail: async (_, v) => {
      code = v;
    },
  });
  assert.equal(sent.status, 200);
  if (!code) return null;
  return () => otp.verifyEmailLoginCode({ email, code, findUserById: load });
}
async function session(email, id) {
  const verify = await request(email);
  assert.ok(verify);
  const result = await verify();
  assert.equal(result.status, 200);
  const token = result.body.data.token;
  assert.equal(await who(token), id);
  return token;
}
const resolve = async (user) =>
  (
    await resolveUser(
      { verifier: user.web3authVerifier, verifierId: user.web3authVerifierId, email: user.email },
      { db, walletAddress: user.walletAddress }
    )
  ).user.id;
async function snapshot() {
  const rows = await db.$queryRawUnsafe(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"
  );
  const all = {};
  for (const { tablename: t } of rows) {
    assert.match(t, /^[A-Za-z_0-9]+$/);
    if (t === 'User') continue;
    all[t] = (
      await db.$queryRawUnsafe('SELECT to_jsonb(t)::text AS r FROM public."' + t + '" t ORDER BY 1')
    ).map((x) => x.r);
  }
  return all;
}
const { meBody } = require('../../src/routes/partnerTgeRoutes');
function partnerPayload(user, scope = 'tge:identity tge:email tge:wallet') {
  return meBody({
    partner: {
      user,
      client: { statusFields: ['email', 'wallet_address', 'email_masked'] },
      token: {
        scope,
        clientId: 'synthetic',
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 10000),
      },
    },
  });
}
async function checkRetiredEmail(path, A, B, stale, rollback) {
  assert.equal((await stale()).status, 401);
  otp.resetEmailOtpState();
  process.env.WEB3AUTH_VERIFY_MODE = 'enforce';
  process.env.WEB3AUTH_CLIENT_ID = 'test-web3auth-client-id';
  process.env.WEB3AUTH_ALLOWED_VERIFIERS = 'fixture-google';
  const trusted = require('../../src/services/web3authIdentity');
  const identity = async () =>
    (
      await trusted.resolveUser(
        {
          verifier: A.web3authVerifier,
          verifierId: A.web3authVerifierId,
          email: A.email,
          emailVerified: true,
        },
        { db, walletAddress: A.walletAddress, prepareCreate: async () => ({ referralCode: 'FRESH0001' }) }
      )
    ).user;
  let code;
  const file = require.resolve('../../src/utils/email');
  require.cache[file] = {
    id: file,
    filename: file,
    loaded: true,
    exports: {
      async sendLoginCodeEmail(email, value) {
        assert.equal(email, A.email);
        code = value;
      },
    },
  };
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../../src/routes/authRoutes'));
  const post = (route, body) =>
    require('supertest')(app)
      .post('/api/auth/email-code/' + route)
      .send(body);
  const google = path === 'google-first' ? await identity() : null;
  assert.equal((await post('send', { email: A.email })).status, 200);
  assert.ok(code);
  const response = await post('verify', { email: A.email, code });
  assert.equal(response.status, 200);
  const id = await who(response.body.data.token);
  assert.equal(typeof id, 'string');
  assert(![source, target].includes(id));
  if (google) assert.equal(id, google.id);
  const empty = await load(id);
  assert.equal(Number(empty.totalPoints), 0);
  assert.equal(await db.point.count({ where: { userId: id } }), 0);
  assert.equal(await db.userTask.count({ where: { userId: id } }), 0);
  assert.equal(empty.walletAddress, google ? A.walletAddress : null);
  if (!google) {
    await assert.rejects(resolve(A), { code: 'IDENTITY_CONFLICT' });
    assert.equal((await load(id)).walletAddress, null);
  }
  assert.equal((await identity()).id, id);
  assert.equal((await load(id)).walletAddress, A.walletAddress);
  assert.equal(await resolve(B), source);
  assert.equal((await load(source)).email, B.email);
  assert.equal((await load(source)).totalPoints, A.totalPoints);
  assert.equal((await load(source)).walletAddress, B.walletAddress);
  assert.ok((await load(target)).disabledAt);
  console.log(
    path,
    'fresh UUID, empty ledger and tasks, prior OTP refused, original wallet visible:',
    !!empty.walletAddress
  );
  invoke('rollback', rollback, 'RETIRED_IDENTITY_REUSED');
  assert.equal((await load(id)).email, A.email);
  assert.equal(await who(response.body.data.token), id);
  assert.equal((await load(source)).email, B.email);
}

async function main() {
  const guard = await one(
    `SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=$1 AS safe`,
    process.env.PGHOST
  );
  assert.ok(guard.safe);
  const A = await load(source),
    B = await load(target);
  const spec = {
    source,
    target,
    sourceEmail: A.email,
    targetEmail: B.email,
    batch: randomUUID(),
    environment,
    mode: 'reassign',
  };
  const old = await session(A.email, source),
    donor = await session(B.email, target);
  otp.resetEmailOtpState();
  const stale = await request(A.email);
  const snap = await snapshot();
  const preview = invoke('plan', spec);
  const apply = {
    ...spec,
    review,
    plan: preview.plan,
    validUntil: preview.validUntil,
    keepTargetDisabled: true,
    confirmWalletReplacement: true,
  };
  invoke('apply', { ...apply, review: { ...review, walletProof: '' } }, 'REVIEW_REQUIRED');
  invoke('apply', { ...apply, confirmWalletReplacement: false }, 'REVIEW_REQUIRED');
  invoke('apply', { ...apply, review: { ...review, targetProof: review.sourceProof } }, 'REVIEW_REQUIRED');
  invoke('apply', { ...apply, validUntil: 1 }, 'PLAN_EXPIRED');
  invoke('apply', { ...apply, plan: '0'.repeat(64) }, 'STALE_PLAN');
  const oldGrant = await db.mcpToken.create({
    data: { userId: source, tokenHash: randomUUID(), tokenPrefix: 'qa', label: 'fixture' },
  });
  invoke('apply', apply, 'REVIEW_REQUIRED_outstandingGrant');
  await db.mcpToken.delete({ where: { id: oldGrant.id } });
  const done = invoke('apply', apply);
  assert.equal(done.state, 'applied');
  assert.equal(invoke('apply', apply).result, done.result);
  assert.equal(invoke('status', { environment, batch: spec.batch }).result, done.result);
  assert.equal(await who(old), 401);
  assert.equal(await who(donor), 403);
  const { authenticate } = require('../../src/middlewares/auth');
  const statusOf = async (fn, token) => {
    let status;
    const authorization = 'Bearer ' + token;
    await fn(
      { headers: { authorization }, header: () => authorization },
      {
        status(s) {
          status = s;
          return this;
        },
        json() {},
      },
      (e) => {
        if (e) throw e;
        status = 200;
      }
    );
    return status;
  };
  const developer = require('../../src/routes/developerSsoLiveRoutes').stack.find(
    (l) => l.name === 'requireUser'
  ).handle;
  for (const fn of [authenticate, developer]) assert.equal(await statusOf(fn, old), 401);
  const updated = await load(source);
  assert.equal(updated.email, B.email);
  assert.equal(updated.walletAddress, B.walletAddress);
  assert.equal(updated.totalPoints, A.totalPoints);
  assert.equal(updated.sessionRevision, 1);
  assert.equal(await resolve(B), source);
  assert.ok((await load(target)).disabledAt);
  assert.equal(partnerPayload(updated).sub, source);
  assert.equal(partnerPayload(updated).wallet_address.toLowerCase(), B.walletAddress.toLowerCase());
  assert.deepEqual(await snapshot(), snap);
  const { freshProviderProof } = require('../../src/utils/sessionRevision');
  assert.equal(freshProviderProof(updated, undefined), false);
  assert.equal(freshProviderProof(updated, Math.floor(updated.identityChangedAt.getTime() / 1000)), false);
  assert.equal(freshProviderProof(updated, Math.floor(updated.identityChangedAt.getTime() / 1000) + 1), true);
  const fresh = await session(B.email, source);
  for (const fn of [authenticate, developer]) assert.equal(await statusOf(fn, fresh), 200);
  const rollback = { ...apply, result: done.result };
  if (['otp-first', 'google-first'].includes(process.argv[2])) {
    return checkRetiredEmail(process.argv[2], A, B, stale, rollback);
  }
  invoke('rollback', { ...rollback, result: '0'.repeat(64) }, 'RECEIPT_MISMATCH');
  await sql('UPDATE "User" SET name=$1 WHERE id=$2', 'changed', source);
  invoke('rollback', rollback, 'DATA_CHANGED');
  await sql('UPDATE "User" SET name=$1 WHERE id=$2', A.name, source);
  assert.equal(invoke('rollback', rollback).state, 'rolled_back');
  assert.equal(invoke('rollback', rollback).state, 'rolled_back');
  assert.equal(await who(old), 401);
  assert.equal(await who(donor), 401);
  assert.equal(await who(fresh), 401);
  for (const fn of [authenticate, developer]) assert.equal(await statusOf(fn, fresh), 401);
  assert.equal((await stale()).status, 401);
  assert.equal(await resolve(A), source);
  assert.equal(await resolve(B), target);
  assert.equal((await load(source)).sessionRevision, 2);
  otp.resetEmailOtpState();
  await session(A.email, source);
  await session(B.email, target);
  assert.deepEqual(await snapshot(), snap);
  assert.ok(await db.ssoTicket.count({ where: { userId: { in: [source, target] } } }));
  console.log(
    'Reassignment, OTP, wallet pair, partner subject, revoked sessions, drift and rollback passed. CLI checks:',
    calls
  );
}
module.exports = {db,source,target,review,invoke,one,load,session,who,snapshot,resolve,partnerPayload,otp};
if(require.main===module) main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
    await require('../../src/utils/prisma').$disconnect();
  });
