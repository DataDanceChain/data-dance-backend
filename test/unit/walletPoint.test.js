const test = require('node:test');
const assert = require('node:assert/strict');
const { opsAdjustmentSourceId } = require('../../src/utils/opsAdjustment');
const { walletPoint } = require('../../src/utils/walletPoint');

function manual(note, amount = -1) {
  return walletPoint({ source: 'OPS_ADJUSTMENT', amount, sourceId: opsAdjustmentSourceId(note, 'private-actor') });
}

test('classifies only exact labels for negative manual adjustments', () => {
  for (const label of ['Redemption', '兑换', '兌換', '积分兑换', '積分兌換']) {
    assert.equal(manual(label).displayReason, 'REDEMPTION');
    assert.equal(manual(label, 1).displayReason, 'ADJUSTMENT');
  }
  for (const label of ['INVALID POINTS', '无效积分', '無效積分']) {
    assert.equal(manual(label).displayReason, 'INVALID_POINTS');
    assert.equal(manual(label, 0).displayReason, 'ADJUSTMENT');
  }
  for (const label of ['redemption__ref', 'redeem', 'invalid points, duplicate', '无效积分已退', 'not redemption', '']) {
    assert.equal(manual(label).displayReason, 'ADJUSTMENT');
  }
  for (const sourceId of [null, 'redemption', 'broken__actor__redemption', 'ops-manual-12__actor__%ZZ']) {
    assert.equal(walletPoint({ source: 'OPS_ADJUSTMENT', amount: -1, sourceId }).displayReason, 'ADJUSTMENT');
  }
});

test('preserves legacy task & upline categories without reference suffixes', () => {
  for (const [sourceId, expected] of [['daily-123', 'daily-task'], ['new-user-123', 'welcome'],
    ['referral-2-123', 'referral-2'], ['referral-3-123', 'referral-3'], ['referral-123', 'referral-1'],
    ['amazon-123', 'data_upload'], ['campaign-123', 'campaign'], ['unknown', null]]) {
    assert.equal(walletPoint({ source: 'TASK_CLAIM', sourceId }).sourceId, expected);
  }
  assert.equal(walletPoint({ source: 'upline_reward', sourceId: 'referral-2-private' }).sourceId, 'referral-2');
});

test('authenticated history retains balance and order, exposes only safe fields', async () => {
  const rows = [
    { source: 'REWARD_REDEMPTION', sourceId: 'private@example.test', amount: -5 },
    { source: 'OPS_ADJUSTMENT', sourceId: opsAdjustmentSourceId('private-note', 'private-actor'), amount: -2 },
    { source: 'private-label', sourceId: 'private-id', amount: 12 },
  ].map((row, i) => ({ ...row, id: String(i), createdAt: 3 - i, userId: 'private-user', internal: 'private' }));
  const path = require.resolve('../../src/utils/prisma');
  const saved = require.cache[path];
  let query;
  require.cache[path] = { exports: { point: { async findMany(q) { query = q; return rows; } } } };
  try {
    const { getUserPoints } = require('../../src/controllers/userController');
    let status, body;
    await getUserPoints({ user: { id: 'authenticated' } }, {
      status(code) { status = code; return this; }, json(value) { body = value; },
    });
    assert.equal(status, 200);
    assert.deepEqual(query.where, { userId: 'authenticated' });
    assert.deepEqual(query.orderBy, { createdAt: 'desc' });
    assert.deepEqual(query.select, { id: true, amount: true, createdAt: true, source: true, sourceId: true });
    assert.equal(body.data.totalPoints, 5);
    assert.deepEqual(body.data.history.map(x => x.id), ['0', '1', '2']);
    assert.deepEqual(body.data.history.map(x => x.displayReason), ['REDEMPTION', 'ADJUSTMENT', undefined]);
    assert.doesNotMatch(JSON.stringify(body), /private|@|ops-manual/);
  } finally {
    if (saved) require.cache[path] = saved;
    else delete require.cache[path];
  }
});
