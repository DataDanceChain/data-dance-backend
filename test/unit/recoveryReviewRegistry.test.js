'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lookupActiveReview } = require('../../src/services/recoveryReviewRegistry');

test('a simulated review cannot be read outside the isolated cluster', async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    ...original,
    DDC_QA_REVIEW_AUTHORITY: 'synthetic',
    DDC_TRANSFER_DATABASE: 'ddc_transfer_test',
    PGHOST: '/tmp/isolated-fixture',
  };
  const never = {
    $queryRaw() {
      assert.fail('unexpected database access');
    },
  };
  const fixture = { r: { environment: 'test' } };
  const live = { r: { environment: 'production' } };
  for (const environment of ['production', 'development', 'staging', '']) {
    process.env.NODE_ENV = environment;
    assert.equal(await lookupActiveReview(never, live), null);
    assert.equal(await lookupActiveReview(never, fixture), null);
  }
  process.env.NODE_ENV = 'test';
  assert.equal(await lookupActiveReview(never, live), null);
  let queries = 0;
  const wrongCluster = {
    $queryRaw: async () => {
      queries++;
      return [{ safe: false }];
    },
  };
  assert.equal(await lookupActiveReview(wrongCluster, fixture), null);
  assert.equal(queries, 1);
  process.env.PGHOST = 'localhost';
  assert.equal(await lookupActiveReview(never, fixture), null);
  process.env.PGHOST = '/tmp/isolated-fixture';
  process.env.DDC_TRANSFER_DATABASE = 'other';
  assert.equal(await lookupActiveReview(never, fixture), null);
});
