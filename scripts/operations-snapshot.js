#!/usr/bin/env node
'use strict';
// Private operator command. Consume one preselected interval twice without
// retaining the request logs. Reconciliation is opt-in and never on a request.
const { PassThrough } = require('node:stream');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const {report} = require('./operations-report');
const {summarize} = require('./connect-report');
const {reconcile:points} = require('./pointsReconcile');
const {reconcile:commerce} = require('./commerce-reconcile');

async function snapshot(input, {db, zeroOpeningFrom, host}={}) {
  const output = {generatedAt:new Date().toISOString(),unavailable:[]};
  async function measure(key, fn) {
    try { output[key]=await fn(); }
    catch { output[key]=null; output.unavailable.push(key); }
  }
  const channel = new PassThrough();
  const connect = new PassThrough();
  const finished = Promise.all([
    measure('operations',()=>report(channel)), measure('collection',()=>summarize(connect)),
  ]);
  input.on('error', error=>{channel.destroy(error);connect.destroy(error);});
  input.pipe(channel);
  input.pipe(connect);
  await finished;
  if (host) await measure('host',host);
  if (db) {
    await measure('points',()=>points(db,{zeroOpeningFrom}));
    await measure('commerce',()=>commerce(db));
  }
  output.alerts = [];
  for (const k of ['points','commerce']) {
    if (['alert','review'].includes(output[k]?.status)) output.alerts.push(k);
  }
  if (output.collection?.some(row => row.alerts.length)) output.alerts.push('collection');
  return output;
}
module.exports = {snapshot};
if (require.main === module) {
  const flags = process.argv.slice(2);
  if (flags.some(flag=>!['--reconcile','--linux'].includes(flag))) throw Error('Unsupported option');
  const db = flags.includes('--reconcile') ? new (require('@prisma/client').PrismaClient)({log:[]}) : undefined;
  const host = flags.includes('--linux') ? () => JSON.parse(execFileSync('python3',[
    '-IB',path.join(__dirname,'../deploy/wallet-journey/host_health.py')],{timeout:4000,encoding:'utf8'})) : undefined;
  snapshot(process.stdin,{db,host,zeroOpeningFrom:process.env.POINTS_ZERO_OPENING_FROM})
    .then(row=>{
      console.log(JSON.stringify(row));
      process.exitCode=row.unavailable.length ? 1 : row.alerts.length ? 2 : 0;
    })
    .catch(()=>{console.error('Private snapshot unavailable');process.exitCode=1;})
    .finally(()=>db?.$disconnect());
}
