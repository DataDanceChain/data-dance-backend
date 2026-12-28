const nodemailer = require('nodemailer');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { appPublicUrl } = require('../constants/lifeContext');

// 检查必要的环境变量
const requiredEnvVars = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM'
];

const missingEnvVars = requiredEnvVars.filter(varName => !process.env[varName]);
if (missingEnvVars.length > 0) {
  console.warn('Warning: Missing SMTP environment variables:', missingEnvVars.join(', '));
  console.warn('Email functionality will be disabled');
}

// Create a transporter only if all required env vars are present
const smtpPort = parseInt(process.env.SMTP_PORT, 10);
const smtpSecure = process.env.SMTP_SECURE === 'true';
const smtpOptions = {
  host: process.env.SMTP_HOST,
  port: smtpPort,
  secure: smtpSecure,
  // Port 587 speaks STARTTLS. Require it so the password is not offered in cleartext.
  requireTLS: !smtpSecure && smtpPort === 587,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
};
const transporter = missingEnvVars.length === 0 ? nodemailer.createTransport(smtpOptions) : null;
// On Mailgun, implicit TLS saves the pre-TLS EHLO and STARTTLS round trips.
// Opt out before restart when port 465 is blocked. Never resend via another port.
const mailgun = ['smtp.mailgun.org', 'smtp.eu.mailgun.org'].includes(smtpOptions.host);
const implicitOtpTls = mailgun
  && process.env.SMTP_PORT === '587' && !smtpSecure
  && (process.env.EMAIL_OTP_MAILGUN_IMPLICIT_TLS ?? 'true') === 'true';
// Reuse authenticated connections for OTPs without queuing them behind bulk promotions.
// Correlate pool events only in memory for the duration of sendMail. Never
// forward SMTP log text, arguments, recipients or IDs to application logs.
const pending = new Map();
function ignore() {}
const poolObserver = {
  trace: ignore, warn: ignore, error: ignore, fatal: ignore,
  debug(event) {
    if (event?.tnx !== 'pool' || event.action !== 'assign') return;
    const span = pending.get(event.messageId);
    if (span) span.assigned = performance.now();
  },
  info(event) {
    if (event?.tnx !== 'send' || typeof event.messageId !== 'string') return;
    const span = pending.get(event.messageId.replace(/[<>\s]/g, ''));
    if (span) span.ready = performance.now();
  },
};
const createLoginTransport = () => {
  const transport = nodemailer.createTransport({
    logger: poolObserver,
    ...smtpOptions,
    ...(implicitOtpTls ? { port: 465, secure: true, requireTLS: false } : {}),
    pool: true,
    maxConnections: 5,
    // Bound stalled setup before the OTP is submitted. The default connection and
    // greeting timers alone exceed Wallet's 20s wait. These are per-phase limits.
    // Do not shorten the socket timeout while waiting for a DATA acknowledgment.
    dnsTimeout: 4000,
    connectionTimeout: 8000,
    greetingTimeout: 6000,
    maxRequeues: 0, // A lost SMTP acknowledgement must not cause an automatic second send.
  });
  transport.use?.('stream', (mail, done) => {
    const span = mail.data.otpSpan;
    if (span) {
      const id = mail.message.getHeader('message-id');
      if (typeof id === 'string') {
        span.key = id.replace(/[<>\s]/g, '');
        span.queued = performance.now();
        pending.set(span.key, span);
      }
    }
    done();
  });
  return transport;
};
let loginTransport = missingEnvVars.length === 0 ? createLoginTransport() : null;
let activeSends = 0;
let idleSince;
const OTP_POOL_IDLE_MS = 80000;

// Nodemailer's verify() creates and closes a separate socket. Instead, keep
// only a recently used, authenticated Mailgun connection alive. This adapter
// relies on the pinned pool resource contract, so leave rotation unchanged
// for other versions. RSET never submits a message or authenticates anew.
const keepIdle = mailgun && (implicitOtpTls || smtpSecure || smtpOptions.requireTLS)
  && (process.env.EMAIL_OTP_MAILGUN_KEEP_IDLE ?? 'true') === 'true'
  && require('nodemailer/package.json').version === '7.0.13';
let maintenance;
function maintainIdle(remaining = 4) {
  if (!keepIdle || !remaining) return;
  maintenance = setTimeout(() => {
    const pool = loginTransport.transporter;
    if (activeSends || performance.now() - idleSince >= OTP_POOL_IDLE_MS ||
        pool?._closed || pool?._connections?.length !== 1) return;
    const [slot] = pool._connections;
    if (!slot.available || slot.queueEntry || !slot._connected ||
        typeof slot.connection?.reset !== 'function') return;
    // Reserve the idle slot synchronously. A racing request may use any of
    // the other four slots without waiting for this reply.
    slot.available = false;
    let finished = false;
    const deadline = setTimeout(() => finish(true), 3000).unref();
    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (!pool._connections.includes(slot)) return;
      if (error || pool._closed || activeSends || pool._connections.length !== 1 ||
          pool !== loginTransport.transporter) {
        slot.close();
        return;
      }
      idleSince = performance.now();
      slot.available = true;
      slot.emit('available');
      maintainIdle(remaining - 1);
    }
    try { slot.connection.reset(finish); } catch { finish(true); }
  }, 50000).unref();
}

// Retire the whole pool before the next send after an idle gap. Unlike a
// socket timeout this never interrupts pending envelopes or DATA acknowledgments.
async function sendOtpOnce(message) {
  clearTimeout(maintenance);
  if (!activeSends && idleSince !== undefined && performance.now() - idleSince >= OTP_POOL_IDLE_MS) {
    const previous = loginTransport;
    loginTransport = createLoginTransport();
    previous.close();
  }
  activeSends++;
  let info;
  try {
    info = await loginTransport.sendMail(message);
    return info;
  } finally {
    if (message.otpSpan?.key) pending.delete(message.otpSpan.key);
    if (--activeSends === 0) {
      idleSince = performance.now();
      if (info?.accepted?.length === 1) maintainIdle();
    }
  }
}

/**
 * 发送推广活动邮件
 * @param {string} to 收件人邮箱
 * @param {Object} promotionInfo 推广活动信息
 * @returns {Promise<void>}
 */
const sendPromotionEmail = async (to, promotionInfo) => {
  const { promotionTitle, promotionDescription, startDate, endDate } = promotionInfo;
  // FRONTEND_URL is the CORS allow-list and may be a comma-separated list; the link needs ONE
  // origin. appPublicUrl() is the app's public URL: APP_PUBLIC_URL, else FRONTEND_URL's first entry.

  const mailOptions = {
    from: process.env.SMTP_FROM,
    to,
    subject: `New Promotion: ${promotionTitle}`,
    html: `
      <h1>${promotionTitle}</h1>
      <p>${promotionDescription}</p>
      <p>Start Date: ${new Date(startDate).toLocaleDateString()}</p>
      <p>End Date: ${new Date(endDate).toLocaleDateString()}</p>
      <p>Click here to view more details: <a href="${appPublicUrl()}/activities">View Promotion</a></p>
    `
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Promotion email sent to ${to}`);
  } catch (error) {
    console.error('Error sending promotion email:', error);
    throw error;
  }
};

/**
 * 批量发送推广活动邮件
 * @param {Array<Object>} recipients 收件人列表
 * @param {Object} promotionInfo 推广活动信息
 * @returns {Promise<void>}
 */
const sendBulkPromotionEmails = async (recipients, promotionInfo) => {
  const promises = recipients.map(recipient => 
    sendPromotionEmail(recipient.email, promotionInfo)
  );

  try {
    await Promise.all(promises);
    console.log(`Successfully sent promotion emails to ${recipients.length} recipients`);
  } catch (error) {
    console.error('Error sending bulk promotion emails:', error);
    throw error;
  }
};

/**
 * One-time login code. The code is the message body and must not be logged by the caller.
 * @param {string} to
 * @param {string} code
 */
const sendLoginCodeEmail = async (to, code, { trackOtpReceipt = false, onTiming } = {}) => {
  if (!loginTransport) {
    const error = new Error('Email is not configured');
    error.code = 'EMAIL_DISABLED';
    throw error;
  }
  // Only the OTP login path opts in. This independently random value grants no
  // access and contains no recipient, account, client flow or code information.
  const receipt = trackOtpReceipt ? randomBytes(16).toString('hex') : undefined;
  const started = performance.now();
  const span = receipt && typeof onTiming === 'function' ? {} : null;
  const info = await sendOtpOnce({
    ...(span ? { otpSpan: span } : {}),
    ...(receipt ? { headers: { 'X-Mailgun-Variables': {
      // Nodemailer would otherwise MIME-encode the JSON. This prepared value
      // contains only a fixed key and generated hex, never untrusted text.
      prepared: true,
      value: JSON.stringify({ ddc_otp_receipt: receipt }),
    } } } : {}),
    from: process.env.SMTP_FROM,
    to,
    subject: 'Your DataDance login code',
    text: `Your DataDance login code is ${code}.\n\nIt expires in 10 minutes. If you did not ask for this, you can ignore this email.\n`,
    html: `<p>Your DataDance login code is <strong>${code}</strong>.</p><p>It expires in 10 minutes. If you did not ask for this, you can ignore this email.</p>`,
  });
  // Nodemailer returns these durations after DATA acknowledgement. The residual
  // includes pool wait, connection/authentication and local work, not just DNS.
  if (span) {
    const { envelopeTime, messageTime } = info;
    const elapsed = Math.round(performance.now() - started);
    if ([envelopeTime, messageTime].every(ms => Number.isSafeInteger(ms) && ms >= 0)
        && envelopeTime + messageTime <= elapsed + 1) {
      try {
        Promise.resolve(onTiming({
          // Omit unavailable milestones rather than reporting them as zero.
          ...(span.queued <= span.assigned && span.assigned <= span.ready ? {
            smtpPoolWaitMs: Math.round(span.assigned - span.queued),
            smtpConnectionSetupMs: Math.round(span.ready - span.assigned),
          } : {}),
          smtpEnvelopeMs: envelopeTime,
          smtpMessageMs: messageTime,
          smtpSetupAndQueueMs: Math.max(0, elapsed - envelopeTime - messageTime),
        })).catch(() => {});
      } catch {
        // Diagnostics must never turn an accepted message into a retry.
      }
    }
  }
  // The pooled SMTP promise has resolved after DATA acknowledgment. Its accepted
  // list is checked but never recorded because it contains recipient addresses.
  return receipt && info.accepted?.length === 1 ? receipt : undefined;
};

async function sendBackupCode(to, code, purpose, provider) {
  if (!loginTransport) throw new Error('Email unavailable');
  const action = purpose === 'approve' ? 'approve adding ' + provider + ' as a new sign-in method'
    : purpose === 'bind' ? 'add this backup email' : 'sign in with your backup email';
  const info = await sendOtpOnce({
    from: process.env.SMTP_FROM, to,
    subject: 'DataDance account security',
    text: 'Use ' + code + ' to ' + action + ' in DataDance Wallet. Expires in 5 minutes. Never share this code. If you did not request this, do not enter it.',
  });
  if (info.accepted?.length !== 1) throw new Error('Delivery failed');
}

module.exports = {
  sendBackupCode,
  sendPromotionEmail,
  sendBulkPromotionEmails,
  sendLoginCodeEmail,
};
