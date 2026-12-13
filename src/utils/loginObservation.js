'use strict';
const { performance } = require('node:perf_hooks');
const paths = new Set(['/api/auth/web3auth-login', '/api/auth/email-code/send',
  '/api/auth/email-code/verify', '/api/auth/email-bind/send', '/api/auth/email-bind/verify',
  '/api/users/me', '/api/sso/app-ticket', '/api/sso/ticket/exchange', '/api/sso/planet/open',
  '/oauth/token', '/oauth/revoke', '/api/oauth/consent']);
const stages = new Set(['verifyIdentity','accountLookup','accountFinish','partnerCheck',
  'createTicket','claimTicket','readTicket','exchangePartner','readUser','session','sendCheck','lookup','smtp','recordDelivery','verifyCode','loadAccount','createAccount','codeExchange','refresh','revoke']);
const current = new WeakMap();

function loginPath(req) {
  const path = (req.originalUrl || req.url || '').split('?',1)[0].replace(/\/+$/, '').toLowerCase();
  return paths.has(path) ? path : null;
}
function stage(req, name) {
  const clock = current.get(req);
  if (clock && stages.has(name)) clock(name);
}
function observe(req, res, logger, now = () => performance.now()) {
  const url = loginPath(req);
  if (!url) return false;
  const start = now();
  const phases = {};
  let last = 'entry', offset = 0;
  function tick(next) {
    const elapsed = Math.max(offset, Math.round(now() - start));
    phases[last] = (phases[last] || 0) + elapsed - offset;
    last = next;
    offset = elapsed;
  }
  current.set(req, tick);
  function done(interrupted) {
    if (!current.delete(req)) return;
    const lastPhase = last;
    tick(null);
    const status = interrupted && !res.headersSent ? null : res.statusCode;
    const outcome = interrupted ? 'interrupted' : status >= 500 ? 'server_error'
      : status === 429 ? 'throttled' : status >= 400 ? 'rejected' : status >= 300 ? 'redirect' : 'ok';
    const build = process.env.DDC_RELEASE_SHA || '';
    logger.info(interrupted ? 'Request interrupted' : 'Request completed', {
      reqId: req.reqId, method: req.method, url, status, duration: offset,
      outcome, lastPhase, phases, sharedAuth: process.env.DDC_SHARED_AUTH_STATE === 'true',
      release: /^[0-9a-f]{40}$/.test(build) ? build : 'unknown',
    });
  }
  res.once('finish', () => done(false));
  res.once('close', () => done(!res.writableFinished));
  return true;
}
module.exports = { observe, stage, loginPath };
