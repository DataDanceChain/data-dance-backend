-- DDC 2648b39. psql -X -qAt -v ON_ERROR_STOP=1. Do not infer zero opening.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='1s';
SET LOCAL idle_in_transaction_session_timeout='10s';
SET LOCAL max_parallel_workers_per_gather=0;
SET LOCAL timezone='UTC';
SET LOCAL search_path=pg_catalog,public;
SELECT json_build_object('asOf',now(),'readOnly',current_setting('transaction_read_only'),'replica',pg_is_in_recovery());
SELECT json_build_object('points',row_to_json(t)) FROM (
SELECT count(*) AS accounts,
        count(*) FILTER (WHERE covered) AS checked,
        count(*) FILTER (WHERE covered AND gap) AS mismatches,
        count(*) FILTER (WHERE NOT covered AND gap) AS "unverifiedGaps",
        count(*) FILTER (WHERE invalid) AS invalid,
        coalesce(sum(credits), 0)::bigint AS "credits24h",
        coalesce(sum(debits), 0)::bigint AS "debits24h",
        coalesce(sum(zeroes), 0)::bigint AS "zero24h"
      FROM (
        SELECT coalesce(u."createdAt" >= NULL::timestamp AND u."createdAt" < bounds.until, false) AS covered,
          abs(u."totalPoints"::numeric - coalesce(sum(p.amount::numeric), 0)) > 0.000001 AS gap,
          u."totalPoints"::text IN ('NaN', 'Infinity', '-Infinity')
            OR bool_or(p.amount::text IN ('NaN', 'Infinity', '-Infinity')) AS invalid,
          count(*) FILTER (WHERE p.amount > 0 AND p."createdAt" >= bounds.since AND p."createdAt" < bounds.until) AS credits,
          count(*) FILTER (WHERE p.amount < 0 AND p."createdAt" >= bounds.since AND p."createdAt" < bounds.until) AS debits,
          count(*) FILTER (WHERE p.amount = 0 AND p."createdAt" >= bounds.since AND p."createdAt" < bounds.until) AS zeroes
        FROM "User" u
        CROSS JOIN (SELECT timezone('UTC', now()) - interval '24 hours' AS since,
                           timezone('UTC', now()) AS until) bounds
        LEFT JOIN "Point" p ON p."userId" = u.id
        GROUP BY u.id, u."createdAt", u."totalPoints", bounds.until
      ) per_account
) t;
SELECT json_build_object('commerce',row_to_json(t)) FROM (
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
) t;

-- Confirmed payments excluded by an invoice-first join. Counts can overlap.
SELECT json_build_object('payments',row_to_json(t)) FROM (
 SELECT count(*) AS total,
 count(*) FILTER (WHERE p.status='confirmed') AS confirmed,
 count(*) FILTER (WHERE p.status='confirmed' AND i.id IS NULL) AS confirmed_without_invoice,
 count(*) FILTER (WHERE p.status='confirmed' AND i.id IS NULL AND p."orderId" IS NULL AND p.method IN ('top_up','gift_card')) AS standalone_topups_or_gifts,
 count(*) FILTER (WHERE p.status='confirmed' AND i.id IS NULL AND p."orderId" IS NOT NULL) AS order_without_invoice_link,
 count(*) FILTER (WHERE p.status='confirmed' AND i.status='void') AS confirmed_void_invoice,
 count(*) FILTER (WHERE p.status='confirmed' AND p.currency<>i.currency) AS currency_diff,
 count(*) FILTER (WHERE p.status='confirmed' AND p."orderId"<>i."orderId") AS order_link_diff,
 count(*) FILTER (WHERE p.status='confirmed' AND (p."payerId"<>i."buyerId" OR p."payeeId"<>i."sellerId")) AS party_review,
 count(*) FILTER (WHERE p.status='confirmed' AND (p.amount<=0 OR p.amount::text IN ('NaN','Infinity','-Infinity'))) AS invalid_amount
 FROM "Payment" p LEFT JOIN "Invoice" i ON p."invoiceId"=i.id
) t;
SELECT json_build_object('orders',row_to_json(t)) FROM (
 SELECT count(*) AS total, count(*) FILTER (WHERE status='paid') AS paid,
 count(*) FILTER (WHERE total<=0) AS nonpositive_order_total,
 count(*) FILTER (WHERE status='paid' AND active=0) AS paid_no_active_invoice,
 count(*) FILTER (WHERE status='paid' AND active>0 AND settled=0) AS paid_no_paid_invoice,
 count(*) FILTER (WHERE active>1) AS multiple_active_invoices,
 count(*) FILTER (WHERE active=1 AND NOT mixed AND abs(billed-total)>0.009) AS single_invoice_total_review
 FROM (
 SELECT o.id, o.status, o.total, count(i.id) AS active,
 count(i.id) FILTER (WHERE i.status='paid') AS settled,
 bool_or(i.currency<>o.currency) AS mixed, max(i.total) AS billed
 FROM "PurchaseOrder" o LEFT JOIN "Invoice" i ON i."orderId"=o.id AND i.status<>'void'
 GROUP BY o.id,o.status,o.total
 ) x
) t;
-- A second, order-level check includes order-only confirmations. Do not
-- add this to invoice overpayments: the same order can appear in both.
SELECT json_build_object('orderPaymentReview',row_to_json(t)) FROM (
 SELECT count(*) FILTER (WHERE unmatched>0) AS with_order_only,
        count(*) FILTER (WHERE received>total+0.009) AS possible_excess,
        count(*) FILTER (WHERE unmatched>0 AND received>total+0.009) AS excess_with_order_only
 FROM (
  SELECT o.id,o.total,sum(p.amount) AS received,
         count(*) FILTER (WHERE p."invoiceId" IS NULL) AS unmatched
  FROM "PurchaseOrder" o JOIN "Payment" p ON p."orderId"=o.id AND p.status='confirmed'
  WHERE o.total>0 AND o.total::text NOT IN ('NaN','Infinity')
  GROUP BY o.id,o.total
  HAVING bool_and(p.currency=o.currency AND p.amount>0 AND p.amount::text NOT IN ('NaN','Infinity'))
 ) q
) t;
ROLLBACK;
