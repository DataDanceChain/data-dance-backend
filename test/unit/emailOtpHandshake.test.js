const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { createInterface } = require('node:readline');

test('a stalled greeting frees all OTP pool slots before the client deadline without resending', { timeout: 16000 }, async t => {
  const sockets = [];
  let messages = 0;
  const server = createServer(socket => {
    sockets.push(socket);
    // Stall all five initial handshakes, then accept the queued sixth send.
    if (sockets.length <= 5) return;
    const reply = line => socket.write(line + '\r\n');
    reply('220 smtp.example.test');
    let data = false;
    createInterface({input: socket}).on('line', line => {
      if (data) {
        if (line !== '.') return;
        data = false;
        messages++;
        reply('250 accepted');
      } else if (line.startsWith('EHLO ')) reply('250-example.test\r\n250 AUTH PLAIN');
      else if (line.startsWith('AUTH PLAIN ')) reply('235 ok');
      else if (line === 'DATA') {
        data = true;
        reply('354 continue');
      } else reply('250 ok');
    });
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  await once(server, 'listening');
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.address().port), SMTP_SECURE: 'false',
    SMTP_USER: 'fixture', SMTP_PASS: 'fixture', SMTP_FROM: 'fixture@example.test',
  });
  const { sendLoginCodeEmail } = require('../../src/utils/email');
  const start = Date.now();
  const results = await Promise.allSettled(Array.from({length: 6}, (_, i) =>
    sendLoginCodeEmail('fixture' + i + '@example.test', '123456', {trackOtpReceipt: true})));
  t.diagnostic('elapsedMs=' + (Date.now() - start));
  for (const result of results.slice(0, 5)) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'ETIMEDOUT');
  }
  assert.equal(results[5].status, 'fulfilled');
  assert.match(results[5].value, /^[a-f0-9]{32}$/);
  assert.equal(sockets.length, 6);
  assert.equal(messages, 1);
});
