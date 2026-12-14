'use strict';

// Fixed labels only. Never put URLs, task IDs, identifiers, order fields, or review text in this event.
const { ACCEPTED_SOURCES, normalizeCrawlerSource } = require('../constants/crawlerSources');
const { CRAWLER_MESSAGES: M } = require('../constants/messages');
const sources = new Set(ACCEPTED_SOURCES);
const errors = new Map([
  [M.INVALID_SOURCE, 'invalid_source'], [M.INVALID_TYPE, 'invalid_type'],
  [M.INVALID_PAYLOAD, 'invalid_payload'], [M.AMAZON_ORDERID_REQUIRED, 'missing_order_id'],
  [M.CONNECT_IDENTITY_REQUIRED, 'missing_identity'], [M.SOCIAL_NOT_OWN_POST, 'not_own_post'],
  [M.OWN_RECORD_REQUIRED, 'not_own_record'],
]);
const reasons = new Set([...errors.values(), 'quality_review_unavailable', 'source_unavailable',
  'validation_error', 'upload_rate_limited', 'upload_quota_exceeded', 'data_licence_required',
  'subject_consent_required', 'auth_required', 'forbidden', 'bad_request', 'empty_batch',
  'conflict', 'rate_limited', 'server_error', 'interrupted', 'other']);
const outcomes = ['inserted', 'partial', 'duplicate', 'rejected', 'failed', 'replayed', 'interrupted'];
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const entry = value => ['chrome', 'wallet'].includes(value) ? value : 'unknown';
const source = value => sources.has(value) || value === 'mixed' ? value : 'unknown';

const { shops, qualityCounts } = require('./connectOrderFields');
const stages = new Set(['opened','login_required','login_ready','orders_ready','blocked','empty','no_records','extracted','upload_error']);
function validStage(event) {
  return event && typeof event === 'object' && Object.keys(event).length === 3 &&
    entry(event.entry) !== 'unknown' && shops.has(event.source) && stages.has(event.stage);
}

function rejection(row) {
  if (row?.reason === 'validation_error') return errors.get(row.errors?.[0]) || 'validation_error';
  return reasons.has(row?.reason) ? row.reason : 'other';
}

function receipt(body, status, replayed) {
  if (replayed) return { outcome: 'replayed' };
  const data = body?.data;
  const details = Array.isArray(data?.rejectedDetails) ? data.rejectedDetails : [];
  const failures = {};
  for (const detail of details) {
    const label = rejection(detail);
    failures[label] = (failures[label] || 0) + 1;
  }
  const inserted = count(data?.uploadedCount);
  const duplicate = count(data?.duplicatesCount);
  const rejected = count(data?.rejectedCount);
  const retryable = details.filter(row => row?.retryable === true).length;
  if (status >= 400 && !details.length) {
    const fallback = { 400: 'bad_request', 401: 'auth_required', 403: 'forbidden', 422: 'conflict', 429: 'rate_limited' };
    failures[reasons.has(body?.code) ? body.code : fallback[status] || (status >= 500 ? 'server_error' : 'other')] = 1;
  }
  const outcome = status >= 400 ? 'failed' : rejected ? (inserted || duplicate ? 'partial' : 'rejected')
    : inserted ? 'inserted' : duplicate ? 'duplicate' : 'failed';
  return { outcome, inserted, duplicate, rejected, retryable, failures, points: data?.pointsEarned === undefined ? null : count(data.pointsEarned) };
}

function observe(req, res, logger) {
  if (req.method !== 'POST' || !/^\/api\/(crawler\/upload|crawler-tasks\/[^/]+\/data)\/?$/i.test((req.originalUrl || req.url || '').split('?')[0])) return false;
  const items = req.body?.data ?? req.body;
  const rows = Array.isArray(items) ? items : [items];
  const labels = new Set(rows.map(row => source(typeof row?.source === 'string' ? normalizeCrawlerSource(row.source) : 'unknown')));
  const context = { entry: entry(req.query?.connectEntry), source: labels.size > 1 ? 'mixed' : source([...labels][0]) };
  const start = Date.now();
  const original = res.json;
  let result;
  res.json = function (body) {
    result = receipt(body, this.statusCode, this.locals?.connectReplay);
    return original.call(this, body);
  };
  let logged = false;
  function log(completed) {
    if (logged) return;
    logged = true;
    const detail = completed ? result || receipt(null, res.statusCode, false) : { outcome: 'interrupted' };
    if (completed && res.statusCode === 200 && detail.outcome !== 'replayed') {
      detail.quality = qualityCounts(context.source,rows);
    }
    logger.info('connect_upload_v1', { ...context, ...detail, status: completed ? res.statusCode : 0, duration: Date.now() - start });
  }
  res.once('finish', () => log(true));
  res.once('close', () => log(false));
  return true;
}

module.exports = { validStage, observe, receipt, count, entry, source, reasons, outcomes };
