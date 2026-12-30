'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {spawnSync} = require('node:child_process');
const {inspect,analyze,expected} = require('./db_perf.cjs');
const indexed = {'Node Type':'Index Scan','Index Name':'User_email_key'};
const seq = {'Node Type':'Seq Scan',Filter:'sensitive'};
function explain(Plan) { return [{'QUERY PLAN':[{Plan}]}]; }
function fake(options={}) {
  const statements = [];
  return {
    statements,
    async $transaction(work, limits) {
      assert.deepEqual(limits,{maxWait:2000,timeout:10000});
      return work({
        async $executeRawUnsafe(sql) { statements.push(sql); },
        async $queryRawUnsafe(sql) {
          statements.push(sql);
          if (sql.startsWith('EXPLAIN (FORMAT JSON) SELECT')) {
            return explain(options.seq && sql.includes('ILIKE') ? seq : indexed);
          }
          if (sql.includes('pg_index')) return expected.slice(options.missing ? 1 : 0).map(name=>({name}));
          if (sql.includes('max_connections')) return [{maximum:100,reserved:3,used:42,idle:40,
            idleDay:0,...options.slots}];
          if (sql.includes('pg_stat_activity')) return [{active:0,hidden:0,lockWaits:0,
            longRunning:0,oldestSeconds:0,query:'secret',...options.activity}];
          if (sql.includes('pg_stat_user_tables')) return [{sequentialScans:'9007199254740993',
            estimatedRows:'125000',indexScans:'40'}];
          throw Error('unknown SQL');
        },
      });
    },
  };
}
test('read only, bounded, plan only and no SQL text collected',async()=>{
  const db = fake();
  const report = await inspect(db);
  assert.equal(report.status,'ok');
  assert.equal(report.cumulative.sequentialScans,'9007199254740993');
  assert.deepEqual(db.statements.slice(0,3),['SET TRANSACTION READ ONLY',
    "SET LOCAL statement_timeout='1500ms'","SET LOCAL lock_timeout='300ms'"]);
  assert.equal(db.statements.filter(s=>s.startsWith('EXPLAIN')).length,6);
  assert.doesNotMatch(db.statements.join('\n'),/\b(ANALYZE|query|username|usename|client_addr|UPDATE|DELETE|INSERT)\b/i);
  assert.doesNotMatch(JSON.stringify(report),/secret|example.invalid/);
});
test('nested bitmap plans, unknown index names and sequential scans',()=>{
  const plan = {'Node Type':'Limit',Plans:[seq,{'Node Type':'BitmapOr',Plans:[
    indexed,{'Node Type':'Bitmap Index Scan','Index Name':'sensitive'}]}]};
  assert.deepEqual(analyze([{'QUERY PLAN':JSON.stringify([{Plan:plan}])}]),
    {sequential:true,indexed:true,indexes:['User_email_key','other']});
  assert.throws(()=>analyze([]));
});
test('ILIKE risks remain visible even when indexed equality probes pass',async()=>{
  const report=await inspect(fake({seq:true}));
  assert.equal(report.status,'warn');
  assert.deepEqual(report.warnings,['emailIlike:seq_scan','walletIlike:seq_scan']);
  assert.doesNotMatch(JSON.stringify(report),/sensitive/);
});
test('missing index, long queries, locks, visibility',async()=>{
  const report=await inspect(fake({missing:true,activity:{active:1,hidden:2,lockWaits:1,
    longRunning:1,oldestSeconds:30}}));
  assert.equal(report.status,'critical');
  assert.deepEqual(report.missing,['User_email_lower_idx']);
  assert.deepEqual(report.critical,['missing_or_invalid_index','active_at_least_30s']);
  assert.deepEqual(report.warnings,['partial_activity_visibility','lock_wait','active_at_least_5s']);
});
test('stdin starts monitor, redacts errors, exits 3 with one JSON line',()=>{
  const source=readFileSync(require.resolve('./db_perf.cjs'),'utf8');
  const child=spawnSync(process.execPath,[],{encoding:'utf8',env:{},timeout:3000,
    input:"require=()=>{throw Error('sensitive')};\n"+source});
  assert.equal(child.status,3);
  assert.equal(child.stderr,'');
  assert.equal(child.stdout.trim().split('\n').length,1);
  assert.equal(JSON.parse(child.stdout).status,'error');
  assert.doesNotMatch(child.stdout,/sensitive/);
});

test('reserve capacity across all databases even with no active query',async()=>{
  for (const [used,status] of [[77,'ok'],[78,'warn'],[87,'warn'],[88,'critical'],[100,'critical']]) {
    const db=fake({slots:{used}});
    const result=await inspect(db);
    assert.equal(result.status,status);
    assert.equal(result.slots.free, Math.max(0,97-used));
    assert.doesNotMatch(db.statements.find(q=>q.includes('max_connections')), /current_database/);
  }
  const stale=await inspect(fake({slots:{idleDay:16}}));
  assert.deepEqual(stale.warnings,['connections_idle_over_day']);
});
