'use strict';
const { Prisma } = require('@prisma/client');

// Match commerceService.refreshInvoiceSettlement. Do not sum unrelated currencies
// or count an invoice as fulfilled just because the payment was accepted.
async function reconcile(prisma) {
  const [row] = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
    await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
    await tx.$executeRaw`SET LOCAL max_parallel_workers_per_gather = 0`;
    return tx.$queryRaw(Prisma.sql`
      SELECT count(*) AS invoices,
        count(*) FILTER (WHERE incompatible) AS "requiresReview",
        count(*) FILTER (WHERE NOT incompatible AND status NOT IN ('issued','partial','paid')) AS "unsupported",
        count(*) FILTER (WHERE NOT incompatible AND status IN ('issued','partial','paid') AND
          status <> CASE WHEN received <= 0 THEN 'issued'
                         WHEN received + 0.009 >= total THEN 'paid' ELSE 'partial' END) AS "statusMismatch",
        count(*) FILTER (WHERE NOT incompatible AND status='paid' AND "orderStatus" <> 'paid') AS "orderReview",
        count(*) FILTER (WHERE NOT incompatible AND received > total + 0.009) AS "overpaid"
      FROM (
        SELECT i.id, i.status, i.total, o.status AS "orderStatus",
          (i.currency <> o.currency OR i.total <= 0 OR i.total::text IN ('NaN','Infinity','-Infinity') OR
           coalesce(bool_or(p.currency <> i.currency OR p.amount <= 0 OR
            p.amount::text IN ('NaN','Infinity','-Infinity') OR
            (p."orderId" IS NOT NULL AND p."orderId" <> i."orderId")),false)) AS incompatible,
          coalesce(sum(p.amount) FILTER (WHERE p.currency=i.currency),0) AS received
        FROM "Invoice" i JOIN "PurchaseOrder" o ON i."orderId"=o.id
        LEFT JOIN "Payment" p ON p."invoiceId"=i.id AND p.status='confirmed'
        WHERE i.status <> 'void'
        GROUP BY i.id,i.status,i.total,i.currency,o.status,o.currency
      ) q
    `);
  }, {timeout:20000,maxWait:2000});
  const summary = {};
  for (const k of ['invoices','requiresReview','unsupported','statusMismatch','orderReview','overpaid']) {
    summary[k] = Number(row[k]);
    if (!Number.isSafeInteger(summary[k]) || summary[k]<0) throw Error('Invalid reconciliation count');
  }
  summary.status = !summary.invoices ? 'unverified' : summary.statusMismatch || summary.overpaid ? 'alert'
    : summary.orderReview || summary.requiresReview || summary.unsupported ? 'review' : 'ok';
  return summary;
}
module.exports = {reconcile};
if (require.main === module) {
  const db = new (require('@prisma/client').PrismaClient)({log:[]});
  reconcile(db).then(result => {
    console.log(JSON.stringify(result));
    if (result.status==='alert') process.exitCode=2;
  }).catch(()=>{console.error('Commerce check unavailable');process.exitCode=1;}).finally(()=>db.$disconnect());
}
