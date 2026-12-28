'use strict';

const { check, balances, accounts, referralGuard } = require('./policy');
const { tables } = require('./snapshot');

// Keep earned/claimed flags even when a replacement archives the destination ledger.
// The two UUIDs, wallet bindings, preferences and past authorizations stay separate.
async function rewards(tx, pair, replace) {
  for (const [table, key] of [
    ['UserTask', 'taskId'],
    ['UserAward', 'awardId'],
  ]) {
    const task = table === 'UserTask';
    if (replace) {
      await tx.$executeRawUnsafe(
        `DELETE FROM public."${table}" WHERE "userId"=$1 AND NOT claimed
        AND status<>'INVALID' ${task ? 'AND cardinality("claimRecords")=0' : ''}`,
        pair[1]
      );
    }
    const match = `a."userId"=$1 AND b."userId"=$2 AND a."${key}"=b."${key}"`;
    await tx.$executeRawUnsafe(
      `UPDATE public."${table}" a SET
      claimed=a.claimed OR b.claimed,
      status=CASE WHEN 'INVALID' IN (a.status,b.status) THEN 'INVALID'::public."AwardStatus"
        WHEN 'LIVE' IN (a.status,b.status) THEN 'LIVE'::public."AwardStatus" ELSE a.status END
      ${
        task
          ? ', "claimRecords"=ARRAY(SELECT DISTINCT t FROM unnest(a."claimRecords"||b."claimRecords") t ORDER BY t)'
          : ''
      }
      FROM public."${table}" b WHERE ${match}`,
      ...pair
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM public."${table}" b USING public."${table}" a WHERE ${match}`,
      ...pair
    );
  }
}

async function move(tx, pair, replace, updates, batch, expected) {
  const [src, dst] = pair;
  if (replace) {
    for (const name of ['UserDailyEvent', 'UserBadge', 'Point', 'CrawlerData', 'CrawlerTask']) {
      await tx.$executeRawUnsafe(`DELETE FROM public."${name}" WHERE "userId"=$1`, dst);
    }
  } else {
    for (const [table, keys] of [
      ['UserDailyEvent', ['type', 'day']],
      ['UserBadge', ['badgeId']],
    ]) {
      await tx.$executeRawUnsafe(
        `DELETE FROM public."${table}" a USING public."${table}" b
        WHERE a."userId"=$1 AND b."userId"=$2 AND ${keys
          .map((k) => 'a."' + k + '"=b."' + k + '"')
          .join(' AND ')}`,
        ...pair
      );
    }
    // Discard only redundant, pristine templates. Completed tasks can be ledger references.
    for (const ids of [pair, [dst, src]]) {
      await tx.$executeRawUnsafe(
        `DELETE FROM public."CrawlerTask" a USING public."CrawlerTask" b
        WHERE a."userId"=$1 AND b."userId"=$2 AND a.source=b.source AND a."taskId"=b."taskId"
        AND a.status='pending' AND a."recordCount"=0 AND a."dataUrl" IS NULL AND a.log IS NULL
        AND NOT EXISTS(SELECT 1 FROM public."CrawlerData" d WHERE d."taskId"=a.id)
        AND NOT EXISTS(SELECT 1 FROM public."Point" p WHERE p."sourceId"=a.id)`,
        ...ids
      );
    }
  }
  await rewards(tx, pair, replace);
  // Two partially claimed non-daily tasks may now have reached their limit.
  await tx.$executeRawUnsafe(
    `UPDATE public."UserTask" u SET claimed=true FROM public."Task" t
    WHERE u."taskId"=t.id AND u."userId" IN ($1,$2) AND NOT u.claimed
    AND cardinality(u."claimRecords")>=coalesce(t."claimLimit",1)
    AND NOT coalesce(t.metadata->>'recurring'='DAILY' OR t.metadata->>'type'
      IN ('DAILY_CHECK_IN','DAILY_FIRST_UPLOAD','REWARDS_HUB_VISIT'),false)`,
    ...pair
  );
  if (updates.length) {
    const count = await tx.$executeRawUnsafe(
      `UPDATE public."CrawlerData" d SET "contentHash"=u.next
      FROM jsonb_to_recordset($2::jsonb) AS u(id text,next text)
      WHERE d.id=u.id AND d."userId"=$1`,
      src,
      JSON.stringify(updates)
    );
    check(count === updates.length, 'HASH_COUNT');
  }
  for (const name of tables.filter((n) => n !== 'Referral')) {
    await tx.$executeRawUnsafe(`UPDATE public."${name}" SET "userId"=$2 WHERE "userId"=$1`, ...pair);
  }
  await tx.$executeRawUnsafe('UPDATE public."Referral" SET "inviteeId"=$2 WHERE "inviteeId"=$1', ...pair);
  await tx.$executeRawUnsafe(
    `UPDATE public."Referral" SET "inviterId"=$2,
     code=(SELECT "referralCode" FROM public."User" WHERE id=$2) WHERE "inviterId"=$1`,
    ...pair
  );
  check(
    (await tx.$executeRawUnsafe(
      `UPDATE public."User" SET "totalPoints"=0,"disabledAt"=now(),
    "referralCode"=$2,"legacyReferralCode"=NULL,"updatedAt"=now() WHERE id=$1 AND "disabledAt" IS NULL`,
      src,
      'retired-' + batch
    )) === 1,
    'SOURCE_CHANGED'
  );
  check(
    (await tx.$executeRawUnsafe(
      `UPDATE public."User" SET "totalPoints"=(
     SELECT coalesce(sum(amount::numeric),0)::float8 FROM public."Point" WHERE "userId"=$1),
     "updatedAt"=now() WHERE id=$1 AND "disabledAt" IS NULL`,
      dst
    )) === 1,
    'TARGET_CHANGED'
  );

  const [left] = await tx.$queryRawUnsafe(
    'SELECT ' +
      tables
        .map(
          (n) =>
            `EXISTS(SELECT 1 FROM public."${n}" WHERE ` +
            (n === 'Referral' ? '$1 IN ("inviterId","inviteeId")' : '"userId"=$1') +
            ')'
        )
        .join(' OR ') +
      ' AS leftover',
    src
  );
  check(!left.leftover, 'SOURCE_NOT_EMPTY');
  const [zero, actual] = await balances(tx, pair);
  check(zero === 0 && Math.abs(actual - expected) < 1e-8, 'BALANCE_CHANGED');
  await referralGuard(tx, pair, false);
  return accounts(tx, pair, false);
}
module.exports = move;
