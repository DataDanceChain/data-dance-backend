const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { createInterface } = require('node:readline');
const { setTimeout: wait } = require('node:timers/promises');
const { redactObject } = require('../../src/utils/logger');

test('OTP SMTP timings separate setup, envelope and DATA across reuse and idle disconnect', async (t) => {
  const sockets = [];
  let messages = 0;
  const server = createServer(socket => {
    sockets.push(socket);
    socket.setNoDelay(true);
    const reply = line => socket.write(line + '\r\n');
    setTimeout(() => reply('220 smtp.example.test'), 120);
    let inData = false;
    createInterface({ input: socket }).on('line', line => {
      if (inData) {
        if (line !== '.') return;
        inData = false;
        messages++;
        setTimeout(() => reply('250 accepted'), 20);
      } else if (line.startsWith('EHLO ')) reply('250-example.test\r\n250 AUTH PLAIN');
      else if (line.startsWith('AUTH PLAIN ')) reply('235 ok');
      else if (line === 'DATA') {
        inData = true;
        setTimeout(() => reply('354 continue'), 20);
      } else reply('250 ok');
    });
  }).listen(0, '127.0.0.1');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  await once(server, 'listening');
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.address().port), SMTP_SECURE: 'false',
    SMTP_USER: 'fixture', SMTP_PASS: 'fixture', SMTP_FROM: 'fixture@example.test',
  });
  const { sendLoginCodeEmail } = require('../../src/utils/email');
  const timings = [];
  const send = async (onTiming = data => timings.push(data)) => {
    const receipt = await sendLoginCodeEmail('recipient@example.test', '123456', { trackOtpReceipt: true, onTiming });
    assert.match(receipt, /^[a-f0-9]{32}$/);
  };
  await send();
  await wait(50);
  await send();
  assert.equal(sockets.length, 1);
  const closed = once(sockets[0], 'close');
  sockets[0].end();
  await closed;
  await send();
  assert.equal(sockets.length, 2);
  assert.equal(timings.length, 3);
  for (const data of timings) {
    assert.deepEqual(Object.keys(data).sort(), ['smtpEnvelopeMs', 'smtpMessageMs', 'smtpSetupAndQueueMs']);
    assert.deepEqual(redactObject(data), data);
    assert.ok(data.smtpEnvelopeMs >= 15 && data.smtpMessageMs >= 15);
  }
  assert.ok(timings[0].smtpSetupAndQueueMs >= 110 && timings[2].smtpSetupAndQueueMs >= 110);
  t.diagnostic(JSON.stringify(timings));
  await send(() => { throw new Error('diagnostic error'); });
  await send(async () => { throw new Error('diagnostic error'); });
  assert.equal(messages, 5);
});
