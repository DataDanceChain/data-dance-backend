const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const {snapshot} = require('../../scripts/operations-snapshot');
const {evaluate} = require('../../scripts/operation-signals');
const records = n => Readable.from(Array.from({length:n},(_,i)=>JSON.stringify({
  message:'Request completed',status:i?200:500,duration:10000,service:'commerce',url:'/private'
})+'\n'));
test('empty inputs and uncertain accounts never read as verified',async()=>{
  const empty=await snapshot(records(0));
  assert.deepEqual(empty.gaps,['no_request_evidence']);
  assert.deepEqual(evaluate({points:{unverified:2},commerce:{status:'review'}}),
    {alerts:['commerce'],gaps:['points_coverage']});
});
test('thresholds do not invent averages for small groups or export request fields',async()=>{
  assert.deepEqual((await snapshot(records(19))).alerts,[]);
  const result=await snapshot(records(20));
  assert.deepEqual(result.alerts,['commerce_server_error','commerce_slow']);
  assert.ok(!JSON.stringify(result).includes('private'));
});
test('stale report and missing host samples are independent of low disk',()=>{
  const result=evaluate({host:{rootFreePct:12,cpuBusyPct:0,memoryAvailablePct:null,
    reportAgeSeconds:{guard:1801,ops:2,journey:1800}}});
  assert.deepEqual(result,{alerts:['disk_low'],gaps:['guard_freshness','host_memoryAvailablePct']});
});
