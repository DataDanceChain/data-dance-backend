'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient }=require('@prisma/client');
const fs=require('node:fs');
const url=process.env.TEST_DATABASE_URL;
if (!url || !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) throw Error('Isolated test DB required');
const db=new PrismaClient({datasources:{db:{url}}});
const {reportSql}=require('../../src/controllers/opsAppUsage');
test('real SQL: account dedup, calendar windows, D1, events, session seconds and platform filters',async t=>{
 const schema='qa_'+randomUUID().replaceAll('-','');
 const sql=s=>s.replaceAll('public.',schema+'.');
 await db.$executeRawUnsafe('CREATE SCHEMA '+schema);
 t.after(async()=>{await db.$executeRawUnsafe('DROP SCHEMA '+schema+' CASCADE');await db.$disconnect()});
 const run=s=>db.$executeRawUnsafe(sql(s));
 for(const s of fs.readFileSync('scripts/app-usage.sql','utf8').replace(/^--.*$/gm,'').split(';').map(x=>x.trim()).filter(x=>x.startsWith('CREATE')))await run(s);
 await run('CREATE TABLE public."User" (id text PRIMARY KEY, "createdAt" timestamp)');
 const report=async(days,platform='all')=>(await db.$queryRawUnsafe(sql(reportSql),days,platform))[0].report;
 assert.equal((await report(1)).since,null);
 await run(`INSERT INTO public."User" VALUES ('Alice',now() at time zone 'UTC' - interval '1 day'), ('Bob',now() at time zone 'UTC'-interval '50 days')`);
 await run(`INSERT INTO public.ddc_app_usage
 (account_id,session_id,event_id,platform,version,build,channel,event,seconds,created_at)
 SELECT id,md5(sid)::uuid,gen_random_uuid(),os,ver,'39','unknown',ev,secs,now()-ago*interval '24 hours'
 FROM (VALUES ('Alice','s1','ios','2.0.21','active',12,1),('Alice','s1','ios','2.0.21','active',30,1),
 ('Alice','s2','android','2.0.24','active',23,0),('Bob','s3','ios','2.0.20','active',30,7),
 ('Alice','s2','android','2.0.24','click',0,0),('Bob','s4','android','2.0.22','active',50,30))
 AS a(id,sid,os,ver,ev,secs,ago)`);
 const r=await report(7);
 assert.deepEqual([r.dau,r.wau,r.mau,r.activeUsers,r.seconds,r.sessions,r.newUsers,r.returningUsers],[1,1,2,1,65,2,1,0]);
 assert.deepEqual(r.registrations,{total:2,today:0,week:1,month:1});
 assert.equal((await report(1,'ios')).registrations,null);
 assert.deepEqual(r.retention,{eligible:1,returned:1});
 assert.equal(r.versions.length,1);assert.equal(r.versions[0].platform,'android');
 assert.equal(r.updates.click,1);assert.equal(r.daily.length,2);
 assert.equal((await report(1,'ios')).activeUsers,0);
 assert.equal((await report(30,'ios')).seconds,72);
 assert.equal((await report(30)).activeUsers,2);
 assert.ok(!JSON.stringify(r).includes('Alice'));
});
