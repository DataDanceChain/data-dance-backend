'use strict';

const jwt = require('jsonwebtoken');
const { createHmac } = require('node:crypto');
const audience = 'ddc-backup-v1';

// Older servers, other JWT consumers and rollback builds must reject this token
// even when they know nothing about the backup claim or this allowlist.
function key(secret) {
  return createHmac('sha256', secret).update(audience).digest();
}
function issueBackup(id, secret) {
  return jwt.sign({ id, ver: 2, amr: 'backup' }, key(secret), {
    audience,
    keyid: audience,
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}
function verifySession(token) {
  const secret = process.env.JWT_SECRET;
  // Untrusted kid selects between two fixed verification paths only.
  const backup =
    process.env.DDC_BACKUP_LOGIN === 'true' &&
    process.env.DDC_SHARED_AUTH_STATE === 'true' &&
    jwt.decode(token, { complete: true })?.header?.kid === audience;
  const claims = backup
    ? jwt.verify(token, key(secret), { audience, algorithms: ['HS256'] })
    : jwt.verify(token, secret);
  if (backup !== (claims?.amr === 'backup')) throw new jwt.JsonWebTokenError('Invalid session type');
  return claims;
}

// No grants, mutations, wallet keys, developer secrets or future endpoints by default.
const reads = new Set([
  '/api/users/me',
  '/api/users/points',
  '/api/users/registered-at',
  '/api/account-security/methods',
]);

function restrictBackup(req, res, claims) {
  if (claims.amr !== 'backup') return false;
  if (req.method === 'GET' && reads.has(req.originalUrl?.split('?')[0])) return false;
  res.status(403).json({ code: 'PRIMARY_SIGN_IN_REQUIRED' });
  return true;
}
module.exports = { restrictBackup, issueBackup, verifySession };
