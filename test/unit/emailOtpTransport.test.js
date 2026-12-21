const { test } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');

test('only the OTP pool on standard Mailgun submission switches to implicit TLS', async (t) => {
  const options = [];
  const attempts = [];
  t.mock.method(nodemailer, 'createTransport', config => {
    options.push(config);
    return { sendMail: async () => {
      attempts.push(config);
      throw new Error('synthetic SMTP failure');
    } };
  });
  const emailPath = require.resolve('../../src/utils/email');
  for (const [host, port, secure, setting, switchTo465] of [
    ['smtp.mailgun.org', '587', false, undefined, true],
    ['smtp.eu.mailgun.org', '587', false, 'true', true],
    ['smtp.mailgun.org', '587', false, 'false', false],
    ['smtp.mailgun.org', '587', false, 'invalid', false],
    ['smtp.mailgun.org', '587', true, undefined, false],
    ['smtp.mailgun.org', '2525', false, undefined, false],
    ['smtp.mailgun.org', '465', true, undefined, false],
    ['smtp.mailgun.org.example.test', '587', false, 'true', false],
    ['smtp.example.test', '587', false, undefined, false],
  ]) {
    Object.assign(process.env, {
      SMTP_HOST: host, SMTP_PORT: port, SMTP_SECURE: String(secure),
      SMTP_USER: 'fixture', SMTP_PASS: 'fixture', SMTP_FROM: 'fixture@example.test',
    });
    if (setting === undefined) delete process.env.EMAIL_OTP_MAILGUN_IMPLICIT_TLS;
    else process.env.EMAIL_OTP_MAILGUN_IMPLICIT_TLS = setting;
    options.length = 0;
    attempts.length = 0;
    delete require.cache[emailPath];
    const { sendLoginCodeEmail } = require(emailPath);
    await assert.rejects(sendLoginCodeEmail('user@example.test', '123456'), /synthetic SMTP failure/);
    assert.deepEqual(attempts, [options[1]]);
    const base = {
      host, port: Number(port), secure, requireTLS: !secure && port === '587',
      auth: { user: 'fixture', pass: 'fixture' },
    };
    assert.equal(typeof options[1].logger.debug, "function");
    assert.deepEqual(options, [base, {
      ...base, logger: options[1].logger,
      ...(switchTo465 ? { port: 465, secure: true, requireTLS: false } : {}),
      pool: true, maxConnections: 5, maxRequeues: 0,
      dnsTimeout: 4000, connectionTimeout: 8000, greetingTimeout: 6000,
    }]);
  }
});
