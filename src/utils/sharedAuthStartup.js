'use strict';

// All managed releases, including rollback, must use the same durable store.
// Unmanaged development and existing isolated fixtures retain local mode.
async function checkAuthStartup(env, db) {
  const mode = env.DDC_SHARED_AUTH_STATE;
  const required = env.NODE_ENV === 'production' || env.PORT === '/run/ddc-stage/api.sock';
  if (mode !== 'true') {
    if (required || (mode !== undefined && mode !== 'false')) {
      throw new Error('Shared authentication state required or invalid mode');
    }
    return;
  }
  if (Buffer.byteLength(env.JWT_SECRET || '') < 32) throw new Error('Shared authentication signing key unavailable');
  // Validate the columns actually used, without reading any account data.
  await db.$queryRaw`SELECT w."keyHash", w."state", w."expiresAt", i."codeId",
    i."tokenHash", i."refreshHash", i."expiresAt" AS "issuanceExpiry"
    FROM "DdcAuthWindow" w, "DdcOAuthCodeIssuance" i LIMIT 0`;
  const [row] = await db.$queryRaw`SELECT NOT pg_is_in_recovery()
    AND current_setting('transaction_read_only') = 'off'
    AND has_table_privilege('"DdcAuthWindow"', 'INSERT')
    AND has_table_privilege('"DdcAuthWindow"', 'UPDATE')
    AND has_table_privilege('"DdcAuthWindow"', 'DELETE')
    AND has_table_privilege('"DdcOAuthCodeIssuance"', 'INSERT')
    AND has_table_privilege('"DdcOAuthCodeIssuance"', 'DELETE') AS writable`;
  if (row?.writable !== true) throw new Error('Shared authentication store unavailable for writes');
}
module.exports = { checkAuthStartup };
