const { CRAWLER_MESSAGES } = require('../constants/messages');
const {
  crawlerSourceUnavailableReason,
  isAcceptedCrawlerSource,
  isCatalogCrawlerSource,
  isSocialCrawlerSource,
  normalizeCrawlerSource,
} = require('../constants/crawlerSources');
const {
  calculateDataQuality,
  hasRecordIdentity,
  isOwnPublishedRecord,
  isClientSmoothedRecord,
} = require('./crawlerRecordIdentity');
const { validOrderFields } = require('./connectOrderFields');
const { isOwnAccountRecord } = require('./ownOrderRecord');

// Upload processing consumes the canonical source written back to the input row.
function validateDataItem(item) {
  const errors = [];
  const warnings = [];

  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { errors: [CRAWLER_MESSAGES.INVALID_PAYLOAD], warnings };
  }

  const unavailable = crawlerSourceUnavailableReason(item.source);
  if (unavailable) {
    return { errors: [unavailable], warnings, reason: 'source_unavailable' };
  }

  if (item.source) {
    item.source = normalizeCrawlerSource(item.source);
  }

  // Basic validation
  if (!item.source || !isAcceptedCrawlerSource(item.source)) {
    errors.push(CRAWLER_MESSAGES.INVALID_SOURCE);
  }

  if (!item.type) {
    errors.push(CRAWLER_MESSAGES.INVALID_TYPE);
  }

  if (!item.payload || typeof item.payload !== 'object') {
    errors.push(CRAWLER_MESSAGES.INVALID_PAYLOAD);
  }

  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};

  if (!validOrderFields(item.source, payload)) errors.push(CRAWLER_MESSAGES.INVALID_PAYLOAD);

  // Amazon-specific validation
  if (item.source === 'amazon') {
    // orderid is now a required field
    if (!payload.orderid && !payload.orderId) {
      errors.push(CRAWLER_MESSAGES.AMAZON_ORDERID_REQUIRED);
    }

    // Validate orderid format (Amazon order ID format: 123-1234567-1234567)
    const orderid = payload.orderid || payload.orderId;
    if (orderid && !/^\d{3}-\d{7}-\d{7}$/.test(orderid)) {
      warnings.push(CRAWLER_MESSAGES.AMAZON_ORDER_FORMAT_WARNING);
    }

    if (item.type === 'order' || item.type === 'product') {
      if (!payload.title) {
        warnings.push(CRAWLER_MESSAGES.SUGGEST_TITLE);
      }
      if (!payload.price) {
        warnings.push(CRAWLER_MESSAGES.SUGGEST_PRICE);
      }
      if (payload.price && !payload.currency) {
        warnings.push(CRAWLER_MESSAGES.SUGGEST_CURRENCY);
      }
    }
  } else if (isCatalogCrawlerSource(item.source) && !hasRecordIdentity(item.source, payload)) {
    // Client Earn upload already dropped dirty rows; accept title-only catalog shapes.
    errors.push(CRAWLER_MESSAGES.CONNECT_IDENTITY_REQUIRED);
  }

  // Social points are for posts this signed-in account published. A home
  // timeline, a channel, or another person's permalink is not that record.
  if (isSocialCrawlerSource(item.source) && !isOwnPublishedRecord(item.source, payload, item.metadata)) {
    errors.push(CRAWLER_MESSAGES.SOCIAL_NOT_OWN_POST);
  }

  // Shop, travel, and life points are for this account's own records.
  // A priced product card from a public page is not one of those records.
  if (!isOwnAccountRecord(item)) {
    errors.push(CRAWLER_MESSAGES.OWN_RECORD_REQUIRED);
  }

  // Luma-specific validation
  if (item.source === 'luma') {
    if (!payload.eventId && !payload.taskId && !payload.id) {
      warnings.push(CRAWLER_MESSAGES.SUGGEST_LUMA_ID);
    }

    if (!payload.title) {
      warnings.push(CRAWLER_MESSAGES.SUGGEST_TITLE);
    }
  }

  // Metadata validation
  if (!item.metadata || !item.metadata.sourceUrl) {
    warnings.push(CRAWLER_MESSAGES.SUGGEST_SOURCE_URL);
  }

  // Calculate quality score. Client-smoothed shop rows are not Amazon HTML —
  // do not warn for missing Amazon-only fields once a title or order id exists.
  const quality = calculateDataQuality(item);
  if (quality.score < 50 && !(isClientSmoothedRecord(item) && quality.details.hasOfficialId)) {
    warnings.push(CRAWLER_MESSAGES.LOW_QUALITY_SCORE(quality.score));
  }

  return { errors, warnings, quality };
}

module.exports = { validateDataItem };
