const prisma = require('../utils/prisma');
const { BUYER_LICENCE_VERSION, BUYER_LICENCE_TERMS, hasAcceptedBuyerLicence } = require('../constants/buyerLicence');

const { maskEmail, stripEmail } = require('../utils/emailMask');
const { omitAttestationPayload, publicAttestation } = require('./commerceAttest');

const ORDER_INCLUDE = {
  lineItems: true,
  buyer: { select: { id: true, name: true, email: true } },
  seller: { select: { id: true, name: true, email: true } },
  invoices: {
    include: { lineItems: true, payments: true },
    orderBy: { createdAt: 'desc' },
  },
  payments: { orderBy: { createdAt: 'desc' } },
  allocations: { orderBy: { createdAt: 'asc' } },
  costItems: { orderBy: { createdAt: 'asc' } },
  redemptions: { orderBy: { createdAt: 'desc' } },
};

const INVOICE_INCLUDE = {
  lineItems: true,
  order: {
    select: {
      id: true,
      orderNumber: true,
      status: true,
      contractFile: true,
      contractStatus: true,
      attestationHash: true,
      attestationTxHash: true,
      attestedAt: true,
    },
  },
  buyer: { select: { id: true, name: true, email: true } },
  seller: { select: { id: true, name: true, email: true } },
  payments: { orderBy: { createdAt: 'desc' } },
};

const PAYMENT_INCLUDE = {
  order: { select: { id: true, orderNumber: true, status: true } },
  invoice: { select: { id: true, invoiceNumber: true, status: true, total: true, currency: true } },
  payer: { select: { id: true, name: true, email: true } },
  payee: { select: { id: true, name: true, email: true } },
};

function nextNumber(prefix) {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${prefix}-${ymd}-${rand}`;
}

function dueDateFromTerms(paymentTerms, issueDate = new Date()) {
  const terms = String(paymentTerms || 'Due on receipt').toLowerCase();
  const date = new Date(issueDate);
  if (terms.includes('15')) {
    date.setDate(date.getDate() + 15);
    return date;
  }
  if (terms.includes('30')) {
    date.setDate(date.getDate() + 30);
    return date;
  }
  if (terms.includes('60')) {
    date.setDate(date.getDate() + 60);
    return date;
  }
  return date;
}

function canAccessRecord(user, record) {
  if (!user || !record) return false;
  const userId = user.id;
  return (
    record.buyerId === userId ||
    record.sellerId === userId ||
    record.payerId === userId ||
    record.payeeId === userId
  );
}

function normalizeLineItems(lineItems = []) {
  return lineItems
    .map((item) => {
      const quantity = Math.max(0, Number(item.quantity) || 0);
      const unitPrice = Number(item.unitPrice);
      if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(quantity * unitPrice)) {
        throw Object.assign(new Error('Invalid line item price or quantity'), { statusCode: 400 });
      }
      return {
        description: String(item.description || '').trim(),
        category: item.category ? String(item.category).trim() : null,
        quantity,
        unit: item.unit ? String(item.unit).trim() : 'license',
        unitPrice,
        total: Number((quantity * unitPrice).toFixed(2)),
      };
    })
    .filter((item) => item.description && item.quantity > 0);
}

function totalsFromLineItems(lineItems, taxRate = 0) {
  const subtotal = Number(lineItems.reduce((sum, item) => sum + item.total, 0).toFixed(2));
  const rate = Math.max(0, Number(taxRate) || 0);
  const taxAmount = Number((subtotal * rate).toFixed(2));
  return {
    subtotal,
    taxAmount,
    total: Number((subtotal + taxAmount).toFixed(2)),
  };
}

async function snapshotParty(db, userId) {
  const user = await db.user.findUnique({
    where: { id: userId },
    include: { legalEntity: true },
  });
  if (!user) {
    throw Object.assign(new Error('Party not found'), { statusCode: 404 });
  }
  const entity = user.legalEntity;
  return {
    userId: user.id,
    companyName: entity?.companyName || user.name || user.email,
    taxId: entity?.taxId || entity?.brNumber || '',
    brNumber: entity?.brNumber || entity?.taxId || '',
    address: entity?.address || '',
    country: entity?.country || '',
    email: entity?.email || user.email || '',
    bankName: entity?.bankName || '',
    bankAccount: entity?.bankAccount || '',
    currency: 'USD',
  };
}

async function getOrCreateLegalEntity(db, user) {
  const existing = await db.legalEntity.findUnique({ where: { userId: user.id } });
  if (existing) return existing;
  return db.legalEntity.create({
    data: {
      userId: user.id,
      companyName: user.name && user.name !== user.email ? user.name : '',
      email: user.email,
      currency: 'USD',
      kycStatus: 'incomplete',
    },
  });
}

async function findDefaultSellerId(db, fallbackUserId) {
  if (process.env.INVOICE_SELLER_USER_ID) {
    const configured = await db.user.findUnique({
      where: { id: process.env.INVOICE_SELLER_USER_ID },
      select: { id: true },
    });
    if (configured) return configured.id;
  }
  if (process.env.INVOICE_SELLER_EMAIL) {
    const byEmail = await db.user.findUnique({
      where: { email: process.env.INVOICE_SELLER_EMAIL },
      select: { id: true },
    });
    if (byEmail) return byEmail.id;
  }
  const official = await db.user.findFirst({
    where: {
      isOrganization: true,
      OR: [
        { email: { contains: 'official' } },
        { name: { contains: 'DataDance' } },
        { email: { contains: 'datadance' } },
      ],
    },
    select: { id: true },
  });
  return official?.id || fallbackUserId;
}

function computeMatchStatus(invoiceTotal, confirmedPaid, incomingAmount) {
  const remaining = Number((invoiceTotal - confirmedPaid).toFixed(2));
  if (incomingAmount <= 0) return 'unmatched';
  if (Math.abs(incomingAmount - remaining) < 0.01) return 'matched';
  if (incomingAmount < remaining) return 'partial';
  return 'amount_mismatch';
}

async function confirmedPaidForInvoice(db, invoiceId, excludePaymentId) {
  const payments = await db.payment.findMany({
    where: {
      invoiceId,
      status: 'confirmed',
      ...(excludePaymentId ? { id: { not: excludePaymentId } } : {}),
    },
  });
  return payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
}

async function refreshInvoiceSettlement(db, invoiceId) {
  const invoice = await db.invoice.findUnique({
    where: { id: invoiceId },
    include: { payments: true, order: true },
  });
  if (!invoice) return null;
  const confirmedPaid = invoice.payments
    .filter((payment) => payment.status === 'confirmed')
    .reduce((sum, payment) => sum + Number(payment.amount), 0);
  let status = invoice.status;
  let paidAt = invoice.paidAt;
  let orderStatus = invoice.order?.status;
  if (invoice.status !== 'void') {
    if (confirmedPaid <= 0) {
      status = 'issued';
      paidAt = null;
      orderStatus = orderStatus === 'cancelled' ? orderStatus : 'invoiced';
    } else if (confirmedPaid + 0.009 >= invoice.total) {
      status = 'paid';
      paidAt = paidAt || new Date();
      orderStatus = 'paid';
    } else {
      status = 'partial';
      paidAt = null;
      orderStatus = 'invoiced';
    }
  }
  const updated = await db.invoice.update({
    where: { id: invoiceId },
    data: { status, paidAt },
  });
  if (invoice.orderId && orderStatus && invoice.order?.status !== 'cancelled') {
    await db.purchaseOrder.update({
      where: { id: invoice.orderId },
      data: { status: orderStatus },
    });
  }
  return updated;
}

function maskParty(party) {
  if (!party) return party;
  return {
    ...party,
    email: party.email ? maskEmail(party.email) : party.email,
  };
}

function serializeOrder(order) {
  if (!order) return null;
  const latestInvoice = order.invoices?.[0] || null;
  const confirmedPaid = (order.payments || [])
    .filter((payment) => payment.status === 'confirmed')
    .reduce((sum, payment) => sum + Number(payment.amount), 0);
  const allocations = (order.allocations || []).map(stripEmail);
  const users = allocations.filter((row) => row.kind === 'user');
  const referrals = allocations.filter((row) => row.kind === 'referral');
  const costItems = order.costItems || [];
  return {
    ...omitAttestationPayload(order),
    buyer: maskParty(order.buyer),
    seller: maskParty(order.seller),
    allocations,
    users,
    referrals,
    redemptions: (order.redemptions || []).map(stripEmail),
    paidAmount: Number(confirmedPaid.toFixed(2)),
    outstandingAmount: Number((order.total - confirmedPaid).toFixed(2)),
    latestInvoice,
    userCount: users.length,
    referralCount: referrals.length,
    pointsReserved: users.reduce((sum, row) => sum + Number(row.points || 0), 0),
    referralPointsReserved: referrals.reduce((sum, row) => sum + Number(row.points || 0), 0),
    costIssuedUsd: Number(costItems.filter((row) => row.kind === 'points_issue').reduce((sum, row) => sum + Number(row.amountUsd || 0), 0).toFixed(2)),
    costRedeemedUsd: Number(costItems.filter((row) => row.kind === 'points_redeem').reduce((sum, row) => sum + Number(row.amountUsd || 0), 0).toFixed(2)),
    ...publicAttestation(order),
    licenceAccepted: hasAcceptedBuyerLicence(order),
    buyerLicenceVersion: BUYER_LICENCE_VERSION,
    buyerLicenceTerms: BUYER_LICENCE_TERMS,
  };
}

async function createInvoiceForOrder(db, order, { buyerSnapshot, sellerSnapshot }) {
  const issueDate = new Date();
  const invoice = await db.invoice.create({
    data: {
      invoiceNumber: nextNumber('INV'),
      orderId: order.id,
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      status: 'issued',
      currency: order.currency,
      subtotal: order.subtotal,
      taxAmount: order.taxAmount,
      total: order.total,
      paymentTerms: order.paymentTerms,
      issueDate,
      dueDate: dueDateFromTerms(order.paymentTerms, issueDate),
      sellerSnapshot,
      buyerSnapshot,
      lineItems: {
        create: order.lineItems.map((item) => ({
          description: item.description,
          category: item.category,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          total: item.total,
        })),
      },
    },
    include: INVOICE_INCLUDE,
  });
  await db.purchaseOrder.update({
    where: { id: order.id },
    data: { status: 'invoiced' },
  });
  return invoice;
}

async function createOrderBundle(db, {
  buyerId,
  sellerId,
  currency = 'USD',
  paymentTerms = 'Due on receipt',
  taxRate = 0,
  notes,
  dataNFTId,
  purchaseId,
  lineItems,
  paidFromBalance = false,
  organizationTransactionId,
  pointsUnitPriceUsd,
  serviceFeeAmount = 0,
}) {
  const items = normalizeLineItems(lineItems);
  if (!items.length) {
    throw Object.assign(new Error('At least one valid line item is required'), { statusCode: 400 });
  }
  if (!sellerId) {
    throw Object.assign(new Error('Seller is required'), { statusCode: 400 });
  }
  if (sellerId === buyerId) {
    throw Object.assign(new Error('Buyer and seller must be different parties'), { statusCode: 400 });
  }

  const totals = totalsFromLineItems(items, taxRate);
  if (!Number.isFinite(totals.total) || totals.total <= 0) {
    throw Object.assign(new Error('Order total must be positive and finite'), { statusCode: 400 });
  }

  const [buyer, seller] = await Promise.all([
    db.user.findUnique({ where: { id: buyerId } }),
    db.user.findUnique({ where: { id: sellerId } }),
  ]);
  if (!buyer || !seller) {
    throw Object.assign(new Error('Buyer or seller not found'), { statusCode: 404 });
  }

  await Promise.all([
    getOrCreateLegalEntity(db, buyer),
    getOrCreateLegalEntity(db, seller),
  ]);

  const [buyerSnapshot, sellerSnapshot] = await Promise.all([
    snapshotParty(db, buyerId),
    snapshotParty(db, sellerId),
  ]);
  const bookCurrency = 'USD';

  const order = await db.purchaseOrder.create({
    data: {
      orderNumber: nextNumber('PO'),
      buyerId,
      sellerId,
      status: paidFromBalance ? 'paid' : 'confirmed',
      currency: bookCurrency,
      subtotal: totals.subtotal,
      taxAmount: totals.taxAmount,
      total: totals.total,
      paymentTerms,
      notes: notes || null,
      dataNFTId: dataNFTId || null,
      purchaseId: purchaseId || null,
      pointsUnitPriceUsd: pointsUnitPriceUsd != null ? Number(pointsUnitPriceUsd) : null,
      serviceFeeAmount: Number(serviceFeeAmount || 0),
      lineItems: { create: items },
    },
    include: { lineItems: true },
  });

  const invoice = await createInvoiceForOrder(db, order, { buyerSnapshot, sellerSnapshot });

  let payment = null;
  if (paidFromBalance) {
    payment = await db.payment.create({
      data: {
        paymentNumber: nextNumber('PAY'),
        orderId: order.id,
        invoiceId: invoice.id,
        payerId: buyerId,
        payeeId: sellerId,
        amount: totals.total,
        currency: bookCurrency,
        method: 'account_balance',
        status: 'confirmed',
        matchStatus: 'matched',
        paidAt: new Date(),
        notes: 'Paid from organization wallet balance',
        organizationTransactionId: organizationTransactionId || null,
      },
      include: PAYMENT_INCLUDE,
    });
    await refreshInvoiceSettlement(db, invoice.id);
  }

  const fullOrder = await db.purchaseOrder.findUnique({
    where: { id: order.id },
    include: ORDER_INCLUDE,
  });
  const fullInvoice = await db.invoice.findUnique({
    where: { id: invoice.id },
    include: INVOICE_INCLUDE,
  });

  return {
    order: serializeOrder(fullOrder),
    invoice: fullInvoice,
    payment,
  };
}

async function createOrderFromPurchase(db, {
  buyerId,
  sellerId,
  dataNFT,
  purchase,
  quantity,
  totalAmount,
  paidFromBalance,
  organizationTransactionId,
}) {
  const recordHint = Array.isArray(dataNFT.dataRecords) ? dataNFT.dataRecords.length : null;
  const description = recordHint
    ? `Dataset license: ${dataNFT.name} (${recordHint} records)`
    : `Dataset license: ${dataNFT.name}`;

  return createOrderBundle(db, {
    buyerId,
    sellerId,
    currency: 'USD',
    paymentTerms: 'Due on receipt',
    notes: `Created from DataNFT purchase ${purchase.id}`,
    dataNFTId: dataNFT.id,
    purchaseId: purchase.id,
    paidFromBalance,
    organizationTransactionId,
    lineItems: [
      {
        description,
        category: 'dataset_license',
        quantity,
        unit: 'license',
        unitPrice: dataNFT.price,
        total: totalAmount,
      },
    ],
  });
}

async function listOrders(userId, { page = 1, limit = 10, status, role = 'all' } = {}) {
  const where = {
    ...(status ? { status } : {}),
    ...(role === 'buyer'
      ? { buyerId: userId }
      : role === 'seller'
        ? { sellerId: userId }
        : { OR: [{ buyerId: userId }, { sellerId: userId }] }),
  };
  const skip = (Number(page) - 1) * Number(limit);
  const [orders, total] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where,
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
    }),
    prisma.purchaseOrder.count({ where }),
  ]);
  return {
    items: orders.map(serializeOrder),
    pagination: {
      total,
      page: Number(page),
      limit: Number(limit),
      pages: Math.ceil(total / Number(limit)) || 1,
    },
  };
}

async function getOrderById(id, user) {
  const order = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: ORDER_INCLUDE,
  });
  if (!order) {
    throw Object.assign(new Error('Order not found'), { statusCode: 404 });
  }
  if (!canAccessRecord(user, order)) {
    throw Object.assign(new Error('Not authorized to view this order'), { statusCode: 403 });
  }
  return serializeOrder(order);
}

async function listInvoices(userId, { page = 1, limit = 10, status } = {}) {
  const where = {
    OR: [{ buyerId: userId }, { sellerId: userId }],
    ...(status ? { status } : {}),
  };
  const skip = (Number(page) - 1) * Number(limit);
  const [items, total] = await Promise.all([
    prisma.invoice.findMany({
      where,
      include: INVOICE_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
    }),
    prisma.invoice.count({ where }),
  ]);
  return {
    items: items.map((invoice) => ({
      ...invoice,
      buyer: maskParty(invoice.buyer),
      seller: maskParty(invoice.seller),
      buyerSnapshot: maskParty(invoice.buyerSnapshot),
      sellerSnapshot: maskParty(invoice.sellerSnapshot),
    })),
    pagination: {
      total,
      page: Number(page),
      limit: Number(limit),
      pages: Math.ceil(total / Number(limit)) || 1,
    },
  };
}

async function getInvoiceById(id, user) {
  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: INVOICE_INCLUDE,
  });
  if (!invoice) {
    throw Object.assign(new Error('Invoice not found'), { statusCode: 404 });
  }
  if (!canAccessRecord(user, invoice)) {
    throw Object.assign(new Error('Not authorized to view this invoice'), { statusCode: 403 });
  }
  const confirmedPaid = (invoice.payments || [])
    .filter((payment) => payment.status === 'confirmed')
    .reduce((sum, payment) => sum + Number(payment.amount), 0);
  return {
    ...invoice,
    buyer: maskParty(invoice.buyer),
    seller: maskParty(invoice.seller),
    buyerSnapshot: maskParty(invoice.buyerSnapshot),
    sellerSnapshot: maskParty(invoice.sellerSnapshot),
    paidAmount: Number(confirmedPaid.toFixed(2)),
    outstandingAmount: Number((invoice.total - confirmedPaid).toFixed(2)),
  };
}

async function listPayments(userId, { page = 1, limit = 10, status } = {}) {
  const where = {
    OR: [{ payerId: userId }, { payeeId: userId }],
    ...(status ? { status } : {}),
  };
  const skip = (Number(page) - 1) * Number(limit);
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      include: PAYMENT_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
    }),
    prisma.payment.count({ where }),
  ]);
  return {
    items: items.map((payment) => ({
      ...payment,
      payer: maskParty(payment.payer),
      payee: maskParty(payment.payee),
    })),
    pagination: {
      total,
      page: Number(page),
      limit: Number(limit),
      pages: Math.ceil(total / Number(limit)) || 1,
    },
  };
}

async function getPaymentById(id, user) {
  const payment = await prisma.payment.findUnique({
    where: { id },
    include: PAYMENT_INCLUDE,
  });
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (!canAccessRecord(user, payment)) {
    throw Object.assign(new Error('Not authorized to view this payment'), { statusCode: 403 });
  }
  return {
    ...payment,
    payer: maskParty(payment.payer),
    payee: maskParty(payment.payee),
  };
}

async function recordPayment(user, {
  invoiceId,
  orderId,
  amount,
  currency,
  method = 'bank_transfer',
  reference,
  notes,
  slipPath,
  paidAt,
}) {
  const parsedAmount = Number(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount < 0.01 || Number(parsedAmount.toFixed(2)) !== parsedAmount) {
    throw Object.assign(new Error('A positive payment amount is required'), { statusCode: 400 });
  }

  let invoice = null;
  let order = null;
  if (invoiceId) {
    invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { order: true },
    });
    if (!invoice) {
      throw Object.assign(new Error('Invoice not found'), { statusCode: 404 });
    }
    if (!canAccessRecord(user, invoice)) {
      throw Object.assign(new Error('Not authorized to record payment for this invoice'), { statusCode: 403 });
    }
    order = invoice.order;
  } else if (orderId) {
    order = await prisma.purchaseOrder.findUnique({ where: { id: orderId } });
    if (!order) {
      throw Object.assign(new Error('Order not found'), { statusCode: 404 });
    }
    if (!canAccessRecord(user, order)) {
      throw Object.assign(new Error('Not authorized to record payment for this order'), { statusCode: 403 });
    }
  }

  const isTopUp = method === 'top_up';
  if (isTopUp && (orderId || invoiceId)) throw paymentReview();
  if (!isTopUp) {
    if (!order || order.buyerId !== user.id) {
      throw Object.assign(new Error('Only the buyer may record payment'), { statusCode: 403 });
    }
    if (orderId && orderId !== order.id) throw paymentReview();
    invoice = await activePaymentInvoice(prisma, order, invoiceId);
    if (!invoice) throw paymentReview();
  }
  const payerId = user.id;
  let payeeId = invoice?.sellerId || order?.sellerId;
  if (isTopUp) {
    payeeId = await findDefaultSellerId(prisma, payerId);
  }
  if (!payeeId) {
    throw Object.assign(new Error('Payee could not be determined'), { statusCode: 400 });
  }

  let organizationTransactionId = null;
  if (isTopUp) {
    const deposit = await prisma.organizationTransaction.create({
      data: {
        amount: parsedAmount,
        type: 'DEPOSIT',
        status: 'PENDING',
        description: notes || 'Wallet top-up',
        userId: payerId,
        metadata: { reference: reference || null, source: 'commerce_top_up' },
      },
    });
    organizationTransactionId = deposit.id;
  }

  const confirmedPaid = invoice
    ? await confirmedPaidForInvoice(prisma, invoice.id)
    : 0;
  const matchStatus = invoice
    ? computeMatchStatus(invoice.total, confirmedPaid, parsedAmount)
    : (isTopUp ? 'unmatched' : 'unmatched');

  if (matchStatus === 'amount_mismatch') throw paymentReview();
  const payment = await prisma.payment.create({
    data: {
      paymentNumber: nextNumber('PAY'),
      orderId: order?.id || null,
      invoiceId: invoice?.id || null,
      payerId,
      payeeId,
      amount: parsedAmount,
      currency: 'USD',
      method,
      status: 'pending',
      matchStatus,
      paidAt: paidAt ? new Date(paidAt) : null,
      reference: reference || null,
      slipPath: slipPath || null,
      notes: notes || null,
      organizationTransactionId,
    },
    include: PAYMENT_INCLUDE,
  });

  return payment;
}

/*
 * Payment decisions (confirm, reject) by the payee and by ops.
 *
 * A payment is decided once: only a 'pending' payment moves, to 'confirmed' or to 'rejected', with
 * a conditional update in one transaction that also moves its balance entry (only from PENDING)
 * and settles its invoice. Of two decisions at once exactly one applies; the other changes
 * nothing. A decision that finds the payment already decided answers:
 *   - the same decision (a repeat): the payment as it is, nothing changed (`changed: false`);
 *   - a reject of a confirmed payment: 409 PAYMENT_ALREADY_CONFIRMED;
 *   - anything else (a confirm of a rejected payment): 409 payment_not_pending.
 * Only the call that changed the payment reports `changed: true`, so what follows a confirmation
 * (the order's attestation, in the controllers) runs for that call alone.
 */
const PAYMENT_DECISIONS = {
  confirm: { status: 'confirmed', ledgerStatus: 'COMPLETED', verb: 'confirmed' },
  reject: { status: 'rejected', ledgerStatus: 'FAILED', verb: 'rejected' },
};

function paymentNotPending(verb) {
  return Object.assign(new Error(`Only a pending payment can be ${verb}.`), {
    statusCode: 409,
    code: 'payment_not_pending',
  });
}

function paymentAlreadyConfirmed() {
  return Object.assign(new Error('This payment is already confirmed and cannot be rejected.'), {
    statusCode: 409,
    code: 'PAYMENT_ALREADY_CONFIRMED',
  });
}

/** A decision on a payment that is no longer pending: false (a repeat, nothing changed) or a 409. */
function decidedAlready(status, decision) {
  if (status === PAYMENT_DECISIONS[decision].status) return false;
  if (decision === 'reject' && status === 'confirmed') throw paymentAlreadyConfirmed();
  throw paymentNotPending(PAYMENT_DECISIONS[decision].verb);
}

/**
 * Locks the invoice row until the transaction ends. Every decision on a payment of the invoice
 * takes it before it reads the payment, so decisions on one invoice run one after another and each
 * settlement (refreshInvoiceSettlement) counts every decision committed before it.
 */
async function lockInvoice(tx, invoiceId) {
  await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
}

function paymentReview() {
  return Object.assign(new Error('Payment requires reconciliation before confirmation'), {
    statusCode: 409, code: 'payment_review_required',
  });
}

// Payment creation may resolve a single active invoice. Never infer a missing
// invoice on an existing payment or accept an invoice from a different order.
async function activePaymentInvoice(db, order, invoiceId) {
  if (!order || order.currency !== 'USD' || !Number.isFinite(order.total) || order.total <= 0 ||
      !['confirmed', 'invoiced'].includes(order.status) || order.buyerId === order.sellerId) throw paymentReview();
  const invoices = await db.invoice.findMany({ where: { orderId: order.id } });
  if (!invoices.length && !invoiceId) return null; // Legacy order with no invoice at all.
  const active = invoices.filter(row => row.status !== 'void');
  const [invoice] = active;
  if (active.length !== 1 || (invoiceId && invoice.id !== invoiceId) ||
      !['issued', 'partial'].includes(invoice.status) || invoice.currency !== order.currency ||
      invoice.buyerId !== order.buyerId || invoice.sellerId !== order.sellerId ||
      invoice.total !== order.total) throw paymentReview();
  return invoice;
}

async function matchStatusOnConfirm(tx, payment) {
  if (!Number.isFinite(payment.amount) || payment.amount < 0.01 ||
      Number(payment.amount.toFixed(2)) !== payment.amount) throw paymentReview();
  if (payment.method === 'top_up') {
    if (payment.orderId || payment.invoiceId || !payment.organizationTransactionId) throw paymentReview();
    return 'matched';
  }
  if (!payment.orderId) throw paymentReview();
  // Serialize legacy order-only and invoice-backed decisions on the same order.
  await tx.$executeRaw`SELECT 1 FROM "PurchaseOrder" WHERE id = ${payment.orderId} FOR UPDATE`;
  const order = await tx.purchaseOrder.findUnique({ where: { id: payment.orderId } });
  const invoice = await activePaymentInvoice(tx, order, payment.invoiceId);
  if ((invoice?.id ?? null) !== payment.invoiceId || payment.payerId !== order.buyerId ||
      payment.payeeId !== order.sellerId || payment.currency !== order.currency) throw paymentReview();
  const payments = await tx.payment.findMany({
    where: { id: { not: payment.id }, status: 'confirmed', OR: [{ orderId: order.id }, ...(invoice ? [{ invoiceId: invoice.id }] : [])] },
  });
  if (payments.some(p => p.invoiceId !== payment.invoiceId || p.orderId !== order.id ||
      p.currency !== order.currency || p.payerId !== order.buyerId || p.payeeId !== order.sellerId ||
      !Number.isFinite(p.amount) || p.amount <= 0)) throw paymentReview();
  const received = payments.reduce((sum, p) => sum + p.amount, 0);
  const match = computeMatchStatus(order.total, received, payment.amount);
  if (match !== 'matched' && match !== 'partial') throw paymentReview();
  return match;
}

/**
 * Applies `decision` ('confirm' | 'reject') to a payment for exactly one caller, in one
 * transaction: the payment's invoice is locked first, the payment is read after the lock, it moves
 * only from 'pending' (a conditional update), its balance entry only from PENDING (with
 * `ledgerMeta` merged into the entry's metadata when given), and the invoice is settled from the
 * result. A confirm sets `paidAt` to `at` when the payment has none; `notes` replaces the
 * payment's notes on a reject. Answers true when this call changed the payment, false for a repeat
 * of the decision already made; other outcomes throw (409).
 */
async function decidePayment(paymentId, decision, { notes, ledgerMeta, at = new Date() } = {}) {
  const { status, ledgerStatus } = PAYMENT_DECISIONS[decision];
  return prisma.$transaction(async (tx) => {
    const notFound = () => Object.assign(new Error('Payment not found'), { statusCode: 404 });
    const ref = await tx.payment.findUnique({ where: { id: paymentId }, select: { invoiceId: true } });
    if (!ref) throw notFound();
    if (ref.invoiceId) await lockInvoice(tx, ref.invoiceId);
    const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { invoice: true } });
    if (!payment) throw notFound();
    if (payment.status !== 'pending') return decidedAlready(payment.status, decision);

    const fields = decision === 'confirm'
      ? {
        status,
        matchStatus: await matchStatusOnConfirm(tx, payment),
        paidAt: payment.paidAt || at,
      }
      : { status, matchStatus: 'unmatched', notes: notes || payment.notes };
    const moved = await tx.payment.updateMany({
      where: { id: paymentId, status: 'pending' },
      data: fields,
    });
    if (moved.count !== 1) {
      const now = await tx.payment.findUnique({ where: { id: paymentId }, select: { status: true } });
      return decidedAlready(now ? now.status : null, decision);
    }

    if (payment.organizationTransactionId) {
      let metadata;
      if (ledgerMeta) {
        const row = await tx.organizationTransaction.findUnique({
          where: { id: payment.organizationTransactionId },
        });
        metadata = mergeLedgerMeta(row?.metadata, ledgerMeta);
      }
      await tx.organizationTransaction.updateMany({
        where: { id: payment.organizationTransactionId, status: 'PENDING' },
        data: { status: ledgerStatus, ...(metadata ? { metadata } : {}) },
      });
    }
    if (payment.invoiceId) {
      await refreshInvoiceSettlement(tx, payment.invoiceId);
    }
    return true;
  });
}

/**
 * The payee confirms a payment (decidePayment). Answers { payment, changed }: `changed` is true only
 * for the call that confirmed it. A payment that is already confirmed is answered as it is.
 */
async function confirmPayment(user, paymentId) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
  });
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (payment.status === 'confirmed') {
    return { payment: await getPaymentById(paymentId, user), changed: false };
  }

  if (payment.method === 'top_up') {
    throw Object.assign(new Error('Top-ups are confirmed by DataDance ops'), { statusCode: 403 });
  }
  const canConfirm = payment.payeeId === user.id;
  if (!canConfirm) {
    throw Object.assign(new Error('Only the receiving party can confirm this payment'), { statusCode: 403 });
  }

  const changed = await decidePayment(paymentId, 'confirm');
  return { payment: await getPaymentById(paymentId, user), changed };
}

async function loadOpsPayment(paymentId) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: PAYMENT_INCLUDE,
  });
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  return payment;
}

function mergeLedgerMeta(existing, extra) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  return { ...base, ...extra };
}

/**
 * Ops confirms a payment (decidePayment); the balance entry records who confirmed it and when.
 * Answers { payment, changed }: `changed` is true only for the call that confirmed it.
 */
async function confirmPaymentByOps(paymentId, operator = 'ops') {
  const confirmedAt = new Date();
  const changed = await decidePayment(paymentId, 'confirm', {
    at: confirmedAt,
    ledgerMeta: { confirmedBy: operator, confirmedAt: confirmedAt.toISOString() },
  });
  return { payment: await loadOpsPayment(paymentId), changed };
}

/**
 * Ops rejects a payment (decidePayment); the balance entry records who rejected it and when. A
 * confirmed payment is refused (409 PAYMENT_ALREADY_CONFIRMED), also when a confirmation lands
 * while this call runs; rejecting a rejected payment changes nothing (its notes stay).
 */
async function rejectPaymentByOps(paymentId, notes, operator = 'ops') {
  await decidePayment(paymentId, 'reject', {
    notes,
    ledgerMeta: { rejectedBy: operator, rejectedAt: new Date().toISOString() },
  });
  return loadOpsPayment(paymentId);
}

/** The payee rejects a payment (decidePayment), with the same outcomes as an ops reject. */
async function rejectPayment(user, paymentId, notes) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (payment.payeeId !== user.id) {
    throw Object.assign(new Error('Only the receiving party can reject this payment'), { statusCode: 403 });
  }
  await decidePayment(paymentId, 'reject', { notes });
  return getPaymentById(paymentId, user);
}

async function attachContract(user, orderId, contractFile) {
  const order = await getOrderById(orderId, user);
  const updated = await prisma.purchaseOrder.update({
    where: { id: order.id },
    data: {
      contractFile,
      contractStatus: 'uploaded',
    },
    include: ORDER_INCLUDE,
  });
  return serializeOrder(updated);
}

async function listCounterparties(userId) {
  const users = await prisma.user.findMany({
    where: {
      id: { not: userId },
      OR: [{ isOrganization: true }, { userType: 'organization' }],
    },
    select: {
      id: true,
      name: true,
      email: true,
      legalEntity: { select: { companyName: true, taxId: true } },
    },
    orderBy: { name: 'asc' },
    take: 100,
  });
  return users.map((user) => ({
    id: user.id,
    name: user.legalEntity?.companyName || user.name || user.email,
    email: user.email,
    taxId: user.legalEntity?.taxId || '',
  }));
}

module.exports = {
  ORDER_INCLUDE,
  INVOICE_INCLUDE,
  PAYMENT_INCLUDE,
  nextNumber,
  canAccessRecord,
  findDefaultSellerId,
  createOrderBundle,
  createOrderFromPurchase,
  listOrders,
  getOrderById,
  listInvoices,
  getInvoiceById,
  listPayments,
  getPaymentById,
  recordPayment,
  confirmPayment,
  confirmPaymentByOps,
  rejectPayment,
  rejectPaymentByOps,
  attachContract,
  listCounterparties,
  getOrCreateLegalEntity,
  snapshotParty,
};
