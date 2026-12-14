const { describeOpsAdjustment } = require('./opsAdjustment');

// Public Wallet vocabulary. Never return an arbitrary source, note or ledger reference.
const sources = new Set([
  'crawler', 'TASK_CLAIM', 'upline_reward', 'REGISTRATION', 'CHRISTMAS_WELCOME_BONUS',
  'REFERRAL_DIRECT', 'REFERRAL_CLAIM', 'REFERRAL_LEVEL_2', 'REFERRAL_LEVEL_3', 'REFERRAL_LEVEL_4',
  'CRAWLER_SUMMER_TRAVEL_BONUS', 'REFERRAL_CAMPAIGN_SUMMER_TRAVEL_INVITER',
  'REFERRAL_CAMPAIGN_SUMMER_TRAVEL_INVITEE', 'REFERRAL_CAMPAIGN_MOTHERS_DAY_INVITER',
  'REFERRAL_CAMPAIGN_MOTHERS_DAY_INVITEE', 'BADGE_CLAIM', 'CAMPAIGN_CONNECT_BOOST',
  'CAMPAIGN_REFERRAL_BOOST', 'CAMPAIGN_FIRST_ACTION', 'CAMPAIGN_RAFFLE', 'CAMPAIGN_CALENDAR',
  'CAMPAIGN_WHEEL', 'OPS_ADJUSTMENT', 'MANUAL_ADJUSTMENT', 'REWARD_REDEMPTION',
]);

// Existing clients classify tasks by sourceId. Return a constant category token only.
function category(source, sourceId) {
  if (source !== 'TASK_CLAIM' && source !== 'upline_reward') return null;
  const key = (sourceId || '').toLowerCase();
  if (key.startsWith('new-user-') || key.includes('welcome')) return 'welcome';
  if (key.startsWith('daily-')) return 'daily-task';
  if (key.startsWith('referral-2')) return 'referral-2';
  if (key.startsWith('referral-3')) return 'referral-3';
  if (key.startsWith('referral-')) return 'referral-1';
  if (/^(amazon|airbnb|booking|luma)-/.test(key) || key === 'data_upload') return 'data_upload';
  return /summer|christmas|campaign/.test(key) ? 'campaign' : null;
}

function adjustmentReason(amount, sourceId) {
  if (!(amount < 0) || !/^ops-manual-\d+(?:__.+?__|-[a-z0-9-]+__.+$)/i.test(sourceId)) return 'ADJUSTMENT';
  const label = describeOpsAdjustment(sourceId).note.trim().toLowerCase();
  if (['redemption', '兑换', '兌換', '积分兑换', '積分兌換'].includes(label)) return 'REDEMPTION';
  if (['invalid points', '无效积分', '無效積分'].includes(label)) return 'INVALID_POINTS';
  return 'ADJUSTMENT';
}

function walletPoint({ id, amount, createdAt, source, sourceId }) {
  const item = {
    id, amount, createdAt,
    source: sources.has(source) ? source : 'OTHER',
    sourceId: category(source, sourceId),
  };
  if (source === 'OPS_ADJUSTMENT') item.displayReason = adjustmentReason(amount, sourceId);
  if (source === 'REWARD_REDEMPTION') item.displayReason = 'REDEMPTION';
  return item;
}

module.exports = { walletPoint };
