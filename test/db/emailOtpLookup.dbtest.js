// Run against a disposable PostgreSQL test database after migrating.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { findUsersByEmail } = require('../../src/services/emailOtpLookup');

const url = process.env.TEST_DATABASE_URL;
if (!url || !/^\/[^/]*test[^/]*$/.test(new URL(url).pathname)) {
  throw new Error('TEST_DATABASE_URL must name a test database');
}

test('OTP uses literal case-insensitive addresses and keeps ambiguous and ineligible rows visible', async (t) => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const domain = randomUUID() + '.example.test';
  const rows = ['Name', 'name', 'NAME', 'a_b', 'axb', "o'hara", 'a%b'].map((local) => ({
    id: randomUUID(), email: local + '@' + domain, referralCode: randomUUID(),
    web3authVerifier: 'twitter', disabledAt: new Date(),
  }));
  t.after(async () => {
    try {
      await db.user.deleteMany({ where: { id: { in: rows.map(({ id }) => id) } } });
    } finally {
      await db.$disconnect();
    }
  });
  await db.user.createMany({ data: rows });
  const lookup = (local) => findUsersByEmail(db, local + '@' + domain);
  assert.equal((await lookup('name')).length, 2);
  assert.deepEqual(await lookup('missing'), []);
  for (const row of rows.slice(3)) {
    const { referralCode, ...expected } = row;
    assert.deepEqual(await findUsersByEmail(db, row.email.toUpperCase()), [expected]);
  }
});
