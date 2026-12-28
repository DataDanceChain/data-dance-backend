'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync } = require('node:crypto');

// Exercise the non-fixture reader with an in-memory, read-only transaction.
// No private keys, approvals, logins or live DB handles enter this test.
const registryFile = require.resolve('../../src/services/recoveryReviewRegistry');
const policyFile = require.resolve('../../config/recovery-review-authorities.json');
const policy = require(policyFile);
const issueTime = Date.now() - 1000;
const expiry = issueTime + 60000;
const key = () => generateKeyPairSync('ed25519').publicKey;
const pem = (k) => k.export({ type: 'spki', format: 'pem' });
const caseKey = key();
const c = {
  manual: true,
  caseKey,
  issued: issueTime,
  r: { environment: 'production', batch: 'synthetic', validUntil: expiry },
};
const entry = {
  caseKeyFingerprint: createHash('sha256')
    .update(caseKey.export({ type: 'spki', format: 'der' }))
    .digest('hex'),
  reviewPublicKey: pem(key()),
  database: 'unit_synthetic',
  validFrom: issueTime - 1000,
  validUntil: expiry + 1000,
};

function reader(entries) {
  try {
    require.cache[policyFile].exports = { production: entries };
    delete require.cache[registryFile];
    return require(registryFile).lookupActiveReview;
  } finally {
    require.cache[policyFile].exports = policy;
    delete require.cache[registryFile];
  }
}
test('independent production receipt reader has no operator or QA fallback', async (t) => {
  const env = { ...process.env };
  t.after(() => {
    process.env = env;
  });
  process.env.NODE_ENV = 'production';
  process.env.DDC_TRANSFER_DATABASE = 'unit_synthetic';
  delete process.env.DDC_QA_REVIEW_AUTHORITY;
  const never = {
    $queryRaw() {
      assert.fail('untrusted request reached the review store');
    },
  };
  for (const entries of [
    [],
    [entry, entry],
    ...[
      { validFrom: issueTime + 1 },
      { validUntil: expiry - 1 },
      { database: 'other' },
      { caseKeyFingerprint: 'unrelated' },
      { reviewPublicKey: pem(caseKey) },
      { reviewPublicKey: 'malformed' },
    ].map((change) => [{ ...entry, ...change }]),
  ]) {
    assert.equal(await reader(entries)(never, c), null);
  }
  const lookup = reader([entry]);
  assert.equal(await lookup(never, { ...c, caseKey: key() }), null);
  assert.equal(await lookup(never, { ...c, r: { ...c.r, environment: 'test' } }), null);
  process.env.DDC_QA_REVIEW_AUTHORITY = entry.reviewPublicKey;
  assert.equal(await lookup(never, c), null);
  delete process.env.DDC_QA_REVIEW_AUTHORITY;
  assert.equal(await lookup({ $queryRaw: async () => [{ safe: false }] }, c), null);
  const store = (revokedAt) => ({
    $queryRaw: async (parts, ...args) => {
      if (parts[0].includes('current_database')) return [{ safe: args[0] === entry.database }];
      assert.equal(args[0], c.r.batch);
      assert.match(parts.join(''), /FOR SHARE/);
      return [{ revokedAt, document: 'unverified' }];
    },
  });
  assert.equal(await lookup(store(new Date()), c), null);
  const receipt = await lookup(store(null), c);
  assert.equal(receipt.issuerKey, entry.reviewPublicKey);
  assert.equal(receipt.document, 'unverified');
});
