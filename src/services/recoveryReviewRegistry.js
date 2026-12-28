'use strict';

// A trust anchor must be enrolled independently of the operator, case and
// database contents. No live authority has been enrolled. Only the isolated
// fixture has a trust anchor, and only on its disposable database socket.
async function lookupActiveReview(tx, batch) {
  if (process.env.NODE_ENV !== 'test' || process.env.DDC_TRANSFER_DATABASE !== 'ddc_transfer_test')
    return null;
  const [target] =
    await tx.$queryRaw`SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS safe`;
  if (!target?.safe || !process.env.DDC_QA_REVIEW_AUTHORITY) return null;
  const [row] = await tx.$queryRaw`SELECT document,signature,revoked_at AS "revokedAt"
    FROM ddc_account_ops.manual_recovery_reviews WHERE batch=${batch}::uuid FOR SHARE`;
  return row ? { ...row, issuerKey: process.env.DDC_QA_REVIEW_AUTHORITY } : null;
}
module.exports = { lookupActiveReview };
