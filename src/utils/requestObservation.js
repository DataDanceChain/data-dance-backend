'use strict';

// One terminal signal for the existing request log. Do not create a parallel
// stream or let a measurement reject a completed business operation.
function onEnd(res, callback) {
  let done = false;
  const end = interrupted => {
    if (done) return;
    done = true;
    try { callback(interrupted); }
    catch { process.emitWarning('Request observation failed', { code:'DDC_OBSERVATION' }); }
  };
  res.on('finish', () => end(false));
  res.on('close', () => end(!res.writableFinished));
}

function outcome(status, interrupted) {
  return interrupted ? 'interrupted' : status >= 500 ? 'server_error'
    : status === 429 ? 'throttled' : status >= 400 ? 'rejected' : status >= 300 ? 'redirect' : 'ok';
}

// Stable group names only. An HTTP success is not proof of a business outcome.
const groups = [
  ['rewards', /^\/api\/(?:users\/(?:tasks|points|awards)|referrals|campaigns|awards)(?:\/|$)/],
  ['wallet', /^\/api\/(?:assets|google-wallet|data-nfts)(?:\/|$)/],
  ['collection', /^\/api\/(?:crawler|crawler-tasks)(?:\/|$)/],
  ['identity', /^\/(?:oauth|partner\/sso|api\/(?:oauth|auth|sso|developer\/sso))(?:\/|$)/],
  ['commerce', /^\/api\/(?:commerce|nft-market)(?:\/|$)/],
];
function group(req) {
  const path = (req.originalUrl || req.url || '').split('?',1)[0].toLowerCase();
  return groups.find(([, pattern]) => pattern.test(path))?.[0] || 'other';
}
module.exports = {onEnd, outcome, group};
