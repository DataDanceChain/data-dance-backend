const ISSUED_FROM_CODE_TTL_MS = 5 * 60 * 1000;

// Each service owns its legacy map. Shared grants are recorded in the caller's transaction.
module.exports = function createGrantIssuance(prisma, logger) {
  /**
   * Which tokens came out of which authorization code, so a replayed code can revoke them
   * (RFC 6749 §4.1.2, contract T10). Legacy single-process deployments retain the memory map.
   * The opt-in DB path stores only hashes, atomically with the single-use consume and issuance.
   */
  const issuedTokensByCode = new Map();

  function rememberIssuedToken(codeRowId, entry) {
    const now = Date.now();
    for (const [key, value] of issuedTokensByCode) {
      if (value.expiresAt <= now) issuedTokensByCode.delete(key);
    }
    issuedTokensByCode.set(codeRowId, { ...entry, expiresAt: now + ISSUED_FROM_CODE_TTL_MS });
  }

  async function revokeTokensIssuedFromCode(codeRowId) {
    const entry = issuedTokensByCode.get(codeRowId);
    if (!entry) return false;
    issuedTokensByCode.delete(codeRowId);
    try {
      if (entry.refreshHash) {
        await prisma.oAuthRefreshToken.updateMany({
          where: { tokenHash: entry.refreshHash, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      if (entry.tokenHash) {
        await prisma.mcpToken.deleteMany({ where: { tokenHash: entry.tokenHash } });
      }
    } catch {
      // best effort: the replay is refused regardless
    }
    return true;
  }

  async function recordSharedIssuance(tx, codeId, tokenHash, refreshHash = null) {
    // Bounded lazy cleanup. Skipping locked rows keeps unrelated sign-ins and
    // revocations from waiting behind another worker's cleanup.
    await tx.$executeRaw`
      DELETE FROM "DdcOAuthCodeIssuance" WHERE "codeId" IN (
        SELECT "codeId" FROM "DdcOAuthCodeIssuance"
        WHERE "expiresAt" <= clock_timestamp() AT TIME ZONE 'UTC'
        ORDER BY "expiresAt" LIMIT 128 FOR UPDATE SKIP LOCKED
      )
    `;
    await tx.$executeRaw`
      INSERT INTO "DdcOAuthCodeIssuance" ("codeId", "tokenHash", "refreshHash", "expiresAt")
      VALUES (${codeId}, ${tokenHash}, ${refreshHash},
              (clock_timestamp() AT TIME ZONE 'UTC') + interval '5 minutes')
    `;
  }

  async function revokeSharedIssuance(codeId) {
    try {
      await prisma.$transaction(async (tx) => {
        const [entry] = await tx.$queryRaw`
          DELETE FROM "DdcOAuthCodeIssuance" WHERE "codeId" = ${codeId}
            AND "expiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
          RETURNING "tokenHash", "refreshHash"
        `;
        if (!entry) return;
        if (entry.refreshHash) {
          await tx.oAuthRefreshToken.updateMany({
            where: { tokenHash: entry.refreshHash, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }
        await tx.mcpToken.deleteMany({ where: { tokenHash: entry.tokenHash } });
      });
    } catch {
      // Preserve the association on rollback so a later valid repeat can retry.
      // The client is still refused and no token/hash is included in telemetry.
      logger.warn('oauth.shared_code_revocation_failed');
    }
  }

  return { issuedTokensByCode, rememberIssuedToken, revokeTokensIssuedFromCode, recordSharedIssuance, revokeSharedIssuance };
};
