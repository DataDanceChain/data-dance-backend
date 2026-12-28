'use strict';
const { verify, createPublicKey, createHash } = require('node:crypto');
const { check } = require('../../scripts/account-transfer/policy');
const registry = require('./recoveryReviewRegistry');

// Scope approval to this document and account pair. The review authority
// verifies the original account holder independently of destination login.
// It provides only an opaque ticket reference, never raw identity documents.
const audience = 'ddc-account-recovery/manual-review/v1';
async function validateManualReview(tx, c, users) {
  const { r, issued, hash, caseKey } = c;
  const active = await registry.lookupActiveReview(tx, c);
  check(
    active &&
      active.revokedAt === null &&
      typeof active.document === 'string' &&
      Buffer.byteLength(active.document) <= 4096 &&
      Buffer.isBuffer(active.signature) &&
      active.signature.length === 64,
    'NO_ACTIVE_REVIEW'
  );
  const issuer = createPublicKey(active.issuerKey);
  check(
    issuer.asymmetricKeyType === 'ed25519' &&
      !issuer.equals(caseKey) &&
      verify(null, Buffer.from(audience + '\n' + active.document), issuer, active.signature),
    'INVALID_REVIEW'
  );
  const v = JSON.parse(active.document);
  const now = Date.now();
  check(
    v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      v.aud === audience &&
      v.decision === 'approved' &&
      v.environment === r.environment &&
      v.batch === r.batch &&
      v.documentHash === hash &&
      v.ticket === r.review.ticket &&
      /^[A-Za-z0-9_-]{3,64}$/.test(v.ticket) &&
      v.source === r.source &&
      v.target === r.target &&
      v.operator === r.review.operator &&
      [v.originalAccountEvidence, v.replacementEvidence, v.walletReview].every(
        (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{3,64}$/.test(value)
      ) &&
      v.originalAccountEvidence === r.review.sourceProof &&
      v.walletReview === r.review.walletProof &&
      v.replacementEvidence === r.review.targetProof &&
      v.originalAccountEvidence !== v.replacementEvidence &&
      v.sourceOwnershipVerified === true &&
      v.replacementBindingVerified === true &&
      v.expires === r.validUntil &&
      Number.isSafeInteger(v.checkedAt) &&
      v.checkedAt >= issued &&
      v.checkedAt <= now &&
      v.expires > now,
    'INVALID_REVIEW'
  );
  // Every review must independently attest the original holder's recovery
  // consent for this exact plan. A destination login alone cannot supply it.
  check(
    v.originalHolderConsent === r.review.consent &&
      typeof v.originalHolderConsent === 'string' &&
      /^[A-Za-z0-9_-]{3,64}$/.test(v.originalHolderConsent) &&
      v.originalHolderConsentVerified === true &&
      v.originalHolderConsent !== v.replacementEvidence &&
      v.plan === r.plan &&
      v.database === process.env.DDC_TRANSFER_DATABASE &&
      typeof v.reviewer === 'string' &&
      /^[A-Za-z0-9_-]{3,64}$/.test(v.reviewer) &&
      v.reviewer.toLowerCase() !== v.operator.toLowerCase(),
    'INDEPENDENT_RECOVERY_REQUIRED'
  );
  for (const side of ['source', 'target']) {
    const u = users.find((user) => user.id === r[side]);
    check(
      v[side + 'Revision'] === u.sessionRevision && v[side + 'Wallet'] === u.walletAddress,
      'STALE_REVIEW'
    );
  }
  return {
    ticket: v.ticket,
    checkedAt: v.checkedAt,
    digest: createHash('sha256')
      .update(audience)
      .update(active.document)
      .update(active.signature)
      .digest('hex'),
  };
}
module.exports = { validateManualReview, audience };
