'use strict';

const express = require('express');
const { corsOrigins } = require('../constants/corsOrigins');
const { validStage } = require('../utils/connectObservation');

// Before any generic body parsing, authenticated routes or request logging.
// Self-reported counters only. They never confer identity, consent or points.
function connectTiming(record, env = process.env) {
  return anonymousTiming(event => {
    if (!validStage(event)) return false;
    const {entry,source,stage} = event;
    record({entry,source,stage});
    return true;
  }, env, true);
}

const stages = new Set(['sign','submit','resume','unknown','failure','confirmation']);
function validOperation(event) {
  return !!event && Object.keys(event).length === 5 && event.operation === 'wallet_transfer' &&
    ['ios','web','android'].includes(event.platform) && stages.has(event.stage) &&
    Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0 && event.elapsedMs <= 3600000 &&
    typeof event.flow === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(event.flow);
}
function operationTiming(record, env = process.env) {
  return anonymousTiming(event => {
    if (!validOperation(event)) return false;
    record(event);
    return true;
  }, env, false);
}

function anonymousTiming(accept, env, extension) {
  const origins = new Set([...corsOrigins(env), 'datadance://localhost', 'https://localhost',
    ...(extension ? ['chrome-extension://mhekgooiknpnbaopphacekjpmkppplmc'] : [])]);
  const parse = express.text({type:['application/json','text/plain'],limit:512,inflate:false});
  let minute = -1;
  let total = 0;
  const peers = new Map();
  return (req,res) => {
    res.set('Cache-Control','no-store').vary('Origin');
    if (req.url !== '/' || req.get('Authorization') || req.get('Cookie')) return res.sendStatus(400);
    const origin = req.get('Origin');
    if (!origins.has(origin)) return res.sendStatus(403);
    res.set('Access-Control-Allow-Origin',origin);
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods','POST').set('Access-Control-Allow-Headers','Content-Type');
      return res.sendStatus(204);
    }
    if (req.method !== 'POST') return res.sendStatus(405);
    if (!req.is(['application/json','text/plain'])) return res.sendStatus(415);
    const tick = Math.floor(Date.now()/60000);
    if (tick !== minute) { minute = tick; total = 0; peers.clear(); }
    const used = peers.get(req.ip) || 0;
    if (used >= 120 || total >= 600) return res.sendStatus(429);
    peers.set(req.ip,used + 1);
    total++;
    parse(req,res,error => {
      if (error) return res.sendStatus(error.status === 413 ? 413 : 400);
      let event;
      try { event = JSON.parse(req.body); } catch { return res.sendStatus(400); }
      try {
        if (!accept(event)) return res.sendStatus(400);
      } catch { return res.sendStatus(503); }
      return res.sendStatus(204);
    });
  };
}

module.exports = { connectTiming, operationTiming, validOperation };
