const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { observe, stage } = require('../../src/utils/loginObservation');
const { createLogger } = require('../../src/utils/logger');
function fixture(url = '/api/sso/planet/open?ticket=private') {
  const rows = [];
  const req = { originalUrl: url, reqId:'local-request', upstreamRequestId:'private',
    user: { id:'private' }, ip:'private', method:'POST', body: { code:'private' } };
  const res = Object.assign(new EventEmitter(), { statusCode:200 });
  let clock=0;
  const logger = { info: (event,data) => rows.push({event,...data}) };
  assert.equal(observe(req,res,logger,()=>clock),true);
  return {req,res,rows,tick:(ms)=>{clock+=ms;}};
}
test('one terminal event per request, stage sum, no raw data, no cross-request state',()=>{
  const a=fixture(), b=fixture('/api/auth/web3auth-login');
  a.tick(4); stage(a.req,'createTicket'); a.tick(6);
  stage(b.req,'verifyIdentity'); b.tick(12); b.res.emit('close');
  b.res.emit('finish');
  stage(a.req,'private'); stage(a.req,'readUser'); a.tick(1);
  a.res.emit('finish'); a.res.emit('close');
  assert.equal(a.rows.length,1);
  assert.deepEqual(a.rows[0].phases,{entry:4,createTicket:6,readUser:1});
  assert.equal(a.rows[0].duration,11);
  assert.equal(b.rows.length,1);
  assert.equal(b.rows[0].outcome,'interrupted');
  assert.equal(b.rows[0].status,null);
  assert.equal(b.rows[0].lastPhase,'verifyIdentity');
  assert.ok(!JSON.stringify([...a.rows,...b.rows]).includes('private'));
});
test('HTTP failures, retries and redirects are distinct from interruption',()=>{
  for (const [status,outcome] of [[200,'ok'],[302,'redirect'],[401,'rejected'],[429,'throttled'],[503,'server_error']]) {
    const f=fixture('/oauth/token'); f.res.statusCode=status; f.res.emit('finish');
    assert.equal(f.rows[0].outcome,outcome);
  }
});
test('logger forwards errors unchanged without recording their message, stack or query',()=>{
  const logger=createLogger('test');
  const req={reqId:'example',originalUrl:'/api/auth/email-code/send?email=private',method:'POST'};
  const err=Object.assign(new Error('private'),{code:'P2024'});
  let data;
  logger.error=(name,record)=>{data=record;};
  logger.errorLogger(err,req,{},e=>assert.equal(e,err));
  assert.equal(data.reason,'P2024');
  assert.ok(!JSON.stringify(data).includes('private'));
  logger.close();
});
