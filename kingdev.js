'use strict';

/**
 * KingDev API (https://kingdev.shop/api/) - dùng cho Buy Device UGPhone.
 *
 * API key: ưu tiên KV `kingdev_api_key` (Admin → Cookie), fallback env
 * KINGDEV_API_KEY. Không hardcode key trong code.
 *
 * Tài liệu công khai chỉ có các endpoint dưới đây:
 *  - GET  profile.php?api_key=...        -> { status, data: { username, money, email } }
 *  - GET  products.php?api_key=...       -> danh mục + sản phẩm
 *  - GET  product.php?api_key=...&product=<id>
 *  - POST buy_product (form)             -> { status, msg, trans_id, data: ["account|..."] }
 *  - POST /api/v2/buy-cloud.php (JSON)   -> { success, code, message, data: { cloud_request_id, ... } }
 *
 * KingDev KHÔNG công bố endpoint lấy session/stream. Vì vậy fallback stream chỉ
 * trả hướng dẫn (kèm cloud_request_id nếu có), không tự bịa endpoint.
 */

const fetch = require('node-fetch');
const db = require('./database');

const KINGDEV_BASE = 'https://kingdev.shop/api/';
const KINGDEV_API_KEY_KV = 'kingdev_api_key';
const KINGDEV_TIMEOUT_MS = 30000;
const DEVICE_CONTROL_URL = 'https://kingdev.shop/client/device-control';
// Logo chính thức lấy từ site (favicon khai báo trong <head>); UI tự fallback icon cloud.
const KINGDEV_LOGO = 'https://kingdev.shop/assets/storage/images/favicon.ico';

class KingDevError extends Error {
    constructor(message, { kind = 'error', status = 0, upstream = '' } = {}) {
        super(message);
        this.name = 'KingDevError';
        this.kind = kind;
        this.status = status;
        this.upstream = upstream;
    }
}

async function getKingDevApiKey() {
    try {
        const stored = String((await db.getKv(KINGDEV_API_KEY_KV)) || '').trim();
        if (stored) return stored;
    } catch (e) { /* KV lỗi thì dùng env */ }
    return String(process.env.KINGDEV_API_KEY || '').trim();
}

function upstreamMessage(data, text = '') {
    const raw = (data && (data.message || data.msg || data.error)) || text || '';
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
}

/** Che API key khỏi mọi thông báo lỗi trước khi trả ra ngoài. */
function redactKey(text, key) {
    const raw = String(text == null ? '' : text);
    const secret = String(key || '').trim();
    if (!secret) return raw;
    const variants = new Set([secret, encodeURIComponent(secret)]);
    let out = raw;
    for (const variant of variants) {
        if (variant) out = out.split(variant).join('[redacted]');
    }
    return out;
}

/** Phân loại lỗi provider để UI báo đúng: hết tiền / sai key / IP chặn. */
function classifyKingDevError(status, message) {
    const m = String(message || '').toLowerCase();
    const ipWords = /(whitelist|white list|ip address|địa chỉ ip|\bip\b)/.test(m);
    const blockWords = /(không|not|ngoài|chặn|block|deny|forbid|allow|hợp lệ|valid)/.test(m);
    if (ipWords && blockWords) return 'ip';
    if (/(số dư|so du|balance|không đủ|not enough|insufficient|hết tiền|het tien)/.test(m)) return 'balance';
    if (status === 401 || status === 403) return ipWords ? 'ip' : 'unauthorized';
    return 'error';
}

function kingDevErrorFrom(status, data, text = '', key = '') {
    const upstream = redactKey(upstreamMessage(data, text), key || (data && data.__kingdevKey));
    const kind = classifyKingDevError(status, upstream);
    return new KingDevError(upstream || `KingDev HTTP ${status || '?'}`, { kind, status, upstream });
}

/** Câu báo lỗi tiếng Việt cho user - luôn dùng tên sản phẩm UGPhone, không lộ tên provider. */
function userMessage(error) {
    const hideProvider = text => String(text == null ? '' : text).replace(/KingDev/gi, 'UGPhone');
    const kind = error && error.kind;
    const upstream = error && error.upstream ? ` (${hideProvider(error.upstream)})` : '';
    if (kind === 'missing_key') return 'Chưa cấu hình API key UGPhone (Admin → Cookie).';
    if (kind === 'unauthorized') return `UGPhone từ chối API key (401/403). Kiểm tra lại key${upstream}.`;
    if (kind === 'ip') return `IP máy chủ chưa nằm trong whitelist tài khoản UGPhone nên bị chặn${upstream}.`;
    if (kind === 'balance') return `Tài khoản UGPhone không đủ số dư (provider hết tiền) - không phải lỗi bot${upstream}.`;
    if (kind === 'network') return `Không kết nối được UGPhone: ${hideProvider((error && error.message) || '')}`;
    if (kind === 'bad_request') return hideProvider((error && error.message) || 'Yêu cầu UGPhone không hợp lệ.');
    return `UGPhone báo lỗi: ${hideProvider((error && (error.upstream || error.message)) || 'không rõ')}`;
}

/** Envelope chung: { status: true|'success' , msg } hoặc { success: false, code }. */
function envelopeOk(data) {
    if (!data || typeof data !== 'object') return false;
    if (data.success === false) return false;
    if (data.status === false || data.status === 'error' || data.status === 'failed') return false;
    const code = Number(data.code);
    if (Number.isFinite(code) && code >= 400) return false;
    return true;
}

const defaultRequest = async (url, options) => {
    const response = await fetch(url, options);
    return { ok: response.ok, status: response.status, text: await response.text() };
};

/**
 * Gọi KingDev: api_key chỉ đi qua header (X-API-Key + Bearer), KHÔNG nằm trong
 * URL để node-fetch không nhét key vào error.message.
 * `request` được tiêm vào để test mock (không gọi mạng thật).
 */
async function callKingDev(path, {
    method = 'GET',
    query = {},
    form = null,
    json = null,
    apiKey,
    request = defaultRequest,
    timeoutMs = KINGDEV_TIMEOUT_MS,
} = {}) {
    const key = apiKey === undefined || apiKey === null
        ? await getKingDevApiKey()
        : String(apiKey).trim();
    if (!key) throw new KingDevError('Thiếu KingDev API key.', { kind: 'missing_key' });

    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') params.set(name, String(value));
    }
    const qs = params.toString();
    const url = `${KINGDEV_BASE}${path}${qs ? `?${qs}` : ''}`;

    const headers = {
        Accept: 'application/json',
        'X-API-Key': key,
        Authorization: `Bearer ${key}`,
        'User-Agent': 'Mozilla/5.0',
    };
    let body;
    if (json) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({ ...json, api_key: key });
    } else if (form) {
        // PHP đọc $_POST bình thường với form-urlencoded; không cần multipart.
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams({ ...form, api_key: key }).toString();
    }

    let response;
    try {
        response = await request(url, {
            method,
            headers,
            body,
            signal: AbortSignal.timeout(timeoutMs),
            timeout: timeoutMs,
        });
    } catch (error) {
        throw new KingDevError(`Không gọi được KingDev: ${redactKey(error.message, key)}`, { kind: 'network' });
    }

    const text = typeof response.text === 'string' ? response.text : String(response.raw || '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* giữ raw để báo lỗi */ }
    if (!response.ok || data === null) {
        throw kingDevErrorFrom(response.status, data, text, key);
    }
    // Giữ key (không enumerable) để envelope error phía sau vẫn redact được.
    if (data && typeof data === 'object') {
        Object.defineProperty(data, '__kingdevKey', { value: key, enumerable: false, configurable: true });
    }
    return data;
}

async function profile(options = {}) {
    const data = await callKingDev('profile.php', options);
    if (!envelopeOk(data)) throw kingDevErrorFrom(200, data);
    const info = data.data || {};
    return {
        username: String(info.username || ''),
        money: Number(info.money) || 0,
        email: String(info.email || ''),
        raw: data,
    };
}

async function products(options = {}) {
    const data = await callKingDev('products.php', options);
    if (!envelopeOk(data)) throw kingDevErrorFrom(200, data);
    return { data: data.data !== undefined ? data.data : data, raw: data };
}

async function productDetail(productId, options = {}) {
    const id = String(productId || '').trim();
    if (!id) throw new KingDevError('Thiếu product id.', { kind: 'bad_request' });
    const { query, ...rest } = options;
    const data = await callKingDev('product.php', { ...rest, query: { ...(query || {}), product: id } });
    if (!envelopeOk(data)) throw kingDevErrorFrom(200, data);
    return { data: data.data !== undefined ? data.data : data, raw: data };
}

async function buyProduct({ id, amount = 1, coupon = '' } = {}, options = {}) {
    const productId = String(id || '').trim();
    if (!productId) throw new KingDevError('Thiếu product id.', { kind: 'bad_request' });
    const form = {
        action: 'buyProduct',
        id: productId,
        amount: String(Math.max(1, Number(amount) || 1)),
    };
    if (coupon) form.coupon = String(coupon);
    const data = await callKingDev('buy_product', { ...options, method: 'POST', form });
    if (!envelopeOk(data)) throw kingDevErrorFrom(200, data);
    return {
        ok: true,
        transId: data.trans_id || data.transId || null,
        accounts: Array.isArray(data.data) ? data.data.map(String) : [],
        message: String(data.msg || data.message || 'Mua thành công'),
        raw: data,
    };
}

const CLOUD_SERVERS = Object.freeze(['SG', 'HK', 'JP', 'DE', 'US']);
const CLOUD_MODES = Object.freeze(['device', 'money']);

/**
 * Mua máy cloud UGPhone qua KingDev.
 * mode "device" cần localstorage (Local Storage UGPhone) hoặc session_json;
 * mode "money" dùng order_id đã tạo trước đó.
 */
async function buyCloud({ mode = 'device', server = 'SG', localstorage = '', sessionJson = '', orderId = '' } = {}, options = {}) {
    const cloudMode = String(mode || 'device').toLowerCase();
    const cloudServer = String(server || 'SG').toUpperCase();
    if (!CLOUD_MODES.includes(cloudMode)) {
        throw new KingDevError(`Mode không hợp lệ (${cloudMode}). Chọn device hoặc money.`, { kind: 'bad_request' });
    }
    if (!CLOUD_SERVERS.includes(cloudServer)) {
        throw new KingDevError(`Server không hợp lệ (${cloudServer}). Chọn SG/HK/JP/DE/US.`, { kind: 'bad_request' });
    }

    const payload = { mode: cloudMode, server: cloudServer };
    if (localstorage) payload.localstorage = typeof localstorage === 'string' ? localstorage : JSON.stringify(localstorage);
    else if (sessionJson) payload.session_json = typeof sessionJson === 'string' ? sessionJson : JSON.stringify(sessionJson);
    else if (orderId) payload.order_id = String(orderId);
    else throw new KingDevError('Thiếu Local Storage / session / order id của UGPhone.', { kind: 'bad_request' });

    const data = await callKingDev('v2/buy-cloud.php', { ...options, method: 'POST', json: payload });
    // buy-cloud dùng success:true mới là mua được (code có thể là 0 hoặc 200).
    if (!data || data.success !== true) throw kingDevErrorFrom(200, data);
    const info = data.data || {};
    return {
        ok: true,
        requestId: info.cloud_request_id || null,
        server: info.server || cloudServer,
        mode: info.mode || cloudMode,
        confirmed: !!info.purchase_confirmed,
        message: String(data.message || 'Đã tạo yêu cầu máy'),
        raw: data,
    };
}

/**
 * Fallback stream: KingDev chưa có API session/stream công khai nên chỉ trả
 * hướng dẫn. Nếu sau này KingDev công bố endpoint, thêm vào đây (có test) chứ
 * không tự đoán URL.
 */
function streamGuidance({ orderId = '', server = '' } = {}) {
    const order = String(orderId || '').trim();
    return {
        provider: 'kingdev',
        available: false,
        orderId: order,
        server: String(server || ''),
        url: DEVICE_CONTROL_URL,
        message: `UGPhone chưa có API lấy session/stream công khai.${order ? ` Máy đã mua có mã đơn ${order}.` : ''} Mở ${DEVICE_CONTROL_URL} bằng mã đơn để stream.`,
    };
}

module.exports = {
    KingDevError,
    KINGDEV_API_KEY_KV,
    KINGDEV_BASE,
    KINGDEV_LOGO,
    DEVICE_CONTROL_URL,
    CLOUD_SERVERS,
    CLOUD_MODES,
    getKingDevApiKey,
    classifyKingDevError,
    envelopeOk,
    userMessage,
    profile,
    products,
    productDetail,
    buyProduct,
    buyCloud,
    streamGuidance,
};
