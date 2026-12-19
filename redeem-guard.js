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
 * PROVIDER CHECK: link-providers.js chỉ có API TẠO link ngắn, KHÔNG provider nào
 * có API trạng thái/hoàn thành -> hiện dùng heuristic (providerCompletionState
 * giữ chỗ để nối postback/status sau này). Tham khảo kingdev.shop/hanaminikata.com:
 * mô hình chung là session gắn browser + kiểm tra trạng thái phía server; không
 * copy code obfuscated, chỉ dùng ý tưởng.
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
/** Trình duyệt: chỉ Chrome thuần không bị cộng điểm; còn lại +15 (không chặn cứng). */
function browserTier(userAgent, userAgentData = null) {
    const ua = String(userAgent || '');
    const brands = userAgentData && Array.isArray(userAgentData.brands)
        ? userAgentData.brands.map(b => String(b && b.brand || '')).join(' ')
        : '';
    if (brands) {
        // Chromium hợp lệ; Edge/Opera/Brave/Vivaldi/Samsung là brand khác -> +15.
        const plainChromium = /Chromium/i.test(brands) && !/Edge|Opera|Brave|Vivaldi|Samsung/i.test(brands);
        return plainChromium
            ? { tier: userAgentData.mobile ? 'chromium-mobile' : 'chromium', score: 0 }
            : { tier: 'other', score: 15 };
    }
    if (!ua) return { tier: 'unknown', score: 0 };
    const isPlainChrome = /Chrome\//.test(ua) && !/(Edg|OPR|Brave|CocCoc|Vivaldi|SamsungBrowser)\//.test(ua);
    if (isPlainChrome) return { tier: 'chrome', score: 0 };
    return { tier: 'other', score: 15 };
}

/**
 * Chấm điểm dấu hiệu extension/userscript can thiệp trang redeem.
 * Hàm thuần: nhận dữ liệu client thu thập (không tự đọc DOM) để test dễ.
 * Tín hiệu mạnh +30, yếu +10.
 */
function extensionSignals(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    const reasons = [];
    let score = 0;
    const count = value => (Array.isArray(value) ? value.length : Number(value) || (value === true ? 1 : 0));
    const strong = [
        ['tampermonkey', 'tampermonkey'],
        ['violentmonkey', 'violentmonkey'],
        ['chromeRuntime', 'chrome_runtime'],
        ['injectedScripts', 'injected_scripts'],
        ['earlyMutation', 'early_mutation'],
    ];
    for (const [key, reason] of strong) {
        if (count(data[key]) > 0) { score += 30; reasons.push(reason); }
    }
    const weak = [['injectedIframes', 'injected_iframes'], ['injectedStyles', 'injected_styles'], ['weirdDomAttrs', 'weird_dom_attrs']];
    for (const [key, reason] of weak) {
        if (count(data[key]) > 0) { score += 10; reasons.push(reason); }
    }
    return { score, reasons };
}

/**
 * Trạng thái hoàn thành link theo provider: 'completed' | 'pending' | 'unknown'.
 * Hiện KHÔNG provider nào có API check (chỉ có API tạo link) nên caller truyền
 * null -> 'unknown' và dùng heuristic. Giữ hàm thuần để nối status/postback sau.
 */
function providerCompletionState(provider, apiResult) {
    if (apiResult == null) return 'unknown';
    if (apiResult.completed === true) return 'completed';
    if (apiResult.completed === false) return 'pending';
    const text = String(apiResult.state || apiResult.status || '').toLowerCase();
    if (['completed', 'success', 'done', 'approved'].includes(text)) return 'completed';
    if (['pending', 'waiting', 'not_completed', 'incomplete'].includes(text)) return 'pending';
    return 'unknown';
}

/** Provider báo CHƯA hoàn thành mà user đã tới trang claim => bypass. */
function providerRejectsClaim(state) {
    return state === 'pending';
}

/**
 * Chấm điểm tín hiệu client thu thập ở trang /redeem (boolean/enum, không nội dung
 * nhạy cảm). Cộng dồn vào scoreRedeem; không tín hiệu đơn lẻ nào đủ chặn (trừ khi
 * cộng dồn vượt ngưỡng).
 */
function scoreClientSignals(signals = {}) {
    const s = signals && typeof signals === 'object' ? signals : {};
    const reasons = [];
    let score = 0;
    const add = (condition, points, reason) => { if (condition) { score += points; reasons.push(reason); } };
    // Userscript / extension
    add(s.tampermonkey || s.violentmonkey || s.gmGlobals, 30, 'userscript_globals');
    add(s.chromeRuntimeInPage, 25, 'chrome_runtime');
    add(Number(s.weirdGlobals) > 0, 10, 'weird_globals');
    add(Number(s.injectedScripts) > 0, 20, 'injected_scripts');
    add(Number(s.injectedIframes) > 0, 10, 'injected_iframes');
    add(Number(s.injectedStyles) > 0, 5, 'injected_styles');
    add(Number(s.weirdAttrs) > 0, 5, 'weird_attrs');
    add(s.mutationAfterLoad, 10, 'mutation_after_load');
    add(s.currentScriptAnomaly, 10, 'current_script');
    // Automation / headless
    add(s.webdriver, 25, 'webdriver');
    add(s.noChromeObject, 15, 'no_chrome');
    add(s.chromeAppAnomaly, 10, 'chrome_app');
    add(s.emptyPlugins, 5, 'empty_plugins');
    add(s.uaMismatch, 15, 'ua_mismatch');
    add(s.oddViewport, 10, 'odd_viewport');
    // API quan trọng bị override
    add(s.apiOverridden, 20, 'api_overridden');
    return { score, reasons };
}

function scoreRedeem({
    elapsedMs = 0,
    referrer = '',
    provider = '',
    visible = true,
    interacted = true,
    deviceClaimsLastHour = 0,
    userAgent = '',
    userAgentData = null,
    extension = null,
    deviceChurn = 0,
    clientSignals = null,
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
    const browser = browserTier(userAgent, userAgentData);
    if (browser.score) { score += browser.score; reasons.push(`browser_${browser.tier}`); }
    const ext = extensionSignals(extension || {});
    if (ext.score) { score += ext.score; reasons.push(...ext.reasons); }
    // Cùng IP mà đổi device id liên tục là dấu hiệu giả lập.
    if (Number(deviceChurn) >= 3) { score += 20; reasons.push('device_churn'); }
    const client = scoreClientSignals(clientSignals || {});
    if (client.score) { score += client.score; reasons.push(...client.reasons); }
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
    browserTier,
    extensionSignals,
    scoreClientSignals,
    providerCompletionState,
    providerRejectsClaim,
    scoreRedeem,
    deviceHourKey,
    deviceClaimsLastHour,
    recordDeviceClaim,
};
