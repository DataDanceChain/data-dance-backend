// Attributed HTTP responses only. Never record headers, URLs, end-user identifiers or bodies.
const prisma = require('../utils/prisma');
const { consoleClientId, DeveloperClientError } = require('./ssoDeveloperClient');

const enabled = () => process.env.SSO_DEVELOPER_ACTIVITY === 'on';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const oauth = new Set(['GET /oauth/authorize', 'POST /oauth/token', 'POST /oauth/revoke']);
const partner = new Set([
  'GET /me', 'GET /status', 'GET /points/history', 'GET /referral-network',
  'POST /referral/bind', 'POST /referral/bind/check',
]);
const sandbox = require('./developerSandbox');
const sandboxRoutes = new Set([...oauth, 'POST /oauth/authorize', 'GET /partner/sso/me']);
const queue = [];
let dropped = 0;
let active;

// Finish callbacks only enqueue fixed fields. No I/O in the request or the partner read-only scope.
function observe(req, res, next) {
  if (!enabled()) return next();
  const route = req.method + ' ' + req.path;
  const isPartner = partner.has(route) && ['/partner/sso', '/partner/tge'].includes(req.baseUrl);
  const test = req.baseUrl === '/sandbox' && sandboxRoutes.has(route);
  if (!test && !isPartner && !oauth.has(route)) return next();
  const operation = isPartner || test ? req.method + ' ' + req.baseUrl + req.path : route;
  const start = performance.now();
  res.once('finish', () => {
    const client = isPartner ? req.partner?.client?.clientId : req.oauthTokenClientId || req.activityClientId;
    if ((test && !sandbox.owned(client)) || !consoleClientId(client) || !uuid.test(req.reqId)) return;
    if (queue.length >= 2000) { dropped++; return; }
    queue.push({
      client, operation, test, id: req.reqId, status: res.statusCode,
      ms: Math.round(performance.now() - start), at: new Date().toISOString(),
    });
  });
  next();
}

// Both reads and writes use a database-computed scope. Ownership changes partition the history.
// Misses (including static clients without an owner) cannot create rows.
async function persist(batch) {
  const live = batch.filter(e => !e.test);
  const tests = batch.filter(e => e.test);
  if (live.length) await persistLive(live);
  if (!tests.length) return;
  await prisma.$executeRaw`
    INSERT INTO "SsoDeveloperActivity" ("requestId", "scopeKey", "at", "operation", "status", "durationMs")
    SELECT e.id, sha256(convert_to(jsonb_build_array('sandbox',c."clientId",c."ownerUserId")::text,'UTF8')),
      e.at, e.operation, e.status, e.ms
    FROM jsonb_to_recordset(${JSON.stringify(tests)}::jsonb)
      AS e(id uuid, client text, at timestamptz, operation text, status int, ms int)
    JOIN "DeveloperSandboxClient" c ON c."clientId" = e.client
    ON CONFLICT ("requestId") DO NOTHING`;
}

async function persistLive(batch) {
  await prisma.$executeRaw`
    INSERT INTO "SsoDeveloperActivity" ("requestId", "scopeKey", "at", "operation", "status", "durationMs")
    SELECT e.id, sha256(convert_to(jsonb_build_array(c.id,c."ownerUserId")::text,'UTF8')),
      e.at, e.operation, e.status, e.ms
    FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
      AS e(id uuid, client text, at timestamptz, operation text, status int, ms int)
    JOIN "SsoDeveloperClient" c ON c."clientId" = e.client
    WHERE c."ownerUserId" IS NOT NULL
    ON CONFLICT ("requestId") DO NOTHING`;
}

async function flush() {
  if (active) return active;
  if (!queue.length && !dropped) return;
  const batch = queue.splice(0);
  active = (async () => {
    if (dropped) { console.warn('SSO activity queue overflow', dropped); dropped = 0; }
    if (batch.length) await persist(batch);
  })().catch(() => console.error('SSO activity persistence failed', batch.length))
    .finally(() => { active = null; });
  return active;
}

async function prune() {
  await prisma.$executeRaw`DELETE FROM "SsoDeveloperActivity" WHERE "at" < now() - interval '24 hours'`;
}

function startWriter() {
  if (!enabled()) return async () => {};
  const writer = setInterval(flush, 1000).unref();
  const cleanup = setInterval(() => prune().catch(() => console.error('SSO activity cleanup failed')), 60000).unref();
  return async () => {
    clearInterval(writer);
    clearInterval(cleanup);
    await active;
    await flush();
  };
}

async function readActivity(owner, query) {
  const client = consoleClientId(query.client_id);
  const id = query.request_id;
  if (typeof owner !== 'string' || !owner) throw new DeveloperClientError(401, 'login_required', 'Sign in.');
  if (!client || (id !== undefined && (typeof id !== 'string' || !uuid.test(id)))) {
    throw new DeveloperClientError(400, 'invalid_request', 'Invalid client or request ID.');
  }
  if (!enabled()) return null;
  // The sandbox has no production client row. Authorize the current owner separately.
  let test = false;
  if (sandbox.enabled() && sandbox.owned(client)) {
    const [owned] = await prisma.$queryRaw`SELECT 1 FROM "DeveloperSandboxClient"
      WHERE "clientId"=${client} AND "ownerUserId"=${owner}`;
    if (!owned) throw new DeveloperClientError(404, 'not_found', 'This client is not on this account.');
    test = true;
  }
  const rows = await prisma.$queryRaw`
    WITH owned AS (
      SELECT sha256(convert_to(jsonb_build_array(id,"ownerUserId")::text,'UTF8')) AS key
      FROM "SsoDeveloperClient" WHERE "clientId" = ${client} AND "ownerUserId" = ${owner} AND NOT ${test}::boolean
      UNION ALL SELECT sha256(convert_to(jsonb_build_array('sandbox',${client}::text,${owner}::text)::text,'UTF8'))
      WHERE ${test}::boolean
    ), calls AS (
      SELECT a.* FROM "SsoDeveloperActivity" a JOIN owned ON a."scopeKey" = owned.key
      WHERE a."at" >= now() - interval '24 hours'
    )
    SELECT (SELECT count(*)::int FROM calls) AS requests,
      (SELECT count(*)::int FROM calls WHERE status >= 400) AS errors,
      (SELECT round(avg("durationMs"))::int FROM calls) AS avg_ms,
      (SELECT percentile_disc(0.95) WITHIN GROUP (ORDER BY "durationMs") FROM calls) AS p95_ms,
      (SELECT coalesce(json_agg(l ORDER BY l.at DESC,l.request_id),'[]'::json) FROM (
        SELECT "requestId" AS request_id, "at", operation, status, "durationMs" AS duration_ms FROM calls
        WHERE ${id ?? null}::uuid IS NULL OR "requestId" = ${id ?? null}::uuid
        ORDER BY "at" DESC, "requestId" LIMIT 50
      ) l) AS logs
    FROM owned`;
  if (!rows.length) throw new DeveloperClientError(404, 'not_found', 'This client is not on this account.');
  const row = rows[0];
  return { window_hours: 24, ...row, error_rate: row.requests ? row.errors / row.requests : 0 };
}

module.exports = { observe, startWriter, flush, prune, readActivity };
