'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PrismaClient, Prisma } = require('@prisma/client');
const { reconcile } = require('../../scripts/pointsReconcile');
const url = process.env.TEST_DATABASE_URL;
if (!url || !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) throw new Error('Isolated TEST_DATABASE_URL required');

// CTEs shadow both tables. Nothing is inserted, even on the disposable test database.
test('PostgreSQL snapshot protects legacy openings, detects opposite errors, counts committed postings', async t => {
  const client = new PrismaClient({ datasources: { db: { url } } });
  t.after(() => client.$disconnect());
  const db = {
    $transaction: (work, options) => client.$transaction(tx => work({
      $executeRaw: (...args) => tx.$executeRaw(...args),
      async $queryRaw(query) {
        const mode = await tx.$queryRaw`SHOW transaction_read_only`;
        assert.equal(mode[0].transaction_read_only, 'on');
        return tx.$queryRaw(Prisma.sql`
          WITH "User"(id, "createdAt", "totalPoints") AS (
            VALUES ('legacy', timestamp '2000-01-01', 500::float8),
                   ('rounding', timestamp '2020-01-01', 0.1::float8 + 0.2::float8),
                   ('under', timestamp '2020-01-01', 0::float8),
                   ('over', timestamp '2020-01-01', 5::float8),
                   ('signed', timestamp '2020-01-01', 7::float8)
          ), "Point"("userId", "createdAt", amount) AS (
            VALUES ('rounding', timestamp '2020-01-01', 0.30::float8),
                   ('under', timezone('UTC', now()) - interval '2 hours', 5::float8),
                   ('signed', timezone('UTC', now()) - interval '2 hours', 10::float8),
                   ('signed', timezone('UTC', now()) - interval '1 hour', -3::float8),
                   ('signed', timezone('UTC', now()) - interval '1 hour', 0::float8)
          )
          ${query}
        `);
      },
    }), options)
  };
  const result = await reconcile(db, { zeroOpeningFrom: '2020-01-01T00:00:00Z' });
  assert.deepEqual(result, {
    accounts: 5, checked: 4, unverified: 1, unverifiedGaps: 1, mismatches: 2,
    credits24h: 2, debits24h: 1, zero24h: 1, invalid: 0, status: 'alert'
  });
  const unknown = await reconcile(db);
  assert.equal(unknown.status, 'unverified');
  assert.equal(unknown.unverifiedGaps, 3);
  assert.equal(unknown.mismatches, 0);
});
