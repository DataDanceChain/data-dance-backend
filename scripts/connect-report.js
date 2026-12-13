#!/usr/bin/env node
'use strict';

// Read single-stream JSON logs on stdin. Group only by allow-listed dimensions.
// A successful replay or an all-duplicate submission does not count as new records.
const { entry, source, count, reasons, outcomes } = require('../src/utils/connectObservation');
const { createInterface } = require('node:readline');

async function summarize(input) {
  const groups = new Map();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r?.message !== 'connect_upload_v1' || !outcomes.includes(r.outcome)) continue;
    const channel = entry(r.entry);
    const platform = source(r.source);
    const key = channel + ':' + platform;
    if (!groups.has(key)) {
      groups.set(key, { entry: channel, source: platform, requests: 0, insertedRows: 0, duplicateRows: 0,
        rejectedRows: 0, retryableRows: 0, withInsert: 0, complete: 0, outcomes: {}, failures: {} });
    }
    const group = groups.get(key);
    group.requests++;
    group.outcomes[r.outcome] = (group.outcomes[r.outcome] || 0) + 1;
    if (r.outcome === 'replayed') continue;
    if (r.outcome === 'inserted' || r.outcome === 'duplicate') group.complete++;
    group.withInsert += Number(count(r.inserted) > 0);
    group.insertedRows += count(r.inserted);
    group.duplicateRows += count(r.duplicate);
    group.rejectedRows += count(r.rejected);
    group.retryableRows += count(r.retryable);
    for (const [reason, n] of Object.entries(r.failures || {})) {
      if (reasons.has(reason)) group.failures[reason] = (group.failures[reason] || 0) + count(n);
    }
  }
  return [...groups.values()].map(g => {
    const attempts = g.requests - (g.outcomes.replayed || 0);
    return { ...g, attempts, completeRate: attempts ? g.complete / attempts : null,
      newRecordBatchRate: attempts ? g.withInsert / attempts : null };
  });
}

module.exports = { summarize };
if (require.main === module) summarize(process.stdin).then(rows => console.log(JSON.stringify(rows, null, 2)));
