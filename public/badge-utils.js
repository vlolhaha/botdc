/**
 * Helper thuần cho huy hiệu (dùng chung web + test node).
 *
 * Chỉ chuẩn hoá loại/tier và trả class CSS an toàn - không đụng DOM. Nhờ vậy
 * `userBadgeHtml()` và nền khung chat không bao giờ nhận class lạ từ payload
 * (badge.type do server trả, nhưng client vẫn phải kiểm tra như dữ liệu ngoài).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BadgeUtils = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const TYPES = ['admin', 'coin_top1', 'link_top1', 'topup'];
  const TOPUP_TIERS = ['bronze', 'silver', 'gold', 'jade', 'ruby', 'diamond'];
  const CHAT_BG = {
    admin: 'chat-bg-admin',
    coin_top1: 'chat-bg-coin',
    link_top1: 'chat-bg-link',
    topup: 'chat-bg-topup',
  };

  /** Chỉ giữ ký tự an toàn cho tên class và phải nằm trong allowlist. */
  function token(value, allowed) {
    const v = String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return allowed.includes(v) ? v : '';
  }

  function badgeType(badge) {
    return token(badge && badge.type, TYPES);
  }

  function badgeTier(badge) {
    return badge && badge.type === 'topup' ? token(badge.tier, TOPUP_TIERS) : '';
  }

  function badgeClass(badge) {
    const type = badgeType(badge);
    if (!type) return '';
    const tier = badgeTier(badge);
    return `user-badge-${type}${tier ? ` user-badge-tier-${tier}` : ''}`;
  }

  function chatClasses(badge) {
    const type = badgeType(badge);
    if (!type) return [];
    const tier = badgeTier(badge);
    return tier ? [CHAT_BG[type], `chat-tier-${tier}`] : [CHAT_BG[type]];
  }

  /** Màu chỉ nhận hex hợp lệ để không bơm được giá trị CSS khác. */
  function safeColor(value) {
    const text = String(value == null ? '' : value).trim();
    return /^#[0-9a-f]{3,8}$/i.test(text) ? text : '';
  }

  return { TYPES, TOPUP_TIERS, badgeType, badgeTier, badgeClass, chatClasses, safeColor };
});
