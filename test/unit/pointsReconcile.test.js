'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { reconcile } = require('../../scripts/pointsReconcile');

function mock(fields = {}) {
  return {
    async $transaction(work, { timeout }) {
      const setup = [];
      assert.equal(timeout, 20000);
      return work({
        async $executeRaw(strings) { setup.push(strings.join('')); },
        async $queryRaw(statement) {
          assert.match(setup[0], /READ ONLY/);
          assert.ok(setup.some(s => s.includes('statement_timeout')));
          assert.match(statement.text.trim(), /^SELECT/);
          assert.doesNotMatch(statement.text, /\b(?:insert|update|delete|alter|truncate)\b/i);
          assert.equal(statement.values.length, 1);
          return [{
            accounts: 3n, checked: statement.values[0] ? 2n : 0n,
            mismatches: 0n, unverifiedGaps: 1n, invalid: 0n, credits24h: 4n, debits24h: 2n, zero24h: 1n,
            id: 'private', email: 'private', amount: 98765, sourceId: 'private', ...fields
          }];
        }
      });
    }
  };
}

test('without a reliable opening date, historical differences are unknown and never leak identities', async () => {
  assert.deepEqual(await reconcile(mock()), {
    accounts: 3, checked: 0, unverified: 3, unverifiedGaps: 1,
    mismatches: 0, invalid: 0, credits24h: 4, debits24h: 2, zero24h: 1, status: 'unverified'
  });
});

test('only covered mismatches or invalid values trigger an alert', async () => {
  const opts = { zeroOpeningFrom: '2026-12-22T10:22:22.123Z' };
  assert.equal((await reconcile(mock(), opts)).status, 'ok');
  assert.equal((await reconcile(mock({ mismatches: 1n }), opts)).status, 'alert');
  assert.equal((await reconcile(mock({ invalid: 1n }))).status, 'alert');
});

test('reject bad coverage dates before querying, reject unavailable or overflowing counts', async () => {
  for (const zeroOpeningFrom of ['2025-02-29T00:00:00Z', 'tomorrow', '', 123]) {
    await assert.rejects(reconcile({}, { zeroOpeningFrom }), TypeError);
  }
  for (const accounts of [undefined, -1n, 2n ** 54n]) {
    await assert.rejects(reconcile(mock({ accounts })), /Invalid points reconciliation result/);
  }
  await assert.rejects(reconcile({ $transaction: async () => { throw new Error('timeout'); } }), /timeout/);
});
