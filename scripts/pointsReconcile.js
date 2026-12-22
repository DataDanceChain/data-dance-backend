'use strict';

const { Prisma } = require('@prisma/client');

function coverageDate(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    throw new TypeError('Expected a UTC timestamp for zero-opening coverage');
  }
  const date = new Date(value);
  const normalized = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== normalized) {
    throw new TypeError('Invalid coverage date');
  }
  // Prisma maps DateTime to timestamp without time zone here. Bind an explicit UTC wall time.
  return normalized.slice(0, -1);
}

// Never return an identity, raw source or amount. Each committed point is counted
// once by sign. Account mismatches are not netted against other accounts.
async function reconcile(prisma, { zeroOpeningFrom = null } = {}) {
  const cutoff = coverageDate(zeroOpeningFrom);
  const rows = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
    await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
    await tx.$executeRaw`SET LOCAL max_parallel_workers_per_gather = 0`;
    return tx.$queryRaw(Prisma.sql`
      SELECT count(*) AS accounts,
        count(*) FILTER (WHERE covered) AS checked,
        count(*) FILTER (WHERE covered AND gap) AS mismatches,
        count(*) FILTER (WHERE NOT covered AND gap) AS "unverifiedGaps",
        count(*) FILTER (WHERE invalid) AS invalid,
        coalesce(sum(credits), 0)::bigint AS "credits24h",
        coalesce(sum(debits), 0)::bigint AS "debits24h",
        coalesce(sum(zeroes), 0)::bigint AS "zero24h"
      FROM (
        SELECT coalesce(u."createdAt" >= ${cutoff}::timestamp AND u."createdAt" < bounds.until, false) AS covered,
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
    `);
  }, { timeout: 20000, maxWait: 2000 });

  const counts = {};
  for (const key of ['accounts', 'checked', 'mismatches', 'unverifiedGaps', 'invalid', 'credits24h', 'debits24h', 'zero24h']) {
    const count = Number(rows[0]?.[key]);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid points reconciliation result');
    counts[key] = count;
  }
  counts.unverified = counts.accounts - counts.checked;
  counts.status = counts.mismatches || counts.invalid ? 'alert' : counts.checked ? 'ok' : 'unverified';
  return counts;
}

module.exports = { reconcile };

if (require.main === module) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ log: [] });
  reconcile(prisma, { zeroOpeningFrom: process.env.POINTS_ZERO_OPENING_FROM })
    .then(result => {
      console.log(JSON.stringify(result));
      if (result.status === 'alert') process.exitCode = 2;
    })
    .finally(() => prisma.$disconnect())
    .catch(() => {
      console.error('Points reconciliation unavailable');
      process.exitCode = 1;
    });
}
