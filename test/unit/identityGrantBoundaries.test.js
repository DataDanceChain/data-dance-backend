const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  WEB3AUTH_VERIFY_MODE: 'enforce',
  WEB3AUTH_CLIENT_ID: 'unit-test',
  WEB3AUTH_ALLOWED_VERIFIERS: 'test-provider',
  WEB3AUTH_NETWORK_REBIND: 'off',
});
const { resolveUser } = require('../../src/services/web3authIdentity');
const createGrantIssuance = require('../../src/services/oauthGrantIssuance');

test('backfill preserves the original address and the next login reuses the linked account', async () => {
  const walletAddress = '0x' + 'ab'.repeat(20);
  const account = { id: 7, email: 'fixture@example.invalid', walletAddress, authType: 'web3auth' };
  const identity = { verifier: 'test-provider', verifierId: 'fixture', email: account.email };
  const writes = [];
  const db = { user: {
    async findUnique({ where }) {
      const pair = where.web3authVerifier_web3authVerifierId;
      if (pair) return pair.web3authVerifier === account.web3authVerifier &&
        pair.web3authVerifierId === account.web3authVerifierId ? account : null;
      return where.email === account.email || where.id === account.id ? account : null;
    },
    async updateMany({ where, data }) {
      assert.deepEqual(where, { id: account.id, web3authVerifier: null });
      writes.push(Object.keys(data).sort());
      Object.assign(account, data);
      return { count: 1 };
    },
  } };
  const first = await resolveUser(identity, { db, walletAddress });
  assert.equal(first.action, 'backfilled');
  const next = await resolveUser(identity, { db, walletAddress });
  assert.equal(next.action, 'login');
  assert.equal(next.user.id, 7);
  assert.equal(next.user.walletAddress, walletAddress);
  assert.deepEqual(writes, [['web3authLinkedAt', 'web3authVerifier', 'web3authVerifierId']]);
});

test('legacy grant revocation removes only tokens issued by its own service instance', async () => {
  const deleted = [];
  const db = { mcpToken: { async deleteMany({ where }) { deleted.push(where.tokenHash); } } };
  const first = createGrantIssuance(db);
  const second = createGrantIssuance(db);
  first.rememberIssuedToken('same-code', { tokenHash: 'fixture-a' });
  second.rememberIssuedToken('same-code', { tokenHash: 'fixture-b' });
  assert.equal(await first.revokeTokensIssuedFromCode('same-code'), true);
  assert.equal(await first.revokeTokensIssuedFromCode('same-code'), false);
  assert.deepEqual(deleted, ['fixture-a']);
  assert.equal(await second.revokeTokensIssuedFromCode('same-code'), true);
  assert.deepEqual(deleted, ['fixture-a', 'fixture-b']);
});
