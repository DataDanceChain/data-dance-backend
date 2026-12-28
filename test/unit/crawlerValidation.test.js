const test = require('node:test');
const assert = require('node:assert/strict');
const { CRAWLER_MESSAGES: messages } = require('../../src/constants/messages');
const { validateDataItem } = require('../../src/utils/crawlerValidation');

test('invalid rows and unavailable sources stop before scoring', () => {
  for (const row of [null, 'bad', []]) {
    assert.deepEqual(validateDataItem(row), { errors: [messages.INVALID_PAYLOAD], warnings: [] });
  }
  assert.deepEqual(validateDataItem({ source: ' Discord ' }), {
    errors: ['Discord collection is temporarily unavailable.'],
    warnings: [],
    reason: 'source_unavailable',
  });
});

test('the upload receives a canonical source even if the timeline fails ownership', () => {
  const row = {
    source: ' Twitter ',
    type: 'post',
    payload: { href: 'https://x.com/test/status/1845000000000000001', title: 'Test' },
    metadata: { sourceUrl: 'https://x.com/home' },
  };
  const result = validateDataItem(row);
  assert.equal(row.source, 'x');
  assert.deepEqual(result.errors, [messages.SOCIAL_NOT_OWN_POST]);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.quality.details.hasOfficialId, true);
});

test('Amazon formatting advice remains separate from ownership errors', () => {
  const result = validateDataItem({
    source: 'amazon',
    type: 'order',
    payload: { orderId: 'legacy', title: 'T', price: '7.00' },
  });
  assert.deepEqual(result.errors, [messages.OWN_RECORD_REQUIRED]);
  assert.deepEqual(result.warnings, [
    messages.AMAZON_ORDER_FORMAT_WARNING,
    messages.SUGGEST_CURRENCY,
    messages.SUGGEST_SOURCE_URL,
    messages.LOW_QUALITY_SCORE(40),
  ]);
  assert.equal(result.quality.score, 40);
});
