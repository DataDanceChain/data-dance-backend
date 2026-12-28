'use strict';
const { createHash, createPublicKey, verify } = require('node:crypto');
const { validateManualReview } = require('./manualRecoveryReview');
const { getAddress, verifyMessage } = require('ethers');
const { Refusal, check } = require('../../scripts/account-transfer/policy');

// Commit all fields, not just a reference entered by an operator.
const purpose = 'DDC-account-recovery-v1';
function digest(document) {
  return createHash('sha256').update(document).digest('hex');
}
function message(request, side) {
  return [
    'DataDance account recovery — ' + request.environment,
    'I authorize this change as the ' + side + ' wallet holder.',
    'Keep account ' +
      request.source +
      ' and replace its login ' +
      request.sourceEmail +
      ' with ' +
      request.targetEmail +
      '.',
    'Disable account ' + request.target + '. Do not merge balances. Sign out both accounts.',
    'The replacement identity and its wallet will be associated with the retained account.',
    'No on-chain assets move. The old wallet stays separate.',
    'Case ' + request.batch,
    'Plan ' + request.plan,
    'Expires ' + new Date(request.validUntil).toISOString(),
  ].join('\n');
}
function readCase(row, config, now) {
  check(row && !row.revoked_at && !row.executed_at, 'NOT_AVAILABLE');
  const key = createPublicKey(config.reviewKey);
  check(
    key.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(purpose + '\n' + row.document), key, row.attestation),
    'INVALID_APPROVAL'
  );
  const doc = JSON.parse(row.document);
  const { request: r, issued, operator, sourceSignature, targetSignature, proofType } = doc;
  const manual = proofType === 'manual-review-v1';
  check(!manual || process.env.NODE_ENV === 'test', 'INVALID_APPROVAL');
  check(
    manual ? !('sourceSignature' in doc || 'targetSignature' in doc) : proofType === undefined,
    'INVALID_APPROVAL'
  );
  check(
    operator === config.operator &&
      r.review?.operator === operator &&
      r.batch === config.batch &&
      r.environment === process.env.NODE_ENV &&
      r.mode === 'reassign' &&
      r.source !== r.target &&
      Number.isSafeInteger(issued) &&
      Number.isSafeInteger(r.validUntil) &&
      issued <= now &&
      r.validUntil > now &&
      r.validUntil - issued <= 900000 &&
      /^[a-f0-9]{64}$/.test(r.plan),
    'INVALID_APPROVAL'
  );
  return {
    r,
    issued,
    sourceSignature,
    targetSignature,
    hash: digest(row.document),
    manual,
    caseKey: key,
  };
}
async function checkRecoveryEvidence(tx, c) {
  const { r } = c;
  const users = await tx.user.findMany({
    where: { id: { in: [r.source, r.target] } },
    select: {
      id: true,
      email: true,
      walletAddress: true,
      disabledAt: true,
      sessionRevision: true,
    },
  });
  check(users.length === 2, 'NOT_AVAILABLE');
  for (const side of ['source', 'target']) {
    const user = users.find((u) => u.id === r[side]);
    check(
      user &&
        !user.disabledAt &&
        user.email === r[side + 'Email'] &&
        user.walletAddress &&
        !/[\r\n\u0000-\u001f\u007f]/.test(user.email),
      'NOT_AVAILABLE'
    );
  }
  const target = users.find((u) => u.id === r.target);
  if (c.manual) {
    return { target, review: await validateManualReview(tx, c, users) };
  }
  for (const side of ['source', 'target']) {
    const user = users.find((u) => u.id === r[side]);
    try {
      check(
        verifyMessage(message(r, side), c[side + 'Signature']) === getAddress(user.walletAddress),
        'OWNER_PROOF_REQUIRED'
      );
    } catch {
      throw new Refusal('OWNER_PROOF_REQUIRED');
    }
  }
  return { target, review: null };
}
module.exports = { readCase, checkRecoveryEvidence, message, purpose };
