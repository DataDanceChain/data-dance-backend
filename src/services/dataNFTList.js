const { Prisma } = require('@prisma/client');
const prisma = require('../utils/prisma');
const { filterLicensableRecords, isMerchantUploadPack } = require('./dataLicenceConsent');

// Preserve the list's public fields and relations. Prisma include would also fetch every CSV.
const listSelect = {
  id: true, createdAt: true, updatedAt: true, name: true, description: true, price: true,
  isPublished: true, maxSales: true, currentSales: true, merchantId: true, image: true,
  dataSource: true, blockchainTokenId: true, blockchainTxHash: true, blockchainRecordedAt: true,
  merchant: { select: { id: true, name: true, avatar: true } },
  snapshots: { include: { activity: true } },
  tags: true,
};

async function recordSummaries(ids) {
  // The displayed size is the supplied recordCount. Eligibility must use the actual rows,
  // including legacy top-level arrays, even when recordCount is stale or absent.
  const rows = await prisma.$queryRaw`
    SELECT id, "updatedAt", "dataRecords"->'recordCount' AS size,
      COALESCE(jsonb_typeof("dataRecords") <> 'null', false) AS "hasData",
      CASE WHEN jsonb_typeof("dataRecords") = 'array' THEN jsonb_array_length("dataRecords")
           WHEN jsonb_typeof("dataRecords"->'records') = 'array' THEN jsonb_array_length("dataRecords"->'records')
           ELSE 0 END AS length
    FROM "DataNFT" WHERE id IN (${Prisma.join(ids)})
  `;
  return new Map(rows.map(row => [row.id, row]));
}

const CONSENT_BATCH = 128;

async function canList(nft, summary) {
  if (isMerchantUploadPack(nft)) return summary.length > 0;
  if (!summary.length) return true;

  // Only activity packs with embedded subjects need consent reads. Check the same
  // records as the purchase path, in order, until one qualifies.
  for (let start = 0; start < summary.length; start += CONSENT_BATCH) {
    const [batch] = await prisma.$queryRaw`
      SELECT jsonb_path_query_array(
        CASE WHEN jsonb_typeof("dataRecords") = 'array' THEN "dataRecords" ELSE "dataRecords"->'records' END,
        '$[$lo to $hi]', jsonb_build_object('lo', ${start}::int, 'hi', ${start + CONSENT_BATCH - 1}::int)
      ) AS records
      FROM "DataNFT" WHERE id = ${nft.id} AND "updatedAt" = (${nft.updatedAt}::timestamptz AT TIME ZONE 'UTC')
    `;
    if (!batch?.records?.length) throw new Error('DataNFT changed during consent check');
    if ((await filterLicensableRecords(batch.records)).length) return true;
  }
  return false;
}

function snapshotSize(snapshots) {
  const ids = new Set();
  for (const { claims } of snapshots) {
    for (const claim of Array.isArray(claims) ? claims : [claims]) {
      if (claim?.userId) ids.add(claim.userId);
    }
  }
  return ids.size;
}

async function listDataNFTs({ where, skip, take, allMine }) {
  const [packs, total] = await Promise.all([
    prisma.dataNFT.findMany({ where, skip, take, select: listSelect, orderBy: { createdAt: 'desc' } }),
    prisma.dataNFT.count({ where }),
  ]);
  if (!packs.length) return { data: [], total };

  const summaries = await recordSummaries(packs.map(pack => pack.id));
  const data = [];
  const retire = [];
  for (const pack of packs) {
    const summary = summaries.get(pack.id);
    // Never combine an older listing with a newer pack's licence decision.
    if (!summary || summary.updatedAt.getTime() !== pack.updatedAt.getTime()) continue;
    if (!allMine && !(await canList(pack, summary))) {
      retire.push({ id: pack.id, updatedAt: pack.updatedAt });
      continue;
    }
    const size = isMerchantUploadPack(pack) && summary.hasData ? summary.size || 0 : snapshotSize(pack.snapshots);
    data.push({ ...pack, size });
  }
  if (retire.length) {
    await prisma.dataNFT.updateMany({
      where: { OR: retire, isPublished: true },
      data: { isPublished: false },
    });
  }
  return { data, total };
}

module.exports = { listDataNFTs };
