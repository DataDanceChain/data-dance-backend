'use strict';
const express = require('express');
const { protect } = require('../middlewares/authMiddleware');
const { protectOps } = require('../middlewares/opsAuthMiddleware');
const { matchesRevision } = require('../utils/sessionRevision');
const { readCase, checkRecoveryEvidence } = require('../services/recoveryConsent');
const { Refusal, check } = require('../../scripts/account-transfer/policy');
const { applyConsentedIdentity } = require('../../scripts/account-transfer');
const db = require('../utils/prisma');
const router = express.Router();

function configuration() {
  const {
    DDC_RECOVERY_CASE: batch,
    DDC_RECOVERY_REVIEW_PUBLIC_KEY: reviewKey,
    DDC_RECOVERY_OPERATOR: operator,
  } = process.env;
  if (
    !batch ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(batch) ||
    !operator ||
    operator !== process.env.OPS_ADMIN_USERNAME ||
    operator === process.env.OPS_DEMO_USERNAME ||
    !reviewKey?.startsWith('-----BEGIN PUBLIC KEY-----') ||
    !process.env.DDC_TRANSFER_DATABASE ||
    !['production', 'test'].includes(process.env.NODE_ENV) ||
    process.env.DDC_TRANSFER_WRITE !== process.env.NODE_ENV
  )
    return null;
  return { batch, reviewKey, operator };
}
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.locals.recoveryConfig = configuration();
  if (!res.locals.recoveryConfig) return res.sendStatus(404);
  next();
});
const fresh = (iat, exp, issued, now) =>
  Number.isSafeInteger(iat) &&
  Number.isSafeInteger(exp) &&
  iat * 1000 >= issued &&
  iat * 1000 <= now &&
  now - iat * 1000 < 300000 &&
  exp * 1000 > now;
function consentHandler(actor, write) {
  return async (req, res) => {
    const config = res.locals.recoveryConfig;
    const admin = actor === 'ops';
    const claims = admin ? req.opsRecoveryClaims : req.authClaims;
    if (
      admin
        ? claims?.role !== 'admin' || claims.subject !== config.operator
        : claims?.amr !== 'email_otp' || claims.ver !== 2 || req.user?.id !== claims.id
    )
      return res.sendStatus(403);
    if (
      write &&
      (!req.is('application/json') ||
        !req.body ||
        Object.keys(req.body).sort().join(',') !== 'accept,batch,digest' ||
        req.body.accept !== true ||
        req.body.batch !== config.batch ||
        typeof req.body.digest !== 'string')
    )
      return res.sendStatus(400);
    try {
      const result = await db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL lock_timeout='2s'");
          const [row] =
            await tx.$queryRaw`SELECT * FROM ddc_account_ops.recovery_cases WHERE batch=${config.batch}::uuid FOR UPDATE`;
          const now = Date.now();
          const c = readCase(row, config, now);
          if (admin) {
            check(fresh(claims.issued, claims.expires, c.issued, now), 'NOT_AVAILABLE');
          } else {
            check(
              claims.id === c.r.target && fresh(claims.iat, claims.exp, c.issued, now),
              'NOT_AVAILABLE'
            );
          }
          const { target, review } = await checkRecoveryEvidence(tx, c);
          if (review) c.hash = review.digest;
          if (!admin) check(matchesRevision(target, claims), 'NOT_AVAILABLE');
          const started = row.initiated_at?.getTime();
          const initiated =
            row.initiated_digest === c.hash && started >= c.issued && started <= now;
          check(!row.confirmed_at, 'NOT_AVAILABLE');
          if (!admin)
            check(
              initiated &&
                Number.isSafeInteger(claims.otpStartedAt) &&
                claims.otpStartedAt >= started &&
                claims.otpStartedAt <= now,
              'NOT_AVAILABLE'
            );
          if (!write) {
            const mask = (s) => s[0] + '***@' + s.split('@').pop();
            return {
              batch: config.batch,
              digest: c.hash,
              expires: c.r.validUntil,
              current: admin ? c.r.sourceEmail : mask(c.r.sourceEmail),
              replacement: c.r.targetEmail,
              state: initiated ? 'pending' : 'review',
            };
          }
          check(req.body.digest === c.hash, 'NOT_AVAILABLE');
          if (admin) {
            check(!row.initiated_at, 'NOT_AVAILABLE');
            const n = await tx.$executeRaw`UPDATE ddc_account_ops.recovery_cases
              SET initiated_at=clock_timestamp(),initiated_digest=${c.hash}
              WHERE batch=${config.batch}::uuid AND initiated_at IS NULL AND confirmed_at IS NULL AND revoked_at IS NULL`;
            check(n === 1, 'NOT_AVAILABLE');
            return { state: 'pending' };
          }
          const receipt = await applyConsentedIdentity(tx, c.r);
          check(
            receipt.state === 'applied' && receipt.plan === c.r.plan && Date.now() < c.r.validUntil,
            'NOT_AVAILABLE'
          );
          const n =
            await tx.$executeRaw`UPDATE ddc_account_ops.recovery_cases SET confirmed_digest=${c.hash},confirmed_at=clock_timestamp(),executed_at=clock_timestamp()
          WHERE batch=${config.batch}::uuid AND initiated_digest=${c.hash} AND confirmed_at IS NULL AND revoked_at IS NULL AND executed_at IS NULL`;
          check(n === 1, 'NOT_AVAILABLE');
          return { batch: config.batch, state: 'applied' };
        },
        { isolationLevel: 'Serializable', timeout: 30000 }
      );
      return res.json(result);
    } catch (e) {
      const retryConflict =
        e.code === 'P2034' || (e.code === 'P2010' && ['40001', '40P01'].includes(e.meta?.code));
      if (e instanceof Refusal || retryConflict)
        return res.status(write ? 409 : 404).json({ code: 'RECOVERY_UNAVAILABLE' });
      return res.status(503).json({ code: 'RECOVERY_UNAVAILABLE' });
    }
  };
}
router.get('/pending', protect, consentHandler('user', false));
router.post('/confirm', protect, consentHandler('user', true));
router.get('/review', protectOps, consentHandler('ops', false));
router.post('/initiate', protectOps, consentHandler('ops', true));
module.exports = router;
