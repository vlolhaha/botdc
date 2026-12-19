/**
 * Anti-bypass cho nhiệm vụ vượt link.
 *
 * Bypass service vẫn tạo được session hợp lệ, nên chấm điểm dấu hiệu bất thường
 * thay vì tin mỗi việc "đã tới trang claim":
 * - elapsed từ lúc tạo link tới lúc claim quá ngắn (mặc định 12s, REDEEM_MIN_ELAPSED_MS).
 * - referrer trang /redeem rỗng hoặc không thuộc domain provider.
 * - tab không visible / không có tương tác.
 * - quá nhiều claim/giờ trên cùng device (REDEEM_MAX_PER_HOUR, mặc định 10).
 *
 * ===== THIẾT KẾ: HARD / SOFT + STRIKE =====
 * - HARD (chặn ngay, không phụ thuộc điểm):
 *     webdriver, API trình duyệt bị override, Tampermonkey/Violentmonkey ĐI KÈM
 *     chrome.runtime, headless chắc chắn (UA HeadlessChrome, artifact CDP,
 *     hoặc >= 3 tín hiệu headless yếu), incognito/private chắc chắn
 *     (localStorage/sessionStorage ghi lỗi, IndexedDB mở lỗi, quota quá nhỏ),
 *     vượt hạn mức claim/giờ của thiết bị.
 * - SOFT (chỉ cộng điểm, tối đa 35, KHÔNG BAO GIỜ tự chặn):
 *     trình duyệt không phải Chromium (Cốc Cốc nhẹ hơn), referrer rỗng/sai,
 *     tab ẩn, không tương tác, claim nhanh, device churn, extension nhẹ chỉ
 *     inject style/iframe/attr, tín hiệu headless yếu, quota incognito mờ...
 * - STRIKE: soft >= 25 chỉ ghi 1 strike cho thiết bị (KV kèm timestamp), không
 *   chặn. Đủ >= 3 strike trong 1 giờ trên cùng thiết bị mới tạm chặn; strike
 *   quá 1 giờ bị bỏ qua và dọn dần. Nhờ vậy 1 lần nhiễu không khoá người thật.
 * - Tinh chỉnh cho người dùng Việt: Cốc Cốc/mobile Chrome gần như không bị trừ;
 *   adblock chỉ inject style/script không bị coi là userscript; tab ẩn một lần
 *   rồi quay lại có tương tác được giảm điểm; claim nhanh chỉ nặng khi kèm
 *   referrer rỗng + không tương tác.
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

// Điểm soft tối đa: dù cộng bao nhiêu, soft cũng không tự chặn.
const SOFT_CAP = 35;
// soft >= ngưỡng này mới ghi 1 strike (không chặn).
const STRIKE_THRESHOLD = 25;
// Đủ số strike trong cửa sổ 1 giờ mới tạm chặn.
const STRIKE_LIMIT = 3;
const STRIKE_WINDOW_MS = 60 * 60 * 1000;
// Quota (MB) của navigator.storage.estimate():
// - < 130MB: Chrome incognito thường chỉ ~120MB, NHƯNG quota cũng phản ánh dung
//   lượng trống nên điện thoại gần đầy cũng thấp -> chỉ là tín hiệu yếu (soft).
// - < 500MB: nhỏ bất thường nhưng chưa chắc -> soft.
// Không bao giờ chặn cứng chỉ vì quota.
const INCOGNITO_QUOTA_LOW_MB = 130;
const INCOGNITO_QUOTA_SOFT_MB = 500;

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

function countOf(value) {
    if (Array.isArray(value)) return value.length;
    if (value === true) return 1;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

// ==================== TIỆN ÍCH TRANG REDEEM (thuần, dễ test) ====================

/**
 * Device id hiệu lực cho rate limit/strike: ưu tiên id client gửi, thiếu thì
 * dùng cookie trình duyệt httpOnly (cùng danh tính với strike), cuối cùng mới
 * là 'unknown'. Tránh mọi client không có localStorage dồn vào 1 bucket chung.
 */
function effectiveDeviceId(deviceId, browserId) {
    const fromBody = String(deviceId == null ? '' : deviceId).trim();
    const fromCookie = String(browserId == null ? '' : browserId).trim();
    return (fromBody || fromCookie || 'unknown').slice(0, 80);
}

/**
 * Ghi thông tin lần đầu mở link redeem vào meta:
 * - Chưa có browserId (link tạo từ Discord): gán trình duyệt + theme + webUrl.
 * - Referrer luôn được ghi ở lần mở đầu tiên, kể cả link do web tạo (đã có
 *   browserId) - nếu không mọi link web đều bị điểm 'no_referrer'.
 * Trả { meta, changed } để caller chỉ ghi KV khi thật sự đổi.
 */
function applyFirstTouch(meta, input = {}) {
    const out = { ...(meta && typeof meta === 'object' ? meta : {}) };
    const data = input && typeof input === 'object' ? input : {};
    let changed = false;
    const hadBrowser = !!out.browserId;
    if (!hadBrowser && data.browserId) { out.browserId = String(data.browserId); changed = true; }
    if (!hadBrowser && data.theme) { out.theme = String(data.theme); changed = true; }
    if (!hadBrowser && data.webUrl) { out.webUrl = String(data.webUrl); changed = true; }
    if (out.referrer === undefined) { out.referrer = String(data.referrer || ''); changed = true; }
    return { meta: out, changed };
}

/**
 * JSON an toàn để nhúng vào <script> inline: JSON.stringify không escape
 * `</script>` nên phải đổi `<`/`>` (và U+2028/2029) sang escape Unicode.
 */
function escapeInlineScriptJson(value) {
    return JSON.stringify(value == null ? '' : value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/**
 * Trình duyệt: Chromium/mobile Chrome 0 điểm; Cốc Cốc chỉ +3 (người Việt dùng
 * nhiều, không phạt nặng); trình duyệt khác +8 (soft, không chặn cứng).
 */
function browserTier(userAgent, userAgentData = null) {
    const ua = String(userAgent || '');
    const mobileUa = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);
    const brands = userAgentData && Array.isArray(userAgentData.brands)
        ? userAgentData.brands.map(b => String(b && b.brand || '')).join(' ')
        : '';
    if (brands) {
        if (/CocCoc|Cốc Cốc/i.test(brands)) return { tier: 'coccoc', score: 3 };
        // Chromium hợp lệ; Edge/Opera/Brave/Vivaldi/Samsung là brand khác -> soft.
        const plainChromium = /Chromium/i.test(brands) && !/Edge|Opera|Brave|Vivaldi|Samsung/i.test(brands);
        return plainChromium
            ? { tier: userAgentData.mobile ? 'chromium-mobile' : 'chromium', score: 0 }
            : { tier: 'other', score: 8 };
    }
    if (!ua) return { tier: 'unknown', score: 0 };
    if (/CocCoc\//i.test(ua)) return { tier: 'coccoc', score: 3 };
    const isPlainChrome = /Chrome\//.test(ua) && !/(Edg|EdgA|OPR|Brave|Vivaldi|SamsungBrowser)\//.test(ua);
    if (isPlainChrome) return { tier: mobileUa ? 'chrome-mobile' : 'chrome', score: 0 };
    if (/(Firefox|FxiOS)\//.test(ua)) return { tier: 'firefox', score: 8 };
    return { tier: 'other', score: 8 };
}

// Tín hiệu headless yếu: mỗi tín hiệu đơn lẻ đều dễ sai, chỉ đủ mạnh khi >= 3.
const HEADLESS_WEAK_KEYS = Object.freeze([
    'noChromeObject', 'chromeAppAnomaly', 'zeroOuterSize', 'zeroScreenPosition',
    'emptyPlugins', 'emptyLanguages', 'zeroHardwareConcurrency', 'softwareGl',
    'noUaData', 'deniedNotificationNoPlugins',
]);

/**
 * Phân loại headless (hàm thuần, nhận dữ liệu client đã thu thập):
 * - hard: webdriver, UA HeadlessChrome, artifact CDP, hoặc >= 3 tín hiệu yếu.
 * - weak: các tín hiệu dễ sai khi đứng một mình (plugins rỗng, WebGL software...).
 */
function classifyHeadless(input = {}) {
    const s = input && typeof input === 'object' ? input : {};
    const hard = [];
    if (s.webdriver) hard.push('webdriver');
    if (s.headlessUa) hard.push('headless_ua');
    if (countOf(s.cdpArtifacts) > 0) hard.push('cdp_artifact');
    const weak = HEADLESS_WEAK_KEYS.filter(key => countOf(s[key]) > 0);
    if (weak.length >= 3) hard.push('headless_weak_combo');
    return { hard, weak, weakCount: weak.length };
}

/**
 * Phân loại incognito/private (hàm thuần):
 * - hard khi bằng chứng đáng tin: ghi storage lỗi (Safari private cũ),
 *   IndexedDB mở lỗi (Firefox private cũ).
 * - soft khi quota nhỏ bất thường: quota là dung lượng trống nên máy gần đầy
 *   cũng thấp; cần tín hiệu khác mới kết luận, không chặn oan.
 */
function classifyIncognito(input = {}) {
    const s = input && typeof input === 'object' ? input : {};
    const hard = [];
    const softReasons = [];
    let softPoints = 0;
    if (s.storageWriteFailed) hard.push('incognito_storage');
    if (s.idbOpenFailed) hard.push('incognito_idb');
    const quotaMb = Number(s.quotaMb);
    // Quota nhỏ chỉ đáng tin trên Chromium (Chrome incognito ~120MB); Firefox/Safari
    // thường có quota khác nên bỏ qua để tránh chặn oan.
    if (s.chromium !== false && Number.isFinite(quotaMb) && quotaMb > 0) {
        if (quotaMb < INCOGNITO_QUOTA_LOW_MB) {
            softReasons.push('incognito_quota_soft');
            softPoints += 15;
        } else if (quotaMb < INCOGNITO_QUOTA_SOFT_MB) {
            softReasons.push('incognito_quota_soft');
            softPoints += 10;
        }
    }
    return { hard, softReasons, softPoints };
}

/**
 * Phân loại toàn bộ tín hiệu client thành hard/soft.
 * Trả { hard, softItems: [{ points, reason }], softScore, softReasons }.
 * Hàm thuần để test dễ, không đọc DOM.
 */
function classifySignals(input = {}) {
    const s = input && typeof input === 'object' ? input : {};
    const hard = [];
    const softItems = [];
    const addHard = reason => { if (!hard.includes(reason)) hard.push(reason); };
    const addSoft = (points, reason) => { if (points > 0) softItems.push({ points, reason }); };

    // ----- Headless -----
    const headless = classifyHeadless(s);
    for (const reason of headless.hard) addHard(reason);
    if (headless.weakCount > 0) addSoft(headless.weakCount * 4, 'headless_weak');

    // ----- Incognito/private -----
    const incognito = classifyIncognito(s);
    for (const reason of incognito.hard) addHard(reason);
    for (const reason of incognito.softReasons) addSoft(incognito.softPoints, reason);

    // ----- Userscript / extension -----
    const tamper = !!s.tampermonkey;
    const violent = !!s.violentmonkey;
    const gm = !!s.gmGlobals;
    const chromeRuntime = !!(s.chromeRuntimeInPage || s.chromeRuntime);
    if ((tamper || violent) && chromeRuntime) addHard('userscript_with_chrome_runtime');
    else if (tamper || violent || gm) addSoft(12, 'userscript_globals');
    else if (chromeRuntime) addSoft(6, 'chrome_runtime');
    if (countOf(s.weirdGlobals) > 0) addSoft(3, 'weird_globals');
    // Adblock/extension nhẹ chỉ inject style/script: điểm nhỏ, KHÔNG phải userscript.
    if (countOf(s.injectedScripts) > 0) addSoft(4, 'injected_scripts');
    if (countOf(s.injectedIframes) > 0) addSoft(3, 'injected_iframes');
    if (countOf(s.injectedStyles) > 0) addSoft(3, 'injected_styles');
    if (countOf(s.weirdAttrs) > 0 || countOf(s.weirdDomAttrs) > 0) addSoft(3, 'weird_attrs');
    if (s.mutationAfterLoad || s.earlyMutation) addSoft(4, 'mutation_after_load');
    if (s.currentScriptAnomaly) addSoft(4, 'current_script');

    // ----- Automation / dấu hiệu UA -----
    if (s.apiOverridden) addHard('api_overridden');
    if (s.uaMismatch) addSoft(6, 'ua_mismatch');
    if (s.oddViewport) addSoft(4, 'odd_viewport');

    const softScore = softItems.reduce((sum, item) => sum + item.points, 0);
    return { hard, softItems, softScore, softReasons: softItems.map(item => item.reason) };
}

/**
 * Chấm điểm dấu hiệu extension/userscript can thiệp trang redeem.
 * Giữ hàm thuần: nhận dữ liệu client thu thập (không tự đọc DOM) để test dễ.
 */
function extensionSignals(input = {}) {
    const data = input && typeof input === 'object' ? input : {};
    return classifySignals({
        tampermonkey: data.tampermonkey,
        violentmonkey: data.violentmonkey,
        gmGlobals: data.gmGlobals,
        chromeRuntimeInPage: data.chromeRuntimeInPage || data.chromeRuntime,
        weirdGlobals: data.weirdGlobals,
        injectedScripts: data.injectedScripts,
        injectedIframes: data.injectedIframes,
        injectedStyles: data.injectedStyles,
        weirdAttrs: data.weirdAttrs || data.weirdDomAttrs,
        mutationAfterLoad: data.mutationAfterLoad || data.earlyMutation,
        currentScriptAnomaly: data.currentScriptAnomaly,
    });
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
 * Chấm điểm 1 lần claim (thuần, chưa đụng strike/KV).
 * Trả { hard, soft, softScore, score, reasons, reject }.
 * - soft bị cap ở SOFT_CAP và KHÔNG BAO GIỜ làm reject.
 * - reject chỉ khi có hard signal (hoặc vượt hạn mức device/giờ).
 */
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
    providerState = 'unknown',
} = {}) {
    const hard = [];
    const reasons = [];
    let soft = 0;
    const addHard = reason => {
        if (!hard.includes(reason)) { hard.push(reason); reasons.push(reason); }
    };
    const addSoft = (points, reason) => {
        if (points > 0) { soft += points; reasons.push(reason); }
    };

    const elapsed = Number(elapsedMs);
    const fast = !(elapsed >= MIN_ELAPSED_MS);
    const noReferrer = !referrer;
    const badReferrer = !!referrer && !referrerMatchesProvider(referrer, provider);
    const hidden = visible === false;
    const noInteraction = interacted === false;

    if (fast) addSoft(6, 'too_fast');
    // Claim nhanh chỉ thực sự nặng khi kèm referrer rỗng + không tương tác.
    if (fast && noReferrer && noInteraction) addSoft(20, 'fast_no_ref_no_interaction');
    if (noReferrer) addSoft(8, 'no_referrer');
    else if (badReferrer) addSoft(8, 'bad_referrer');
    // Tab ẩn một lần rồi quay lại có tương tác: giảm mạnh, không tính như ẩn hẳn.
    if (hidden) addSoft(noInteraction ? 8 : 2, noInteraction ? 'hidden_tab' : 'hidden_tab_once');
    if (noInteraction) addSoft(8, 'no_interaction');

    const rate = Number(deviceClaimsLastHour) || 0;
    // Vượt hạn mức thiết bị là HARD theo thiết kế.
    if (rate >= MAX_PER_DEVICE_HOUR) addHard('device_rate');

    const browser = browserTier(userAgent, userAgentData);
    if (browser.score) addSoft(browser.score, `browser_${browser.tier}`);

    const ext = extensionSignals(extension || {});
    for (const reason of ext.hard) addHard(reason);
    for (const item of ext.softItems) addSoft(item.points, item.reason);

    // Cùng IP mà đổi device id liên tục là dấu hiệu giả lập (soft).
    if (Number(deviceChurn) >= 3) addSoft(10, 'device_churn');

    const client = scoreClientSignals(clientSignals || {});
    for (const reason of client.hard) addHard(reason);
    for (const item of client.softItems) addSoft(item.points, item.reason);

    // Hook provider: báo CHƯA hoàn thành mà đã claim => chặn cứng.
    if (providerRejectsClaim(providerState)) addHard('provider_pending');

    const softScore = Math.min(SOFT_CAP, soft);
    return {
        hard,
        soft,
        softScore,
        score: softScore, // tương thích tên cũ
        reasons,
        reject: hard.length > 0,
    };
}

/** Chấm điểm tín hiệu client thu thập ở trang /redeem (boolean/enum, không nội dung nhạy cảm). */
function scoreClientSignals(signals = {}) {
    return classifySignals(signals);
}

// ==================== Strike theo thiết bị (KV + timestamp) ====================
// Lưu ý: KV không có phép atomic -> 2 claim đồng thời cùng device có thể làm rơi
// 1 strike (best-effort). Chấp nhận được vì chỉ cần đủ 3 strike/giờ mới chặn.

/** Key strike theo device; value là JSON array timestamp (ms). */
function strikeKey(deviceId) {
    return `redeem_strikes:${String(deviceId || 'unknown').slice(0, 80)}`;
}

/** Lọc strike còn hạn trong cửa sổ 1 giờ, sắp xếp tăng dần. */
function activeStrikeList(list, now = Date.now()) {
    return (Array.isArray(list) ? list : [])
        .map(Number)
        .filter(t => Number.isFinite(t) && t > now - STRIKE_WINDOW_MS && t <= now + 5 * 60 * 1000)
        .sort((a, b) => a - b);
}

/** Đọc strike còn hạn; dọn luôn strike hết hạn khỏi KV. */
async function getStrikes(deviceId, now = Date.now()) {
    try {
        const key = strikeKey(deviceId);
        const raw = await db.getKv(key);
        if (!raw) return [];
        let list = null;
        try { list = JSON.parse(raw); } catch (e) { list = []; }
        const active = activeStrikeList(list, now);
        if (Array.isArray(list) && active.length !== list.length) {
            await db.setKv(key, active.length ? JSON.stringify(active) : '').catch(() => {});
        }
        return active;
    } catch (e) {
        return [];
    }
}

/** Ghi 1 strike mới; chỉ giữ tối đa 20 timestamp gần nhất. */
async function recordStrike(deviceId, now = Date.now()) {
    const active = await getStrikes(deviceId, now);
    active.push(now);
    const trimmed = active.slice(-20);
    await db.setKv(strikeKey(deviceId), JSON.stringify(trimmed));
    return trimmed;
}

/**
 * Đánh giá đầy đủ cho /redeem/claim: hard/soft + strike + giới hạn thiết bị.
 * Trả thêm { decision: 'allow'|'block', block: null|'hard'|'strikes',
 * strikes, strikeRecorded, retryAfterMs }.
 */
async function evaluateRedeem(input = {}) {
    const now = Number(input.now) || Date.now();
    const deviceId = String(input.deviceId || 'unknown').slice(0, 80);
    const base = scoreRedeem(input);
    const result = {
        ...base,
        decision: 'allow',
        block: null,
        strikes: 0,
        strikeRecorded: false,
        retryAfterMs: 0,
    };

    if (base.reject) {
        result.decision = 'block';
        result.block = 'hard';
        result.reject = true;
        console.warn('[redeem-guard] chặn cứng:', {
            device: deviceId.slice(0, 12), hard: base.hard, reasons: base.reasons,
        });
        return result;
    }

    const active = await getStrikes(deviceId, now);
    result.strikes = active.length;

    if (active.length >= STRIKE_LIMIT) {
        result.decision = 'block';
        result.block = 'strikes';
        result.reject = true;
        // Chỉ cần strike cũ nhất trong nhóm 3 mới nhất hết hạn là hết chặn.
        result.retryAfterMs = Math.max(0, active[active.length - STRIKE_LIMIT] + STRIKE_WINDOW_MS - now);
        console.warn('[redeem-guard] tạm chặn do dồn strike:', {
            device: deviceId.slice(0, 12), strikes: active.length, retryAfterMs: result.retryAfterMs,
        });
        return result;
    }

    if (base.softScore >= STRIKE_THRESHOLD) {
        try {
            const strikes = await recordStrike(deviceId, now);
            result.strikes = strikes.length;
            result.strikeRecorded = strikes.length > active.length;
            if (strikes.length >= STRIKE_LIMIT) {
                result.decision = 'block';
                result.block = 'strikes';
                result.reject = true;
                result.retryAfterMs = Math.max(0, strikes[strikes.length - STRIKE_LIMIT] + STRIKE_WINDOW_MS - now);
                console.warn('[redeem-guard] tạm chặn do dồn strike:', {
                    device: deviceId.slice(0, 12), strikes: strikes.length, retryAfterMs: result.retryAfterMs,
                    soft: base.softScore, reasons: base.reasons,
                });
            } else {
                console.warn('[redeem-guard] ghi 1 strike (chưa chặn):', {
                    device: deviceId.slice(0, 12), strikes: strikes.length, soft: base.softScore, reasons: base.reasons,
                });
            }
        } catch (e) {
            // KV lỗi: không đủ bằng chứng để chặn.
            console.warn('[redeem-guard] không ghi được strike:', e.message);
        }
    }
    return result;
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
    SOFT_CAP,
    STRIKE_THRESHOLD,
    STRIKE_LIMIT,
    STRIKE_WINDOW_MS,
    INCOGNITO_QUOTA_LOW_MB,
    INCOGNITO_QUOTA_SOFT_MB,
    PROVIDER_DOMAINS,
    referrerMatchesProvider,
    effectiveDeviceId,
    applyFirstTouch,
    escapeInlineScriptJson,
    browserTier,
    classifyHeadless,
    classifyIncognito,
    classifySignals,
    extensionSignals,
    scoreClientSignals,
    providerCompletionState,
    providerRejectsClaim,
    scoreRedeem,
    evaluateRedeem,
    strikeKey,
    activeStrikeList,
    getStrikes,
    recordStrike,
    deviceHourKey,
    deviceClaimsLastHour,
    recordDeviceClaim,
};
