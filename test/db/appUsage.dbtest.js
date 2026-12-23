// Only the random schema name is substituted. Exercise the release SQL scripts and writer together.
'use strict';
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { PrismaClient, Prisma } = require('@prisma/client');
const { storeUsage } = require('../../src/routes/appUsage');

const url = process.env.TEST_DATABASE_URL;
if (!url || !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) throw Error('Isolated test DB required');

test('usage schema, concurrent replay, actor isolation, expiry and lock timeout', async t => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const schema = 'usage_' + randomUUID().replaceAll('-', '');
  const table = schema + '.ddc_app_usage';
  const local = s => s.replaceAll('public.ddc_app_usage', table);
  const isolated = {
    $executeRaw: (parts, ...values) => db.$executeRaw(Prisma.sql(parts.map(local), ...values)),
    $transaction: batch => db.$transaction(batch),
  };
  await db.$executeRawUnsafe('CREATE SCHEMA ' + schema);
  t.after(async () => {
    try { await db.$executeRawUnsafe('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await db.$disconnect(); }
  });
  const script = async name => {
    const sql = local(readFileSync(join(__dirname, '../../scripts', name + '.sql'), 'utf8'));
    const statements = sql.replace(/^--.*$/gm, '').trim().split(';').map(s=>s.trim()).filter(Boolean);
    assert.equal(statements.shift(), 'BEGIN');
    assert.equal(statements.pop(), 'COMMIT');
    await db.$transaction(statements.map(s => db.$executeRawUnsafe(s)));
  };
  await script('app-usage');
  const row = { eventId: randomUUID(), sessionId: randomUUID(), release: 'A'.repeat(40),
    event:'active', platform:'android', channel:'apk', version:'2.0.24', build:'39', seconds:45 };
  await Promise.all(Array.from({length:8}, () => storeUsage(isolated, 'account-a', row)));
  await storeUsage(isolated, 'account-a', {...row,seconds:90});
  await storeUsage(isolated, 'account-b', row);
  await storeUsage(isolated, 'account-a', { eventId:randomUUID(), sessionId:randomUUID(),
    event:'shown', platform:'web', channel:'web', version:'web', build:'web' });
  await script('app-usage');
  const totals = () => db.$queryRawUnsafe(
    'SELECT count(*)::int AS n, sum(seconds)::int AS seconds FROM ' + table);
  assert.deepEqual(await totals(), [{n:3, seconds:90}]);
  assert.deepEqual(await db.$queryRawUnsafe(
    "SELECT DISTINCT release FROM " + table + " WHERE event='active'"), [{release: 'a'.repeat(40)}]);
  await assert.rejects(storeUsage(isolated,'account-b',{...row,eventId:randomUUID(),seconds:91}), /23514/);
  await db.$transaction(async tx => {
    await tx.$executeRawUnsafe('LOCK TABLE ' + table + ' IN ACCESS EXCLUSIVE MODE');
    await assert.rejects(storeUsage(isolated,'account-a',{...row,eventId:randomUUID()}), /55P03/);
  });
  await db.$executeRawUnsafe("UPDATE " + table + " SET created_at=now()-interval '721 hours' WHERE account_id='account-b'");
  await script('prune-app-usage');
  await script('prune-app-usage');
  assert.deepEqual(await totals(), [{n:2, seconds:45}]);
});
