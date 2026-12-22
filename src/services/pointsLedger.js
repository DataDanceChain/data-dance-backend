// The caller owns the transaction and business key (claim, inserted record, etc.).
// Never deduplicate by sourceId alone: repeatable tasks and uploads share source IDs.
class LedgerWriteError extends Error {
  constructor(cause) {
    super('Point ledger write failed', { cause });
    this.code = cause?.code;
  }
}

function assertEntry({ userId, amount, source }) {
  if (!userId || !source || !Number.isFinite(amount) || amount < 0) {
    throw new TypeError('Invalid point credit');
  }
}

async function increase(tx, userId, amount) {
  return tx.user.update({
    where: { id: userId },
    data: { totalPoints: { increment: amount } },
    select: { totalPoints: true }
  });
}

// Referral payouts must recheck their business key after acquiring the user row lock.
async function credit(tx, entry, afterLock) {
  assertEntry(entry);
  const user = await increase(tx, entry.userId, entry.amount);
  if (afterLock) await afterLock();
  try {
    const point = await tx.point.create({ data: entry });
    return { user, point };
  } catch (error) {
    // Optional follow-ups must never swallow a missing point after the balance moved.
    throw new LedgerWriteError(error);
  }
}

async function creditBatch(tx, userId, entries) {
  let total = 0;
  for (const entry of entries) {
    assertEntry(entry);
    if (entry.userId !== userId) throw new TypeError('Mismatched point recipient');
    total += entry.amount;
  }
  for (const data of entries) await tx.point.create({ data });
  if (total) await increase(tx, userId, total);
  return total;
}

async function adjust(tx, userId, delta, sourceId, balanceBefore) {
  // The condition is evaluated on the locked row, even for simultaneous deductions.
  const moved = await tx.user.updateMany({
    where: { id: userId, ...(delta < 0 ? { totalPoints: { gte: -delta } } : {}) },
    data: { totalPoints: { increment: delta } },
  });
  if (moved.count !== 1) {
    throw Object.assign(
      new Error(`Insufficient balance: ${balanceBefore}, cannot deduct ${Math.abs(delta)}`),
      { statusCode: 400 },
    );
  }
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { totalPoints: true, email: true },
  });
  const point = await tx.point.create({
    data: { userId, amount: delta, source: 'OPS_ADJUSTMENT', sourceId },
  });
  return { point, user, balanceBefore };
}

module.exports = { credit, creditBatch, adjust, LedgerWriteError };
