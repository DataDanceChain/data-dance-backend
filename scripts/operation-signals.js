'use strict';

// Private operator diagnostics only. Never authorize, retry or compensate here.
function evaluate(snapshot) {
  const alerts = new Set(), gaps = new Set(snapshot.unavailable);
  const {operations,host,collection} = snapshot;
  if (operations) {
    if (operations.invalid || operations.malformed) gaps.add('input_quality');
    if (!Object.values(operations.http).some(Boolean)) gaps.add('no_request_evidence');
    for (const [name,row] of Object.entries(operations.http)) {
      if (!row) continue;
      const n = Object.values(row.outcomes).reduce((a,b)=>a+b,0);
      if (row.latency?.n !== n) gaps.add(name+'_duration');
      if (n >= 20) {
        if ((row.outcomes.server_error || 0)/n >= 0.05) alerts.add(name+'_server_error');
        if ((row.outcomes.interrupted || 0)/n >= 0.1) alerts.add(name+'_interrupted');
        if (row.latency?.p90Ms >= 10000) alerts.add(name+'_slow');
      }
    }
    for (const row of Object.values(operations.wallet)) {
      if (row.outcomes.invalid || row.outcomes.missingStart || row.outcomes.missingEnd)
        gaps.add('wallet_stage_coverage');
      if (row.outcomes.unknown) alerts.add('wallet_outcome_unknown');
    }
  }
  if (collection?.some(row=>row.alerts.length)) alerts.add('collection');
  for (const k of ['points','commerce']) {
    if (['alert','review'].includes(snapshot[k]?.status)) alerts.add(k);
    if (snapshot[k]?.status === 'unverified' || snapshot[k]?.unverified) gaps.add(k+'_coverage');
  }
  if (host) {
    for (const key of ['cpuBusyPct','memoryAvailablePct','rootFreePct'])
      if (!Number.isFinite(host[key])) gaps.add('host_'+key);
    if (Number.isFinite(host.rootFreePct) && host.rootFreePct < 15) alerts.add('disk_low');
    if (Number.isFinite(host.memoryAvailablePct) && host.memoryAvailablePct < 5) alerts.add('memory_low');
    for (const key of ['guard','ops','journey']) {
      const age = host.reportAgeSeconds?.[key];
      if (!Number.isFinite(age) || age > 1800) gaps.add(key+'_freshness');
    }
  }
  return {alerts:[...alerts].sort(), gaps:[...gaps].sort()};
}
module.exports = {evaluate};
