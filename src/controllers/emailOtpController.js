const { stage: loginStep } = require('../utils/loginObservation');
const prisma = require('../utils/prisma');
const { findUsersByEmail: lookup } = require('../services/emailOtpLookup');
const { sendLoginCodeEmail } = require('../utils/email');
const { generateUniqueReferralCode } = require('../utils/referralUtils');
const {
  EMAIL_OTP_AUTH_TYPE,
  eligibleUser,
  requestEmailLoginCode,
  verifyEmailLoginCode,
} = require('../services/emailOtpLogin');
const { normalizeEmail } = require('../utils/emailMask');
const { createLogger } = require('../utils/logger');
const { performance } = require('node:perf_hooks');

const { protect } = require('../middlewares/authMiddleware');
const logger = createLogger('emailOtp');

function findUsersByEmail(email) {
  return lookup(prisma, email);
}

function findUserById(id) {
  return prisma.user.findUnique({ where: { id } });
}

async function openReviewUser(email) {
  const rows = await findUsersByEmail(email);
  if (rows.length > 1) return null;
  if (rows.length === 1) return findUserById(rows[0].id);
  return createEmailOtpUser(email);
}

async function createEmailOtpUser(email) {
  const referralCode = await generateUniqueReferralCode();
  try {
    return await prisma.user.create({
      data: {
        email,
        name: email.split('@')[0],
        authType: EMAIL_OTP_AUTH_TYPE,
        userType: 'regular',
        referralCode,
        profile: { create: { language: 'en' } },
      },
    });
  } catch (error) {
    if (!error || error.code !== 'P2002') throw error;
    const rows = await findUsersByEmail(email);
    const match = rows.length === 1 ? await findUserById(rows[0].id) : null;
    if (match && eligibleUser(match) && normalizeEmail(match.email) === email) return match;
    return null;
  }
}

// Observe the route's actual result, including 429 responses produced before the handler.
exports.observeEmailOtp = (stage) => (req, res, next) => {
  // Untrusted correlation hint only; reqId remains the server-owned request identity.
  const flow = req.body?.flow;
  const hasFlow = typeof flow === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(flow);
  const trace = { reqId: req.reqId, stage, ...(hasFlow ? { flow } : {}) };
  res.locals.emailOtpTrace = trace;
  if (hasFlow) {
    logger.info('email_otp_received', trace);
    res.once('close', () => {
      if (!res.writableFinished) logger.info('email_otp_disconnected', trace);
    });
  }
  res.once('finish', () => {
    const status = res.statusCode;
    const reason = res.locals.emailOtpReason ?? (status === 429 ? 'request_throttled' : 'unexpected_failure');
    const level = status >= 500 ? 'error' : 'info';
    logger[level]('email_otp_result', { ...trace, status, reason });
  });
  next();
};

function observeReceipt(req, res, stage, receipt) {
  if (typeof receipt !== 'string' || !/^[0-9a-f]{32}$/.test(receipt)) return;
  // Correlation between existing private request/flow diagnostics and the
  // per-send receipt stays internal and never appears in the HTTP body.
  logger.info('email_otp_receipt', {
    reqId: req.reqId,
    ...(res.locals.emailOtpTrace?.flow ? { flow: res.locals.emailOtpTrace.flow } : {}),
    stage,
    receipt,
    atMs: Date.now(),
  });
}

function respond(res, result) {
  res.locals.emailOtpReason = result.reason;
  if (result.status === 429) res.set('Retry-After', String(result.body.retryAfter));
  return res.status(result.status).json(result.body);
}

function fail(res) {
  res.locals.emailOtpReason = 'unexpected_failure';
  return res.status(500).json({ status: 'error', message: 'Server error' });
}

// Never log provider text, addresses or raw commands. DATA can fail either
// before the body is sent or after the final dot (Nodemailer EMESSAGE).
function refusalStage(error) {
  if (error.code === 'EAUTH') return 'auth';
  switch (error.command) {
    case 'MAIL FROM': return 'sender';
    case 'RCPT TO': return 'recipient';
    case 'DATA': return error.code === 'EMESSAGE' ? 'message' : 'data';
    default: return 'other';
  }
}

exports.sendEmailCode = async (req, res) => {
  const timings = {};
  async function measure(key, operation, ...args) {
    loginStep(req, key === 'lookupMs' ? 'lookup' : 'smtp');
    const start = performance.now();
    try {
      return await operation(...args);
    } catch (error) {
      const reply = error?.responseCode;
      if (key === 'smtpAttemptMs' && Number.isInteger(reply) && reply >= 400 && reply < 600) {
        timings.smtpReplyCode = reply;
        timings.smtpRefusalStage = refusalStage(error);
      }
      throw error;
    } finally {
      timings[key] = Math.round(performance.now() - start);
    }
  }
  try {
    loginStep(req, 'sendCheck');
    const result = await requestEmailLoginCode({
      email: req.body && req.body.email,
      findUsersByEmail: (email) => measure('lookupMs', findUsersByEmail, email),
      sendMail: async (email, code) => {
        const receipt = await measure('smtpAttemptMs', sendLoginCodeEmail, email, code, {
          trackOtpReceipt: true,
          onTiming: (values) => Object.assign(timings, values),
        });
        loginStep(req, 'recordDelivery');
        if (receipt) timings.smtpAcceptMs = timings.smtpAttemptMs;
        observeReceipt(req, res, 'smtp_accepted', receipt);
        return receipt;
      },
    });
    return respond(res, result);
  } catch {
    return fail(res);
  } finally {
    if (Object.keys(timings).length) logger.info('email_otp_send_latency', { reqId: req.reqId, ...timings, reason: res.locals.emailOtpReason });
  }
};

exports.verifyEmailCode = async (req, res) => {
  try {
    loginStep(req, 'verifyCode');
    const result = await verifyEmailLoginCode({
      email: req.body && req.body.email,
      code: req.body && req.body.code,
      findUserById: (...args) => { loginStep(req, 'loadAccount'); return findUserById(...args); },
      createUser: (...args) => { loginStep(req, 'createAccount'); return createEmailOtpUser(...args); },
      openReviewUser,
    });
    // Native clients can request the same protected session check in this
    // response. Never reuse a caller's Authorization header or request claims.
    if (result.status === 200 && req.body?.checkSession === true) {
      const data = result.body.data;
      const check = { headers: { authorization: `Bearer ${data.token}` }, reqId: req.reqId,
        method: req.method, originalUrl: req.originalUrl };
      res.locals.emailOtpReason = 'session_check_failed';
      let allowed = false;
      await protect(check, res, error => { allowed = !error; });
      if (!allowed) return res.headersSent ? undefined : fail(res);
      const user = check.user;
      if (!user || check.authClaims?.amr !== 'email_otp' || check.authClaims?.id !== user.id ||
          user.id !== data.user.id || !eligibleUser(user) ||
          normalizeEmail(user.email) !== normalizeEmail(req.body.email)) return fail(res);
      // Keep the same public projection as GET /users/me, from the checked row.
      const { id, email, name, avatar, walletAddress, chainId, userType, authType,
        createdAt, totalPoints, xid, xUsername } = user;
      data.user = { id, email, name, avatar, walletAddress, chainId, userType, authType,
        createdAt, totalPoints, xid, xUsername, isOrganization: user.isOrganization || userType === 'organization' };
      data.verifiedSessionUserId = id;
    }
    observeReceipt(req, res, 'otp_verified', result.receipt);
    return respond(res, result);
  } catch {
    return fail(res);
  }
};
