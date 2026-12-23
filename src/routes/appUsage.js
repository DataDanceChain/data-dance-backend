'use strict';

const express = require('express');
const cors = require('cors');
const { corsOrigins } = require('../constants/corsOrigins');
const { protect } = require('../middlewares/authMiddleware');
const prisma = require('../utils/prisma');

const keys = new Set(['platform', 'version', 'build', 'channel', 'release', 'event', 'seconds', 'eventId', 'sessionId']);
const events = new Set(['active', 'check', 'shown', 'click', 'later', 'failed', 'upgraded', 'current', 'required']);
const channels = new Map([
  ['android', ['play', 'apk', 'unknown']],
  ['ios', ['appstore', 'unknown']],
  ['web', ['web', 'unknown']],
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

function validUsage(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.keys(row).every(k => keys.has(k))) return false;
  if (!channels.get(row.platform)?.includes(row.channel) || !events.has(row.event)) return false;
  if (!matches(row.eventId, uuid) || !matches(row.sessionId, uuid)) return false;
  if ('release' in row && !matches(row.release, /^[a-f0-9]{40}$/i)) return false;
  if ('seconds' in row && (!Number.isInteger(row.seconds) || row.seconds < 0 ||
      row.seconds > (row.event === 'active' ? 90 : 0))) return false;
  if (row.platform === 'web') return row.version === 'web' && row.build === 'web';
  return matches(row.version, /^(?:unknown|\d{1,9}(?:\.\d{1,9}){0,3})$/)
    && matches(row.build, /^(?:unknown|\d{1,10})$/);
}

// Diagnostic receipts never update a login, a session or an entitlement.
async function storeUsage(db, account, row) {
  await db.$transaction([
    db.$executeRaw`SET LOCAL lock_timeout = '250ms'`,
    db.$executeRaw`SET LOCAL statement_timeout = '1s'`,
    db.$executeRaw`INSERT INTO public.ddc_app_usage
      (account_id, event_id, session_id, platform, version, build, channel, release, event, seconds)
      VALUES (${account}, ${row.eventId}::uuid, ${row.sessionId}::uuid, ${row.platform},
        ${row.version}, ${row.build}, ${row.channel}, ${row.release?.toLowerCase() ?? null},
        ${row.event}, ${row.seconds ?? 0}::integer)
      ON CONFLICT (account_id, event_id) DO NOTHING`,
  ]);
}

function appUsage({ env = process.env, now = Date.now, write = storeUsage } = {}) {
  const router = express.Router();
  const origins = [...corsOrigins(env), 'datadance://localhost', 'https://localhost'];
  const parse = express.json({ limit: 1024, inflate: false });
  // Per-process counters, bounded by the global budget. Never consume a shared login quota.
  const peers = new Map();
  const accounts = new Map();
  let minute, total = 0, pending = 0;
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.url !== '/') return res.sendStatus(400);
    if (req.get('Origin') && !origins.includes(req.get('Origin'))) return res.sendStatus(403);
    next();
  });
  router.use(cors({ origin: origins, methods: ['POST'], allowedHeaders: ['Authorization', 'Content-Type'] }));
  router.post('/', (req, res, next) => {
    if (!req.is('application/json')) return res.sendStatus(415);
    const tick = Math.floor(now() / 60000);
    if (minute !== tick) {
      minute = tick;
      total = 0;
      peers.clear();
      accounts.clear();
    }
    const count = peers.get(req.ip) || 0;
    if (count >= 240 || total >= 1200) return res.set('Retry-After', '60').sendStatus(429);
    total++;
    peers.set(req.ip, count + 1);
    parse(req, res, error => {
      if (error || !validUsage(req.body)) return res.sendStatus(error?.status === 413 ? 413 : 400);
      next();
    });
  }, async (req, res) => {
    if (pending >= 4) return res.set('Retry-After', '1').sendStatus(503);
    pending++;
    try {
      let authorized = false;
      await protect(req, res, error => { authorized = !error; });
      if (res.headersSent || res.destroyed) return;
      if (!authorized || !req.user?.id) return res.sendStatus(503);
      const id = req.user.id;
      const count = accounts.get(id) || 0;
      if (count >= 30) return res.set('Retry-After', '60').sendStatus(429);
      accounts.set(id, count + 1);
      await write(prisma, id, req.body);
      return res.status(204).end();
    } catch {
      return res.set('Retry-After', '5').sendStatus(503);
    } finally {
      pending--;
    }
  });
  router.use((_req, res) => res.sendStatus(405));
  return router;
}

module.exports = { appUsage, storeUsage, validUsage };
