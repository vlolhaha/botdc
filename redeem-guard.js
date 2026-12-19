/**
 * Anti-bypass cho nhiệm vụ vượt link.
 *
 * Bypass service vẫn tạo được session hợp lệ, nên chấm điểm dấu hiệu bất thường
 * thay vì hard-block:
 * - elapsed từ lúc tạo link tới lúc claim quá ngắn (mặc định 12s, REDEEM_MIN_ELAPSED_MS).
 * - referrer trang /redeem rỗng hoặc không thuộc domain provider
 *   (privacy có thể strip referrer nên chỉ cộng điểm, không chặn ngay).
 * - tab không visible / không có tương tác.
 * - quá nhiều claim/giờ trên cùng device (REDEEM_MAX_PER_HOUR, mặc định 10).
 * Từ chối khi điểm >= 60 hoặc vượt hạn mức device.
 *
 * GIỚI HẠN: bypass chạy trình duyệt thật vẫn có thể qua; cách bền vững nhất là
 * postback từ provider nếu họ hỗ trợ.
 */
const db = require('./database');

const MIN_ELAPSED_MS = Number(process.env.REDEEM_MIN_ELAPSED_MS) || 12000;
const MAX_PER_DEVICE_HOUR = Number(process.env.REDEEM_MAX_PER_HOUR) || 10;
const REJECT_SCORE = 60;

const PROVIDER_DOMAINS = Object.freeze({
    link4m: ['link4m.com', 'link4m.net'],
    layma: ['layma.net'],
    bbmkts: ['bbmkts.com'],
    ouo: ['ouo.io', 'ouo.press'],
    '2ktraffic': ['2ktraffic.com'],
});

function hostOf(value) {
    try { return new URL(String(value)).hostname.toLowerCase(); }
    catch (e) { return ''; }
}

/** Referrer có thuộc domain provider không (rỗng = không). */
function referrerMatchesProvider(referrer, provider) {
    const host = hostOf(referrer);
    if (!host) return false;
    const domains = PROVIDER_DOMAINS[String(provider || '').toLowerCase()] || [];
    return domains.some(domain => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Chấm điểm 1 lần claim. Trả { score, reasons, reject }.
 * reject khi >= 60 điểm hoặc vượt hạn mức device/giờ.
 */
function scoreRedeem({
    elapsedMs = 0,
    referrer = '',
    provider = '',
    visible = true,
    interacted = true,
    deviceClaimsLastHour = 0,
} = {}) {
    const reasons = [];
    let score = 0;
    if (!(Number(elapsedMs) >= MIN_ELAPSED_MS)) { score += 40; reasons.push('too_fast'); }
    if (!referrer) { score += 20; reasons.push('no_referrer'); }
    else if (!referrerMatchesProvider(referrer, provider)) { score += 20; reasons.push('bad_referrer'); }
    if (visible === false) { score += 20; reasons.push('hidden_tab'); }
    if (interacted === false) { score += 20; reasons.push('no_interaction'); }
    const rate = Number(deviceClaimsLastHour) || 0;
    if (rate >= MAX_PER_DEVICE_HOUR) { score += 30; reasons.push('device_rate'); }
    return {
        score,
        reasons,
        reject: score >= REJECT_SCORE || rate >= MAX_PER_DEVICE_HOUR,
    };
}

/** Key đếm claim theo device + giờ (giờ VN). */
function deviceHourKey(deviceId, now = Date.now()) {
    const vn = new Date(now + 7 * 3600 * 1000).toISOString().slice(0, 13);
    return `redeem_device:${String(deviceId || 'unknown').slice(0, 80)}:${vn}`;
}

async function deviceClaimsLastHour(deviceId, now = Date.now()) {
    try { return Number(await db.getKv(deviceHourKey(deviceId, now))) || 0; }
    catch (e) { return 0; }
}

async function recordDeviceClaim(deviceId, now = Date.now()) {
    const key = deviceHourKey(deviceId, now);
    const next = (await deviceClaimsLastHour(deviceId, now)) + 1;
    try { await db.setKv(key, String(next)); } catch (e) { /* rate limit best-effort */ }
    return next;
}

module.exports = {
    MIN_ELAPSED_MS,
    MAX_PER_DEVICE_HOUR,
    REJECT_SCORE,
    PROVIDER_DOMAINS,
    referrerMatchesProvider,
    scoreRedeem,
    deviceHourKey,
    deviceClaimsLastHour,
    recordDeviceClaim,
};
