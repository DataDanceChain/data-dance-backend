const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { receipt, observe } = require('../../src/utils/connectObservation');
const { summarize } = require('../../scripts/connect-report');
const { CRAWLER_MESSAGES } = require('../../src/constants/messages');

test('both Connect routes log once without raw inputs, identity or review text', () => {
  for (const url of ['/api/crawler/upload', '/api/crawler-tasks/private/data']) {
    const req = { originalUrl: url+'?q=private', method: 'POST', query: { connectEntry: 'private' },
      body: [{source:'private', payload:{title:'private'}}], user:{id:'private'} };
    const res = Object.assign(new EventEmitter(), {statusCode:400, json(x){ this.body=x; }});
    const events=[];
    assert.equal(observe(req, res, {info: (message, data) => events.push({message, ...data})}), true);
    res.json({message:'private', code:'private', data:{rejectedCount:2, rejectedDetails:[
      {reason:'private', reasonText:'private'},
      {reason:'validation_error', errors:[CRAWLER_MESSAGES.AMAZON_ORDERID_REQUIRED]}]}});
    res.emit('finish');
    res.emit('close');
    assert.equal(events.length, 1);
    assert.equal(events[0].entry, 'unknown');
    assert.equal(events[0].source, 'unknown');
    assert.deepEqual(events[0].failures, {other:1, missing_order_id:1});
    assert(!JSON.stringify(events).includes('private'));
  }
  assert.equal(observe({method:'GET', url:'/api/crawler/upload'}), false);
  assert.equal(observe({method:'POST', url:'/oauth/token'}), false);
});

test('report separates duplicate, replay, auth, quota, temporary review and partial outcomes', async () => {
  const partial = { data: {uploadedCount:1, duplicatesCount:1, rejectedCount:1,
    rejectedDetails:[{reason:'quality_review_unavailable', retryable:true}]} };
  const events = [receipt(partial,200), receipt(partial,200,true), receipt({data:{duplicatesCount:3}},200),
    receipt({code:'upload_quota_exceeded'},429), receipt(null,401), receipt({data:{uploadedCount:2}},200)];
  const input = ['noise', ...events.map(e=>JSON.stringify({...e, entry:'chrome',source:'amazon',message:'connect_upload_v1'})),
    JSON.stringify({message:'connect_upload_v1',entry:'wallet',source:'shein',outcome:'replayed'})].join('\n');
  const [c,w] = await summarize(Readable.from([input]));
  assert.deepEqual([c.requests,c.attempts,c.insertedRows,c.duplicateRows,c.rejectedRows,c.retryableRows], [6,5,3,4,1,1]);
  assert.deepEqual(c.failures,{quality_review_unavailable:1,upload_quota_exceeded:1,auth_required:1});
  assert.equal(c.completeRate, 0.4);
  assert.equal(c.newRecordBatchRate, 0.4);
  assert.equal(w.completeRate,null);
});
