const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installMockPrisma } = require('../helpers/mockPrisma');
const prisma = installMockPrisma();
const ledger = require('../../src/services/pointsLedger');
const referral = require('../../src/services/referralService');

test('two claimants read the same snapshot, only the successful conditional update credits it', async t => {
  prisma.reset();
  const userId = 'fixture';
  prisma.user.rows.push({ id: userId, totalPoints: 0 });
  const rows = [1, 2].map(level => ({ id: 'row' + level, userId, taskId: 'referral-' + level, task: { points: level } }));
  t.mock.method(prisma.userTask, 'findMany', async () => rows);
  let claimed = false;
  t.mock.method(prisma.userTask, 'updateMany', async ({ where }) => {
    assert.deepEqual(where.id.in, ['row1', 'row2']);
    assert.equal(where.claimed, false);
    if (claimed) return { count: 0 };
    claimed = true;
    return { count: 2 };
  });
  const results = await Promise.allSettled([referral.claimReferralRewards(userId), referral.claimReferralRewards(userId)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /No referral rewards/);
  assert.deepEqual(prisma.point.rows.map(row => row.source), ['REFERRAL_DIRECT', 'REFERRAL_LEVEL_2']);
  assert.equal(prisma.user.rows[0].totalPoints, 3);
});

test('a partial claim must abort before writing points', async t => {
  prisma.reset();
  t.mock.method(prisma.userTask, 'findMany', async () => [{ id: 'a' }, { id: 'b' }]);
  t.mock.method(prisma.userTask, 'updateMany', async () => ({ count: 1 }));
  await assert.rejects(referral.claimReferralRewards('fixture'), /No referral rewards/);
  assert.equal(prisma.point.rows.length, 0);
});

test('deductions use the current balance even with a stale snapshot and preserve the signed history', async () => {
  prisma.reset();
  prisma.user.rows.push({ id: 'u', totalPoints: 10 });
  await ledger.adjust(prisma, 'u', -6, 'a', 10);
  await assert.rejects(ledger.adjust(prisma, 'u', -6, 'b', 10), { statusCode: 400 });
  assert.equal(prisma.user.rows[0].totalPoints, 4);
  assert.deepEqual(prisma.point.rows.map(x => x.amount), [-6]);
});

test('a batch with inconsistent recipients cannot partially credit', async () => {
  prisma.reset();
  const data = { userId: 'a', amount: 3, source: 'TASK_CLAIM' };
  await assert.rejects(ledger.creditBatch(prisma, 'a', [data, { ...data, userId: 'b' }]), /Mismatched/);
  assert.equal(prisma.point.rows.length, 0);
});

// Exercise the upload service with an offline reviewer and the current order identity rules.
const stub = (module, exports) => {
  const filename = require.resolve('../../src/' + module);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
let blocked;
stub('services/orderQualityGemini', { reviewAccountRecords: async items => ({
  accepted: items.filter(row => row.payload.orderId !== blocked),
  rejected: items.filter(row => row.payload.orderId === blocked)
    .map(item => ({ item, code: 'quality_review_unavailable', reason: 'unavailable' }))
}) });
stub('utils/stayBonus', { resolveStayBonusRules: async () => null });
stub('services/campaignEffects', { awardConnectBoosts: async () => ({ extra: 0 }) });
stub('services/distributionService', { distributeUplineRewards: async (_, amount, tx) =>
  ledger.credit(tx, { userId: 'inviter', amount: amount / 10, source: 'upline_reward' }) });
stub('services/referralService', { onInviteeFirstValidUpload: async () => {} });
delete require.cache[require.resolve('../../src/services/crawlerService')];
const { uploadCrawlerData } = require('../../src/services/crawlerService');
const order = orderId => ({
  source: 'deliveroo', type: 'order', payload: { title: 'Lunch ' + orderId, orderId },
  metadata: { sourceUrl: 'https://deliveroo.co.uk/orders' }
});
function setup(t) {
  prisma.reset();
  blocked = undefined;
  prisma.user.rows.push({ id: 'u', totalPoints: 0 }, { id: 'inviter', totalPoints: 0 });
  prisma.crawlerData.createMany = async ({ data }) => prisma.crawlerData.rows.push(...data);
  // The shared mock does not roll back. Model the transaction boundary for fault injection.
  t.mock.method(prisma, '$transaction', async work => {
    const tables = [prisma.user, prisma.point, prisma.crawlerData, prisma.crawlerTask];
    const snapshots = tables.map(table => structuredClone(table.rows));
    try {
      return await work(prisma);
    } catch (error) {
      tables.forEach((table, i) => table.rows.splice(0, table.rows.length, ...snapshots[i]));
      throw error;
    }
  });
}

test('mixed upload, manual retry and replay conserve counts, history and balances', async t => {
  setup(t);
  blocked = 'UK-123457';
  const first = await uploadCrawlerData([order('UK-123456'), order(blocked), order('UK-123456')], 'u');
  assert.equal(first.uploadedCount, 1, JSON.stringify(first.duplicateDetails));
  assert.equal(first.duplicatesCount, 1);
  assert.deepEqual(first.duplicateDetails.filter(row => row.retryable).map(row => row.index), [1]);
  blocked = undefined;
  const second = await uploadCrawlerData([order('UK-123457')], 'u');
  assert.equal(second.uploadedCount, 1);
  const replay = await uploadCrawlerData([order('UK-123456'), order('UK-123457')], 'u');
  assert.deepEqual([replay.uploadedCount, replay.duplicatesCount, replay.pointsEarned], [0, 2, 0]);
  assert.ok(first.pointsEarned > 0);
  assert.equal(prisma.user.rows[0].totalPoints, first.pointsEarned + second.pointsEarned);
  for (const user of prisma.user.rows) {
    const entries = prisma.point.rows.filter(p => p.userId === user.id);
    assert.equal(entries.length, 2);
    assert.equal(user.totalPoints, entries.reduce((sum, p) => sum + p.amount, 0));
  }
});

test('a failed upline detail aborts the upload transaction, retry then pays once', async t => {
  setup(t);
  const create = prisma.point.create.bind(prisma.point);
  const method = t.mock.method(prisma.point, 'create', async args => {
    if (args.data.userId === 'inviter') throw new Error('fixture');
    return create(args);
  });
  await assert.rejects(uploadCrawlerData([order('UK-123456')], 'u'), ledger.LedgerWriteError);
  assert.equal(prisma.crawlerData.rows.length, 0);
  assert.equal(prisma.point.rows.length, 0);
  assert.deepEqual(prisma.user.rows.map(u => u.totalPoints), [0, 0]);
  method.mock.restore();
  assert.equal((await uploadCrawlerData([order('UK-123456')], 'u')).uploadedCount, 1);
  assert.equal(prisma.point.rows.length, 2);
});
