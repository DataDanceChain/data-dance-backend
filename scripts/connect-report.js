#!/usr/bin/env node
'use strict';

// Read single-stream JSON logs on stdin. Group only by allow-listed dimensions.
// A successful replay or an all-duplicate submission does not count as new records.
const { fieldNames } = require('../src/utils/connectOrderFields');
const { validStage, entry, source, count, reasons, outcomes } = require('../src/utils/connectObservation');
const { createInterface } = require('node:readline');

async function summarize(input) {
  const groups = new Map();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const stage = r?.message === 'connect_stage_v1' &&
      validStage({entry:r.entry,source:r.source,stage:r.stage});
    if (!stage && (r?.message !== 'connect_upload_v1' || !outcomes.includes(r.outcome))) continue;
    const channel = entry(r.entry);
    const platform = source(r.source);
    const key = channel + ':' + platform;
    if (!groups.has(key)) {
      groups.set(key, { entry: channel, source: platform, requests: 0, insertedRows: 0, duplicateRows: 0,
        stages: {}, orders: 0, missing: Object.fromEntries(fieldNames.map(k => [k,0])),
        reportedPoints: 0, scoredBatches: 0, rejectedRows: 0, retryableRows: 0, withInsert: 0, complete: 0, outcomes: {}, failures: {} });
    }
    const group = groups.get(key);
    if (stage) {
      group.stages[r.stage] = (group.stages[r.stage] || 0) + 1;
      continue;
    }
    group.requests++;
    group.outcomes[r.outcome] = (group.outcomes[r.outcome] || 0) + 1;
    if (r.outcome === 'replayed') continue;
    if (Number.isSafeInteger(r.points) && r.points >= 0) {
      group.scoredBatches++;
      group.reportedPoints += r.points;
    }
    const orders = count(r.quality?.orders);
    if (orders && fieldNames.every(k => Number.isSafeInteger(r.quality.missing?.[k]) &&
        r.quality.missing[k] >= 0 && r.quality.missing[k] <= orders)) {
      group.orders += orders;
      for (const k of fieldNames) group.missing[k] += r.quality.missing[k];
    }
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
    const missingRates = Object.fromEntries(fieldNames.map(k => [k, g.orders ? g.missing[k]/g.orders : null]));
    // Triage only. Count observed extraction outcomes, never infer users or unique attempts.
    const reads = (g.stages.extracted || 0) + (g.stages.no_records || 0) + (g.stages.empty || 0);
    const noRecordsRate = reads ? (g.stages.no_records || 0)/reads : null;
    const alerts = [];
    if (reads >= 20 && noRecordsRate >= 0.5) alerts.push('check_reader');
    if (attempts >= 20 && (g.outcomes.failed || 0)/attempts >= 0.5) alerts.push('check_upload');
    if (g.orders >= 20) for (const field of fieldNames) {
      if (missingRates[field] >= 0.5) alerts.push('check_' + field);
    }
    return { ...g, reportedPoints: g.scoredBatches ? g.reportedPoints : null,
      reads, noRecordsRate, missingRates, alerts, attempts, completeRate: attempts ? g.complete / attempts : null,
      newRecordBatchRate: attempts ? g.withInsert / attempts : null };
  });
}

module.exports = { summarize };
if (require.main === module) summarize(process.stdin).then(rows => console.log(JSON.stringify(rows, null, 2)));
