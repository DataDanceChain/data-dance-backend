'use strict';
const { test, before, after, beforeEach } = require('node:test');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { listenLoopback } = require('../helpers/loopbackServer');

process.env.JWT_SECRET = randomUUID();
process.env.NODE_ENV = 'test';
const prismaPath = require.resolve('@prisma/client');
require(prismaPath);
let lookups = 0;
require.cache[prismaPath].exports = {
  PrismaClient: class {
    user = {
      async findUnique({ where }) {
        lookups++;
        if (where.id === 'deleted') return null;
        return { id: where.id, disabledAt: where.id === 'disabled' ? new Date() : null };
      },
    };
  },
};
const { appUsage, validUsage } = require('../../src/routes/appUsage');
const endpoint = '/api/app/usage';
const event = () => ({ platform: 'android', version: '2.0.24', build: '39', channel: 'apk',
  release: 'f'.repeat(40), event: 'active', seconds: 90, eventId: randomUUID(), sessionId: randomUUID() });
let server, clock = 0, rows, writer;
before(async () => {
  const app = express();
  app.use(endpoint, appUsage({ now: () => clock, write: (...args) => writer(...args) }));
  server = await listenLoopback(app);
});
after(() => new Promise(resolve => server.close(resolve)));
beforeEach(() => {
  clock += 60000;
  rows = [];
  lookups = 0;
  writer = async (_db, id, body) => rows.push([id, body]);
});
function post(id = 'test-a') {
  return request(server).post(endpoint).set('Authorization', 'Bearer ' + jwt.sign({ id }, process.env.JWT_SECRET));
}

test('uses the existing bearer check, rejects missing, deleted, invalid and disabled identities', async () => {
  await request(server).post(endpoint).send(event()).expect(401);
  await request(server).post(endpoint).set('Authorization', 'Bearer invalid').send(event()).expect(401);
  await post('deleted').send(event()).expect(401);
  await post('disabled').send(event()).expect(403);
  assert.deepEqual(rows, []);
});
test('accepts native preflight without collecting, rejects disallowed origin and URL payloads', async () => {
  for (const origin of ['https://localhost', 'datadance://localhost']) {
    await request(server).options(endpoint).set('Origin',origin).set('Access-Control-Request-Method','POST')
      .expect('Access-Control-Allow-Origin',origin).expect(204);
  }
  await post().set('Origin','https://untrusted.invalid').send(event()).expect(403);
  await post().query({other: 'value'}).send(event()).expect(400);
  assert.equal(lookups,0);
});
test('rejects arbitrary account, free text, invalid metadata or large input before database access', async () => {
  for (const fields of [{account_id:'spoof'}, {userId:'spoof'}, {event:'unknown'}, {seconds:91}, {seconds:-1},
    {seconds:null}, {seconds:0.5}, {event:'check', seconds:1}, {platform:'web'}, {platform:'ios'},
    {channel:'appstore'}, {channel:'browser'}, {build:39}, {build:'raw'}, {release:'abc'}, {version:'2.0.24-beta'},
    {eventId:'not-a-uuid'}, {sessionId:'not-a-uuid'}, {eventId:[randomUUID()]}, {release:null}]) {
    await post().send({...event(),...fields}).expect(400);
  }
  await post().send([event()]).expect(400);
  await post().type('text').send('data').expect(415);
  await post().send({note:'x'.repeat(2048)}).expect(413);
  await post().type('json').send('{').expect(400);
  assert.equal(lookups,0);
  assert.equal(rows.length,0);
});
test('valid platform and channel combinations use server-owned account and return no payload', async () => {
  const base = event();
  delete base.seconds;
  delete base.release;
  for (const fields of [{channel:'play'}, {channel:'unknown',version:'unknown',build:'unknown'},
    {platform:'ios',channel:'appstore'}, {platform:'web',channel:'web',version:'web',build:'web'}]) {
    const payload = {...base,...fields,eventId:randomUUID()};
    await post().send(payload).expect('Cache-Control','no-store').expect(204);
    assert.deepEqual(rows.at(-1),['test-a',payload]);
  }
  for (const label of ['check','shown','click','later','failed','upgraded','current','required']) {
    assert.ok(validUsage({...base,event:label}));
  }
});
test('account rate limits do not block another account or a new minute', async () => {
  for(let i=0;i<30;i++) await post().send(event()).expect(204);
  await post().send(event()).expect(429);
  await post('test-b').send(event()).expect(204);
  clock += 60000;
  await post().send(event()).expect(204);
  assert.equal(rows.length,32);
});
test('storage failure stays local, never issues logout or returns database details', async () => {
  writer = async () => { throw Error('private-diagnostic'); };
  const result = await post().send(event()).expect(503);
  assert.doesNotMatch(result.text,/private-diagnostic/);
  assert.equal(result.headers['retry-after'],'5');
});
test('a stalled sink bounds in-flight work, then releases the budget', async () => {
  let resume, full;
  const wait = new Promise(r => { resume = r; });
  const started = new Promise(r => { full = r; });
  let size = 0;
  writer = () => { if (++size === 4) full(); return wait; };
  const pending = Promise.all(Array.from({length:4}, () => post().send(event()).expect(204)));
  try {
    await started;
    await post().send(event()).expect(503);
  } finally { resume(); }
  await pending;
  await post().send(event()).expect(204);
});
