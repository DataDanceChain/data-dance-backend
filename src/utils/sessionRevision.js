'use strict';

// Only pre-migration sessions can omit the revision. Never use a request-supplied revision.
function matchesRevision(user, claims) {
  const version = user.sessionRevision === undefined ? 0 : user.sessionRevision;
  const issued = claims.sessionRevision === undefined ? 0 : claims.sessionRevision;
  return Number.isSafeInteger(version) && version >= 0 && issued === version;
}

function revisionClaims(user) {
  return user.sessionRevision ? { sessionRevision: user.sessionRevision } : {};
}

function freshProviderProof(user, issuedAt) {
  if (!user.sessionRevision) return true;
  return (
    Number.isSafeInteger(issuedAt) &&
    !!user.identityChangedAt &&
    issuedAt * 1000 > new Date(user.identityChangedAt).getTime()
  );
}
module.exports = { matchesRevision, revisionClaims, freshProviderProof };
