/**
 * Sản phẩm Shop lấy từ API Meows (meows.vn/api/accounts) - nhóm Gmail (group_id 24).
 *
 * Luồng mua:
 *   GET  /api/accounts                      -> danh sách subType (service_name, giá, tồn)
 *   POST /api/buy/24 { quantity, subType }   -> orderId
 *   lưu orderId + purchase tạm (accounts rỗng)
 *   GET  /api/history-order-accounts/<orderId> tới khi có account_info
 *   cập nhật đúng purchase đó bằng account_info (mail|pass), không tạo đơn trùng.
 *
 * subType được chọn theo thứ tự: tham số người mua gửi lên -> biến môi trường
 * MEOWS_SHOP_SUBTYPE -> subType khớp tên mặt hàng cũ -> subType rẻ nhất còn hàng.
 *
 * OrderId luôn được lưu trong KV để client có thể poll lại sau khi tải trang,
 * và `/api/purchases` cũng tự đồng bộ các đơn API còn treo.
 */
'use strict';
const crypto = require('crypto');
const db = require('./database');
const services = require('./services');
const MeowsApiCurl = require('./meows-api-curl');

const API_BASE = String(process.env.MEOWS_SHOP_API_BASE || 'https://meows.vn').replace(/\/+$/, '');
const ITEM_ID = 'meows_gmail_domain';
const GROUP_ID = 24;
const GROUP_NAME = 'Gmail';
// Có thể ép subType mặc định bằng service_name (ví dụ MEOWS_SHOP_SUBTYPE="Gmail thường").
const SUBTYPE_ENV = 'MEOWS_SHOP_SUBTYPE';
const ITEM_NAME = 'Gmail Domain live 1h-2h (có hộp thư/box)';
// subType mặc định lấy Google Workspace (Gmail Domain live random 10 min - 24h).
// API /api/buy/24 trả account_info từ /api/history-order-accounts/<orderId>.
const WORKSPACE_SUBTYPE = 'Gmail Domain 🔥 live random 10 min - 24h 🔥Trùng dv🔥';
// Mô tả hiển thị trong Shop (chỉ là text, không ảnh hưởng luồng mua).
const ITEM_DESCRIPTION = [
    'Tài khoản Google Workspace (Gmail Domain) giao tự động.',
    'Định dạng: Email|Mật khẩu.',
    'Mặc định mua loại Gmail Domain live random 10 min - 24h; có thể đổi subType theo giá và tồn kho.',
    'Sau khi thanh toán, hệ thống chờ API trả tài khoản rồi lưu vào Lịch sử đơn hàng.',
].join('\n');
const LEGACY_DESCRIPTIONS = [
    [
        'Tài khoản Gmail giao tự động.',
        'Định dạng: Email|Mật khẩu.',
        'Chọn loại Gmail (subType) theo giá và tồn kho hiển thị.',
        'Sau khi thanh toán, hệ thống chờ API trả tài khoản rồi lưu vào Lịch sử đơn hàng.',
    ].join('\n'),
    [
        'Tài khoản Gmail giao tự động từ API Meows.',
        'Định dạng: Email|Mật khẩu.',
        'Chọn loại Gmail (subType) theo giá và tồn kho hiển thị.',
        'Sau khi thanh toán, hệ thống chờ API trả tài khoản rồi lưu vào Lịch sử đơn hàng.',
    ].join('\n'),
    [
        'Tài khoản Google Workspace.',
        'Định dạng: Email|Mật khẩu.',
        'Sau khi thanh toán, hệ thống chờ API trả tài khoản rồi lưu vào Lịch sử đơn hàng.',
    ].join('\n'),
    [
        'Hàng tự động lấy từ API Meows.',
        'Tài khoản trả về theo định dạng: Email|Mật khẩu.',
        'Sau khi thanh toán, hệ thống chờ API trả tài khoản rồi lưu vào Lịch sử đơn hàng.',
    ].join('\n'),
];
const PRICE = 300;
const LOGO_URL = 'https://www.gstatic.com/images/branding/product/2x/gmail_2020q4_48dp.png';
const ORDER_PREFIX = 'meows_api_order:';
const STOCK_TTL_MS = 15 * 1000;
const DEFAULT_WAIT_MS = 4 * 1000;
const POLL_MS = 1200;
const UA = services.MEOWS_UA;

let stockCache = { at: 0, value: null };
let productInfoCache = { at: 0, value: null };

// Curl API instance for better rate limit handling
let curlApi = null;

function getCurlApi() {
    if (!curlApi) {
        curlApi = new MeowsApiCurl({
            userAgent: UA,
            cfSessionId: process.env.MEOWS_CF_SESSION_ID || ''
        });
    }
    return curlApi;
}

function isApiItem(item) {
    return !!item && String(item.id) === ITEM_ID;
}

function isApiItemId(id) {
    return String(id || '') === ITEM_ID;
}

function rowsFrom(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    for (const key of ['data', 'items', 'orders', 'list', 'records']) {
        if (Array.isArray(data[key])) return data[key];
    }
    if (data.data && typeof data.data === 'object') return rowsFrom(data.data);
    return [];
}

/** Đọc account_info từ 1 dòng history: chuỗi, nhiều dòng, mảng hoặc object. */
function accountStrings(row) {
    if (!row || typeof row !== 'object') return [];
    const raw = row.account_info !== undefined ? row.account_info : row.account;
    if (Array.isArray(raw)) return raw.map(x => String(x || '').trim()).filter(Boolean);
    if (raw && typeof raw === 'object') {
        return [raw.account_info, raw.account, raw.email, raw.login]
            .map(x => String(x || '').trim()).filter(Boolean);
    }
    return String(raw || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
}

function parseCount(value) {
    if (value === 'inf' || value === 'INF' || value === Infinity) return 9999;
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

/** Chuẩn hoá tên để so khớp tên mặt hàng cũ với service_name (bỏ dấu, emoji, khoảng trắng). */
function normalizeName(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '');
}

async function cookieHeader() {
    const raw = await services.getMeowsCookie().catch(() => '');
    return raw ? services.normalizeMeowsCookie(raw) : '';
}

/**
 * Gọi API Meows. Endpoint accounts có thể gọi công khai (vẫn gửi cookie nếu có);
 * mua/history bắt buộc dùng đúng cookie admin đã lưu, thiếu cookie thì báo lỗi ngay.
 * Có thể dùng curl-cffi để bypass rate limit tốt hơn khi có cookie valid.
 */
async function apiRequest(pathname, {
    method = 'GET',
    body = null,
    auth = true,
    referer,
    timeout = 30000,
    includeReader = false,
    cooldownRetries = 2,
    sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    useCurl = false, // Sử dụng curl-cffi nếu có cookie valid
    cfSessionId = '',
} = {}) {
    const headers = {
        Accept: 'application/json',
        Origin: API_BASE,
        Referer: referer || `${API_BASE}/client/account`,
        'User-Agent': UA,
    };
    if (body) headers['Content-Type'] = 'application/json';
    if (auth !== false) {
        const cookie = await cookieHeader();
        if (cookie) headers.Cookie = cookie;
        else if (auth !== 'optional') throw new Error('Admin chưa lưu cookie dịch vụ (Quản trị → Cookie).');
    }

    // Mua/history bắt buộc dùng đúng cookie: KHÔNG đi qua reader (xoá Cookie)
    // hay www.meows.vn (khác domain với cookie meows.vn).
    const authenticated = auth !== false && auth !== 'optional';
    const sources = authenticated
        ? { includeReader: false, includeWww: false }
        : { includeReader, includeWww: true };

    let result;
    let data = null;
    
    // Sử dụng curl-cffi nếu có cookie valid và useCurl = true
    if (useCurl && auth !== false && auth !== 'optional') {
        const cookie = await cookieHeader();
        if (cookie) {
            try {
                const curlApi = getCurlApi();
                curlApi.setCookies(cookie);
                
                if (cfSessionId) {
                    curlApi.setCfSessionId(cfSessionId);
                }
                
                // Gọi API với curl-cffi
                if (method === 'GET') {
                    result = await curlApi.get(`${API_BASE}${pathname}`);
                } else if (method === 'POST') {
                    result = await curlApi.post(`${API_BASE}${pathname}`, body);
                }
                
                data = result.data;
                
                // Kiểm tra kết quả
                if (!result.ok) {
                    if (result.status === 429) {
                        throw new Error(`Rate limited with curl-cffi: ${result.text}`);
                    }
                    throw new Error(`curl-cffi request failed: ${result.status} ${result.statusText}`);
                }
                
                // Đã thành công với curl-cffi, bỏ qua vòng lặp retry
                return data;
                
            } catch (curlError) {
                console.log('curl-cffi failed, falling back to standard request:', curlError.message);
                // Tiếp tục với request standard
            }
        }
    }
    
    for (let attempt = 0; ; attempt += 1) {
        result = await services.requestWithFallback(`${API_BASE}${pathname}`, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(timeout),
            timeout,
        }, sources);
        data = null;
        try { data = JSON.parse(result.raw); } catch (e) { /* giữ raw để báo lỗi */ }
        // 429 cooldown = Meows CHƯA xử lý đơn: chờ waitSeconds rồi gửi lại.
        const cooldown = result.status === 429 && data && data.cooldown !== false;
        if (cooldown && attempt < cooldownRetries) {
            const waitSeconds = Math.max(1, parseInt(data && data.waitSeconds, 10) || 3);
            await sleep(waitSeconds * 1000);
            continue;
        }
        break;
    }
    if (!result.ok) {
        // 401/403 gần như luôn là cookie hết hạn/chặn -> báo rõ để admin đổi cookie.
        if (result.status === 401 || result.status === 403) {
            throw new Error(`Cookie dịch vụ hết hạn hoặc bị chặn (HTTP ${result.status}).`);
        }
        if (result.status === 429) {
            const waitSeconds = Math.max(0, parseInt(data && data.waitSeconds, 10) || 0);
            const wait = waitSeconds > 0 ? ` Thử lại sau ${waitSeconds} giây.` : '';
            throw new Error(`Hệ thống đang giới hạn tần suất (HTTP 429).${wait}`);
        }
        const message = (data && (data.error || data.message || data.msg))
            || `API trả HTTP ${result.status}`;
        throw new Error(String(message));
    }
    if (data && (data.success === false || data.ok === false)) {
        throw new Error(String(data.error || data.message || data.msg || 'API báo lỗi'));
    }
    if (!data) throw new Error('API trả về dữ liệu không hợp lệ.');
    return data;
}

/**
 * Đọc danh sách sản phẩm Gmail từ /api/accounts.
 * Mỗi dòng: service_name = subType, count = tồn kho, price = giá coin của Meows.
 */
function parseAccounts(data) {
    const mapped = rowsFrom(data)
        .filter(row => String(row && row.group_id) === String(GROUP_ID))
        .map(row => ({
            groupId: Number(row.group_id) || GROUP_ID,
            groupName: String(row.group_name || GROUP_NAME),
            serviceName: String(row.service_name || '').trim(),
            stock: parseCount(row.count),
            price: Math.max(0, Number(row.price) || 0),
            note: String(row.note || ''),
            timeUpload: row.time_upload || '',
            apiAccountId: String(row.api_account_id ?? ''),
            apiProductId: String(row.api_product_id ?? ''),
            productId: String(row.product_id ?? ''),
        }))
        .filter(row => row.serviceName);

    // Cùng service_name có thể xuất hiện nhiều dòng: gộp tồn kho, giữ giá thấp nhất.
    const byName = new Map();
    for (const row of mapped) {
        const existing = byName.get(row.serviceName);
        if (!existing) {
            byName.set(row.serviceName, row);
            continue;
        }
        existing.stock += row.stock;
        if (row.price && (!existing.price || row.price < existing.price)) existing.price = row.price;
        if (!existing.note && row.note) existing.note = row.note;
    }
    return [...byName.values()];
}

function totalStock(subTypes) {
    return (Array.isArray(subTypes) ? subTypes : []).reduce((sum, row) => sum + parseCount(row && row.stock), 0);
}

async function getProductInfo(force = false) {
    if (!force && productInfoCache.value && Date.now() - productInfoCache.at < STOCK_TTL_MS) {
        return productInfoCache.value;
    }
    const data = await apiRequest('/api/accounts', { auth: 'optional', includeReader: true, timeout: 12000 });
    const subTypes = parseAccounts(data);
    if (!subTypes.length) throw new Error(`Không tìm thấy sản phẩm ${GROUP_NAME} (group ${GROUP_ID}) trên API.`);
    const info = {
        subTypes,
        stock: totalStock(subTypes),
        name: (subTypes.find(row => row.stock > 0) || subTypes[0]).serviceName,
        note: subTypes.find(row => row.note)?.note || '',
        groupId: GROUP_ID,
    };
    productInfoCache = { at: Date.now(), value: info };
    stockCache = { at: Date.now(), value: info.stock };
    return info;
}

async function getStock(force = false) {
    if (!force && stockCache.value != null && Date.now() - stockCache.at < STOCK_TTL_MS) {
        return stockCache.value;
    }
    const info = await getProductInfo(true);
    return info.stock;
}

function findSubType(subTypes, name) {
    const needle = String(name || '').trim();
    if (!needle) return null;
    const list = Array.isArray(subTypes) ? subTypes : [];
    return list.find(row => String(row.serviceName) === needle)
        || list.find(row => String(row.serviceName).toLowerCase() === needle.toLowerCase())
        || null;
}

/**
 * Chọn subType để mua. requested rỗng thì dùng MEOWS_SHOP_SUBTYPE, sau đó ưu tiên
 * Google Workspace (Gmail Domain live random 10 min - 24h), rồi tên mặt hàng cũ,
 * cuối cùng là subType rẻ nhất còn hàng.
 */
function resolveSubType(info, requested, { itemName } = {}) {
    const subTypes = Array.isArray(info && info.subTypes) ? info.subTypes : (Array.isArray(info) ? info : []);
    if (!subTypes.length) throw new Error('Chưa có dữ liệu sản phẩm để chọn loại Gmail.');

    const wanted = String(requested || '').trim() || String(process.env[SUBTYPE_ENV] || '').trim();
    if (wanted) {
        const row = findSubType(subTypes, wanted);
        if (!row) throw new Error(`Không có loại Gmail "${wanted}" trên API.`);
        if (row.stock < 1) throw new Error(`Loại Gmail "${row.serviceName}" đã hết hàng.`);
        return row;
    }

    const workspace = findSubType(subTypes, WORKSPACE_SUBTYPE);
    if (workspace && workspace.stock > 0) return workspace;
    const workspaceLike = subTypes.find(row => {
        if (row.stock < 1) return false;
        const name = normalizeName(row.serviceName);
        return name.includes('gmaildomain') && (
            name.includes('10min') || name.includes('24h') || name.includes('trungdv') || name.includes('workspace')
        );
    });
    if (workspaceLike) return workspaceLike;

    const needle = normalizeName(itemName || ITEM_NAME);
    if (needle) {
        const matched = subTypes
            .filter(row => row.stock > 0)
            .find(row => {
                const name = normalizeName(row.serviceName);
                return name && (name.includes(needle) || needle.includes(name));
            });
        if (matched) return matched;
    }
    // Nếu tên sản phẩm được cung cấp là Gmail Domain / Google Workspace mà không còn hàng loại Gmail
    // khớp tên, phải báo hết hàng thay vì tự chọn subtype khác (tránh mua sai sản phẩm).
    if (itemName && needle && /gmaildomain|googleworkspace|10min|24h|trungdv/.test(needle)) {
        throw new Error('Hết hàng Gmail Domain.');
    }

    const cheapest = subTypes
        .filter(row => row.stock > 0)
        .sort((a, b) => (a.price - b.price) || (b.stock - a.stock))[0];
    if (!cheapest) throw new Error(`Hết hàng ${GROUP_NAME}.`);
    return cheapest;
}

/** Đổi mô tả cũ sang mô tả mới; giữ nguyên nếu admin đã sửa thành text khác. */
async function syncDescription(item) {
    if (!isApiItem(item)) return item;
    const current = String(item.description || '').trim();
    if (current && !LEGACY_DESCRIPTIONS.includes(current)) return item;
    const updated = await db.updateShopItem(ITEM_ID, { description: ITEM_DESCRIPTION }).catch(() => null);
    return { ...item, ...(updated || {}), description: ITEM_DESCRIPTION };
}

/** Đọc tồn kho mới nhất rồi trả về bản copy item để trang shop hiển thị đúng. */
async function withLiveStock(item, { force = false } = {}) {
    if (!isApiItem(item)) return item;
    item = await syncDescription(item);
    try {
        const info = await getProductInfo(force);
        await db.updateShopItem(ITEM_ID, { stock: info.stock }).catch(() => null);
        let defaultSubType = '';
        try { defaultSubType = resolveSubType(info, '', { itemName: item.name }).serviceName; } catch (e) { /* hết hàng */ }
        return { ...item, stock: info.stock, subTypes: info.subTypes, defaultSubType, api: true };
    } catch (e) {
        return { ...item, api: true, stockError: e.message };
    }
}

/** Tạo item hệ thống nếu chưa có; không ghi đè giá/tên admin đã sửa. */
async function ensureItem() {
    let item = await db.getShopItem(ITEM_ID).catch(() => null);
    if (item) return syncDescription(item);

    const description = ITEM_DESCRIPTION;

    const record = {
        id: ITEM_ID,
        name: ITEM_NAME,
        description,
        price: PRICE,
        logo_url: LOGO_URL,
        category: 'shop',
        stock: 0,
        active: true,
        created_by: 'system',
    };
    try {
        item = await db.createShopItem(record);
    } catch (e) {
        item = await db.getShopItem(ITEM_ID).catch(() => null);
    }
    return item || record;
}

/** Ghi tồn kho mới vào DB để trang admin cũng thấy (best-effort). */
async function syncStock(stock) {
    return db.updateShopItem(ITEM_ID, { stock: parseCount(stock) }).catch(() => null);
}

function orderKey(orderId) {
    return `${ORDER_PREFIX}${orderId}`;
}

async function saveOrder(record) {
    await db.setKv(orderKey(record.orderId), JSON.stringify(record));
    return record;
}

async function getOrder(orderId) {
    const raw = await db.getKv(orderKey(orderId));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

async function placeBuy(quantity, serviceName, useCurl = false) {
    const subType = String(serviceName || '').trim();
    if (!subType) throw new Error('Chưa chọn loại Gmail (subType) để mua.');
    const data = await apiRequest(`/api/buy/${GROUP_ID}`, {
        method: 'POST',
        body: { quantity, subType },
        timeout: 60000,
        useCurl, // Sử dụng curl-cffi nếu có cookie valid
    });
    const orderId = String((data && (data.orderId || data.order_id || data.id)) || '').trim();
    if (!orderId) throw new Error('API không trả orderId.');
    return { orderId, data, subType };
}

/** Phòng khi API mua trả tài khoản ngay trong response (hiện tại thì không). */
function accountsFromBuy(data) {
    const rows = rowsFrom(data);
    const accounts = rows.flatMap(accountStrings);
    const single = data && (data.account_info || data.account);
    if (!accounts.length && single) accounts.push(...accountStrings({ account_info: single }));
    return accounts;
}

async function fetchHistory(orderId) {
    const id = encodeURIComponent(orderId);
    const data = await apiRequest(`/api/history-order-accounts/${id}`, {
        timeout: 30000,
        referer: `${API_BASE}/client/history/order/${id}`,
    });
    const rows = rowsFrom(data);
    const accounts = rows.flatMap(accountStrings);
    return { rows, accounts, data };
}

async function waitForHistory(orderId, expected, { timeoutMs = DEFAULT_WAIT_MS, intervalMs = POLL_MS } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    let last = { rows: [], accounts: [] };
    for (;;) {
        last = await fetchHistory(orderId);
        if (last.accounts.length >= expected) return { ready: true, ...last };
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, Math.max(100, Number(intervalMs) || POLL_MS)));
    }
    return { ready: false, ...last };
}

async function purchaseExists(id) {
    try {
        const rows = await db.getAllPurchases(1000);
        return (rows || []).some(row => String(row.id) === String(id));
    } catch (e) {
        return false;
    }
}

/** Tạo purchase; DB cũ chưa có cột api_order_id vẫn lưu được đơn. */
async function createPurchaseSafe(record) {
    try {
        return await db.createPurchase(record);
    } catch (e) {
        const { api_order_id, ...legacy } = record;
        return db.createPurchase(legacy);
    }
}

/** Cập nhật purchase; nếu DB cũ chưa có cột api_order_id thì chỉ cập nhật accounts. */
async function updatePurchaseSafe(id, patch) {
    if (typeof db.updatePurchase !== 'function') return null;
    try {
        return await db.updatePurchase(id, patch);
    } catch (e) {
        if (patch && patch.accounts !== undefined) {
            try { return await db.updatePurchase(id, { accounts: patch.accounts }); } catch (e2) { /* ignore */ }
        }
        return null;
    }
}

/** Tạo purchase đúng 1 lần rồi đánh dấu order hoàn tất. */
async function finalizeOrder(record, accounts, rows) {
    if (record.status === 'done') return record;
    if (!Array.isArray(accounts) || !accounts.length) return record;

    const accountsText = accounts.join('\n');
    const updated = await updatePurchaseSafe(record.purchaseId, {
        accounts: accountsText,
        api_order_id: record.orderId,
    });
    if (!updated && !(await purchaseExists(record.purchaseId))) {
        const purchase = {
            id: record.purchaseId,
            web_user_id: record.userId,
            item_id: record.itemId,
            item_name: record.itemName,
            quantity: record.quantity,
            unit_price: record.unitPrice,
            total_price: record.totalPrice,
            accounts: accountsText,
            api_order_id: record.orderId,
        };
        try {
            await createPurchaseSafe(purchase);
        } catch (e) {
            if (!(await purchaseExists(record.purchaseId))) throw e;
        }
    }

    record.status = 'done';
    record.accounts = accounts;
    record.rows = Array.isArray(rows) ? rows : [];
    record.updatedAt = new Date().toISOString();
    record.lastError = null;
    await saveOrder(record).catch(() => {});
    return record;
}

function pendingPurchase(record) {
    return {
        id: record.purchaseId,
        web_user_id: record.userId,
        item_id: record.itemId,
        item_name: record.itemName,
        quantity: record.quantity,
        unit_price: record.unitPrice,
        total_price: record.totalPrice,
        accounts: '',
        api_order_id: record.orderId,
    };
}

/**
 * Mua hàng API. Trả { orderId, pending, accounts, record, subType, error }.
 * Sau khi API mua trả orderId thì KHÔNG ném lỗi nữa (tránh hoàn coin oan),
 * mọi lỗi lấy history chỉ được lưu vào record để client poll tiếp.
 */
async function startPurchase({ item, quantity, user, total, unitPrice, serviceName, subTypes, itemName, timeoutMs, intervalMs, useCurl = false } = {}) {
    const qty = Math.max(1, parseInt(quantity, 10) || 1);
    const list = Array.isArray(subTypes) ? subTypes : (item && item.subTypes);
    const choice = resolveSubType({ subTypes: list }, serviceName, { itemName: itemName || (item && item.name) });
    if (choice.stock < qty) throw new Error(`Loại Gmail "${choice.serviceName}" chỉ còn ${choice.stock} tài khoản.`);

    const buy = await placeBuy(qty, choice.serviceName, useCurl);
    const orderId = buy.orderId;
    const record = {
        purchaseId: crypto.randomUUID(),
        orderId,
        subType: choice.serviceName,
        subTypePrice: choice.price,
        userId: String(user && user.id || ''),
        username: String(user && user.username || ''),
        itemId: String(item && item.id || ITEM_ID),
        itemName: String(item && item.name || ITEM_NAME),
        quantity: qty,
        unitPrice: Math.max(1, Number(unitPrice) || PRICE),
        totalPrice: Math.max(0, Number(total) || 0),
        status: 'pending',
        accounts: [],
        rows: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastError: null,
    };

    // Lưu đơn tạm ngay sau khi có orderId: user tải lại trang vẫn đồng bộ được.
    try {
        await createPurchaseSafe(pendingPurchase(record));
    } catch (e) {
        record.createError = e.message;
    }
    await saveOrder(record).catch(() => {});

    try {
        // Một số đơn trả account ngay trong response mua.
        const immediate = accountsFromBuy(buy.data);
        if (immediate.length >= qty) {
            const done = await finalizeOrder(record, immediate, []);
            return { orderId, subType: choice.serviceName, pending: false, accounts: immediate, record: done };
        }

        const history = await waitForHistory(orderId, qty, { timeoutMs, intervalMs });
        if (history.ready) {
            const done = await finalizeOrder(record, history.accounts, history.rows);
            return { orderId, subType: choice.serviceName, pending: false, accounts: history.accounts, record: done };
        }
        if (history.accounts.length) {
            record.accounts = history.accounts;
            record.rows = history.rows;
        }
        record.lastError = 'API chưa trả đủ tài khoản.';
        record.updatedAt = new Date().toISOString();
        await saveOrder(record).catch(() => {});
        return { orderId, subType: choice.serviceName, pending: true, accounts: [], record };
    } catch (e) {
        record.lastError = e.message;
        record.updatedAt = new Date().toISOString();
        await saveOrder(record).catch(() => {});
        return { orderId, subType: choice.serviceName, pending: true, accounts: [], record, error: e.message };
    }
}

/** Poll 1 lần cho client; tự cập nhật purchase khi history đã trả đủ tài khoản. */
async function refreshOrder(orderId) {
    const record = await getOrder(orderId);
    if (!record) return null;
    if (record.status !== 'pending') return record;
    try {
        const history = await fetchHistory(orderId);
        if (history.accounts.length >= Math.max(1, Number(record.quantity) || 1)) {
            return finalizeOrder(record, history.accounts, history.rows);
        }
        if (history.accounts.length) {
            record.accounts = history.accounts;
            record.rows = history.rows;
        }
        record.lastError = null;
    } catch (e) {
        record.lastError = e.message;
    }
    record.updatedAt = new Date().toISOString();
    await saveOrder(record).catch(() => {});
    return record;
}

/**
 * Đồng bộ 1 purchase API còn treo. Dùng khi user mở Lịch sử đơn hàng
 * (kể cả đã đóng trình duyệt trước khi API kịp trả tài khoản).
 */
async function refreshPurchase(purchase) {
    const orderId = String(purchase && purchase.api_order_id || '').trim();
    if (!orderId || !isApiItemId(purchase.item_id)) return purchase;
    let record = await getOrder(orderId);
    if (!record) {
        record = {
            purchaseId: purchase.id,
            orderId,
            subType: '',
            userId: String(purchase.web_user_id || ''),
            username: '',
            itemId: String(purchase.item_id || ITEM_ID),
            itemName: String(purchase.item_name || ITEM_NAME),
            quantity: Math.max(1, Number(purchase.quantity) || 1),
            unitPrice: Number(purchase.unit_price) || PRICE,
            totalPrice: Number(purchase.total_price) || 0,
            status: 'pending',
            accounts: [],
            rows: [],
            createdAt: purchase.created_at || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastError: null,
        };
        await saveOrder(record).catch(() => {});
    }
    await refreshOrder(orderId);
    return purchase;
}

function isApiPurchase(purchase) {
    return !!purchase && isApiItemId(purchase.item_id) && !!String(purchase.api_order_id || '').trim();
}

module.exports = {
    API_BASE,
    ITEM_ID,
    GROUP_ID,
    GROUP_NAME,
    SUBTYPE_ENV,
    WORKSPACE_SUBTYPE,
    ITEM_NAME,
    ITEM_DESCRIPTION,
    PRICE,
    LOGO_URL,
    ORDER_PREFIX,
    isApiItem,
    isApiItemId,
    isApiPurchase,
    getStock,
    getProductInfo,
    withLiveStock,
    ensureItem,
    syncStock,
    parseAccounts,
    totalStock,
    resolveSubType,
    normalizeName,
    startPurchase,
    refreshOrder,
    refreshPurchase,
    getOrder,
    fetchHistory,
    parseCount,
};
