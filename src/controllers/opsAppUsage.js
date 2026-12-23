const prisma = require('../utils/prisma');
const { getVersionPolicy, VERSION_PATTERN } = require('../constants/appVersionPolicy');

// Calendar days in UTC+8. Each account has one most recent version per selected scope.
// Collapse heartbeats before joining User. No user or session identifier leaves PostgreSQL.
const reportSql = `
WITH bounds AS (
 SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today, $1::integer AS days
), usage AS (
 SELECT u.*, (created_at AT TIME ZONE 'Asia/Shanghai')::date AS d
 FROM public.ddc_app_usage u, bounds b
 WHERE created_at >= ((b.today - 29)::timestamp AT TIME ZONE 'Asia/Shanghai')
   AND created_at <= now() AND ($2::text='all' OR platform=$2)
), sessions AS (
 SELECT account_id, session_id, d, sum(seconds) AS secs
 FROM usage WHERE event='active' GROUP BY 1,2,3
), people AS (
 SELECT s.account_id, s.d, sum(s.secs) AS secs, count(*) AS sessions,
  ((a."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai')::date AS joined
 FROM sessions s JOIN public."User" a ON a.id=s.account_id
 GROUP BY 1,2,5
), users AS (
 SELECT account_id, max(d) AS last_day, min(joined) AS joined,
  sum(secs) FILTER(WHERE d>today-days) AS secs,
  bool_or(d=today-1) AS yesterday
 FROM people,bounds GROUP BY 1
), latest AS (
 SELECT DISTINCT ON (account_id) account_id, platform, version, build, channel, release
 FROM usage,bounds WHERE event='active' AND d>today-days
 ORDER BY account_id,created_at DESC,event_id DESC
), versions AS (
 SELECT platform,version,build,channel,release,count(*) AS users,sum(secs) AS seconds
 FROM latest JOIN users USING(account_id)
 GROUP BY 1,2,3,4,5 ORDER BY users DESC,platform,version,build,channel
), daily AS (
 SELECT d AS date,count(*) AS users,count(*) FILTER(WHERE joined=d) AS "newUsers",
  sum(secs) AS seconds,sum(sessions) AS sessions
 FROM people,bounds WHERE d>today-days GROUP BY d ORDER BY d
), updates AS (
 SELECT event,count(*) AS n FROM usage,bounds WHERE event<>'active' AND d>today-days GROUP BY 1
)
SELECT json_build_object(
 'registrations',CASE WHEN $2='all' THEN (
   SELECT json_build_object('total',count(*),
    'today',count(*) FILTER(WHERE "createdAt">=b.today::timestamp-interval '8 hours'),
    'week',count(*) FILTER(WHERE "createdAt">=b.today::timestamp-interval '6 days 8 hours'),
    'month',count(*) FILTER(WHERE "createdAt">=b.today::timestamp-interval '29 days 8 hours'))
   FROM public."User",bounds b
 ) END,
 'asOf',now(),'since',(SELECT min(created_at) FROM usage),
 'dau',count(*) FILTER(WHERE last_day=today),
 'wau',count(*) FILTER(WHERE last_day>today-7),
 'mau',count(*),
 'activeUsers',count(*) FILTER(WHERE last_day>today-days),
 'newUsers',count(*) FILTER(WHERE last_day>today-days AND joined>today-days),
 'returningUsers',count(*) FILTER(WHERE last_day>today-days AND joined<=today-days),
 'retention',json_build_object('eligible',count(*) FILTER(WHERE yesterday AND joined=today-1),
   'returned',count(*) FILTER(WHERE yesterday AND joined=today-1 AND last_day=today)),
 'sessions',(SELECT count(DISTINCT (account_id,session_id)) FROM sessions,bounds WHERE d>today-days),
 'seconds',coalesce(sum(secs),0),
 'versions',coalesce((SELECT json_agg(v) FROM versions v),'[]'),
 'daily',coalesce((SELECT json_agg(d) FROM daily d),'[]'),
 'updates',coalesce((SELECT json_object_agg(event,n) FROM updates),'{}')
) AS report FROM users,bounds`;

const cache = new Map();
function load(days, platform) {
  const key = days + platform;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.until > now && hit.date === Math.floor((now + 28800000) / 86400000)) return hit.task;
  const task = prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout='5s'");
    const [{ report }] = await tx.$queryRawUnsafe(reportSql,days,platform);
    return report;
  }, { timeout: 6500 });
  cache.set(key, { task, until: now + 60000, date: Math.floor((now + 28800000) / 86400000) });
  task.catch(() => cache.delete(key));
  return task;
}

async function getUsage(req,res) {
  res.set('Cache-Control','private, no-store');
  if (req.opsAdmin?.role !== 'admin') return res.status(403).json({message:'Admin access required'});
  const {days='7',platform='all'}=req.query;
  if (!['1','7','30'].includes(days) || !['android','ios','web','all'].includes(platform)) {
    return res.status(400).json({message:'Invalid reporting window or platform'});
  }
  try {
    const report=await load(Number(days),platform);
    const latest = name => {
      const v=process.env['DDC_REPORT_VERSION_'+name];
      return v && VERSION_PATTERN.test(v) ? v : null;
    };
    const updates={check:0,shown:0,required:0,click:0,later:0,failed:0,upgraded:0,current:0,...report.updates};
    res.json({status:'success',data:{...report,days:Number(days),platform,updates,
      latest:{android: getVersionPolicy().android.latestVersion || latest('ANDROID'),ios:latest('IOS')}}});
  } catch {
    res.status(503).json({message:'Usage data unavailable'});
  }
}
module.exports={getUsage,reportSql};
