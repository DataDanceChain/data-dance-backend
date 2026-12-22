const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { onEnd, group, outcome } = require('../../src/utils/requestObservation');

test('a disconnect and a finish cannot produce two outcomes', () => {
  for (const event of ['finish','close']) {
    const response = new EventEmitter();
    const seen = [];
    onEnd(response, aborted => seen.push(outcome(200, aborted)));
    response.emit(event);
    response.emit('finish');
    response.emit('close');
    assert.deepEqual(seen, [event === 'close' ? 'interrupted' : 'ok']);
  }
  assert.deepEqual([302,401,429,503].map(code => outcome(code,false)),
    ['redirect','rejected','throttled','server_error']);
});
test('service names do not include user input', () => {
  for (const [path, name] of [['assets','wallet'],['users/tasks','rewards'],['crawler','collection'],
    ['sso','identity'],['nft-market','commerce'],['assets-private','other']]) {
    assert.equal(group({url:'/api/'+path+'/private?secret=private'}),name);
  }
});

test('an interrupted transfer records no user or request content', () => {
  const logger = require('../../src/utils/logger').createLogger('fixture');
  const seen = [];
  logger.info = (event, fields) => seen.push({event, fields});
  const res = Object.assign(new EventEmitter(), {statusCode:200});
  const req = {method:'POST', originalUrl:'/api/assets/private?secret=private', body:'private',
    ip:'private', user:{id:'private'}, upstreamRequestId:'private'};
  logger.requestLogger(req, res, () => {});
  res.emit('close');
  res.emit('finish');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].fields.status, null);
  assert.equal(seen[0].fields.service, 'wallet');
  assert.equal(seen[0].fields.outcome, 'interrupted');
  assert.ok(!JSON.stringify(seen).includes('private'));
});
