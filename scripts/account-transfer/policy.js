'use strict';

const { createHash } = require('node:crypto');
const { socialPostUrl } = require('../../src/utils/crawlerRecordIdentity');
const { digest, state, verifySchema } = require('./snapshot');

class Refusal extends Error {}
function check(ok, reason) {
  if (!ok) throw new Refusal(reason);
}
function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// No settlement, contractual, organization, campaign or credential ownership changes.
// Financial records may also be keyed by mailbox or an earlier wallet.
const excluded = {
  Authorization: 'grantedTo',
  UserRole: 'userId',
  LegalEntity: 'userId',
  Order: 'buyerId',
  DataNFT: 'merchantId',
  DataNFTPurchase: 'buyerId',
  DataDemand: 'buyerId',
  Payment: 'payerId payeeId',
  PurchaseOrder: 'buyerId sellerId',
  Invoice: 'buyerId sellerId',
  NFTDataAsset: 'ownerId',
  NftMarketOrder: 'userId',
  OrganizationTransaction: 'userId',
  AssetTransaction: 'userId',
  DataDanceID: 'userId',
  ActivityClaim: 'userId',
  CampaignApplication: 'userId',
  CampaignRaffleTicket: 'userId',
  CampaignRaffleWin: 'userId',
  CampaignSpin: 'userId',
  CampaignCalendarOpen: 'userId',
  SsoDeveloperClient: 'ownerUserId',
  DeveloperSandboxClient: 'ownerUserId',
  Activity: 'creatorId',
  Badge: 'creatorId',
  Snapshot: 'merchantId',
  PrivacyRequest: 'userId',
  PointsRedemption: 'userId',
  ProcurementAllocation: 'userId',
  DisbursementItem: 'userId',
  Pass: 'creatorId userId',
};
const excludedSQL = Object.entries(excluded)
  .map(([table, keys]) => {
    const predicates = keys.split(' ').map((k) => `"${k}" IN ($1,$2)`);
    if (['PointsRedemption', 'ProcurementAllocation', 'DisbursementItem'].includes(table)) {
      predicates.push(
        'lower(trim(email)) IN (SELECT email FROM persons)',
        '"emailNormalized" IN (SELECT email FROM persons)'
      );
    }
    if (table === 'Pass' || table === 'DisbursementItem') {
      predicates.push(
        `lower("${
          table === 'Pass' ? 'userWalletAddress' : 'walletAddress'
        }") IN (SELECT address FROM addresses)`
      );
    }
    return `SELECT '${table}' AS reason WHERE EXISTS(SELECT 1 FROM public."${table}" WHERE ${predicates.join(
      ' OR '
    )})`;
  })
  .join(' UNION ALL ');

async function constraints(tx, pair) {
  await verifySchema(tx, pair, check);
  const [schema] = await tx.$queryRawUnsafe(`SELECT to_regclass('public."AccountBackup"') IS NOT NULL AS ready`);
  if (schema.ready) {
    const rows = await tx.$queryRawUnsafe('SELECT 1 FROM public."AccountBackup" WHERE "userId" IN ($1,$2) LIMIT 1', ...pair);
    check(!rows.length, 'REVIEW_REQUIRED_backupIdentity');
  }
  const blocked = await tx.$queryRawUnsafe(
    `WITH persons AS (
    SELECT lower(trim(email)) email, lower("walletAddress") address FROM public."User" WHERE id IN ($1,$2)),
    addresses AS (SELECT address FROM persons UNION SELECT lower("oldAddress")
      FROM public."Web3AuthNetworkRebind" WHERE "userId" IN ($1,$2))
    ${excludedSQL}
    UNION ALL SELECT 'pendingRebind' WHERE EXISTS (SELECT 1 FROM public."Web3AuthNetworkRebind"
      WHERE "userId" IN ($1,$2) AND status<>'rebound')
    UNION ALL SELECT 'directReward' WHERE EXISTS (SELECT 1 FROM public."Point"
      WHERE "sourceId" IN ($1,$2) AND source LIKE 'REFERRAL%')
    UNION ALL SELECT 'withdrawnConsent' WHERE EXISTS (SELECT 1 FROM public."DataLicenceConsent"
      WHERE "userId" IN ($1,$2) AND "withdrawnAt" IS NOT NULL)
    UNION ALL SELECT 'targetConsent' WHERE EXISTS (SELECT 1 FROM public."DataLicenceConsent"
      WHERE "userId"=$2 AND "withdrawnAt" IS NULL)
    UNION ALL SELECT 'inFlight' WHERE EXISTS (SELECT 1 FROM public."CrawlerTask"
      WHERE "userId" IN ($1,$2) AND status NOT IN ('pending','completed','failed','success'))
    UNION ALL SELECT 'outstandingGrant' WHERE EXISTS (
      SELECT 1 FROM public."McpToken" WHERE "userId" IN ($1,$2) AND ("expiresAt" IS NULL OR "expiresAt">now())
      UNION ALL SELECT 1 FROM public."DdcOAuthCodeIssuance" i JOIN public."OAuthAuthorization" a
        ON i."codeId"=a.id WHERE a."userId" IN ($1,$2) AND i."expiresAt">now()
      UNION ALL SELECT 1 FROM public."OAuthRefreshToken" WHERE "userId" IN ($1,$2)
        AND "revokedAt" IS NULL AND "expiresAt">now()
      UNION ALL SELECT 1 FROM public."OAuthAuthorization" WHERE "userId" IN ($1,$2)
        AND "consumedAt" IS NULL AND "expiresAt">now()
      UNION ALL SELECT 1 FROM public."SsoTicket" WHERE "userId" IN ($1,$2)
        AND "consumedAt" IS NULL AND "expiresAt">now())`,
    ...pair
  );
  check(!blocked.length, 'REVIEW_REQUIRED_' + blocked.map((r) => r.reason).join('_'));
}

async function accounts(tx, pair, writing) {
  const rows = await tx.$queryRawUnsafe(
    `SELECT id,lower(trim(email)) AS email, "totalPoints" AS balance,
    "disabledAt" IS NOT NULL AS disabled, "userType"='regular' AND NOT "isOrganization"
      AND "organizationId" IS NULL AND "privateKey" IS NULL AND "authType" IN ('email_otp','web3auth') AS eligible,
    ${digest(
      `jsonb_build_array(id,email,"authType","chainId","walletAddress","web3authVerifier","web3authVerifierId","web3authLinkedAt",xid)`
    )} AS binding
    FROM public."User" WHERE id IN ($1,$2) ORDER BY id ${writing ? 'FOR UPDATE' : ''}`,
    ...pair
  );
  check(rows.length === 2 && rows.every((r) => r.eligible), 'ACCOUNT_INELIGIBLE');
  const ordered = pair.map((id) => rows.find((r) => r.id === id));
  const [matches] = await tx.$queryRawUnsafe(
    `SELECT count(*)::int n FROM public."User"
    WHERE lower(trim(email)) IN ($1,$2)`,
    ...ordered.map((r) => r.email)
  );
  check(matches.n === 2 && ordered[0].email !== ordered[1].email, 'AMBIGUOUS_EMAIL');
  return ordered;
}

async function fingerprint(tx, pair, users) {
  const [snap] = await tx.$queryRawUnsafe(state, ...pair);
  check(snap.bytes <= 16 * 1024 * 1024, 'BACKUP_TOO_LARGE');
  const [context] = await tx.$queryRawUnsafe(
    `SELECT
    ${digest(`(SELECT jsonb_agg(to_jsonb(c) ORDER BY c."userId") FROM public."DataLicenceConsent" c
      WHERE c."userId" IN ($1,$2))`)} AS consent,
    ${digest(`(SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public."Task" t
      WHERE EXISTS(SELECT 1 FROM public."UserTask" u WHERE u."taskId"=t.id AND u."userId" IN ($1,$2)))`)} AS rules`,
    ...pair
  );
  return { ...snap, hash: hash([snap.fingerprint, users.map((u) => u.binding), context]) };
}

async function referralGuard(tx, pair, replace) {
  // A target in the source's ancestry (or vice versa) would become its own ancestor.
  const [r] = await tx.$queryRawUnsafe(
    `WITH RECURSIVE tree(id,path,cycle) AS (
    SELECT id, ARRAY[id], false FROM public."User" WHERE id IN ($1,$2)
    UNION ALL SELECT r."inviterId", path||r."inviterId",
      r."inviterId"=ANY(path) OR r."inviterId" IN ($1,$2)
      FROM tree JOIN public."Referral" r ON r."inviteeId"=tree.id WHERE NOT cycle AND cardinality(path)<1000)
    SELECT EXISTS(SELECT 1 FROM tree WHERE cycle OR cardinality(path)>=1000) unsafe,
      (SELECT count(*)::int FROM public."Referral" WHERE "inviteeId" IN ($1,$2)) parents,
      EXISTS(SELECT 1 FROM public."Referral" WHERE "inviteeId"=$2 OR "inviterId"=$2) target`,
    ...pair
  );
  check(!r.unsafe && r.parents < 2 && !(replace && r.target), 'REFERRAL_CONFLICT');
}

async function balances(tx, pair) {
  const amounts = [];
  for (const id of pair) {
    const [r] = await tx.$queryRawUnsafe(
      `SELECT "totalPoints" balance,
      (SELECT coalesce(sum(amount::numeric),0)::float8 FROM public."Point" WHERE "userId"=$1) ledger
      FROM public."User" WHERE id=$1`,
      id
    );
    check(r.balance >= 0 && Math.abs(r.balance - r.ledger) < 1e-8, 'LEDGER_MISMATCH');
    amounts.push(r.ledger);
  }
  return amounts;
}

async function claims(tx, pair, replace) {
  const [r] = await tx.$queryRawUnsafe(
    `SELECT
    EXISTS(SELECT 1 FROM public."Point" WHERE "userId" IN ($1,$2)
       AND (amount<0 OR source NOT IN ('TASK_CLAIM','crawler','upline_reward'))) unsupported,
    EXISTS(SELECT 1 FROM public."Point" p LEFT JOIN public."Task" t ON p."sourceId"=t.id
       WHERE p."userId" IN ($1,$2) AND p.source='TASK_CLAIM' AND (t.id IS NULL OR NOT EXISTS (
         SELECT 1 FROM public."UserTask" u WHERE u."userId"=p."userId" AND u."taskId"=t.id
         AND (u.claimed OR cardinality(u."claimRecords")>0)))) missing,
    EXISTS(SELECT 1 FROM public."Point" p WHERE p."userId"=$2 AND p.source<>'TASK_CLAIM') irreversible,
    EXISTS(SELECT 1 FROM public."Point" a JOIN public."Point" b USING (source,"sourceId")
      WHERE a."userId"=$1 AND b."userId"=$2 AND a.source<>'TASK_CLAIM') non_task_overlap,
    EXISTS(SELECT 1 FROM public."Point" a JOIN public."Point" b ON a.source=b.source
        AND a."sourceId"=b."sourceId" JOIN public."Task" t ON t.id=a."sourceId"
        WHERE a."userId"=$1 AND b."userId"=$2 AND a.source='TASK_CLAIM'
        AND (a."createdAt"::date=b."createdAt"::date OR NOT coalesce(
          t.metadata->>'recurring'='DAILY' OR t.metadata->>'type' IN ('DAILY_CHECK_IN','DAILY_FIRST_UPLOAD','REWARDS_HUB_VISIT'),false))) duplicate,
    EXISTS(SELECT 1 FROM public."UserTask" a JOIN public."UserTask" b USING ("taskId")
      WHERE a."userId"=$1 AND b."userId"=$2 AND
      ((a.claimed AND b.claimed) OR EXISTS(SELECT 1 FROM unnest(a."claimRecords") x
         JOIN unnest(b."claimRecords") y ON x::date=y::date))) repeated,
    EXISTS(SELECT 1 FROM public."UserTask" u JOIN public."Task" t ON u."taskId"=t.id
      WHERE u."userId" IN ($1,$2) AND t."claimLimit" IS NOT NULL
        AND NOT coalesce(t.metadata->>'recurring'='DAILY' OR t.metadata->>'type'
          IN ('DAILY_CHECK_IN','DAILY_FIRST_UPLOAD','REWARDS_HUB_VISIT'),false)
      GROUP BY t.id, t."claimLimit" HAVING sum(cardinality(u."claimRecords"))>t."claimLimit") cap`,
    ...pair
  );
  check(!r.unsupported && !r.missing, 'UNSUPPORTED_LEDGER');
  check(!replace || !r.irreversible, 'TARGET_LEDGER_REVIEW');
  check(replace || !(r.duplicate || r.repeated || r.cap || r.non_task_overlap), 'DUPLICATE_REWARD');
}

async function crawlerPlan(tx, pair, replace) {
  const rows = await tx.$queryRawUnsafe(
    `SELECT id,source,"userId","sourceId","contentHash",payload
    FROM public."CrawlerData" WHERE "userId" IN ($1,$2) ORDER BY id`,
    ...pair
  );
  const hashes = new Set(),
    keys = new Set(),
    updates = [];
  for (const row of rows) {
    if (replace && row.userId === pair[1]) continue;
    const postUrl = socialPostUrl(row.source, row.payload);
    const next = postUrl ? hash({ userId: pair[1], postUrl }) : row.contentHash;
    const key = JSON.stringify([row.source, row.sourceId]);
    check(!hashes.has(next) && (row.sourceId === null || !keys.has(key)), 'CRAWLER_COLLISION');
    hashes.add(next);
    keys.add(key);
    if (row.userId === pair[0] && next !== row.contentHash) updates.push({ id: row.id, next });
  }
  return updates;
}

module.exports = {
  check,
  Refusal,
  hash,
  accounts,
  constraints,
  fingerprint,
  referralGuard,
  balances,
  claims,
  crawlerPlan,
};
