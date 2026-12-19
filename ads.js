/**
 * Quảng cáo web (HilltopAds) + thưởng +10% coin.
 *
 * - User mặc định xem ads. Tắt là VĨNH VIỄN: KV `ads_opt_out:<web user id>` = 'true';
 *   module/API không có đường bật lại.
 * - Thưởng +10% cho thưởng vượt link và claim daily khi CHƯA tắt ads.
 *   Làm tròn LÊN: bonus = ceil(reward * 10 / 100) (reward > 0).
 * - Nội dung ad do admin dán vào KV `ads_html`; mặc định là placeholder.
 *
 * LƯU Ý: bonus +10% chỉ dựa vào cờ opt-out ở server, còn việc "ads có thật sự hiển thị"
 * do client quyết định (overlay anti-adblock). Đây là đòn bẩy UI/nudge, không phải
 * bằng chứng chống adblock tuyệt đối - người cố tình sửa client vẫn qua được.
 */
const db = require('./database');

const ADS_HTML_KV = 'ads_html';
/** Provider thường trả LINK; admin nhập link ở đây và web render bằng iframe. */
const ADS_URL_KV = 'ads_url';
const OPT_OUT_PREFIX = 'ads_opt_out:';
const BONUS_RATE = 10; // phần trăm
const DEFAULT_ADS_HTML = '<div class="ad-placeholder">Ad slot - HilltopAds</div>';
const MAX_ADS_HTML = 20000;

/** Bonus ads cho 1 khoản thưởng; làm tròn lên, 0 nếu đã tắt ads. */
function adsBonus(amount, optedOut = false) {
    const base = Math.max(0, Math.floor(Number(amount) || 0));
    if (optedOut || base <= 0) return { base, bonus: 0, total: base };
    const bonus = Math.ceil((base * BONUS_RATE) / 100);
    return { base, bonus, total: base + bonus };
}

async function isOptedOut(userId) {
    const id = String(userId || '').trim();
    if (!id) return false;
    try { return String(await db.getKv(OPT_OUT_PREFIX + id)) === 'true'; }
    catch (e) { return false; }
}

/** Tắt ads vĩnh viễn; gọi lại nhiều lần vẫn true (không có bật lại). */
async function optOut(userId) {
    const id = String(userId || '').trim();
    if (!id) throw new Error('Thiếu user id.');
    await db.setKv(OPT_OUT_PREFIX + id, 'true');
    return true;
}

/** Bonus cho 1 khoản thưởng của web user. */
async function bonusForUser(userId, amount) {
    const optedOut = await isOptedOut(userId);
    return { ...adsBonus(amount, optedOut), optedOut };
}

/**
 * Bonus cho Discord ID hoặc balance key `web_<id>` (user web-only): tra web user
 * đã liên kết để dùng chung trạng thái opt-out. Trước đây key `web_<id>` bị coi
 * là Discord ID nên user web-only tắt ads vẫn nhận bonus.
 */
async function bonusForDiscord(discordId, amount) {
    const raw = String(discordId || '').trim();
    let webUserId = '';
    if (raw.startsWith('web_')) {
        webUserId = raw.slice(4);
    } else {
        let webUser = null;
        try { webUser = await db.getWebUserByDiscordId(raw); } catch (e) { webUser = null; }
        webUserId = webUser ? String(webUser.id) : '';
    }
    const optedOut = webUserId ? await isOptedOut(webUserId) : false;
    return { ...adsBonus(amount, optedOut), optedOut, webUserId: webUserId || null };
}

async function getAdsHtml() {
    try {
        const stored = String((await db.getKv(ADS_HTML_KV)) || '').trim();
        return stored || DEFAULT_ADS_HTML;
    } catch (e) {
        return DEFAULT_ADS_HTML;
    }
}

async function setAdsHtml(html) {
    const text = String(html == null ? '' : html).trim();
    await db.setKv(ADS_HTML_KV, text.slice(0, MAX_ADS_HTML));
    return getAdsHtml();
}

/**
 * Chuẩn hoá link quảng cáo: chỉ nhận http(s).
 * Trả '' nếu rỗng, null nếu không hợp lệ (để caller báo lỗi).
 */
function normalizeAdsUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch (e) { /* không phải URL */ }
    return null;
}

async function getAdsUrl() {
    try { return normalizeAdsUrl(await db.getKv(ADS_URL_KV)) || ''; }
    catch (e) { return ''; }
}

async function setAdsUrl(value) {
    const normalized = normalizeAdsUrl(value);
    if (normalized === null) throw new Error('Link quảng cáo phải là URL http(s) hợp lệ.');
    await db.setKv(ADS_URL_KV, normalized);
    return normalized;
}

/**
 * Cấu hình công khai: luôn có cả url và html.
 * Quy ước: client ưu tiên url (iframe); html chỉ dùng khi url rỗng.
 */
async function getAdsConfig() {
    const [url, html] = await Promise.all([getAdsUrl(), getAdsHtml()]);
    return { url, html };
}

module.exports = {
    ADS_HTML_KV,
    ADS_URL_KV,
    normalizeAdsUrl,
    getAdsUrl,
    setAdsUrl,
    getAdsConfig,
    OPT_OUT_PREFIX,
    BONUS_RATE,
    DEFAULT_ADS_HTML,
    MAX_ADS_HTML,
    adsBonus,
    isOptedOut,
    optOut,
    bonusForUser,
    bonusForDiscord,
    getAdsHtml,
    setAdsHtml,
};
