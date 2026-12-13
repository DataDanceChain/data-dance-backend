const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkAuthStartup } = require('../../src/utils/sharedAuthStartup');

test('production and the isolated standby refuse local authentication state', async () => {
  for (const runtime of [{ NODE_ENV: 'production' }, { PORT: '/run/ddc-stage/api.sock' }]) {
    for (const mode of [undefined, 'false', 'TRUE']) {
      await assert.rejects(checkAuthStartup({ ...runtime, DDC_SHARED_AUTH_STATE: mode }), /state required/);
    }
  }
  await checkAuthStartup({ NODE_ENV: 'test' });
});
test('shared startup blocks on missing keys, missing columns or a read-only database', async () => {
  const env = { DDC_SHARED_AUTH_STATE: 'true', NODE_ENV: 'production' };
  await assert.rejects(checkAuthStartup(env), /signing key/);
  env.JWT_SECRET = 'x'.repeat(32);
  await assert.rejects(checkAuthStartup(env, { async $queryRaw() { throw new Error('missing column'); } }), /missing column/);
  for (const writable of [false, null, true]) {
    let calls = 0;
    const result = checkAuthStartup(env, { async $queryRaw() { calls++; return [{ writable }]; } });
    if (writable) await result;
    else await assert.rejects(result, /writes/);
    assert.equal(calls, 2);
  }
});
