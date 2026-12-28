'use strict';
const express = require('express');
const { createHash } = require('node:crypto');
const { protect } = require('../middlewares/authMiddleware');
const { createRateLimiter, keyGenerators } = require('../middlewares/rateLimitMiddleware');
const limit = (name, max) =>
  createRateLimiter({
    name: 'backup-' + name,
    windowMs: 15 * 60 * 1000,
    max,
    keyGenerator: keyGenerators.ip,
  });
const startLimit = limit('start', 10);
const verifyLimit = limit('verify', 30);
const { createSocial } = require('../services/backupSocial');
const { createBackup, Denied } = require('../services/accountBackup');

function confirmation(req, { pin, purpose }) {
  const lang = req.acceptsLanguages('en', 'zh', 'ja', 'ko') || 'en';
  const [title, note] = {
    en: [
      purpose === 'bind' ? 'Add a backup sign-in' : 'Sign in to DataDance',
      'Return to Wallet and enter this code only if you started this request. Never share it.',
    ],
    zh: [
      purpose === 'bind' ? '新增備用登入方式' : '登入 DataDance',
      '僅在你本人發起這項操作時，才返回 Wallet 輸入此驗證碼。請勿與他人分享。',
    ],
    ja: [
      purpose === 'bind' ? '予備のログイン方法を追加' : 'DataDance にログイン',
      'ご自身で開始した場合のみ Wallet に戻り、コードを入力してください。他人に教えないでください。',
    ],
    ko: [
      purpose === 'bind' ? '백업 로그인 수단 추가' : 'DataDance 로그인',
      '직접 요청한 경우에만 Wallet으로 돌아가 코드를 입력하세요. 다른 사람에게 알려주지 마세요.',
    ],
  }[lang];
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>DataDance</title><style>body{background:#f7f5f1;color:#211e1c;font:16px/1.6 system-ui;text-align:center;
    max-width:24rem;margin:16vh auto;padding:1rem}h1{font-size:1.3rem}strong{font:600 2.5rem monospace;letter-spacing:.12em}</style>
    <h1>${title}</h1><strong>${pin}</strong><p>${note}</p></html>`;
}

module.exports = function accountSecurity({
  db = require('../utils/prisma'),
  social = createSocial(),
  send = require('../utils/email').sendBackupCode,
} = {}) {
  const service = createBackup({ db, social, send });
  const router = express.Router();
  router.use((req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  });
  router.get('/callback/:provider', verifyLimit, async (req, res) => {
    try {
      const result = await service.callback(req.params.provider, req.query);
      return res.type('html').send(confirmation(req, result));
    } catch {
      return res.status(400).type('text').send('Unable to verify. Return to Wallet and try again.');
    }
  });
  router.use(express.json({ limit: '2kb' }));
  router.use((req, res, next) => (req.get('authorization') ? protect(req, res, next) : next()));
  const action = (fn) => async (req, res) => {
    try {
      const session = req.user ? createHash('sha256').update(req.get('authorization')).digest('hex') : null;
      const result = await fn({ user: req.user, claims: req.authClaims, session }, req.body || {});
      res.json(result || { state: 'cancelled' });
    } catch (error) {
      if (error instanceof Denied) {
        return res.status(error.message === 'SLOW_DOWN' ? 429 : 403).json({ error: error.message });
      }
      return res.status(503).json({ error: 'UNAVAILABLE' });
    }
  };
  router.get('/methods', action(service.read));
  router.post('/start', startLimit, action(service.start));
  router.post('/finish', verifyLimit, action(service.finish));
  router.post('/cancel', verifyLimit, action(service.cancel));
  router.use((_req, res) => res.sendStatus(404));
  router.use((_error, _req, res, _next) => res.status(400).json({ error: 'INVALID_REQUEST' }));
  return router;
};
