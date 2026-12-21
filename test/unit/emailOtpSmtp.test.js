const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { installMockPrisma } = require('../helpers/mockPrisma');

function replaceModule(path, exports) {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

test('joins one accepted OTP SMTP DATA and its consumed challenge without exposing the receipt', async (t) => {
  const sockets = new Set();
  const messages = [];
  const smtp = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    const reply = (line) => socket.write(line + '\r\n');
    let buffer = '';
    let data;
    let denied;
    reply('220 smtp.example.test');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== undefined) {
          if (line !== '.') {
            data += line + '\r\n';
          } else {
            const mime = data.replace(/\r\n[ \t]+/g, ' ');
            const mailgun = mime.match(/^X-Mailgun-Variables:\s*(\{[^\r\n]+\})/mi);
            const code = mime.match(/login code is (\d{6})\./i)?.[1];
            messages.push({ receipt: mailgun && JSON.parse(mailgun[1]).ddc_otp_receipt, code });
            data = undefined;
            if (denied) reply('554 synthetic DATA refused');
            else reply('250 synthetic DATA accepted');
          }
        } else if (line.startsWith('EHLO ')) {
          reply('250-smtp.example.test');
          reply('250 AUTH PLAIN');
        } else if (line.startsWith('AUTH PLAIN ')) {
          reply('235 authenticated');
        } else if (line.startsWith('RCPT TO:')) {
          denied = line.includes('refused@');
          reply('250 envelope accepted');
        } else if (line === 'DATA') {
          data = '';
          reply('354 continue');
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n');
        } else {
          reply('250 ok');
        }
      }
    });
  }).listen(0, '127.0.0.1');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    smtp.close();
  });
  await once(smtp, 'listening');
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_SECURE: 'false',
    SMTP_USER: 'fixture', SMTP_PASS: 'fixture', SMTP_FROM: 'fixture@example.test',
    EMAIL_OTP_LOGIN: 'true', JWT_SECRET: 'synthetic-local-only-fixture', JWT_EXPIRES_IN: '1h',
  });
  const prisma = installMockPrisma();
  const recipients = ['first', 'second', 'refused', 'ambiguous'].map((name) => name + '@example.test');
  const [first, second, refused, ambiguous] = recipients;
  const user = (email) => ({ id: email.split('@')[0], email, web3authVerifier: 'google' });
  prisma.$queryRaw = async (_sql, email) => {
    return email === ambiguous ? [user(email), user(email)] : [user(email)];
  };
  prisma.user.findUnique = async ({ where }) => user(where.id + '@example.test');
  const events = [];
  replaceModule('../../src/utils/logger', {
    createLogger: () => ({
      info: (message, data) => events.push({ message, data }),
      error: (message, data) => events.push({ message, data }),
      warn() {},
    }),
  });
  replaceModule('../../src/controllers/authController', { register() {}, login() {} });
  const app = express();
  app.use(require('../../src/middlewares/requestIdMiddleware').requestIdMiddleware);
  app.use(express.json());
  app.use('/api/auth', require('../../src/routes/authRoutes'));
  const web = app.listen(0, '127.0.0.1');
  t.after(() => web.close());
  await once(web, 'listening');
  const sendFlow = randomUUID();
  const verifyFlow = randomUUID();
  const post = (stage, body) => request(web).post('/api/auth/email-code/' + stage).send(body);
  const receiptEvents = () => events.filter((event) => event.message === 'email_otp_receipt')
    .map((event) => event.data);
  const firstResponse = await post('send', { email: first, flow: sendFlow, receipt: 'a'.repeat(32) });
  assert.equal(firstResponse.status, 200);
  assert.deepEqual(firstResponse.body, { status: 'success', data: { accepted: true } });
  const secondResponse = await post('send', { email: second });
  assert.deepEqual(secondResponse.body, firstResponse.body);
  assert.equal((await post('send', { email: first })).status, 429);
  const failure = await post('send', { email: refused });
  assert.equal(failure.status, 503);
  const noSend = await post('send', { email: ambiguous });
  assert.deepEqual(noSend.body, firstResponse.body);
  assert.equal(messages.length, 3);
  const [a, b, rejected] = messages;
  for (const message of messages) assert.match(message.receipt, /^[a-f0-9]{32}$/);
  assert.equal(new Set(messages.map((message) => message.receipt)).size, 3);
  assert.notEqual(a.receipt, 'a'.repeat(32));
  assert.deepEqual(receiptEvents().map(({ receipt, stage }) => [receipt, stage]),
    [[a.receipt, 'smtp_accepted'], [b.receipt, 'smtp_accepted']]);
  const latency = events.find(({ message, data }) =>
    message === 'email_otp_send_latency' && data.reqId === firstResponse.headers['x-request-id']).data;
  for (const key of ['smtpConnectionSetupMs', 'smtpEnvelopeMs', 'smtpMessageMs', 'smtpPoolWaitMs', 'smtpSetupAndQueueMs']) {
    assert.ok(Number.isInteger(latency[key]) && latency[key] >= 0, key);
  }
  assert.equal(receiptEvents()[0].flow, sendFlow);
  assert.equal(receiptEvents()[0].reqId, firstResponse.headers['x-request-id']);
  const failEvents = events.filter((event) => event.data.reqId === failure.headers['x-request-id']);
  const failLatency = failEvents.find((event) => event.message === 'email_otp_send_latency').data;
  assert.equal(typeof failLatency.smtpAttemptMs, 'number');
  assert.ok(!Object.hasOwn(failLatency, 'smtpAcceptMs'));
  assert.equal(failLatency.smtpReplyCode, 554);
  assert.equal(failLatency.smtpRefusalStage, 'message');
  assert.doesNotMatch(JSON.stringify(failEvents), /synthetic DATA refused/);
  assert.equal((await post('verify', { email: refused, code: rejected.code })).status, 401);
  const wrong = a.code === '000000' ? '111111' : '000000';
  assert.equal((await post('verify', { email: first, code: wrong })).status, 401);
  const verify = await post('verify', { email: first, code: a.code, flow: verifyFlow, receipt: b.receipt });
  assert.equal(verify.status, 200);
  assert.doesNotMatch(JSON.stringify(verify.body), new RegExp(a.receipt + '|' + b.receipt));
  assert.deepEqual(receiptEvents().map(({ receipt, stage }) => [receipt, stage]),
    [[a.receipt, 'smtp_accepted'], [b.receipt, 'smtp_accepted'], [a.receipt, 'otp_verified']]);
  assert.equal(receiptEvents()[2].flow, verifyFlow);
  assert.equal(receiptEvents()[2].reqId, verify.headers['x-request-id']);
  assert.ok(receiptEvents()[2].atMs >= receiptEvents()[0].atMs);
  assert.equal((await post('verify', { email: first, code: a.code })).status, 401);
  assert.equal(receiptEvents().length, 3);
  assert.doesNotMatch(JSON.stringify(receiptEvents()), /@|synthetic|"code"|"token"/);
  // The same mailer is also used by email binding. A normal call remains untracked.
  const bindSend = await require('../../src/utils/email').sendLoginCodeEmail(second, '567890');
  assert.equal(bindSend, undefined);
  assert.equal(messages.length, 4);
  assert.equal(messages[3].receipt, null);
});
