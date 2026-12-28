'use strict';

// A synthetic manual review can only be read from the disposable test cluster.
async function lookupActiveReview(tx, c) {
  if (
    process.env.NODE_ENV !== 'test' ||
    c?.r?.environment !== 'test' ||
    process.env.DDC_TRANSFER_DATABASE !== 'ddc_transfer_test' ||
    !process.env.DDC_QA_REVIEW_AUTHORITY ||
    !process.env.PGHOST?.startsWith('/')
  )
    return null;

  const [target] =
    await tx.$queryRaw`SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS safe`;
  if (!target?.safe) return null;
  const issuerKey = process.env.DDC_QA_REVIEW_AUTHORITY;

  // The caller holds the parent case row lock throughout the transaction.
  const [row] = await tx.$queryRaw`SELECT document,signature,revoked_at AS "revokedAt"
    FROM ddc_account_ops.manual_recovery_reviews WHERE batch=${c.r.batch}::uuid FOR SHARE`;
  return row && row.revokedAt === null ? { ...row, issuerKey } : null;
}
module.exports = { lookupActiveReview };
