'use strict';
// docker exec -i ddcnew-wa-9cf5db5-forward node < deploy/wallet-journey/db_perf.cjs
// Exit 0 healthy, 1 warning, 2 critical, 3 unavailable. One JSON line.
// Fixed probes only. Never ANALYZE: no lookup runs, even on a sequential plan.
// Web3Auth still uses ILIKE for email candidates / special input and wallet
// addresses. Lowercase or equality indexes alone cannot certify those paths.
const email = "'ddc-probe@example.invalid'";
const address = "'0x0000000000000000000000000000000000000000'";
const probes = {
  emailOtp: `SELECT id,email,"web3authVerifier","disabledAt" FROM "User"
    WHERE lower(email)=lower(${email}) LIMIT 2`,
  emailExact: `SELECT id FROM "User" WHERE email=${email} LIMIT 1`,
  walletExact: `SELECT id FROM "User" WHERE "walletAddress"=${address} LIMIT 1`,
  referral: `SELECT id,email,name,"referralCode" FROM "User"
    WHERE lower("referralCode") IN ('qa000001','qa000002')
       OR lower(coalesce("legacyReferralCode",'')) IN ('qa000001','qa000002') LIMIT 1`,
  emailIlike: `SELECT id FROM "User" WHERE email ILIKE ${email} LIMIT 1`,
  walletIlike: `SELECT id FROM "User" WHERE "walletAddress" ILIKE ${address} LIMIT 1`,
};
const expected = ['User_email_lower_idx','User_email_key','User_walletAddress_key',
  'User_referralCode_lower_lookup_idx','User_legacyReferralCode_lower_lookup_idx'];
const indexes = `SELECT i.relname AS name FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
  WHERE x.indrelid='"User"'::regclass AND x.indisvalid AND x.indisready AND x.indislive
  AND i.relname IN (${expected.map(name => "'" + name + "'").join(',')})`;
// Current activity snapshot, not a count of completed slow queries. Other roles
// may be hidden. Count the unavailable states explicitly instead of assuming 0.
const activity = `WITH sessions AS (
  SELECT state, wait_event_type, extract(epoch FROM statement_timestamp()-query_start) AS seconds
  FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
    AND (backend_type='client backend' OR backend_type IS NULL)
) SELECT count(*) FILTER (WHERE state IS NULL)::int AS hidden,
  count(*) FILTER (WHERE state='active')::int AS active,
  count(*) FILTER (WHERE state='active' AND seconds>=5)::int AS "longRunning",
  count(*) FILTER (WHERE state='active' AND wait_event_type='Lock')::int AS "lockWaits",
  coalesce(floor(max(seconds) FILTER (WHERE state='active')),0)::int AS "oldestSeconds"
  FROM sessions`;
// Slots belong to the whole cluster, unlike per-database query activity.
// Include this probe and sessions without visibility. Reserved slots are not
// deploy headroom even if the probe happens to be a privileged role.
const capacity = `SELECT current_setting('max_connections')::int AS maximum,
  current_setting('superuser_reserved_connections')::int +
    coalesce(current_setting('reserved_connections', true)::int, 0) AS reserved,
  count(*)::int AS used,
  count(*) FILTER (WHERE state='idle')::int AS idle,
  count(*) FILTER (WHERE state='idle' AND xact_start IS NULL
    AND state_change < statement_timestamp()-interval '24 hours')::int AS "idleDay"
  FROM pg_stat_activity WHERE backend_type='client backend' OR backend_type IS NULL`;
const scans = `SELECT seq_scan::text AS "sequentialScans", idx_scan::text AS "indexScans",
  n_live_tup::text AS "estimatedRows" FROM pg_stat_user_tables WHERE relid='"User"'::regclass`;

function analyze(rows) {
  let plan = rows[0]['QUERY PLAN'];
  if (typeof plan === 'string') plan = JSON.parse(plan);
  const stack = [plan[0].Plan];
  let sequential = false, indexed = false;
  const used = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (typeof node['Node Type'] !== 'string') throw Error('plan');
    if (node['Node Type'] === 'Seq Scan') sequential = true;
    if (node['Index Name']) {
      indexed = true;
      used.add(expected.includes(node['Index Name']) ? node['Index Name'] : 'other');
    }
    stack.push(...(node.Plans || []));
  }
  return {sequential, indexed, indexes:[...used].sort()};
}

async function inspect(db) {
  return db.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout='1500ms'");
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='300ms'");
    const query = sql => tx.$queryRawUnsafe(sql);
    const valid = new Set((await query(indexes)).map(row => row.name));
    const missing = expected.filter(name => !valid.has(name));
    const plans = {}, warnings = [], critical = [];
    if (missing.length) critical.push('missing_or_invalid_index');
    for (const [name, sql] of Object.entries(probes)) {
      const plan = analyze(await query('EXPLAIN (FORMAT JSON) ' + sql));
      plans[name] = plan;
      if (plan.sequential || !plan.indexed) {
        // A small relation can legitimately use a seq scan. Report the plan,
        // never infer actual duration or a particular user's login failure.
        warnings.push(name + (plan.sequential ? ':seq_scan' : ':no_index'));
      }
    }
    const [pg] = await query(activity);
    const [counters] = await query(scans);
    const counts = (obj, keys) => Object.fromEntries(keys.map(key => {
      const value = obj[key];
      if (!/^\d+$/.test(String(value))) throw Error('stats');
      return [key,value];
    }));
    const sessions = counts(pg,['hidden','active','longRunning','lockWaits','oldestSeconds']);
    const slots = counts((await query(capacity))[0],['maximum','reserved','used','idle','idleDay']);
    const usable = slots.maximum - slots.reserved;
    slots.free = Math.max(0, usable - slots.used);
    if (slots.used * 10 >= usable * 9) critical.push('connection_capacity_critical');
    else if (slots.used * 10 >= usable * 8) warnings.push('connection_capacity_low');
    if (slots.idleDay) warnings.push('connections_idle_over_day');
    const cumulative = counts(counters,['sequentialScans','indexScans','estimatedRows']);
    if (sessions.hidden) warnings.push('partial_activity_visibility');
    if (sessions.lockWaits) warnings.push('lock_wait');
    if (sessions.longRunning) warnings.push('active_at_least_5s');
    if (sessions.oldestSeconds >= 30) critical.push('active_at_least_30s');
    return {status:critical.length ? 'critical' : warnings.length ? 'warn' : 'ok',
      warnings,critical,missing,plans,sessions,slots,cumulative};
  }, {maxWait:2000, timeout:10000});
}
const codes = {ok:0,warn:1,critical:2,error:3};
function emit(result) {
  process.stdout.write(JSON.stringify({at:new Date().toISOString(),...result})+'\n');
  process.exitCode = codes[result.status];
}
async function main() {
  delete process.env.DEBUG; // never emit ORM diagnostics to the monitor stream
  const {PrismaClient} = require('@prisma/client');
  const db = new PrismaClient({log:[],errorFormat:'minimal'});
  try { return await inspect(db); }
  finally { await db.$disconnect(); }
}
if (require.main === module || module.id === '[stdin]') {
  const timer = setTimeout(() => {
    emit({status:'error',reason:'deadline'});
    process.exit(3);
  }, 16000);
  main().then(emit, () => emit({status:'error',reason:'probe_failed'}))
    .finally(() => clearTimeout(timer));
}
module.exports = {inspect,analyze,expected};
