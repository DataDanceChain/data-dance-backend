-- Read-only, aggregate preflight. Never treat a count match as permission to update.
-- Inspect the only intended cohort (UTC) and exclude even void siblings or other payments.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='1s';
SET LOCAL idle_in_transaction_session_timeout='10s';
SET LOCAL max_parallel_workers_per_gather=0;
SET LOCAL timezone='UTC';
SET LOCAL search_path=pg_catalog,public;
SELECT now(), (SELECT count(*) FROM pg_trigger WHERE tgrelid='public."Payment"'::regclass AND NOT tgisinternal AND tgenabled<>'D') AS active_triggers,
 (SELECT count(*) FROM pg_rewrite WHERE ev_class='public."Payment"'::regclass AND ev_type='2' AND ev_enabled<>'D') AS update_rules;
WITH candidates AS (
 SELECT p.id, p."orderId", p.amount, i.total, i.status, o.status AS order_status,
        count(*) OVER (PARTITION BY p."orderId") AS links,
        (p."payerId"=o."buyerId" AND p."payeeId"=o."sellerId" AND p."payerId"<>p."payeeId"
          AND i."buyerId"=o."buyerId" AND i."sellerId"=o."sellerId" AND i.currency=p.currency
          AND o.currency=i.currency AND i.total=o.total AND i.total>0 AND p.amount>0
          AND i.total::text NOT IN ('NaN','Infinity') AND p.amount::text NOT IN ('NaN','Infinity')
          AND p."organizationTransactionId" IS NULL AND i."createdAt"<=p."createdAt"
          AND p."createdAt">=timestamp '2025-12-14' AND p."createdAt"<timestamp '2025-12-15'
          AND i."createdAt">=timestamp '2025-12-12' AND i."createdAt"<timestamp '2025-12-13'
          AND ((i.status='paid' AND o.status='paid' AND abs(i.total-p.amount)<0.009)
           OR (i.status='partial' AND o.status='invoiced' AND p.amount<i.total-0.009))
          AND NOT EXISTS (SELECT 1 FROM "Payment" x WHERE x.id<>p.id
              AND (x."orderId"=o.id OR x."invoiceId"=i.id))
          AND p.reference IS NOT NULL AND btrim(p.reference)<>'' AND NOT EXISTS
              (SELECT 1 FROM "Payment" x WHERE x.id<>p.id AND x.reference=p.reference)
        ) AS compatible
 FROM "Payment" p JOIN "PurchaseOrder" o ON p."orderId"=o.id
 JOIN "Invoice" i ON i."orderId"=o.id
 WHERE p."invoiceId" IS NULL AND p.status='confirmed' AND p.method='bank_transfer'
)
SELECT current_setting('transaction_read_only') AS read_only,
       count(DISTINCT id) AS unlinked_order_payments,
       count(*) FILTER (WHERE links=1 AND compatible) AS possible_links,
       count(*) FILTER (WHERE links=1 AND compatible AND status='paid') AS already_paid,
       count(*) FILTER (WHERE links=1 AND compatible AND status='partial') AS already_partial
FROM candidates;
ROLLBACK;
