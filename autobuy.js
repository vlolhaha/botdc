/**
 * AutoBuy: gateway hợp nhất claim cloud phone (vm = VMOS, vs = VSPhone, umo = UMOCloud,
 * bb = BBCloud).
 *
 * - Base URL: AUTOBUY_URL (bắt buộc — không có mặc định; thiếu -> AutoBuy tắt).
 * - API key: AUTOBUY_API_KEY (env) hoặc KV `autobuy_api_key`. Header `x-api-key`.
 * - Claim máy: POST /claim { provider, account, claimProxies? }.
 * - Lấy account từ pool: GET /reg_vm | /reg_vs | /reg_umo | /reg_bb (response text).
 *
 * Module không tự trừ xu; web.js/server.js kiểm tra số dư và chỉ trừ khi thành công.
 */
const db = require('./database');

const DEFAULT_URL = ''; // fail-closed: thiếu env AUTOBUY_URL -> AutoBuy tắt
const DEFAULT_API_KEY = '';
const API_KEY_KV = 'autobuy_api_key';
const REQUEST_TIMEOUT_MS = 60 * 1000;
// Claim có thể mở browser, giải captcha, retry -> chờ lâu hơn request thường.
const CLAIM_TIMEOUT_MS = Number(process.env.AUTOBUY_CLAIM_TIMEOUT_MS) || 10 * 60 * 1000;
/** Giá mua cloud / dùng thử mặc định (coin), đọc từ economy deviceCosts.BUYCLOUD. */
const CLOUD_BUY_COST = 10;

const PROVIDER_META = Object.freeze({
    vm: Object.freeze({ label: 'VMOS Cloud', economyKey: 'VM' }),
    vs: Object.freeze({ label: 'VSPhone', economyKey: 'VSA' }),
    umo: Object.freeze({ label: 'UmoCloud', economyKey: 'UMO' }),
    bb: Object.freeze({ label: 'BBCloud', economyKey: 'BB' }),
});

/** Endpoint pool /reg_* theo provider. */
const POOL_PATHS = Object.freeze({ vm: '/reg_vm', vs: '/reg_vs', umo: '/reg_umo', bb: '/reg_bb' });

// Share từ AutoBuy: UI hiện bật cho VM/VS; UMO/BB giữ nguyên hành vi cũ (không có đường UI).
const SHARE_PROVIDERS = Object.freeze(['vm', 'vs']);
const SHARE_HOURS_DEFAULT = 12;
const SHARE_HOURS_MAX = 168;

function isShareableProvider(provider) {
    return SHARE_PROVIDERS.includes(normalizeProvider(provider));
}

/** shareHours hợp lệ: số nguyên 1..168, mặc định 12. */
function normalizeShareHours(value, fallback = SHARE_HOURS_DEFAULT) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(SHARE_HOURS_MAX, Math.max(1, Math.round(n)));
}

/** Chuẩn hoá provider: vm/vs/umo/bb, nhận thêm tên hiển thị (VMOS, VSPhone, UMOCloud, BBCloud). */
function normalizeProvider(value) {
    const raw = String(value == null ? '' : value).trim().toLowerCase();
    if (raw === 'vm' || raw === 'vmos') return 'vm';
    if (raw === 'vs' || raw === 'vsphone') return 'vs';
    if (raw === 'umo' || raw === 'umocloud' || raw === 'umo cloud') return 'umo';
    if (raw === 'bb' || raw === 'bbcloud' || raw === 'bb cloud') return 'bb';
    return '';
}

/** Giá 1 account theo provider từ bảng deviceCosts; fallback 60 cho VM, 150 cho provider khác. */
function providerCost(provider, deviceCosts = {}) {
    const meta = PROVIDER_META[normalizeProvider(provider)];
    if (!meta) return null;
    const value = Number((deviceCosts || {})[meta.economyKey]);
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
    return meta.economyKey === 'VM' ? 60 : 150;
}

/** Giá mua cloud dùng chung cho mọi provider. */
function cloudBuyCost(deviceCosts = {}) {
    const value = Number((deviceCosts || {}).BUYCLOUD);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : CLOUD_BUY_COST;
}

function baseUrl() {
    return String(process.env.AUTOBUY_URL || '').replace(/\/+$/, '');
}

async function apiKey() {
    const env = String(process.env.AUTOBUY_API_KEY || '').trim();
    if (env) return env;
    try {
        const stored = String((await db.getKv(API_KEY_KV)) || '').trim();
        if (stored) return stored;
    } catch (e) { /* KV lỗi: không có key */ }
    return '';
}

/** Tìm URL đầu tiên trong response (link máy có thể nằm ở field tuỳ ý). */
function findUrl(node, depth = 0) {
    if (depth > 4 || node == null) return '';
    if (typeof node === 'string') return /^https?:\/\//i.test(node.trim()) ? node.trim() : '';
    if (Array.isArray(node)) {
        for (const item of node) {
            const found = findUrl(item, depth + 1);
            if (found) return found;
        }
        return '';
    }
    if (typeof node === 'object') {
        for (const value of Object.values(node)) {
            const found = findUrl(value, depth + 1);
            if (found) return found;
        }
    }
    return '';
}

/** Gọi AutoBuy, trả { ok, status, text, data }. Không ném lỗi mạng. */
async function request(path, options = {}) {
    if (!baseUrl() || !(await apiKey())) {
        return { ok: false, status: 503, message: 'Kho tài khoản (AutoBuy) chưa được cấu hình trên máy chủ — báo admin.' };
    }
    const key = await apiKey();
    const headers = {
        'x-api-key': key,
        Accept: 'application/json',
        // ngrok free chặn browser-probe bằng trang cảnh báo nếu thiếu header này.
        'ngrok-skip-browser-warning': 'true',
    };
    const init = {
        method: options.method || 'GET',
        headers,
        signal: AbortSignal.timeout(Number(options.timeoutMs) || REQUEST_TIMEOUT_MS),
    };
    if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(options.body);
    }
    const res = await fetch(baseUrl() + path, init);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    return { ok: res.ok, status: res.status, text, data };
}

const ERROR_HINTS = {
    '3316': 'VMOS: quá nhiều người claim (IP bị giới hạn) - thử claimProxies khác.',
    '1084': 'VSPhone: account không đủ điều kiện trial.',
    '2019': 'VMOS: signature/captcha không hợp lệ.',
    no_trial: 'VSPhone: không có trial offer (hết máy).',
};

/** Chuyển lỗi HTTP/JSON của AutoBuy thành message tiếng Việt. */
function parseError(status, data, text) {
    const code = Number(status) || 0;
    const detail = data && (data.error || data.message)
        ? String(data.error || data.message)
        : String(text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    let hint = '';
    for (const [needle, message] of Object.entries(ERROR_HINTS)) {
        if (detail.includes(needle)) { hint = ` ${message}`; break; }
    }
    if (code === 401) return 'Kho tài khoản: API key không hợp lệ.';
    if (code === 503) return `Kho tài khoản: pool chưa có account đủ điều kiện${detail ? ` (${detail})` : ''}.${hint}`;
    if (code === 502) return `Kho tài khoản: cổng provider trả lỗi 502 (bad gateway)${detail ? ` (${detail})` : ''}. Thử lại sau.`;
    if (code === 504) return `Kho tài khoản: provider phản hồi quá lâu (504 timeout)${detail ? ` (${detail})` : ''}. Thử lại sau.`;
    if (code === 500) return `Kho tài khoản: lỗi provider${detail ? ` (${detail})` : ''}.${hint}`;
    if (code === 400) return `Kho tài khoản: yêu cầu không hợp lệ${detail ? ` (${detail})` : ''}.`;
    if (code === 404) return `Kho tài khoản: không tìm thấy tài nguyên${detail ? ` (${detail})` : ''}.`;
    return `Kho tài khoản lỗi${code ? ` HTTP ${code}` : ''}${detail ? `: ${detail}` : ''}.${hint}`;
}

/**
 * Parse response text của /reg_*:
 * - vm/vs/bb: `email|password`
 * - umo: `email|userId|token`
 * - lỗi: JSON `{ ok:false, error }`.
 */
function parseAccountText(text, provider = '') {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return { ok: false, message: 'Kho tài khoản trả về dữ liệu rỗng.' };
    if (raw.startsWith('{')) {
        try {
            const data = JSON.parse(raw);
            if (data && data.ok === false) return { ok: false, message: parseError(503, data, raw) };
            if (data && data.account) {
                const parts = String(data.account).split('|');
                return { ok: true, account: parts[0], password: parts[1] || '', copyText: String(data.account), raw };
            }
        } catch (e) { /* không phải JSON hợp lệ: coi như text */ }
    }
    const parts = raw.split('|').map(part => part.trim());
    if (parts.length < 2 || !parts[0]) {
        return { ok: false, message: `Kho tài khoản trả dữ liệu không hợp lệ: ${raw.slice(0, 120)}` };
    }
    const p = normalizeProvider(provider);
    if (p === 'umo' && parts.length >= 3) {
        return { ok: true, account: parts[0], userId: parts[1], token: parts[2], copyText: raw, raw };
    }
    return { ok: true, account: parts[0], password: parts[1], copyText: raw, raw };
}

/** Claim 1 máy cloud cho account qua POST /claim. */
async function claim({ provider, account, claimProxies = '' } = {}) {
    const p = normalizeProvider(provider);
    if (!p) return { ok: false, message: 'Provider không hợp lệ.' };
    const acc = String(account || '').trim();
    if (!acc) return { ok: false, message: 'Thiếu tài khoản để claim.' };
    const body = { provider: p, account: acc };
    if (claimProxies) body.claimProxies = String(claimProxies);
    try {
        const res = await request('/claim', { method: 'POST', body, timeoutMs: CLAIM_TIMEOUT_MS });
        if (!res.ok || (res.data && res.data.ok === false)) {
            return { ok: false, status: res.status, message: parseError(res.status, res.data, res.text) };
        }
        const data = res.data || {};
        const service = data.service || PROVIDER_META[p].label;
        const receive = data.receive && typeof data.receive === 'object' ? data.receive : null;
        // API mới có thể trả link máy ở nhiều field khác nhau -> bắt mọi URL trong response.
        const link = findUrl(data);
        const pending = !!(receive && Number(receive.code) > 0 && !data.instanceCode && !link);
        return {
            ok: true,
            provider: p,
            data,
            link,
            instanceCode: data.instanceCode || '',
            pending,
            message: pending
                ? `${service}: đã có account ${data.email || ''} nhưng chưa nhận được máy (${receive.msg || `code ${receive.code}`}).`
                : `${service} claim thành công${data.email ? ` (${data.email})` : ''}${link ? ` - link: ${link}` : ''}.`,
            raw: res.text,
        };
    } catch (e) {
        return { ok: false, message: `Kho tài khoản không kết nối được: ${e.message}` };
    }
}

const VMOS_SHARE_DEFAULT_URL = ''; // fail-closed: thiếu env VMOS_SHARE_URL -> tắt
const VMOS_SHARE_DEFAULT_KEY = '';

function vmosShareBaseUrl() {
    return String(process.env.VMOS_SHARE_URL || '').replace(/\/+$/, '');
}
function vmosShareApiKey() {
    return String(process.env.VMOS_SHARE_API_KEY || '').trim();
}

async function requestVmosShare(path, { body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const url = `${vmosShareBaseUrl()}${path}`;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const key = vmosShareApiKey();
    if (key) headers['x-api-key'] = key;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
        return { ok: res.ok, status: res.status, data, text };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Lấy link share VM qua vmos-share service (vlolhaha/vmos-share).
 * POST /share {account:"email|password", hours} -> {ok, shareUrl, shareToken,...}
 */
async function shareViaVmosShareService(account, shareHours) {
    const hours = normalizeShareHours(shareHours);
    try {
        const res = await requestVmosShare('/share', { body: { account, hours } });
        if (!res.ok || (res.data && res.data.ok === false)) {
            return {
                ok: false,
                status: res.status,
                provider: 'vm',
                data: res.data || null,
                message: parseError(res.status, res.data, res.text),
            };
        }
        const data = res.data || {};
        const link = data.shareUrl || data.share_url || findUrl(data);
        return {
            ok: true,
            status: res.status,
            provider: 'vm',
            service: 'VMOS Cloud',
            shareHours: hours,
            data,
            link,
            shareToken: data.shareToken || null,
            padCode: data.padCode || null,
            message: link
                ? `VMOS Cloud: đã tạo link share ${hours}h - ${link}`
                : `VMOS Cloud: đã tạo share nhưng response không có link.`,
            raw: res.text,
        };
    } catch (e) {
        return { ok: false, provider: 'vm', message: `VMOS Share không kết nối được: ${e.message}` };
    }
}

/**
 * Lấy link share cho 1 account đã mua.
 * - VM: dùng vmos-share service (POST /share) để lấy shareUrl /screen/share/<token>.
 * - VS: dùng autobuy /share.
 */
async function share({ provider, account, shareHours = SHARE_HOURS_DEFAULT } = {}) {
    const p = normalizeProvider(provider);
    if (!isShareableProvider(p)) {
        return { ok: false, status: 400, message: 'Kho tài khoản: chỉ VM/VS mới lấy được link share.' };
    }
    const acc = String(account || '').trim();
    if (!acc) return { ok: false, status: 400, message: 'Thiếu tài khoản để lấy link share.' };
    const hours = normalizeShareHours(shareHours);
    if (p === 'vm') {
        return shareViaVmosShareService(acc, hours);
    }
    try {
        const res = await request('/share', {
            method: 'POST',
            body: { provider: p, account: acc, shareHours: hours },
        });
        if (!res.ok || (res.data && res.data.ok === false)) {
            return {
                ok: false,
                status: res.status,
                provider: p,
                data: res.data || null,
                message: parseError(res.status, res.data, res.text),
            };
        }
        const data = res.data || {};
        const service = data.service || PROVIDER_META[p].label;
        const link = findUrl(data);
        return {
            ok: true,
            status: res.status,
            provider: p,
            service,
            shareHours: hours,
            data,
            link,
            message: link
                ? `${service}: đã tạo link share ${hours}h - ${link}`
                : `${service}: đã tạo share nhưng response không có link.`,
            raw: res.text,
        };
    } catch (e) {
        return { ok: false, provider: p, message: `Kho tài khoản không kết nối được: ${e.message}` };
    }
}

/** Lấy 1 account đủ điều kiện khỏi pool qua GET /reg_* theo provider. */
async function takeAccount(provider) {
    const p = normalizeProvider(provider);
    if (!p) return { ok: false, message: 'Provider không hợp lệ.' };
    const path = POOL_PATHS[p];
    try {
        const res = await request(path);
        if (!res.ok) return { ok: false, status: res.status, message: parseError(res.status, res.data, res.text) };
        const parsed = parseAccountText(res.text, p);
        if (!parsed.ok) return parsed;
        return { ...parsed, provider: p, data: res.data || null, message: `${PROVIDER_META[p].label} account sẵn sàng.` };
    } catch (e) {
        return { ok: false, message: `Kho tài khoản không kết nối được: ${e.message}` };
    }
}

/** Trạng thái dịch vụ AutoBuy (active/queued/pool...). */
async function health() {
    try {
        const res = await request('/health');
        if (!res.ok) return { ok: false, status: res.status, message: parseError(res.status, res.data, res.text) };
        return { ok: true, data: res.data || {}, raw: res.text };
    } catch (e) {
        return { ok: false, message: `Kho tài khoản không kết nối được: ${e.message}` };
    }
}

module.exports = {
        API_KEY_KV,
    CLOUD_BUY_COST,
    PROVIDER_META,
    POOL_PATHS,
    SHARE_PROVIDERS,
    SHARE_HOURS_DEFAULT,
    isShareableProvider,
    normalizeShareHours,
    normalizeProvider,
    providerCost,
    cloudBuyCost,
    parseError,
    parseAccountText,
    claim,
    share,
    takeAccount,
    health,
};
