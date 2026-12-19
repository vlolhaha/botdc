/**
 * Huy hiệu / cosmetic cho user.
 *
 * Nguồn dữ liệu (server là nguồn sự thật, client chỉ hiển thị):
 * - Tổng nạp: card2k_orders status=success (declared_value, fallback amount)
 *   cộng card2k_deposits status=success (paid_amount). Đơn pending/failed không tính.
 * - Top 1 coin: bảng user_coins (db.getTopCoins(1)).
 * - Top 1 vượt link: BXH vượt link tổng (db.getAllTimeLinkLeaderboard(1)).
 * - Admin: CHỈ ADMIN_DISCORD_ID env, không tính admin cấp bằng /op.
 *
 * Mỗi user chỉ có 1 badge hiển thị; ưu tiên: admin > coin_top1 > link_top1 > topup.
 * Badge trả về chỉ có metadata (type/tier/color/label/crown), KHÔNG chứa số tiền.
 */
const db = require('./database');

const CACHE_TTL_MS = 60 * 1000;
const badgeCache = new Map();
const globalCache = { at: 0, topCoin: '', topLink: '', topDepositor: '' };

/** Thang nạp (VND) -> tier/màu, tăng dần độ "quý": đồng -> bạc -> vàng -> ngọc -> ruby -> kim cương. */
const TOPUP_TIERS = Object.freeze([
    { min: 10000000, tier: 'diamond', color: '#7fe7ff', label: 'Kim cương' },
    { min: 5000000, tier: 'ruby', color: '#e0115f', label: 'Hồng ngọc' },
    { min: 1000000, tier: 'jade', color: '#2ecc71', label: 'Ngọc lục bảo' },
    { min: 500000, tier: 'gold', color: '#ffc107', label: 'Vàng' },
    { min: 100000, tier: 'silver', color: '#c0c0c0', label: 'Bạc' },
    { min: 10000, tier: 'bronze', color: '#b87333', label: 'Đồng' },
]);

function tierForTotal(total) {
    const value = Math.max(0, Number(total) || 0);
    return TOPUP_TIERS.find(item => value >= item.min) || null;
}

/**
 * Chọn 1 badge từ các tín hiệu đã xác định.
 * Ưu tiên khi trùng: admin > coin_top1 > link_top1 > topup.
 */
function pickBadge(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    if (data.isEnvAdmin) return { type: 'admin', tier: 'env', color: '#ffc107', label: 'Admin', crown: true };
    if (data.isTopCoin) return { type: 'coin_top1', tier: 'top1', color: '#ffd700', label: 'Top 1 coin', crown: true };
    if (data.isTopLink) return { type: 'link_top1', tier: 'top1', color: '#ffc107', label: 'Top 1 vượt link', crown: true };
    const tier = tierForTotal(data.topupTotal);
    if (!tier) return null;
    return {
        type: 'topup',
        tier: tier.tier,
        color: tier.color,
        label: data.isTopDepositor ? `Top nạp · ${tier.label}` : tier.label,
        crown: !!data.isTopDepositor,
    };
}

function envAdminIds() {
    return String(process.env.ADMIN_DISCORD_ID || '').split(',').map(s => s.trim()).filter(Boolean);
}

/** Key số dư giống web.js/marketplace: Discord ID nếu có, fallback web_<id>. */
function identityKey(user) {
    if (!user) return '';
    return user.discord_id ? String(user.discord_id) : `web_${user.id}`;
}

async function totalTopupForKey(key) {
    if (!key) return 0;
    const [orders, deposits] = await Promise.all([
        db.listCardOrders({ user_key: String(key) }, 5000).catch(() => []),
        db.listCardDeposits({ user_key: String(key) }, 5000).catch(() => []),
    ]);
    let total = 0;
    for (const row of orders || []) {
        if (String(row.status) !== 'success') continue;
        total += Number(row.declared_value) || Number(row.amount) || 0;
    }
    for (const row of deposits || []) {
        if (String(row.status) !== 'success') continue;
        total += Number(row.paid_amount) || 0;
    }
    return total;
}

/** Top 1 coin/link + người nạp nhiều nhất, cache 60s vì phải quét nhiều bảng. */
async function globalFacts() {
    if (Date.now() - globalCache.at < CACHE_TTL_MS) return globalCache;
    const [coins, links, cards, banks] = await Promise.all([
        db.getTopCoins(1).catch(() => []),
        db.getAllTimeLinkLeaderboard(1).catch(() => []),
        db.getTopTopups('card', 100).catch(() => []),
        db.getTopTopups('bank', 100).catch(() => []),
    ]);
    const sums = new Map();
    for (const row of [...(cards || []), ...(banks || [])]) {
        const key = String(row.user_id || '');
        if (!key) continue;
        sums.set(key, (sums.get(key) || 0) + (Number(row.value) || 0));
    }
    let topDepositor = '';
    let topValue = 0;
    for (const [key, value] of sums) if (value > topValue) { topDepositor = key; topValue = value; }
    globalCache.at = Date.now();
    globalCache.topCoin = coins[0] ? String(coins[0].user_id) : '';
    globalCache.topLink = links[0] ? String(links[0].user_id) : '';
    globalCache.topDepositor = topDepositor;
    return globalCache;
}

async function computeBadge(user, key) {
    if (!user) return null;
    const facts = await globalFacts();
    const isEnvAdmin = !!(user.discord_id && envAdminIds().includes(String(user.discord_id)));
    const isTopCoin = !!key && !!facts.topCoin && String(facts.topCoin) === String(key);
    const isTopLink = !!key && !!facts.topLink && String(facts.topLink) === String(key);
    // Chỉ cần tính tổng nạp khi chưa có badge ưu tiên cao hơn.
    const topupTotal = isEnvAdmin || isTopCoin || isTopLink ? 0 : await totalTopupForKey(key);
    const isTopDepositor = !!key && !!facts.topDepositor && String(facts.topDepositor) === String(key);
    return pickBadge({ isEnvAdmin, isTopCoin, isTopLink, topupTotal, isTopDepositor });
}

/** Badge của user; cache 60s theo danh tính để không quét bảng nạp mỗi request. */
async function badgeFor(user) {
    const key = identityKey(user);
    if (!key) return null;
    const cached = badgeCache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.badge;
    const badge = await computeBadge(user, key);
    badgeCache.set(key, { at: Date.now(), badge });
    // Map cache không phình mãi: dọn entry hết TTL khi vượt ngưỡng.
    if (badgeCache.size > 2000) {
        for (const [cacheKey, entry] of badgeCache) if (Date.now() - entry.at >= CACHE_TTL_MS) badgeCache.delete(cacheKey);
    }
    return badge;
}

/** Xoá cache (test hoặc sau khi admin đổi dữ liệu).
 * Không dọn tự động: mỗi entry chỉ vài chục byte và tự hết hạn theo TTL. */
function resetCache() {
    badgeCache.clear();
    globalCache.at = 0;
    globalCache.topCoin = '';
    globalCache.topLink = '';
    globalCache.topDepositor = '';
}

module.exports = {
    CACHE_TTL_MS,
    TOPUP_TIERS,
    tierForTotal,
    pickBadge,
    identityKey,
    envAdminIds,
    totalTopupForKey,
    badgeFor,
    _resetCache: resetCache,
};
