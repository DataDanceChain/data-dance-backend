'use strict';

const crypto = require('node:crypto');
const { issueBackup } = require('../middlewares/backupSession');
const { isMailbox, maskEmail, normalizeEmail } = require('../utils/emailMask');
const { withState } = require('../utils/authWindowStore');
const { createEmailChallengeState } = require('./emailChallengeState');
const { APP_REVIEW_EMAIL } = require('./emailOtpLogin');

const lifetime = 5 * 60000;
const random = () => crypto.randomBytes(32).toString('base64url');
const otp = () => String(crypto.randomInt(1000000)).padStart(6, '0');
const valid = (s) => typeof s === 'string' && /^[\w-]{43}$/.test(s);
const sha = (input) => crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
class Denied extends Error {}
function ensure(ok, code = 'VERIFICATION_FAILED') {
  if (!ok) throw new Denied(code);
}

// Use aliases only to reject overlapping recovery channels, never to identify a user.
function mailbox(raw) {
  ensure(typeof raw === 'string' && /^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+$/.test(raw.trim()));
  const address = normalizeEmail(raw);
  ensure(isMailbox(address) && address !== APP_REVIEW_EMAIL);
  const [local, domain] = address.split('@');
  const base = local.split('+')[0];
  ensure(base);
  if (['gmail.com', 'googlemail.com'].includes(domain)) {
    const name = base.replaceAll('.', '');
    ensure(name);
    return name + '@gmail.com';
  }
  return base + '@' + domain;
}
function original(user) {
  ensure(
    user &&
      !user.disabledAt &&
      user.userType === 'regular' &&
      !user.isOrganization &&
      ['web3auth', 'email_otp'].includes(user.authType) &&
      !user.privateKey &&
      !user.organizationId
  );
  return sha([
    user.id,
    user.authType,
    user.email,
    user.web3authVerifier,
    user.web3authVerifierId,
    user.walletAddress,
  ]);
}
function ready(user) {
  return Boolean(
    user.authType === 'web3auth' &&
      user.web3authLinkedAt &&
      user.web3authVerifier &&
      user.web3authVerifierId &&
      user.walletAddress &&
      isMailbox(user.email)
  );
}
function recent(ctx, user) {
  const { iat, ver, amr, exp } = ctx.claims || {};
  const now = Date.now() / 1000;
  ensure(
    ctx.user?.id === user.id &&
      ver === 2 &&
      Number.isInteger(iat) &&
      iat <= now &&
      now - iat < lifetime / 1000 &&
      exp > now &&
      !amr &&
      ready(user),
    'REAUTH_REQUIRED'
  );
  original(user);
  mailbox(user.email);
}

// Stored social identifiers are provider-native IDs. A mutable handle or matching
// mailbox must never select the owner. Do not call login-or-create here.
function identity(provider, proof) {
  const subject = proof.subject;
  ensure(typeof subject === 'string' && /^[!-~]{1,255}$/.test(subject));
  if (provider === 'twitter') {
    ensure(/^[1-9][0-9]{0,19}$/.test(subject));
    return { provider, subject, key: null, label: 'X …' + subject.slice(-4) };
  }
  const email = provider === 'email' ? subject : proof.email;
  return { provider, subject, key: mailbox(email), label: maskEmail(email) };
}

// Refuse to attach a second sign-in belonging to an existing primary, including
// a disabled account. Recheck on every login if another primary appeared later.
async function unique(tx, proof) {
  const { provider, subject, key } = proof;
  const found = await tx.$queryRaw`SELECT 1 FROM "User" u WHERE
    u."web3authVerifierId" IN (${subject},${provider + '|' + subject})
    OR (${provider}='twitter' AND (u.xid=${subject} OR u.email=${'twitter|' + subject}))
    OR (${key}::text IS NOT NULL AND ${key} IN (
        ddc_backup_mailbox(u.email),ddc_backup_mailbox(u."web3authVerifierId")))
    LIMIT 1`;
  ensure(!found.length);
}

function createBackup({ db, send, social, env = process.env }) {
  const secretKey = env.JWT_SECRET;
  ensure(
    env.DDC_BACKUP_LOGIN === 'true' &&
      env.DDC_SHARED_AUTH_STATE === 'true' &&
      typeof secretKey === 'string' &&
      Buffer.byteLength(secretKey) >= 32
  );
  const mac = (...values) =>
    crypto
      .createHmac('sha256', secretKey)
      .update(JSON.stringify(['ddc-backup-v1', ...values]))
      .digest('base64url');
  const challenge = createEmailChallengeState('backup');
  const origin = env.DDC_BACKUP_CALLBACK_ORIGIN;
  if (origin) {
    const url = new URL(origin);
    ensure(
      url.origin === origin &&
        (url.protocol === 'https:' ||
          (env.NODE_ENV === 'test' && url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    );
  }
  const available = () =>
    ['email', 'google', 'twitter'].filter((p) => p === 'email' || (origin && social.available(p)));
  const params = (provider, state) => ({
    provider,
    state,
    verifier: mac('pkce', provider, state),
    redirectUri: origin + '/api/account-security/callback/' + provider,
  });
  const readState = (attempt, fn) => {
    ensure(valid(attempt));
    return withState('backup-v1', attempt, lifetime, (s) => {
      ensure(s && s.until > Date.now());
      return fn(s);
    });
  };
  const sender = async (email, code, purpose, provider) => {
    ensure(!(await challenge.reserveSend(mailbox(email), Date.now())), 'SLOW_DOWN');
    await send(email, code, purpose, provider);
  };
  async function read(ctx) {
    if (!ctx.user) return { uuid: '', primary: '', backups: [], available: available() };
    const hash = original(ctx.user);
    const rows =
      await db.$queryRaw`SELECT provider,label,original FROM "AccountBackup" WHERE "userId"=${ctx.user.id} ORDER BY provider`;
    ensure(rows.every((row) => row.original === hash));
    return {
      uuid: ctx.user.id,
      primary: maskEmail(ctx.user.email),
      backups: rows.map(({ provider, label }) => ({ provider, label })),
      available: ctx.claims.amr === 'backup' || !ready(ctx.user) ? [] : available(),
    };
  }
  async function start(ctx, { provider, purpose, email, uuid }) {
    ensure(available().includes(provider));
    const bind = purpose === 'bind';
    ensure(bind ? ctx.user && ctx.user.id === uuid : purpose === 'login' && !ctx.user && uuid === undefined);
    if (bind) {
      recent(ctx, ctx.user);
      const snapshot = await read(ctx);
      ensure(!snapshot.backups.some((b) => b.provider === provider));
    }
    const attempt = provider[0] + random().slice(1),
      secret = random();
    const record = {
      provider,
      purpose,
      owner: ctx.user?.id || null,
      session: ctx.session,
      original: bind ? original(ctx.user) : null,
      secret: sha(secret),
      until: Date.now() + lifetime,
    };
    const reply = { attempt, secret };
    const primary = bind ? otp() : null;
    if (provider === 'email') {
      const address = normalizeEmail(email);
      record.proof = identity(provider, { subject: address });
      ensure(!bind || record.proof.key !== mailbox(ctx.user.email));
      const code = otp();
      record.code = mac('target', attempt, code);
      await sender(address, code, purpose, provider);
    } else {
      reply.url = social.url(params(provider, attempt));
    }
    if (bind) {
      record.approval = mac('primary', attempt, primary);
      await sender(normalizeEmail(ctx.user.email), primary, 'approve', provider);
    }
    await withState('backup-v1', attempt, lifetime, (old) => {
      ensure(!old);
      return { state: record };
    });
    return reply;
  }
  async function callback(provider, { state, code, error }) {
    ensure(error === undefined && valid(state) && state[0] === provider[0]);
    ensure(['google', 'twitter'].includes(provider) && typeof code === 'string' && code.length > 0);
    await readState(state, (s) => {
      ensure(s.provider === provider && !s.exchanging && !s.proof);
      return { state: { ...s, exchanging: true } };
    });
    const proof = identity(provider, await social.exchange({ ...params(provider, state), code }));
    const pin = otp();
    const purpose = await readState(state, (s) => {
      ensure(s.exchanging && !s.proof);
      return { state: { ...s, proof, code: mac('target', state, pin) }, value: s.purpose };
    });
    return { pin, purpose };
  }
  async function consume(ctx, { attempt, secret }, cancel) {
    ensure(valid(secret));
    return readState(attempt, (s) => {
      ensure(s.session === ctx.session && s.owner === (ctx.user?.id || null) && s.secret === sha(secret));
      return { state: null, value: cancel ? null : s };
    });
  }
  async function finish(ctx, body) {
    const s = await consume(ctx, body, false);
    const { attempt, code, primaryCode } = body;
    const matches = (purpose, input, expected) =>
      typeof input === 'string' &&
      /^\d{6}$/.test(input) &&
      crypto.timingSafeEqual(Buffer.from(mac(purpose, attempt, input)), Buffer.from(expected));
    ensure(s.proof && matches('target', code, s.code));
    const bind = s.purpose === 'bind';
    if (bind) ensure(matches('primary', primaryCode, s.approval));
    const { provider, subject, key, label } = s.proof;
    return db.$transaction(
      async (tx) => {
        let owner = s.owner,
          prior = s.original;
        if (!bind) {
          const [row] = await tx.$queryRaw`SELECT "userId",original,mailbox FROM "AccountBackup"
          WHERE provider=${provider} AND subject=${subject} FOR SHARE`;
          ensure(row && row.mailbox === key);
          owner = row.userId;
          prior = row.original;
        }
        const [user] =
          await tx.$queryRaw`SELECT id,email,"authType","userType","isOrganization","organizationId",
        "privateKey" IS NOT NULL AS "privateKey","disabledAt","walletAddress","web3authLinkedAt","web3authVerifier","web3authVerifierId"
        FROM "User" WHERE id=${owner} FOR UPDATE`;
        ensure(ready(user) && original(user) === prior && (!key || key !== mailbox(user.email)));
        // Share transaction locks with normal registrations. A separate statement
        // under READ COMMITTED sees any primary committed while we waited.
        if (bind) await tx.$queryRaw`SELECT 1 FROM ddc_backup_lock(ARRAY[${key}::text,${subject}::text])`;
        await unique(tx, s.proof);
        ensure(s.until > Date.now());
        if (bind) {
          recent(ctx, user);
          ensure(
            (await tx.$executeRaw`INSERT INTO "AccountBackup" ("userId",provider,subject,mailbox,label,original)
          VALUES (${owner},${provider},${subject},${key},${label},${prior}) ON CONFLICT DO NOTHING`) === 1
          );
          return { state: 'bound' };
        }
        const { id, email, walletAddress, authType } = user;
        const token = issueBackup(id, secretKey);
        return { state: 'authenticated', token, user: { id, email, walletAddress, authType } };
      },
      { isolationLevel: 'ReadCommitted' }
    );
  }
  return { read, start, callback, finish, cancel: (ctx, body) => consume(ctx, body, true) };
}
module.exports = { createBackup, Denied };
