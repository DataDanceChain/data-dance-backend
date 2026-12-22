'use strict';
// One bounded window of private JSON lines. Count transport and observations
// separately. A wallet flow here is never evidence of a settled payment.
const { createInterface } = require('node:readline');
const { validOperation } = require('../src/routes/connectTiming');
const { loginPath } = require('../src/utils/loginObservation');
const { outcome } = require('../src/utils/requestObservation');
const services = new Set(['identity','wallet','collection','rewards','commerce','other']);
const terminal = new Set(['confirmation','failure','unknown']);

function distribution(samples) {
  if (!samples.length) return null;
  samples.sort((a,b) => a-b);
  const at = q => samples[Math.ceil(q*samples.length)-1];
  return {n:samples.length, p50Ms:at(.50), p90Ms:at(.90)};
}

async function report(input, limit = 100000) {
  const requests = new Map(), flows = new Map();
  let invalid = 0, accepted = 0, malformed = 0;
  for await (const line of createInterface({input, crlfDelay:Infinity})) {
    let r;
    try { r = JSON.parse(line); } catch { malformed++; continue; }
    if (r?.message === 'wallet_operation_v1') {
      const {operation, platform, flow, stage, elapsedMs} = r;
      if (!validOperation({operation,platform,flow,stage,elapsedMs})) { invalid++; continue; }
      if (++accepted > limit) throw Error('Window too large');
      const key = flow.toLowerCase();
      const f = flows.get(key) || {platform, stamps:new Map()};
      if (platform !== f.platform || (f.stamps.has(stage) && f.stamps.get(stage) !== elapsedMs)) f.conflict = true;
      f.stamps.set(stage, elapsedMs);
      flows.set(key, f);
      continue;
    }
    if (!['Request completed','Request interrupted','connect_upload_v1'].includes(r?.message)) continue;
    if (++accepted > limit) throw Error('Window too large');
    const service = r.message === 'connect_upload_v1' ? 'collection' : services.has(r.service) ? r.service :
      typeof r.url === 'string' && loginPath({url:r.url}) ? 'identity' : 'other';
    const interrupted = r.message === 'Request interrupted' || (r.message === 'connect_upload_v1' && r.outcome === 'interrupted');
    if (!interrupted && (!Number.isInteger(r.status) || r.status < 100 || r.status > 599)) { invalid++; continue; }
    const result = outcome(r.status, interrupted);
    const bucket = requests.get(service) || {counts:{},durations:[]};
    bucket.counts[result] = (bucket.counts[result] || 0) + 1;
    if (Number.isSafeInteger(r.duration) && r.duration >= 0) bucket.durations.push(r.duration);
    requests.set(service, bucket);
  }
  const wallet = {};
  for (const {platform,stamps,conflict} of flows.values()) {
    const group = wallet[platform] ??= {outcomes:{}, confirmed:[],submitted:0};
    const starts = ['sign','resume'].filter(k => stamps.has(k));
    const ends = [...terminal].filter(k => stamps.has(k));
    const start = stamps.get(starts[0]), stop = stamps.get(ends[0]);
    const submit = stamps.get('submit');
    const bad = conflict || starts.length>1 || ends.length>1 || stop < start || submit < start || submit > stop;
    const result = bad ? 'invalid' : !starts.length ? 'missingStart' : ends[0] || 'missingEnd';
    group.outcomes[result] = (group.outcomes[result] || 0) + 1;
    if (!bad && submit != null) group.submitted++;
    if (result === 'confirmation') group.confirmed.push(stop-start);
  }
  for (const row of Object.values(wallet)) row.confirmed = distribution(row.confirmed);
  return {malformed, invalid, wallet, http:Object.fromEntries([...services].map(key=>{
    const r = requests.get(key);
    return [key, r ? {outcomes:r.counts,latency:distribution(r.durations)} : null];
  }))};
}
module.exports = {report};
if (require.main === module) report(process.stdin).then(data => console.log(JSON.stringify(data)))
  .catch(() => { console.error('Report unavailable. Check input or shorten the window.'); process.exitCode=1; });
