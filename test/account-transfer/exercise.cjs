'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { state } = require('../../scripts/account-transfer/snapshot');
const { socialPostUrl } = require('../../src/utils/crawlerRecordIdentity');
const environment = 'test';
const source = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const db = new PrismaClient();
const sql = (q, ...args) => db.$executeRawUnsafe(q, ...args);
const one = async (q, ...args) => (await db.$queryRawUnsafe(q, ...args))[0];
const review = {
  operator: 'qa-operator',
  ticket: 'qa-28',
  sourceProof: 'qa-A',
  targetProof: 'qa-B',
  assetReview: 'qa-assets',
  partnerReview: 'qa-sso',
  writeFreeze: 'qa-freeze',
  consent: 'qa-consent',
};
let calls = 0;
function invoke(action, request, expectedError) {
  const run = spawnSync(process.execPath, [require.resolve('../../scripts/account-transfer'), action], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    env: { ...process.env, DDC_TRANSFER_WRITE: 'test' },
  });
  assert.doesNotMatch(
    run.stdout + run.stderr,
    /@example|fixture-google|fixture-apple|x\.com|0x111111|0x222222/
  );
  assert.equal(run.status, expectedError ? 1 : 0, action + ' ' + run.stderr);
  const out = JSON.parse(expectedError ? run.stderr : run.stdout);
  if (expectedError) assert.equal(out.error, expectedError);
  calls++;
  return out;
}
async function exercise(mode) {
  const replace = mode === 'replace';
  const batch = randomUUID();
  const spec = {
    source,
    target,
    sourceEmail: 'old@example.invalid',
    targetEmail: 'new@example.invalid',
    batch,
    environment,
    mode,
  };
  const preview = invoke('plan', spec);
  const { plan, validUntil, summary } = preview;
  const request = { ...spec, plan, validUntil, review, keepSourceDisabled: true, archiveTarget: replace };
  const expected = replace ? 37.38 : 42.38;
  assert.equal(summary.expected, expected);
  assert.equal(summary.rekeyed, 9);
  const getSnapshot = () => one(state, source, target);
  const original = await getSnapshot();
  const status = () => invoke('status', { batch, environment });
  assert.equal(status().state, 'absent');
  if (!replace)
    assert.equal((await one("SELECT to_regclass('ddc_account_ops.transfers') IS NULL AS clean")).clean, true);
  invoke('apply', { ...request, review: null }, 'REVIEW_REQUIRED');
  invoke('apply', { ...request, sourceEmail: spec.targetEmail }, 'EMAIL_MISMATCH');
  invoke('apply', { ...request, environment: 'production' }, 'ENVIRONMENT_MISMATCH');
  invoke('apply', { ...request, validUntil: 1 }, 'PLAN_EXPIRED');
  if (replace) invoke('apply', { ...request, archiveTarget: false }, 'REPLACE_NOT_CONFIRMED');
  await sql("UPDATE \"UserDailyEvent\" SET day=day+interval '1 year' WHERE id='new-visit-44'");
  invoke('apply', request, 'STALE_PLAN');
  await sql("UPDATE \"UserDailyEvent\" SET day=day-interval '1 year' WHERE id='new-visit-44'");
  await sql(`UPDATE "OAuthAuthorization" SET "expiresAt"=now()+interval '1 hour' WHERE id='old-auth-29'`);
  invoke('plan', spec, 'REVIEW_REQUIRED_outstandingGrant');
  await sql(`UPDATE "OAuthAuthorization" SET "expiresAt"='2024-01-01' WHERE id='old-auth-29'`);
  await sql(`UPDATE "Referral" SET "inviterId"=$1 WHERE id='inbound'`, target);
  invoke('plan', spec, 'REFERRAL_CONFLICT');
  await sql(`UPDATE "Referral" SET "inviterId"='33333333-3333-4333-8333-333333333333' WHERE id='inbound'`);
  if (!replace) {
    await sql(`UPDATE "UserTask" SET claimed=true WHERE id='old-task-1'`);
    await sql(`UPDATE "Point" SET "sourceId"='task-1' WHERE id='check-1'`);
    invoke('plan', spec, 'DUPLICATE_REWARD');
    await sql(`UPDATE "UserTask" SET claimed=false WHERE id='old-task-1'`);
    await sql(`UPDATE "Point" SET "sourceId"='task-5' WHERE id='check-1'`);
  }
  await sql(`CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture interruption'; END $$`);
  await sql(`CREATE TRIGGER fail_write BEFORE UPDATE ON "User"
    FOR EACH ROW WHEN (OLD.id='${target}') EXECUTE FUNCTION fail_write()`);
  assert.equal(invoke('apply', request, 'DATABASE_ERROR').code, 'P0001');
  await sql('DROP TRIGGER fail_write ON "User"');
  await sql('DROP FUNCTION fail_write()');
  assert.deepEqual(await getSnapshot(), original);
  assert.equal(status().state, 'absent');
  await sql(
    `INSERT INTO "DdcOAuthCodeIssuance" ("codeId","tokenHash","expiresAt") VALUES ('new-auth-1','synthetic',now()+interval '1 hour')`
  );
  invoke('apply', request, 'REVIEW_REQUIRED_outstandingGrant');
  await sql(`DELETE FROM "DdcOAuthCodeIssuance" WHERE "codeId"='new-auth-1'`);
  await sql(`UPDATE "User" SET "totalPoints"=6 WHERE id=$1`, target);
  invoke('apply', request, 'LEDGER_MISMATCH');
  await sql(`UPDATE "User" SET "totalPoints"=5 WHERE id=$1`, target);
  if (!replace) {
    await sql(
      `INSERT INTO "CrawlerData" (id,source,type,"timestamp",metadata,payload,"taskId","userId","updatedAt","contentHash","sourceId")
      SELECT 'clash',source,type,"timestamp",metadata,payload,'new-crawl-1',$1,now(),'other-hash','other-id' FROM "CrawlerData" WHERE id='record-1'`,
      target
    );
    invoke('plan', spec, 'CRAWLER_COLLISION');
    await sql(`DELETE FROM "CrawlerData" WHERE id='clash'`);
  }
  const concurrent = () =>
    new Promise((resolve, reject) => {
      const child = require('node:child_process').execFile(
        process.execPath,
        [require.resolve('../../scripts/account-transfer'), 'apply'],
        { env: { ...process.env, DDC_TRANSFER_WRITE: 'test' } },
        (err, out, stderr) => {
          try {
            resolve(JSON.parse(err ? stderr : out));
          } catch (error) {
            reject(error);
          }
        }
      );
      child.stdin.end(JSON.stringify(request));
    });
  const raced = await Promise.all([concurrent(), concurrent()]);
  const applied = raced.find((r) => r.state === 'applied');
  assert.ok(applied, JSON.stringify(raced));
  for (const response of raced) {
    if (response.error)
      assert.ok(['40001', '23505', '42P06', 'P2034'].includes(response.code), JSON.stringify(response));
    else assert.deepEqual(response, applied);
    calls++;
  }
  assert.equal(
    (await one('SELECT count(*)::int n FROM ddc_account_ops.transfers WHERE batch=$1::uuid', batch)).n,
    1
  );
  assert.equal(applied.state, 'applied');
  assert.deepEqual(applied, status());
  assert.deepEqual(applied, invoke('apply', request));
  invoke('plan', { ...spec, batch: randomUUID() }, 'OPEN_TRANSFER');
  const snap = await getSnapshot();
  assert.deepEqual(applied.summary.after, snap.counts);
  assert.equal(applied.summary.actual, expected);
  assert.equal(snap.counts.Point, replace ? 49 : 50);
  assert.equal(snap.counts.UserDailyEvent, replace ? 47 : 52);
  assert.equal(snap.counts.UserTask, 8);
  assert.equal(snap.counts.CrawlerTask, 6);
  assert.equal(snap.counts.CrawlerData, 9);
  assert.equal(snap.counts.Referral, 2);
  const [a, b] = await db.user.findMany({ where: { id: { in: [source, target] } }, orderBy: { id: 'asc' } });
  assert.ok(a.disabledAt && !b.disabledAt);
  assert.equal(a.totalPoints, 0);
  assert.equal(b.totalPoints, expected);
  assert.equal(a.walletAddress, '0x' + '1'.repeat(40));
  assert.equal(b.walletAddress, '0x' + '2'.repeat(40));
  assert.equal(a.web3authVerifier, 'fixture-google');
  assert.equal(b.web3authVerifier, 'fixture-apple');
  assert.equal((await db.referral.findUnique({ where: { id: 'outbound' } })).code, 'DST');
  assert.equal((await db.referral.findUnique({ where: { id: 'inbound' } })).inviteeId, target);
  const welcome = await db.userTask.findFirstOrThrow({ where: { taskId: 'task-1', userId: target } });
  assert.ok(welcome.claimed && welcome.claimRecords.length === 1);
  const duplicate = await require('../../src/services/taskService').claimTask(target, 'task-1');
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.error.code, 'TASK_ALREADY_CLAIMED');
  const { generateContentHash } = require('../../src/services/crawlerService');
  for (const row of await db.crawlerData.findMany()) {
    assert.equal(row.contentHash, generateContentHash(row.payload, { source: row.source, userId: target }));
    const postUrl = socialPostUrl(row.source, row.payload);
    assert.ok(postUrl && row.userId === target);
    assert.equal(
      row.contentHash,
      createHash('sha256')
        .update(JSON.stringify({ userId: target, postUrl }))
        .digest('hex')
    );
  }
  const rollback = { batch, environment, plan, review, keepSourceDisabled: true, result: applied.result };
  invoke('rollback', { ...rollback, result: '0'.repeat(64) }, 'RECEIPT_MISMATCH');
  await sql(
    `INSERT INTO "UserDailyEvent" (id,"userId",type,day) VALUES ('fresh',$1,'CHECK_IN',now())`,
    target
  );
  invoke('rollback', rollback, 'DATA_CHANGED');
  assert.equal((await getSnapshot()).counts.UserDailyEvent, snap.counts.UserDailyEvent + 1);
  await sql(`DELETE FROM "UserDailyEvent" WHERE id='fresh'`);
  await sql(
    `UPDATE ddc_account_ops.transfers SET backup=backup||'{"extra":true}'::jsonb WHERE batch=$1::uuid`,
    batch
  );
  invoke('rollback', rollback, 'ARCHIVE_DAMAGED');
  assert.deepEqual(await getSnapshot(), snap);
  await sql(`UPDATE ddc_account_ops.transfers SET backup=backup-'extra' WHERE batch=$1::uuid`, batch);
  await sql(`CREATE FUNCTION fail_restore() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture restore interruption'; END $$`);
  await sql(
    'CREATE TRIGGER fail_restore BEFORE INSERT ON "Referral" FOR EACH ROW EXECUTE FUNCTION fail_restore()'
  );
  assert.equal(invoke('rollback', rollback, 'DATABASE_ERROR').code, 'P0001');
  await sql('DROP TRIGGER fail_restore ON "Referral"');
  await sql('DROP FUNCTION fail_restore()');
  assert.deepEqual(await getSnapshot(), snap);
  assert.deepEqual(status(), applied);
  const undone = invoke('rollback', rollback);
  assert.equal(undone.state, 'rolled_back');
  assert.deepEqual(undone, invoke('rollback', rollback));
  invoke('apply', request, 'BATCH_CONFLICT');
  assert.ok((await db.user.findUnique({ where: { id: source } })).disabledAt);
  // Fixture reset only. The operator CLI cannot reactivate an old session.
  await sql('UPDATE "User" SET "disabledAt"=NULL WHERE id=$1', source);
  assert.deepEqual(await getSnapshot(), original);
  console.log(
    mode,
    JSON.stringify({ expected, counts: snap.counts, restored: true, sourceQuarantined: true })
  );
}
async function main() {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(new URL(process.env.DATABASE_URL).searchParams.get('host'), process.env.PGHOST);
  const guard = await one(
    `SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=$1 AS safe`,
    process.env.PGHOST
  );
  assert.ok(guard.safe);
  await exercise('merge');
  await exercise('replace');
  await require('../../src/utils/prisma').$disconnect();
  console.log('Passed CLI checks:', calls);
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
