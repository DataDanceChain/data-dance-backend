'use strict';

const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const source = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const db = new PrismaClient();
const one = async (q, ...args) => (await db.$queryRawUnsafe(q, ...args))[0];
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
  const legacy = require('../../src/utils/jwtUtils').generateToken;
  const old = legacy(source, { ver: 2 });
  const donor = legacy(target, { ver: 2 });
  assert.equal(await who(old), source);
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

  const pending = await request(B.email);
  const advance = (id) => db.user.update({
    where: { id }, data: { sessionRevision: { increment: 1 }, identityChangedAt: new Date() },
  });
  await advance(source);
  assert.equal(await who(donor), target);
  for (const fn of [authenticate, developer]) assert.equal(await statusOf(fn, old), 401);
  assert.equal(await who(old), 401);
  await advance(target);
  assert.notEqual((await pending()).status, 200);
  const fresh = await session(A.email, source);
  for (const fn of [authenticate, developer]) assert.equal(await statusOf(fn, fresh), 200);
  await advance(source);
  assert.equal(await who(fresh), 401);
  assert.equal(await who(old), 401);
  console.log('Session guard passed: pre-release, concurrent account, pending OTP, fresh and rolled-back sessions.');
}
main().finally(async () => {
  await db.$disconnect();
  await require('../../src/utils/prisma').$disconnect();
});
