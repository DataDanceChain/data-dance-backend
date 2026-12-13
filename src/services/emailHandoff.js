'use strict';
const { normalizeEmail, isValidEmail } = require('../utils/emailMask');
const { sharedAuthStateEnabled, withState } = require('../utils/authWindowStore');
const { createEmailChallengeState, CODE_TTL_MS } = require('./emailChallengeState');

// Internal adapter only. The edge must serialize cutover with active legacy
// admissions and supply a durable proof. Never derive mode or account from headers.
// Mount AFTER the existing shared route limiter and (bind) authenticated user guard.
function emailHandoff({purpose,operation,readEpoch,legacy}) {
  if (!['login','bind'].includes(purpose) || !['send','verify'].includes(operation)) throw Error('Unexpected route');
  const state = createEmailChallengeState(purpose);
  return async function route(req,res,next) {
    try {
      if (!sharedAuthStateEnabled()) throw Error('Shared state required');
      const epoch=await readEpoch();
      const now=Date.now();
      if (!epoch || !epoch.exclusive || !Number.isSafeInteger(epoch.start) || now<epoch.start) throw Error('Missing coverage');
      const bind=purpose==='bind';
      if(bind && !req.user?.id) throw Error('Missing identity');
      const email=normalizeEmail(req.body?.email);
      if (epoch.cut===null) {
        if (operation==='send' && isValidEmail(email) && email.length<=254) {
          const delay=await state.reserveSend(email,now);
          if(delay) return res.set('Retry-After',String(delay)).status(429).json({status:'error',code:'RATE_LIMITED',retryAfter:delay});
          const {status,reply}=await legacy(req,res);
          // A documented pre-admission denial never consumed a send. Keep
          // reservations on uncertain delivery, disconnect and SMTP failure.
          if ([400,401,403,404,409,429].includes(status)) {
            await withState('email-'+purpose+'-send',email,3600000,row=>{
              if(!row) return {state:null};
              return {state:{...row,timestamps:row.timestamps.filter(at=>at!==now)}};
            });
          }
          return reply();
        }
        return (await legacy(req,res)).reply();
      }
      if(!Number.isSafeInteger(epoch.cut)||epoch.cut-epoch.start<3600000||epoch.cut>now||!epoch.drained) throw Error('Incomplete handoff');
      if(operation==='send'||now>=epoch.cut+CODE_TTL_MS||!isValidEmail(email)||email.length>254) return next();
      const key=bind?req.user.id+':'+email:email;
      // A consumed/exhausted code leaves an issuedAt tombstone. Never try
      // an old verifier after any newer issue, even on wrong code or retry.
      const shared=await withState('email-'+purpose+'-challenge',key,CODE_TTL_MS,
        row=>({state:row,value:row!==null}));
      if(shared) return next();
      return (await legacy(req,res)).reply();
    } catch {
      if (!res.headersSent) return res.status(503).json({status:'error',code:'EMAIL_LOGIN_UNAVAILABLE'});
      res.destroy();
    }
  };
}
module.exports={emailHandoff};
