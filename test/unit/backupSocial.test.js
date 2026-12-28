'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSocial } = require('../../src/services/backupSocial');

const env = {
  DDC_BACKUP_GOOGLE_CLIENT_ID: 'google-fixture',
  DDC_BACKUP_GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
  DDC_BACKUP_X_CLIENT_ID: 'x-fixture',
  DDC_BACKUP_X_CLIENT_SECRET: 'fixture-x-secret',
};
const args = {
  state: 'state-for-one-request-only',
  code: 'fixture/code+=',
  redirectUri: 'https://test.example.invalid/callback',
  // Public RFC 7636 example.
  verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
};
const token = { token_type: 'Bearer', access_token: 'fixture-access' };
const google = { sub: 'stable-id', email_verified: true, email: 'User@Example.invalid' };
const denied = /^Error: BACKUP_SOCIAL_DENIED$/;
function fixture(...responses) {
  const calls = [];
  const social = createSocial({
    env,
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return { ok: !!response, json: async () => response };
    },
  });
  return { calls, ...social };
}

test('each provider requires its dedicated confidential credentials and an exact provider name', () => {
  const ordinary = createSocial({ env: { X_CLIENT_ID: 'ordinary', X_CLIENT_SECRET: 'ordinary' } });
  assert.equal(ordinary.available('twitter'), false);
  const partial = createSocial({ env: { ...env, DDC_BACKUP_X_CLIENT_SECRET: '' } });
  assert.equal(partial.available('twitter'), false);
  assert.equal(partial.available('google'), true);
  for (const provider of ['x', 'apple', 'toString', '__proto__', ['google']]) {
    assert.equal(partial.available(provider), false);
    assert.throws(() => partial.url({ ...args, provider }), denied);
  }
});

for (const provider of ['google', 'twitter']) {
  test(provider + ' uses S256 and exact callback, no offline or write permission', () => {
    const url = new URL(fixture().url({ ...args, provider }));
    assert.equal(
      url.origin + url.pathname,
      provider === 'google'
        ? 'https://accounts.google.com/o/oauth2/v2/auth'
        : 'https://x.com/i/oauth2/authorize'
    );
    const params = url.searchParams;
    assert.equal(params.get('code_challenge'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('state'), args.state);
    assert.equal(params.get('redirect_uri'), args.redirectUri);
    assert.equal(params.get('scope'), provider === 'google' ? 'openid email' : 'tweet.read users.read');
    assert.equal(params.get('response_type'), 'code');
    assert.equal(params.has('code_verifier'), false);
    assert.equal(params.has('client_secret'), false);
    assert.ok(!url.href.includes(args.verifier));
  });

  test(provider + ' exchanges only its own code and returns a stable provider subject', async () => {
    const isGoogle = provider === 'google';
    const id = '1955555555555555555';
    const { exchange, calls } = fixture(token, isGoogle ? google : { data: { id, username: 'renameable' } });
    const proof = await exchange({ provider, ...args, access_token: 'ignore-me', subject: 'ignore-me' });
    assert.deepEqual(
      proof,
      isGoogle ? { subject: google.sub, email: 'user@example.invalid' } : { subject: id }
    );
    assert.equal(calls.length, 2);
    const [post, get] = calls;
    assert.equal(post.method, 'POST');
    assert.equal(
      post.url,
      isGoogle ? 'https://oauth2.googleapis.com/token' : 'https://api.x.com/2/oauth2/token'
    );
    assert.equal(post.body.get('code_verifier'), args.verifier);
    assert.equal(post.body.get('code'), args.code);
    assert.equal(post.body.get('redirect_uri'), args.redirectUri);
    if (isGoogle) {
      assert.equal(post.body.get('client_secret'), env.DDC_BACKUP_GOOGLE_CLIENT_SECRET);
      assert.equal(post.body.get('client_id'), env.DDC_BACKUP_GOOGLE_CLIENT_ID);
    } else {
      assert.equal(
        post.headers.Authorization,
        'Basic ' + Buffer.from('x-fixture:fixture-x-secret').toString('base64')
      );
      assert.equal(post.body.has('client_secret'), false);
    }
    assert.equal(get.method, 'GET');
    assert.equal(
      get.url,
      isGoogle ? 'https://openidconnect.googleapis.com/v1/userinfo' : 'https://api.x.com/2/users/me'
    );
    assert.deepEqual(get.headers, { Authorization: 'Bearer fixture-access' });
    assert.equal(post.redirect, 'error');
    assert.equal(get.redirect, 'error');
    assert.ok(get.signal && get.signal === post.signal);
  });
}

test('reject malformed callback, verifier, state and code before contacting the provider', async () => {
  const { url, exchange, calls } = fixture();
  const flow = { ...args, provider: 'google' };
  assert.throws(() => url({ ...flow, state: '' }), denied);
  for (const bad of [
    { verifier: 'short' },
    { redirectUri: 'http://test.example.invalid/callback' },
    { redirectUri: 'https://google.example.invalid/#fragment' },
    { redirectUri: 'javascript:void(0)' },
  ]) {
    assert.throws(() => url({ ...flow, ...bad }), denied);
    await assert.rejects(exchange({ ...flow, ...bad }), denied);
  }
  await assert.rejects(exchange({ ...flow, code: null }), denied);
  assert.equal(calls.length, 0);
});

test('reject unverified Google, missing subject, malformed email, ambiguous and untrusted X identifiers', async () => {
  for (const bad of [
    { sub: '' },
    { sub: ['text'] },
    { email_verified: false },
    { email_verified: 'false' },
    { email: 'invalid' },
  ]) {
    await assert.rejects(
      fixture(token, { ...google, ...bad }).exchange({ ...args, provider: 'google' }),
      denied
    );
  }
  for (const bad of [{ username: 'handle' }, { id: 123 }, { id: '123abc' }, { id: '0' }, { id: '0123' }]) {
    await assert.rejects(fixture(token, { data: bad }).exchange({ ...args, provider: 'twitter' }), denied);
  }
});

test('token failures cannot reach profile and provider errors never expose raw payloads', async () => {
  for (const bad of [
    null,
    new Error('raw-detail'),
    { error: 'raw-detail' },
    { ...token, token_type: 'other' },
    { ...token, access_token: 'header\ninvalid' },
    { ...token, token_type: ['bearer'] },
  ]) {
    const { exchange, calls } = fixture(bad, google);
    await assert.rejects(exchange({ ...args, provider: 'google' }), denied);
    assert.equal(calls.length, 1);
  }
  for (const bad of [null, new Error('private-response'), { ...google, error: 'raw-detail' }]) {
    await assert.rejects(fixture(token, bad).exchange({ ...args, provider: 'google' }), denied);
  }
});
