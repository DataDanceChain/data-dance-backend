const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const express = require('express');
const { listenLoopback } = require('../helpers/loopbackServer');
const { installMockPrisma } = require('../helpers/mockPrisma');
const db = installMockPrisma();
const app = express();
const id = 'ddc_sandbox_playground';
const issuer = 'https://api.example.test';
const callback = 'https://app.example.test/developers/';
Object.assign(process.env, { PUBLIC_BASE_URL: issuer, APP_PUBLIC_URL: 'https://app.example.test',
  DDC_SANDBOX_PLAYGROUND_REDIRECT_URI: callback, LOG_LEVEL: 'error' });
delete process.env.DDC_DEVELOPER_SANDBOX;
app.use('/sandbox', require('../../src/routes/developerSandboxRoutes'));
let server;
before(async () => { server = await listenLoopback(app); });
after(() => new Promise(resolve => server.close(resolve)));

it('requires explicit opt-in and pins the public client to the configured frontend', async () => {
  await request(server).get('/sandbox/metadata').expect(404);
  process.env.DDC_DEVELOPER_SANDBOX = 'on';
  process.env.DDC_SANDBOX_PLAYGROUND_REDIRECT_URI = 'https://other.example.test/developers/';
  assert.equal((await request(server).get('/sandbox/metadata')).body.playground_enabled, false);
  process.env.DDC_SANDBOX_PLAYGROUND_REDIRECT_URI = callback;
  const meta = (await request(server).get('/sandbox/metadata')).body;
  assert.equal(meta.redirect_uri, callback);
  assert.equal(meta.issuer, issuer + '/sandbox');
  assert.equal(meta.token_endpoint_auth_method, 'none');
});

it('requires S256, an exact callback, sandbox scope and same-origin consent', async () => {
  process.env.DDC_DEVELOPER_SANDBOX = 'on';
  const q = { client_id: id, redirect_uri: callback, state: 'demo-state', scope: 'sso:identity',
    code_challenge_method: 'S256', code_challenge: 'a'.repeat(43), response_type: 'code' };
  const path = '/sandbox/oauth/authorize';
  const api = request(server);
  await api.get(path).query(q).expect(200);
  for (const override of [{ client_id: 'sso_production' }, { scope: 'sso:wallet' },
    { code_challenge_method: 'plain' }, { redirect_uri: callback + 'extra' }, { resource: issuer + '/partner/sso' }]) {
    await api.get(path).query({ ...q, ...override }).expect(400);
  }
  await api.post(path).set('origin', 'https://other.example.test').query(q).send({ decision: 'allow' }).expect(400);
  const denied = await api.post(path).set('origin', issuer).query(q).send({ decision: 'deny' }).expect(303);
  const url = new URL(denied.headers.location);
  assert.equal(url.searchParams.get('error'), 'access_denied');
  assert.equal(url.searchParams.get('state'), q.state);
  assert.equal(url.searchParams.has('code'), false);
  await api.get('/sandbox/partner/sso/me').set('authorization', 'Bearer other').expect(401);
  assert.equal(db.store.ssoDeveloperClient.length, 0);
});
