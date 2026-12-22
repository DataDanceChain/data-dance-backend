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
  let staleSocket;
  const server = createServer(socket => {
    sockets.push(socket);
    socket.setNoDelay(true);
    const reply = line => socket.write(line + '\r\n');
    setTimeout(() => reply('220 smtp.example.test'), 120);
    let inData = false;
    createInterface({ input: socket }).on('line', line => {
      if (socket === staleSocket && line.startsWith('MAIL FROM:')) return socket.destroy();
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
    assert.deepEqual(Object.keys(data).sort(), ['smtpConnectionSetupMs', 'smtpEnvelopeMs', 'smtpMessageMs', 'smtpPoolWaitMs', 'smtpSetupAndQueueMs']);
    assert.deepEqual(redactObject(data), data);
    assert.ok(data.smtpEnvelopeMs >= 15 && data.smtpMessageMs >= 15);
  }
  assert.ok(timings[0].smtpSetupAndQueueMs >= 110 && timings[2].smtpSetupAndQueueMs >= 110);
  t.diagnostic(JSON.stringify(timings));
  await send(() => { throw new Error('diagnostic error'); });
  await send(async () => { throw new Error('diagnostic error'); });
  assert.equal(messages, 5);

  // Keep the TCP connection open until the next MAIL FROM, as with a silently
  // discarded idle connection. Advance only our elapsed-time clock.
  const { performance } = require('node:perf_hooks');
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  staleSocket = sockets[1];
  elapsed += 92000;
  await send();
  assert.equal(sockets.length, 3);
  assert.equal(messages, 6);
  assert.ok(timings[0].smtpConnectionSetupMs >= 110);
  assert.ok(timings[1].smtpConnectionSetupMs < timings[0].smtpConnectionSetupMs);
  assert.ok(timings[2].smtpConnectionSetupMs >= 110);

  // Force six concurrent sends into a cold five-slot pool. Only the sixth
  // request waits for assignment and then reuses an authenticated socket.
  elapsed += 92000;
  const concurrent = [];
  await Promise.all(Array.from({ length: 6 }, (_, i) => send(data => { concurrent[i] = data; })));
  assert.equal(messages, 12);
  assert.equal(sockets.length, 8);
  assert.ok(concurrent.slice(0, 5).every(data => data.smtpConnectionSetupMs >= 110));
  assert.ok(concurrent[5].smtpPoolWaitMs >= 140);
  assert.ok(concurrent[5].smtpConnectionSetupMs < concurrent[5].smtpPoolWaitMs);
  t.diagnostic(JSON.stringify(concurrent[5]));
});

test('an in-flight OTP protects the pool and an ambiguous failure is never replayed', async t => {
  const { performance } = require('node:perf_hooks');
  let time = 0, sends = 0, closed = 0, release;
  t.mock.method(performance, 'now', () => time);
  t.mock.method(require('nodemailer'), 'createTransport', () => ({
    close() { closed++; },
    async sendMail() {
      if (++sends === 2) await new Promise(resolve => { release = resolve; });
      if (sends === 4) throw new Error('lost acknowledgement');
      return { accepted: ['fixture@example.test'] };
    },
  }));
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '25', SMTP_SECURE: 'false',
    SMTP_USER: 'fixture', SMTP_PASS: 'fixture', SMTP_FROM: 'fixture@example.test',
  });
  delete require.cache[require.resolve('../../src/utils/email')];
  const { sendLoginCodeEmail } = require('../../src/utils/email');
  const send = () => sendLoginCodeEmail('fixture@example.test', '123456');
  await send();
  time += 73000;
  const pending = send();
  time += 19000;
  await send();
  assert.equal(closed, 0);
  release();
  await pending;
  time += 92000;
  await assert.rejects(send(), /lost acknowledgement/);
  assert.equal(closed, 1);
  assert.equal(sends, 4);
});

test('Mailgun idle maintenance is bounded, message-free and cannot race a delivery', async t => {
  const sockets = [], commands = [];
  let mode = 'ok', deliveries = 0;
  const server = createServer(socket => {
    const index = sockets.push(socket) - 1;
    const reply = line => socket.write(line + '\r\n');
    socket.setNoDelay(true);
    setTimeout(() => reply('220 smtp.example.test'), 100);
    let data = false;
    createInterface({input:socket}).on('line', line => {
      if (data) {
        if (line === '.') { data = false; deliveries++; reply('250 accepted'); }
        return;
      }
      commands.push([index,line.split(' ')[0]]);
      if (line.startsWith('EHLO ')) return reply('250-example.test\r\n250 AUTH PLAIN');
      if (line.startsWith('AUTH PLAIN ')) return reply('235 ok');
      if (line === 'DATA') { data = true; return reply('354 continue'); }
      if (line === 'RSET') {
        if (mode === 'reject') return reply('500 unsupported');
        if (mode === 'hold') return;
      }
      reply('250 ok');
    });
  }).listen(0,'127.0.0.1');
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  await once(server,'listening');
  const nm = require('nodemailer'), create = nm.createTransport.bind(nm);
  Object.assign(process.env, {
    SMTP_HOST:'smtp.mailgun.org', SMTP_PORT:'587', SMTP_SECURE:'false',
    SMTP_USER:'fixture', SMTP_PASS:'fixture', SMTP_FROM:'fixture@example.test',
    EMAIL_OTP_MAILGUN_KEEP_IDLE:'true',
  });
  // No provider connection. Keep the actual pool, resource and SMTP protocol.
  t.mock.method(nm,'createTransport',opts=>create({...opts,host:'127.0.0.1', port:server.address().port,
    secure:false,requireTLS:false}));
  const { performance } = require('node:perf_hooks');
  const now = performance.now.bind(performance);
  let offset = 0, tick, expire;
  t.mock.method(performance,'now',()=>now()+offset);
  const real = setTimeout;
  t.mock.method(global,'setTimeout',(fn,ms,...args)=>{
    if (ms === 50000) tick = fn;
    else if (ms === 3000) expire = fn;
    else return real(fn,ms,...args);
    return real(()=>{},ms);
  });
  delete require.cache[require.resolve('../../src/utils/email')];
  const {sendLoginCodeEmail} = require('../../src/utils/email');
  const times = [];
  const send = async () => {
    await sendLoginCodeEmail('fixture@example.test','123456',{trackOtpReceipt:true,onTiming:v=>times.push(v.smtpConnectionSetupMs)});
    await wait(10);
  };
  const probe = async () => {
    offset+=50000;
    const fn=tick;
    tick=undefined;
    fn();
    await wait(25);
  };
  await send();
  for (let i=0;i<4;i++) await probe();
  assert.equal(tick,undefined);
  assert.equal(commands.filter(([,cmd])=>cmd==='RSET').length,4);
  assert.equal(deliveries,1);
  offset+=40000;
  await send();
  assert.equal(sockets.length,1);
  assert.ok(times[0]>=90 && times[1]<times[0]);
  mode='reject';
  await probe();
  await send();
  assert.equal(sockets.length,2);
  mode='hold';
  await probe();
  expire();
  await send();
  assert.equal(sockets.length,3);
  await probe();
  const racing=send();
  await wait(20);
  sockets[2].write('250 ok\r\n');
  await racing;
  assert.deepEqual(commands.filter(([,c])=>c==='MAIL').map(([id])=>id),[0,0,1,2,3]);
  assert.equal(deliveries,5);
  assert.equal(sockets.length,4);
  offset+=90000;
  await probe(); // delayed timer cannot bless a stale socket
  assert.equal(tick,undefined);
  await send();
  assert.equal(sockets.length,5);
  assert.equal(deliveries,6);
  t.diagnostic(JSON.stringify(times));
});
