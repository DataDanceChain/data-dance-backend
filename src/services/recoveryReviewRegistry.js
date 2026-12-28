'use strict';

const { createHash, createPublicKey } = require('node:crypto');
const policy = require('../../config/recovery-review-authorities.json');

// The release policy is an immutable list of independently audited trust pairs.
// The case, operator, database and environment cannot enroll a review authority.
const authorities = Object.freeze(policy.production.map((entry) => Object.freeze({ ...entry })));

function publicKey(pem) {
  if (
    typeof pem !== 'string' ||
    !/^-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----\s*$/.test(pem) ||
    (pem.match(/-----BEGIN/g) || []).length !== 1
  )
    return null;
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

function liveAuthority(c, now) {
  if (
    process.env.DDC_QA_REVIEW_AUTHORITY ||
    !c?.manual ||
    c.r?.environment !== 'production' ||
    process.env.DDC_TRANSFER_DATABASE === 'ddc_transfer_test' ||
    !process.env.DDC_TRANSFER_DATABASE ||
    !c.caseKey ||
    c.caseKey.type !== 'public' ||
    c.caseKey.asymmetricKeyType !== 'ed25519'
  )
    return null;
  const fingerprint = createHash('sha256')
    .update(c.caseKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  const candidates = authorities.filter(
    (a) =>
      a.caseKeyFingerprint === fingerprint &&
      a.database === process.env.DDC_TRANSFER_DATABASE &&
      Number.isSafeInteger(a.validFrom) &&
      Number.isSafeInteger(a.validUntil) &&
      a.validFrom <= c.issued &&
      c.issued <= now &&
      now < c.r.validUntil &&
      c.r.validUntil <= a.validUntil
  );
  if (candidates.length !== 1) return null;
  const key = publicKey(candidates[0].reviewPublicKey);
  return key && !key.equals(c.caseKey) ? candidates[0].reviewPublicKey : null;
}

async function fixtureAuthority(tx, c) {
  if (
    c.r.environment !== 'test' ||
    process.env.DDC_TRANSFER_DATABASE !== 'ddc_transfer_test' ||
    !process.env.DDC_QA_REVIEW_AUTHORITY
  )
    return null;
  const [target] =
    await tx.$queryRaw`SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS safe`;
  return target?.safe ? process.env.DDC_QA_REVIEW_AUTHORITY : null;
}

async function lookupActiveReview(tx, c) {
  let issuerKey;
  if (process.env.NODE_ENV === 'production') {
    issuerKey = liveAuthority(c, Date.now());
    if (!issuerKey) return null;
    const [target] =
      await tx.$queryRaw`SELECT current_database()=${process.env.DDC_TRANSFER_DATABASE}
      AND current_user <> 'ddc_fixture' AND NOT pg_is_in_recovery() AS safe`;
    if (!target?.safe) return null;
  } else if (process.env.NODE_ENV === 'test') {
    issuerKey = await fixtureAuthority(tx, c);
  }
  if (!issuerKey) return null;

  // The caller holds the parent case row lock throughout the transaction.
  const [row] = await tx.$queryRaw`SELECT document,signature,revoked_at AS "revokedAt"
    FROM ddc_account_ops.manual_recovery_reviews WHERE batch=${c.r.batch}::uuid FOR SHARE`;
  return row && row.revokedAt === null ? { ...row, issuerKey } : null;
}
module.exports = { lookupActiveReview };
