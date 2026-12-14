'use strict';

// Keep order-level identity, review and scoring unchanged. Optional item metadata
// travels only in the existing payload, never as separate rewardable records.
const shops = new Set(['amazon','shein','adidas']);
const text = (value, max) => typeof value === 'string' && value.length <= max &&
  value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
const money = value => typeof value === 'string' && /^(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/.test(value);
const currency = value => typeof value === 'string' && /^[A-Z]{3}$/.test(value);
const quantity = value => Number.isInteger(value) && value >= 1 && value <= 9999;
const status = value => text(value,80) && /^(processing|completed|delivered|shipped|in transit|paid|unpaid|pending|confirmed|cancelled|canceled|refunded|returned|处理中|已完成|已发货|已付款|已签收|已取消|已退款)$/i.test(value);
const allowed = new Set(['title','quantity','unitPrice','currency']);
function validLine(line) {
  return line && typeof line === 'object' && text(line.title,512) &&
    Object.keys(line).every(k => allowed.has(k)) &&
    (line.quantity === undefined || quantity(line.quantity)) &&
    (line.unitPrice === undefined || money(line.unitPrice)) &&
    (line.currency === undefined || currency(line.currency));
}
const lines = value => Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(validLine);

function validOrderFields(source, p) {
  if (!shops.has(source)) return true;
  // Legacy payloads sometimes contain a free-form currency label.
  if (p.lineItems === undefined && p.orderTotal === undefined) return true;
  return (p.lineItems === undefined || lines(p.lineItems)) &&
    (p.orderTotal === undefined || money(p.orderTotal)) &&
    (p.currency === undefined || currency(p.currency)) &&
    (p.orderStatus === undefined || status(p.orderStatus));
}

const fields = {
  orderId: p => text(p.orderId || p.orderid,256),
  title: p => text(p.productTitle || p.title,4096),
  date: p => text(p.orderDate || p.date,100) && /\d/.test(p.orderDate || p.date),
  currency: p => currency(p.currency),
  orderTotal: p => money(p.orderTotal),
  orderStatus: p => status(p.orderStatus),
  lineItems: p => lines(p.lineItems),
  quantities: p => lines(p.lineItems) && p.lineItems.every(l => quantity(l.quantity)),
  unitPrices: p => lines(p.lineItems) && p.lineItems.every(l => money(l.unitPrice))
};
const fieldNames = Object.keys(fields);

function qualityCounts(source,rows) {
  if (!shops.has(source)) return undefined;
  const missing = Object.fromEntries(fieldNames.map(k => [k,0]));
  let orders = 0;
  for (const row of rows) {
    if (!row?.payload || typeof row.payload !== 'object' || Array.isArray(row.payload)) continue;
    orders++;
    for (const key of fieldNames) if (!fields[key](row.payload)) missing[key]++;
  }
  return orders ? {orders,missing} : undefined;
}

module.exports = { validOrderFields, qualityCounts, fieldNames, shops };
