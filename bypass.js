/**
 * Bypass link qua API https://api.bypass.lat/bypass/free
 *
 * - Registry provider: { id, label, path, needsUrl }.
 * - Chỉ gọi API bypass, KHÔNG tự fetch URL đích.
 * - Chỉ nhận URL http(s); provider needsUrl mà thiếu URL -> lỗi.
 * - Trừ xu chỉ khi bypass thành công (bypassAndCharge).
 */
const db = require('./database');

const API_BASE = 'https://api.bypass.lat/bypass/free';
// /trigon có thể chạy lâu: chờ tối đa 90 giây rồi báo timeout (không trừ xu).
const TIMEOUT_MS = 90000;

const PROVIDERS = Object.freeze([
    { id: 'link-unlock', label: 'Link Unlock', path: '/link-unlock', needsUrl: true },
    { id: 'voidpath', label: 'Voidpath', path: '/voidpath', needsUrl: false },
    { id: 'trigon', label: 'Trigon (48h)', path: '/trigon', needsUrl: false },
    { id: 'violated', label: 'Violated', path: '/violated', needsUrl: false },
    { id: 'xeno', label: 'Xeno Download', path: '/xeno', needsUrl: false },
    { id: 'lds-hub', label: 'LDS Hub', path: '/LDS-HUB', needsUrl: false },
    { id: 'delta', label: 'Delta Key', path: '/delta', needsUrl: true },
    { id: 'rekonise', label: 'Rekonise', path: '/rekonise', needsUrl: true },
    { id: 'delta-5s', label: 'Delta 5s', path: '/delta-5s', needsUrl: true },
    { id: 'luarmor-org', label: 'Luarmor Org', path: '/luarmor-org', needsUrl: false },
    { id: 'linkvertise', label: 'Linkvertise', path: '/linkvertise', needsUrl: true },
    { id: 'neox-hub', label: 'Neox Hub', path: '/neox-hub', needsUrl: false },
    { id: 'pandadev', label: 'PandaDev', path: '/pandadev', needsUrl: true },
    { id: 'ntt-hub', label: 'NTT Hub', path: '/ntt-hub', needsUrl: true },
    { id: 'delta-gen-android', label: 'Delta Gen Android', path: '/delta-gen-android', needsUrl: false },
    { id: 'delta-gen-ios', label: 'Delta Gen iOS', path: '/delta-gen-ios', needsUrl: false },
    { id: 'link4sub', label: 'Link4Sub', path: '/link4sub', needsUrl: true },
    { id: 'subnise', label: 'Subnise', path: '/subnise', needsUrl: true },
    { id: 'yui-asset-shop', label: 'Yui Asset Shop (7d)', path: '/yui-asset-shop', needsUrl: false },
    { id: 'boostylink', label: 'BoostyLink', path: '/boostylink', needsUrl: true },
    { id: 'real-download', label: 'Real Download', path: '/real-download', needsUrl: false },
    { id: 'bstshrt', label: 'BstShrt', path: '/bstshrt', needsUrl: true },
    { id: 'sub2s', label: 'Sub2S', path: '/sub2s', needsUrl: true },
    { id: 'linkunlocker', label: 'LinkUnlocker', path: '/linkunlocker', needsUrl: true },
    { id: 'mboost', label: 'MBoost', path: '/mboost', needsUrl: true },
    { id: 'sub4unlock', label: 'Sub4Unlock', path: '/sub4unlock', needsUrl: true },
    { id: 'scriptpastebin', label: 'ScriptPastebin', path: '/scriptpastebin', needsUrl: true },
].map(entry => Object.freeze(entry)));

function findProvider(id) {
    const slug = String(id || '').trim().toLowerCase();
    return PROVIDERS.find(entry => entry.id === slug) || null;
}

/** '' = rỗng, null = không phải http(s), còn lại là URL chuẩn hoá. */
function normalizeTargetUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    try {
        const parsed = new URL(raw);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
    } catch (e) {
        return null;
    }
}

/** URL request tới API bypass; ném lỗi tiếng Việt nếu provider/url không hợp lệ. */
function buildRequestUrl(providerId, targetUrl) {
    const provider = findProvider(providerId);
    if (!provider) throw new Error('Provider bypass không hợp lệ.');
    if (!provider.needsUrl) return API_BASE + provider.path;
    const normalized = normalizeTargetUrl(targetUrl);
    if (normalized === '') throw new Error('Provider này cần URL.');
    if (normalized === null) throw new Error('URL phải bắt đầu bằng http:// hoặc https://.');
    return `${API_BASE}${provider.path}?url=${encodeURIComponent(normalized)}`;
}

/**
 * API có thể trả JSON hoặc text; chỉ lấy text/link, không render HTML.
 * JSON thật (voidpath): { status:'success', key:'...', 'Made By':'LATstudio', Discord:'...', time:'...' }
 * -> coi status==='success' là thành công, `key` là kết quả chính, kèm các field string khác.
 */
function parseResponse(raw) {
    const body = String(raw == null ? '' : raw);
    let data = null;
    try { data = JSON.parse(body); } catch (e) { data = null; }
    if (data && typeof data === 'object') {
        const status = String(data.status || '').toLowerCase();
        if (status && status !== 'success') {
            return {
                ok: false,
                error: String(data.error || data.message || `API bypass trả status "${data.status}".`).slice(0, 300),
                text: body.slice(0, 4000),
            };
        }
        if (data.error) {
            return { ok: false, error: String(data.error).slice(0, 300), text: body.slice(0, 4000) };
        }
        const url = typeof data.url === 'string' ? data.url : '';
        const key = data.key != null ? String(data.key) : '';
        // Mọi field string khác (Discord, Made By, time...) để hiển thị kèm.
        const extras = Object.entries(data)
            .filter(([name, value]) => typeof value === 'string' && !['url', 'key', 'status', 'error', 'message', 'text', 'result'].includes(name))
            .map(([name, value]) => `${name}: ${value}`);
        // `url` luôn trả riêng để client ưu tiên làm link; text ưu tiên field text,
        // rồi tới key (voidpath), result, cuối cùng là url.
        const main = (typeof data.text === 'string' ? data.text : '')
            || key
            || (typeof data.result === 'string' ? data.result : '')
            || url;
        const text = [main, ...extras].filter(Boolean).join('\n').slice(0, 4000);
        return { ok: true, text, url: url || undefined, key: key || undefined };
    }
    const match = body.match(/https?:\/\/[^\s"'<>]+/);
    return { ok: true, text: body.slice(0, 4000), url: match ? match[0] : undefined };
}

/**
 * Gọi API bypass. Không bao giờ ném lỗi mạng; trả { ok, text, url?, raw, error? }.
 * `fetcher` để test inject, mặc định fetch thật.
 */
async function bypass({ provider, url, fetcher = fetch } = {}) {
    let requestUrl;
    try {
        requestUrl = buildRequestUrl(provider, url);
    } catch (e) {
        return { ok: false, error: e.message, text: '', raw: '' };
    }
    try {
        const res = await fetcher(requestUrl, {
            method: 'GET',
            // API voidpath trả 301 -> /voidpath/ rồi mới JSON: phải follow redirect.
            redirect: 'follow',
            headers: { Accept: 'application/json, text/plain' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const raw = await res.text();
        const parsed = parseResponse(raw);
        if (!res.ok) {
            return { ok: false, error: `API bypass lỗi HTTP ${res.status}.`, text: parsed.text || '', url: parsed.url, raw };
        }
        if (parsed.ok === false) {
            return { ok: false, error: parsed.error, text: parsed.text || '', raw };
        }
        return { ok: true, text: parsed.text, url: parsed.url, key: parsed.key, raw };
    } catch (e) {
        const timedOut = /timeout|aborted|timed out/i.test(String(e && e.message || '')) || (e && e.name === 'TimeoutError');
        return {
            ok: false,
            error: timedOut
                ? `API bypass quá thời gian chờ (${Math.round(TIMEOUT_MS / 1000)}s), chưa trừ xu.`
                : `Không gọi được API bypass: ${e.message}`,
            text: '',
            raw: '',
        };
    }
}

/**
 * Bypass và trừ xu CHỈ khi thành công.
 * Kiểm tra số dư trước; thất bại không trừ.
 */
async function bypassAndCharge({ provider, url, userKey, cost, fetcher } = {}) {
    const price = Math.max(0, Math.floor(Number(cost) || 0));
    const key = String(userKey || '');
    if (!key) return { ok: false, error: 'Thiếu tài khoản.', text: '', raw: '' };
    const balance = await db.getCoins(key);
    if (balance < price) {
        return { ok: false, error: `Bạn không đủ xu (cần ${price}). Số dư: ${balance}.`, text: '', raw: '', balance };
    }
    const result = await bypass({ provider, url, fetcher });
    if (!result.ok) return { ...result, cost: 0 };
    // Trừ SAU khi bypass xong (có thể tới 90s): dùng trừ có điều kiện để không mất phí/âm ví.
    const debit = await db.tryDebitCoins(key, price);
    if (!debit.ok) {
        return { ok: false, error: `Số dư vừa thay đổi, không đủ ${price} xu để trừ phí.`, text: result.text, url: result.url, raw: result.raw, cost: 0 };
    }
    return { ...result, cost: price, newBalance: debit.balance };
}

module.exports = {
    API_BASE,
    TIMEOUT_MS,
    PROVIDERS,
    findProvider,
    normalizeTargetUrl,
    buildRequestUrl,
    parseResponse,
    bypass,
    bypassAndCharge,
};
