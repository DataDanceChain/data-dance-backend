const {test} = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const express = require('express');
const {operationTiming} = require('../../src/routes/connectTiming');
const sample = {operation:'wallet_transfer', stage:'sign', flow:require('node:crypto').randomUUID(),
  platform:'android', elapsedMs:0};
test('only fixed anonymous wallet stages enter the isolated collector', async t => {
  const data = [];
  const app = express();
  app.use('/api/app/operation-timing', operationTiming(event => data.push(event), {NODE_ENV:'production'}));
  const server = app.listen(0,'127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await require('node:events').once(server,'listening');
  const post = (origin='https://app.datadance.ai') => request(server).post('/api/app/operation-timing').set('Origin',origin);
  for (const stage of ['sign','submit','resume','confirmation','unknown','failure'])
    await post().send({...sample,stage}).expect(204);
  for (const patch of [{address:'private'},{flow:'private'},{elapsedMs:-1},{elapsedMs:1.4},
    {stage:'private'},{operation:'transfer'},{platform:'other'},{elapsedMs:3600001}])
    await post().send({...sample,...patch}).expect(400);
  await post().set('Cookie','x=y').send(sample).expect(400);
  await post().set('Authorization','private').send(sample).expect(400);
  await post('https://invalid.example').send(sample).expect(403);
  await post().send({...sample,oversize:'x'.repeat(1000)}).expect(413);
  assert.equal(data.length,6);
});

const {report} = require('../../scripts/operations-report');
const {Readable} = require('node:stream');
const lines = rows => Readable.from(rows.map(r=>JSON.stringify(r)+'\n'));
test('private report deduplicates, separates late, incomplete and conflicting evidence', async () => {
  const mark = (stage,elapsedMs=0,flow=sample.flow) => ({...sample,message:'wallet_operation_v1',flow,stage,elapsedMs});
  const id = require('node:crypto').randomUUID;
  const conflict=id();
  const rows=[mark('confirmation',24),mark('submit',2),mark('sign'),mark('confirmation',24),
    mark('resume',0,id()),mark('failure',8,id()),mark('sign',0,conflict),mark('failure',5,conflict),
    mark('confirmation',8,conflict),{message:'Request completed',service:'commerce',status:200,duration:22,ip:'private'},
    {message:'Request interrupted',service:'wallet',duration:4},
    {message:'Request completed',url:'/api/users/me',status:401,duration:12},
    {message:'connect_upload_v1',status:503,duration:30}];
  const data=await report(lines(rows));
  assert.deepEqual(data.wallet.android.outcomes,{confirmation:1,missingEnd:1,missingStart:1,invalid:1});
  assert.deepEqual(data.wallet.android.confirmed,{n:1,p50Ms:24,p90Ms:24});
  assert.equal(data.http.commerce.outcomes.ok,1);
  assert.equal(data.http.collection.outcomes.server_error,1);
  assert.equal(data.http.identity.outcomes.rejected,1);
  assert.equal(data.http.wallet.outcomes.interrupted,1);
  assert.equal(data.http.rewards,null);
  assert.ok(!JSON.stringify(data).includes(sample.flow) && !JSON.stringify(data).includes('private'));
  await assert.rejects(report(lines(rows),2), /too large/);
});

test('private snapshot keeps missing inputs distinct and isolates check failure', async()=>{
  const {snapshot} = require('../../scripts/operations-snapshot');
  const result = await snapshot(lines([
    {message:'connect_upload_v1',status:200,entry:'wallet',source:'amazon',outcome:'duplicate',duplicate:2,private:'private'},
    {message:'wallet_operation_v1',...sample}]), {host:()=>{throw Error('private');}});
  assert.deepEqual(result.unavailable,['host']);
  assert.equal(result.points,undefined);
  assert.equal(result.operations.wallet.android.outcomes.missingEnd,1);
  assert.equal(result.collection[0].duplicateRows,2);
  assert.ok(!JSON.stringify(result).includes('private'));
});
