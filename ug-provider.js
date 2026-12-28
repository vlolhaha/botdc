/**
 * UG Provider - Chỉ chạy khi có user mua
 * 
 * Cung cấp dịch vụ UGPhone với cookie-based authentication
 * Chỉ thực thi khi có user mua, tránh bị phát hiện là bot
 */
'use strict';

const db = require('./database');
const services = require('./services');

const UG_DEFAULT_BASE = 'https://ug-production-2f103cfe.up.railway.app';
const UG_TIMEOUT_MS = 60000;
const UG_BACKUP_BASE = 'https://ug-production-472d48be.up.railway.app';
const UG_EXTRA_BASES = [
    'https://ug-production-2bd0b107.up.railway.app',
    'https://ug-production-3d5b4c86.up.railway.app',
];
const UG_API_KEY_KV = 'ug_api_key';

/**
 * Base URL API UG; đổi bằng env UG_URL khi cần.
 */
function ugBaseUrl() {
    return String(process.env.UG_URL || UG_DEFAULT_BASE).replace(/\/+$/, '');
}

async function getUgApiKey() {
    try {
        const stored = String((await db.getKv(UG_API_KEY_KV)) || '').trim();
        if (stored) return stored;
    } catch (e) { /* KV lỗi thì dùng env */ }
    return String(process.env.UG_API_KEY || '').trim();
}

/**
 * Lấy session cookie từ localStorage UGPhone.
 * Trả { ok, message, cookie, session } hoặc throw lỗi.
 */
async function getUgSessionCookie(localStorageData, {
    apiKey = null,
    url = `${ugBaseUrl()}/api/get-cookie`,
    fetcher = (target, options) => fetch(target, options),
    timeoutMs = UG_TIMEOUT_MS,
} = {}) {
    const base = {
        ok: false, message: '', cookie: '', session: '', source: 'ug',
    };
    
    const key = apiKey == null ? await getUgApiKey() : String(apiKey).trim();
    if (!key) return { ...base, message: 'Bot chưa cấu hình API key UG (Admin → Cookie).' };
    
    let response;
    let raw;
    try {
        response = await fetcher(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'x-api-key': key,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            },
            body: JSON.stringify({ cookie: localStorageData }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        raw = await response.text();
    } catch (e) {
        return { ...base, message: `Không gọi được API UG get-cookie: ${e.message}`, retryable: true };
    }

    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') {
        const snippet = String(raw || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        return {
            ...base, raw,
            message: `API UG get-cookie trả về không phải JSON (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`,
            retryable: true,
        };
    }

    if (response.status === 401) {
        return { ...base, data, raw, message: 'API key UG không hợp lệ (HTTP 401).' };
    }

    const cookie = String(data.cookie || data.session || '').trim();
    if (!cookie) {
        return { 
            ...base, 
            data, 
            raw, 
            message: `API UG get-cookie không trả session cookie. Response: ${String(data.message || '').slice(0, 200)}` 
        };
    }

    return {
        ...base,
        ok: true,
        data,
        raw,
        cookie,
        session: cookie,
        message: `Lấy session cookie UG thành công.`,
    };
}

/**
 * Mua trial UGPhone qua UG provider với cookie session.
 * Trả { ok, message, orderId, region } hoặc throw lỗi.
 */
async function buyUgTrial(sessionCookie, region = 'SG', {
    apiKey = null,
    url = `${ugBaseUrl()}/api/trial`,
    fetcher = (target, options) => fetch(target, options),
    timeoutMs = UG_TIMEOUT_MS,
} = {}) {
    const base = {
        ok: false, message: '', orderId: null, region: region, source: 'ug',
    };
    
    const key = apiKey == null ? await getUgApiKey() : String(apiKey).trim();
    if (!key) return { ...base, message: 'Bot chưa cấu hình API key UG (Admin → Cookie).' };
    
    let response;
    let raw;
    try {
        response = await fetcher(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'x-api-key': key,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            },
            body: JSON.stringify({ region, cookie: sessionCookie }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        raw = await response.text();
    } catch (e) {
        return { ...base, message: `Không gọi được API UG trial: ${e.message}`, retryable: true };
    }

    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') {
        const snippet = String(raw || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        return {
            ...base, raw,
            message: `API UG trial trả về không phải JSON (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`,
            retryable: true,
        };
    }

    if (response.status === 401) {
        return { ...base, data, raw, message: 'API key UG không hợp lệ (HTTP 401).' };
    }

    const orderId = String(data.orderId || data.order_id || '').trim();
    if (!orderId) {
        return { 
            ...base, 
            data, 
            raw, 
            message: `API UG trial không trả orderId. Response: ${String(data.message || '').slice(0, 200)}` 
        };
    }

    return {
        ...base,
        ok: true,
        data,
        raw,
        orderId,
        message: `Đã tạo đơn trial UGPhone thành công.`,
    };
}

/**
 * Mua UGPhone khi có user mua
 * Hàm chính để xử lý mua UGPhone khi có user mua
 */
async function buyUgPhoneWhenUserBuys(inputData, region = 'SG', userId = null) {
    try {
        // Bước 1: Lấy session cookie từ localStorage
        console.log(`[UG] User ${userId} đang mua UGPhone, bắt đầu lấy session cookie...`);
        const cookieResult = await getUgSessionCookie(inputData);
        
        if (!cookieResult.ok) {
            throw new Error(cookieResult.message);
        }
        
        console.log(`[UG] Lấy session cookie thành công cho user ${userId}`);
        
        // Bước 2: Mua trial với session cookie
        console.log(`[UG] User ${userId} đang mua trial UGPhone với region ${region}...`);
        const trialResult = await buyUgTrial(cookieResult.cookie, region);
        
        if (!trialResult.ok) {
            throw new Error(trialResult.message);
        }
        
        console.log(`[UG] User ${userId} mua UGPhone thành công với orderId: ${trialResult.orderId}`);
        
        return {
            ok: true,
            orderId: trialResult.orderId,
            message: `Mua UGPhone thành công cho user ${userId}`,
            copyText: `Session cookie: ${cookieResult.session}`,
        };
        
    } catch (error) {
        console.error(`[UG] Lỗi khi mua UGPhone cho user ${userId}:`, error);
        throw error;
    }
}

module.exports = {
    ugBaseUrl,
    getUgApiKey,
    getUgSessionCookie,
    buyUgTrial,
    buyUgPhoneWhenUserBuys,
    UG_API_KEY_KV,
};