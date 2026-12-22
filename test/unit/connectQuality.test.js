'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { Readable } = require('node:stream');
const { connectTiming } = require('../../src/routes/connectTiming');
const { validOrderFields, qualityCounts } = require('../../src/utils/connectOrderFields');
const { summarize } = require('../../scripts/connect-report');

const origin = 'https://app.datadance.ai';
const endpoint = '/api/crawler/observe';
const stage = {entry:'wallet',source:'adidas',stage:'no_records'};
const item = {title:'Private order', quantity:2,unitPrice:'1.23',currency:'USD'};

test('anonymous endpoint accepts only compact, fixed stage labels and does not authenticate', async () => {
  const events = [];
  const app = express();
  app.use(endpoint,connectTiming(e=>events.push(e),{NODE_ENV:'production'}));
  const send = () => request(app).post(endpoint).set('Origin',origin);
  await request(app).options(endpoint).set('Origin',origin).expect(204).expect('Access-Control-Allow-Origin',origin);
  await send().send(stage).expect(204);
  await send().set('Origin','chrome-extension://mhekgooiknpnbaopphacekjpmkppplmc').type('text/plain')
    .send(JSON.stringify({...stage,entry:'chrome'})).expect(204);
  await send().set('Origin','https://outside.invalid').send(stage).expect(403);
  await send().set('Authorization','Bearer example').send(stage).expect(400);
  await send().set('Cookie','key=private').send(stage).expect(400);
  await send().query({email:'private'}).send(stage).expect(400);
  await send().type('text/plain').send('{').expect(400);
  await send().send({...stage,body:'x'.repeat(513)}).expect(413);
  for(const data of [{...stage,orderId:'private'}, {...stage,source:'private'},
      {...stage,entry:'private'}, {...stage,stage:'__proto__'}, [stage], {stage:'extracted'}]) {
    await send().send(data).expect(400);
  }
  assert.deepEqual(events,[stage,{...stage,entry:'chrome'}]);
});

test('structured items are bounded, optional and never counted as separate orders', () => {
  for(const shop of ['amazon','shein','adidas']){
    const base = {orderTotal:'3.40',currency:'USD',lineItems:[item,{title:'Private second item'}]};
    assert(validOrderFields(shop,base));
    assert(validOrderFields(shop,{title:'Existing order'}));
    for(const invalid of [{quantity:0},{quantity:1.5},{quantity:10000},{unitPrice:'-1.00'},
        {unitPrice:'1e2'},{unitPrice:'1.12345'},{currency:'$'},{title:' '},{url:'private'}]){
      assert.equal(validOrderFields(shop,{lineItems:[{...item,...invalid}]}),false);
    }
    assert.equal(validOrderFields(shop,{lineItems:Array(101).fill(item)}),false);
    assert.equal(validOrderFields(shop,{orderTotal:'1234567890123'}),false);
    const q = qualityCounts(shop,[{payload:base}]);
    assert.equal(q.orders,1);
    assert.equal(q.missing.lineItems,0);
    assert.equal(q.missing.quantities,1);
    assert(!JSON.stringify(q).includes('Private'));
  }
});

test('quality report separates empty pages, reader gaps and legacy requests without fields', async () => {
  const stageRow = {...stage,message:'connect_stage_v1'};
  const req = {message:'connect_upload_v1',entry:'wallet',source:'adidas',outcome:'inserted',points:8,
    quality:qualityCounts('adidas',Array(20).fill({payload:{lineItems:[item]}}))};
  const rows = [...Array(20).fill(stageRow),{...stageRow,stage:'empty'},req,
    {...req,outcome:'replayed'}, {...stageRow,stage:'private'}, {...stageRow,entry:'chrome',stage:'blocked'}];
  const [wallet,chrome] = await summarize(Readable.from([rows.map(row=>JSON.stringify(row)).join('\n')]));
  assert.equal(wallet.noRecordsRate,20/21);
  assert.equal(wallet.missingRates.lineItems,0);
  assert.equal(wallet.missingRates.date,1);
  assert.equal(wallet.orders,20);
  assert.equal(wallet.reportedPoints,8);
  assert(wallet.alerts.includes('check_reader'));
  assert.equal(chrome.attempts,0);
  assert.equal(chrome.missingRates.title,null);
  assert.equal(chrome.reportedPoints,null);
  assert(!JSON.stringify(wallet).includes('private'));
});

test('observer caps volume by peer and rejects unwanted preflight permissions', async (t) => {
  const app = express();
  const ext = 'chrome-extension://mhekgooiknpnbaopphacekjpmkppplmc';
  app.use(endpoint, connectTiming(()=>{}, {NODE_ENV:'production'}));
  // One listener for the burst. Reopening a listener per request can reuse
  // a port whose previous keepalive connection is still closing.
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await require('node:events').once(server, 'listening');
  const preflight = await request(server).options(endpoint).set('Origin',ext).expect(204);
  assert.equal(preflight.headers['access-control-allow-headers'],'Content-Type');
  assert.equal(preflight.headers['access-control-allow-credentials'],undefined);
  const send = () => request(server).post(endpoint).set('Origin',origin).send(stage);
  const now = Date.now;
  try {
    Date.now = () => 10_000;
    for (let i=0; i<120; i++) await send().expect(204);
    await send().expect(429);
  } finally { Date.now = now; }
  await send().expect(204);
});
