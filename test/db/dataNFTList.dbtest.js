const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url || !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) throw new Error('Disposable TEST_DATABASE_URL required');
process.env.DATABASE_URL = url;
const prisma = require('../../src/utils/prisma');
const { getDataNFTs } = require('../../src/controllers/dataNFTController');
const { grantConsent, withdrawConsent } = require('../../src/services/dataLicenceConsent');

test('DataNFT list projects scalar fields, preserves licence checks and filters only the selected page', async t => {
  const prefix = randomUUID();
  const user = (name) => prisma.user.create({ data: {
    email: `${prefix}-${name}@example.test`, referralCode: `${prefix}-${name}`, name,
  } });
  const merchant = await user('merchant');
  const viewer = await user('viewer');
  const owners = [merchant.id, viewer.id];
  t.after(async () => {
    await prisma.dataNFT.deleteMany({ where: { merchantId: { in: owners } } });
    await prisma.snapshot.deleteMany({ where: { merchantId: merchant.id } });
    await prisma.activity.deleteMany({ where: { creatorId: merchant.id } });
    await prisma.dataLicenceConsent.deleteMany({ where: { userId: viewer.id } });
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
    await prisma.$disconnect();
  });

  const list = async (query = {}) => {
    let body;
    await getDataNFTs({ query: { search: prefix, ...query }, user: merchant }, {
      json(data) { body = data; },
      status(code) { throw new Error(`Unexpected HTTP ${code}`); },
    });
    return body;
  };
  let order = 0;
  const seed = (name, dataRecords, extra) => prisma.dataNFT.create({ data: {
    name: prefix + name, price: 1, merchantId: merchant.id, dataSource: 'upload', dataRecords,
    isPublished: true, createdAt: new Date(1700000000000 + ++order * 1000), ...extra,
  } });
  const activity = await prisma.activity.create({ data: {
    title: prefix, startDate: new Date(), creatorId: merchant.id, equityDetails: [],
  } });
  const snapshot = await prisma.snapshot.create({ data: {
    activityId: activity.id, merchantId: merchant.id, name: prefix,
    claims: [{ userId: viewer.id }, { userId: viewer.id }, { userId: merchant.id }],
  } });
  const upload = await seed('upload', { records: [{ value: 'content' }], recordCount: 42 });
  const legacy = await seed('legacy', [{ value: 'old' }], { merchantId: viewer.id });
  const empty = await seed('empty', { records: [], recordCount: 42 });
  const noRows = await seed('snapshot', undefined, {
    dataSource: 'activity', snapshots: { connect: { id: snapshot.id } },
  });
  const before = await seed('subject', { records: [
    ...Array.from({ length: 128 }, () => ({ userId: merchant.id })), { user: { email: viewer.email.toUpperCase() } },
  ] }, { dataSource: 'activity' });
  const denied = await seed('denied', [{ userId: merchant.id }], { dataSource: 'activity' });
  const draft = await seed('draft', { records: [] }, { isPublished: false });
  await grantConsent(viewer.id);
  const published = async id => (await prisma.dataNFT.findUnique({ where: { id } })).isPublished;

  // Inspect the Prisma result before the controller can strip a mistakenly loaded payload.
  let changeAfterRead;
  prisma.$use(async (params, next) => {
    const result = await next(params);
    if (params.model === 'DataNFT' && params.action === 'findMany') {
      assert.ok(result.every(row => !('dataRecords' in row)));
      if (changeAfterRead) await changeAfterRead();
    }
    return result;
  });

  const mine = await list({ allMine: 'true' });
  assert.deepEqual(mine.data.map(nft => nft.id), [draft, denied, before, noRows, empty, upload].map(nft => nft.id));
  assert.ok(mine.data.every(nft => !('dataRecords' in nft)));
  assert.equal(await published(denied.id), true);

  const first = await list({ limit: '2' });
  assert.deepEqual(first.pagination, { total: 6, page: 1, limit: 2, pages: 3 });
  assert.deepEqual(first.data.map(nft => nft.id), [before.id]);
  assert.equal(await published(denied.id), false);
  assert.equal(await published(empty.id), true);
  const result = await list();
  assert.deepEqual(result.data.map(nft => [nft.id, nft.size]), [
    [before.id, 0], [noRows.id, 2], [legacy.id, 0], [upload.id, 42],
  ]);
  assert.equal(await published(empty.id), false);
  assert.equal(result.data[1].snapshots[0].activity.id, activity.id);
  assert.deepEqual(result.data[3].merchant, { id: merchant.id, name: merchant.name, avatar: merchant.avatar });
  assert.deepEqual(result.data[3].tags, []);
  const fields = Object.values(Prisma.DataNFTScalarFieldEnum).filter(name => name !== 'dataRecords');
  assert.deepEqual(Object.keys(result.data[3]).sort(), [...fields, 'merchant', 'snapshots', 'tags', 'size'].sort());
  await withdrawConsent(viewer.id);
  assert.equal((await list()).data.some(nft => nft.id === before.id), false);
  assert.equal(await published(before.id), false);
  assert.deepEqual((await list({ page: '9' })).data, []);

  // Concurrent edits must not authorize or retire a different revision.
  changeAfterRead = () => prisma.dataNFT.update({
    where: { id: upload.id },
    data: { dataRecords: { records: [] }, updatedAt: new Date(upload.updatedAt.getTime() + 5000) },
  });
  assert.equal((await list()).data.some(nft => nft.id === upload.id), false);
  assert.equal(await published(upload.id), true);
});
